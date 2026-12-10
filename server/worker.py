"""出图 worker：串行取队列任务 → 调 ComfyUI / OpenAI 兼容接口 → 落盘入库。

顺带放两件运行期的小事：
  - 图片与参考图的落盘（save_thumb / save_ref）
  - 取消标记 CANCELED：接口只往里打标记，真正收手在 run_job 里
"""
import asyncio
import json
import os
import time

from . import comfy, db, wf2api
from .config import comfy_headers, load_settings
from .progress import start_extract_log

CANCELED = set()


class Canceled(Exception):
    pass


def save_thumb(src, dst, size=512):
    """生成缩略图；失败就不生成（前端会自动退回去取原图）。"""
    try:
        from PIL import Image
        im = Image.open(src)
        im.thumbnail((size, size))
        if im.mode not in ('RGB', 'L'):
            im = im.convert('RGB')
        im.save(dst, 'JPEG', quality=82)
    except Exception:
        pass


def save_ref(cid, data):
    """把图片存成角色参考图（文件名固定 cid.png），并把路径写回角色卡。"""
    name = cid + '.png'
    with open(os.path.join(db.REF_DIR, name), 'wb') as f:
        f.write(data)
    db.set_character_ref(cid, name)


def pick_image_backend(img_cfg):
    """出图后端二选一：OpenAI 兼容图像接口 / 本地 ComfyUI。

    先按设置里显式选的「方式」走；那套没配全时退回另一套，
    避免出现「OpenAI 已经填好了，却因为没选 Checkpoint 出不了图」。
    """
    oc = img_cfg.get('openai') or {}
    openai_ready = bool((oc.get('baseUrl') or '').strip() and (oc.get('model') or '').strip())
    tpl = img_cfg.get('workflow') or comfy.DEFAULT_WORKFLOW
    # 模板里没有 {{ckpt}} 占位符时，不选 checkpoint 也能出图
    comfy_ready = bool((img_cfg.get('ckpt') or '').strip()) or '{{ckpt}}' not in tpl

    if img_cfg.get('provider') == 'openai':
        if openai_ready:
            return 'openai'
        if comfy_ready:
            return 'comfyui'
        raise comfy.ComfyError('出图方式选了 OpenAI 兼容图像接口，但 Base URL / 模型名没填：'
                               '去「设置 → OpenAI 图像」补齐，或换回 ComfyUI')
    if comfy_ready:
        return 'comfyui'
    if openai_ready:
        return 'openai'
    raise comfy.ComfyError('还没配出图后端：设置里选 ComfyUI 的 Checkpoint，'
                           '或填 OpenAI 兼容图像接口（Base URL + 模型名）')


def _apply_job_opts(img_cfg, opts):
    """把本次任务的覆盖项盖到出图配置上。

    认这些字段：width / height / workflow，以及那份工作流自带的
    ckpt / steps / cfg / sampler / scheduler —— 只换模板不换模型的话，
    出来的画风仍是全局那套，等于没按选的工作流出图。

    必须在 pick_image_backend 之前调用：模板和 checkpoint 换了会连带影响
    「要不要 checkpoint」的判断。OpenAI 那套只认 "宽x高" 字符串，尺寸一起同步过去。
    """
    if not isinstance(opts, dict) or not opts:
        return img_cfg
    for key in ('width', 'height', 'steps'):
        if opts.get(key):
            img_cfg[key] = int(opts[key])
    if opts.get('cfg'):
        img_cfg['cfg'] = float(opts['cfg'])
    for key in ('ckpt', 'sampler', 'scheduler', 'workflow', 'seedMode'):
        if opts.get(key):
            img_cfg[key] = opts[key]
    if opts.get('width') or opts.get('height'):
        oc = dict(img_cfg.get('openai') or {})
        oc['size'] = '%dx%d' % (img_cfg.get('width', 1024), img_cfg.get('height', 576))
        img_cfg['openai'] = oc
    return img_cfg


def _job_count(job_opts):
    """一次任务出几张：opts.count，钳在 1-8。"""
    try:
        n = int((job_opts or {}).get('count') or 1)
    except (TypeError, ValueError):
        n = 1
    return max(1, min(8, n))


def _img_ext(data):
    """按文件头认真实格式，返回扩展名（不带点）。

    ComfyUI 的末端存图节点不一定是 PNG（BatchImageSaverCN 这类出的是 JPEG，
    文件头 ffd8ffe0）。以前一律按 .png 落盘、按 image/png 返回，浏览器另存下来
    就是一张「扩展名是 png、其实是 jpg」的图，双击可能打不开、看图软件也认错。
    """
    head = (data or b'')[:16]
    if head[:8] == b'\x89PNG\r\n\x1a\n':
        return 'png'
    if head[:3] == b'\xff\xd8\xff':
        return 'jpg'
    if head[:4] == b'RIFF' and head[8:12] == b'WEBP':
        return 'webp'
    if head[:6] in (b'GIF87a', b'GIF89a'):
        return 'gif'
    if head[:2] == b'BM':
        return 'bmp'
    return 'png'


def _store_image(job, data, seed_used, meta):
    """一张出好的图落盘入库，返回 (图片 id, 文件名)。

    一次出多张时每张都会立刻调到这里：图和缩略图先写下去，再写 images 记录。
    前端轮询 job.image_ids 就能马上看到这一张，不用等整批结束。
    代价是中途失败 / 取消时已出的图会留在历史里，不再整批回滚。
    """
    iid = db.new_id('img')
    ext = _img_ext(data)                 # 扩展名跟着真实格式走，别一股脑 .png
    fname = iid + '.' + ext
    path = os.path.join(db.IMG_DIR, fname)
    with open(path, 'wb') as f:
        f.write(data)
    thumb = iid + '.jpg'
    save_thumb(path, os.path.join(db.THUMB_DIR, thumb))

    # 三种图只差挂载位置，先拼公共字段，再按 kind 补上归属。
    # meta.format 记真实格式：历史/下载都按它来，别再靠扩展名猜
    rec = {'id': iid, 'path': fname, 'thumb_path': thumb, 'kind': 'scene',
           'chapter_id': None, 'scene_id': None, 'snip_id': None,
           'prompt': job['prompt'], 'seed': seed_used,
           'meta': dict(meta or {}, format=ext)}
    if job.get('kind') == 'snip' and job.get('snipId'):
        # 原文选段配图：只挂 images.snip_id，不碰 scenes，两套图互不影响
        snip = db.get_snip(job['snipId'])
        rec.update(kind='snip', snip_id=job['snipId'],
                   chapter_id=(snip or {}).get('chapterId'))
        db.add_image(rec)
    elif job.get('kind') == 'custom':
        # 出图台：不挂场景也不挂选段，历史是全局的（STUDIO_BOOK），
        # 和两套配图完全分开，换作品也看得到同一份出图记录
        rec.update(kind='custom', book_id=db.STUDIO_BOOK)
        db.add_image(rec)
    else:
        scene = db.get_scene(job['sceneId'])
        rec.update(scene_id=job['sceneId'], chapter_id=(scene or {}).get('chapterId'))
        db.add_image(rec)
        if scene:
            scene['latestImageId'] = iid
            scene['imageCount'] = (scene.get('imageCount') or 0) + 1
            db.put_scene(scene)
    return iid, fname


async def run_job(job):
    jid = job['id']
    img_cfg = _apply_job_opts(load_settings()['image'], job.get('opts'))
    c_hdr = comfy_headers(None, img_cfg)              # ComfyUI 的自定义请求头，下面每个请求都带上
    backend = img_cfg.get('provider') or 'comfyui'   # 出错时用来决定错误信息里报哪个后端
    st, note = start_extract_log(jid, '出图')        # 调用日志：前端按 job id 轮询
    try:
        db.update_job(jid, status='running', stage='准备中')
        if jid in CANCELED:
            raise Canceled()

        backend = pick_image_backend(img_cfg)
        jopts = job.get('opts') or {}
        if backend == 'openai':
            note('后端：OpenAI 兼容图像接口 · 模型 %s'
                 % ((img_cfg.get('openai') or {}).get('model') or '(未填)'))
        else:
            # 模型到底是谁的：模板里有 {{ckpt}} 才是设置面板说了算，否则模板自带的
            # loader 说了算——以前这里一律抄设置里的 checkpoint，日志和 meta 都在骗人。
            # 真实文件名等组装完任务、从图里读出来再报（见下面的「模型（读自工作流）」）。
            tpl_now = img_cfg.get('workflow') or comfy.DEFAULT_WORKFLOW
            if '{{ckpt}}' in tpl_now:
                note('后端：本地 ComfyUI · checkpoint %s（设置面板提供）'
                     % (img_cfg.get('ckpt') or '(未选)'))
            else:
                note('后端：本地 ComfyUI · 模型由模板自带的 loader 决定（设置里的 checkpoint 不参与）')
        # 一眼看出这次用的是哪份模板：自定义出图会带自己的一份，别让人猜是不是还走了全局
        note('工作流：%s' % (('本次任务自带（%d 字符）' % len(jopts.get('workflow') or ''))
                            if jopts.get('workflow') else '设置里的当前模板'))
        note('任务 %s · %d 字提示词' % (jid, len(job['prompt'] or '')))
        # 模板里没有提示词占位符时先说清楚：不然提示词根本进不了 ComfyUI，
        # 出图正常返回但画面和写的词无关，事后只能靠猜
        if (backend == 'comfyui'
                and '{{prompt}}' not in (img_cfg.get('workflow') or '')
                and '{{positive}}' not in (img_cfg.get('workflow') or '')):
            note('注意：这份模板没有 {{prompt}} 占位符，这次的提示词不会被送进 ComfyUI')

        ref_name = ''
        has_ref_slot = '{{ref_image}}' in (img_cfg.get('workflow') or '')
        if backend == 'comfyui' and has_ref_slot:
            for cid in db.job_ref_ids(jid):
                row = db.get_character_row(cid)
                if row and row['ref_path']:
                    p = os.path.join(db.REF_DIR, row['ref_path'])
                    if os.path.exists(p):
                        note('上传角色参考图 %s' % (row['name'] or cid))
                        with open(p, 'rb') as f:
                            ref_name = await comfy.upload_image(
                                img_cfg['comfyUrl'], f.read(), 'ref_%s.png' % cid, c_hdr)
                        break

        if jid in CANCELED:
            raise Canceled()

        # 一次出几张：数量在 opts.count 里（前端的「出图数量」）。串行一张一张出，
        # 每出一张就落盘入库并写回 job.image_ids：前端能立刻看到已出的那几张，
        # 不用等整批结束。代价是中途失败 / 取消时已出的图会留在历史里（不再整批丢弃）
        count = _job_count(jopts)
        # 出图参数快照：跟着图片一起落库，历史里能回看「这张是用哪份模板、多大、什么比例出的」。
        # 存快照而不是事后读设置：全局参数改过了，旧图仍能还原当时那套
        params = {
            'backend': backend,
            'width': img_cfg.get('width', 1024),
            'height': img_cfg.get('height', 576),
            'steps': img_cfg.get('steps', 28),
            'cfg': img_cfg.get('cfg', 7),
            'sampler': img_cfg.get('sampler') or '',
            'scheduler': img_cfg.get('scheduler') or '',
            'ckpt': img_cfg.get('ckpt') or '',
            # 设置面板选的值单独记一份：模板自带 loader 时它并不参与出图，
            # 混进 ckpt 会让历史回看误判（真正的模型在下面从图里读出来覆盖）
            'ckptSetting': img_cfg.get('ckpt') or '',
            'model': (img_cfg.get('openai') or {}).get('model') or '',
            'workflowName': (jopts.get('wfName') or '').strip(),   # 模板库里的名字；空=跟随设置
            'ratio': (jopts.get('ratio') or '').strip(),           # 画面比例；空=手填宽高
            'count': count,
        }
        base_seed = job['seed'] or (int(time.time() * 1000) % (10 ** 15))
        if count > 1:
            note('本次共 %d 张，一张一张出' % count)

        saved = []
        for idx in range(count):
            if jid in CANCELED:
                raise Canceled()
            tag = ('第 %d/%d 张' % (idx + 1, count)) if count > 1 else ''
            seed_used = base_seed + idx      # 同批必须换种子，否则 N 张出来一模一样
            t_img = time.time()              # 这一张的起点：落库时把净耗时写进 meta
            img_params = params              # 这一张的参数快照；comfyui 分支会换成本图真实模型

            def stage(text, _tag=tag):
                if jid in CANCELED:
                    raise Canceled()
                db.update_job(jid, stage=(_tag + ' · ' + text) if _tag else text)

            if backend == 'openai':
                data, _ = await _gen_openai(img_cfg, job, note)
                meta = {'backend': 'openai'}
            else:
                tpl = img_cfg.get('workflow') or comfy.DEFAULT_WORKFLOW
                if '{{ckpt}}' in tpl and not img_cfg.get('ckpt'):
                    raise comfy.ComfyError('还没选模型：设置 → Checkpoint / UNET 里选一个再出图')
                wf = comfy.build_workflow(tpl, {
                    'prompt': job['prompt'],
                    # 有些工作流把正向词框写成 {{positive}}（导出时的手写约定），一起认，
                    # 否则 ComfyUI 收到的正向词就是字面量 "{{positive}}"，看着像提示词没传过去
                    'positive': job['prompt'],
                    'negative': img_cfg.get('negative') or '',
                    'seed': seed_used,
                    'steps': img_cfg.get('steps', 28),
                    'cfg': img_cfg.get('cfg', 7),
                    'sampler': img_cfg.get('sampler', 'dpmpp_2m'),
                    'scheduler': img_cfg.get('scheduler', 'karras'),
                    'width': img_cfg.get('width', 1024),
                    'height': img_cfg.get('height', 576),
                    'ckpt': img_cfg.get('ckpt') or '',
                    'prefix': 'atlas',
                    'ref_image': ref_name,
                })
                # 这张图真正用的是什么模型：从刚组装好的图里读 loader，而不是抄设置。
                # 多段式工作流换底模时会有多个 loader，按节点顺序列出来。
                stages = wf2api.model_files(wf)
                img_params = dict(params)
                # 种子：模板里的 {{seed}} 只落在主段上，后续段（细化 / 放大）按模式决定
                # 改不改。全段同种子会把 ComfyUI 里「各段独立种子」那层关系一起改掉。
                seed_mode = (jopts.get('seedMode') or img_cfg.get('seedMode') or 'first')
                seeds = wf2api.assign_seeds(wf, seed_used, seed_mode)
                img_params['seedMode'] = seeds['mode']
                if seeds['total'] > 1:
                    img_params['seedStages'] = seeds['slots'] + seeds['fixed']
                if idx == 0 and seeds['total'] > 1:
                    if seeds['mode'] == 'same':
                        note('种子：全段同种子 %s（共 %d 段）' % (seed_used, seeds['total']))
                    else:
                        note('种子：只换主段 %s，后面 %d 段保持模板原值（%s）'
                             % (seed_used, seeds['total'] - seeds['set'],
                                '、'.join('%s段 %s' % (s['stage'], s['value'])
                                         for s in seeds['fixed'])))
                if stages:
                    img_params['ckpt'] = ' + '.join(dict.fromkeys(s['value'] for s in stages))
                    img_params['ckptFrom'] = 'workflow'
                    img_params['models'] = [{'node': s['node'], 'class_type': s['class_type'],
                                             'file': s['value']} for s in stages]
                elif '{{ckpt}}' in tpl:
                    img_params['ckptFrom'] = 'settings'
                else:
                    img_params['ckpt'] = ''
                    img_params['ckptFrom'] = 'none'
                if idx == 0:
                    if stages:
                        note('模型（读自工作流）：%s'
                             % '、'.join('%s #%s' % (s['value'], s['node']) for s in stages))
                    elif '{{ckpt}}' in tpl:
                        note('模型（读自设置）：%s' % img_params['ckpt'])
                    else:
                        note('模型：这份模板里没找到 UNETLoader / CheckpointLoaderSimple')
                db.update_job(jid, stage=(tag + ' · 提交任务') if tag else '提交任务')
                note('POST %s/prompt · %dx%d · %s 步 · cfg %s · seed %s'
                     % (img_cfg['comfyUrl'], img_cfg.get('width', 1024), img_cfg.get('height', 576),
                        img_cfg.get('steps', 28), img_cfg.get('cfg', 7), seed_used))
                t_q = time.time()
                pid = await comfy.queue_prompt(img_cfg['comfyUrl'], wf, c_hdr)
                note('ComfyUI 接收任务，prompt_id=%s（%.2fs），排队等待出图…' % (pid, time.time() - t_q))
                t_w = time.time()
                imgs = await comfy.wait_for(img_cfg['comfyUrl'], pid, stage, headers=c_hdr)
                # 工作流里常有"草稿 / 中间图 / 成品"多个 SaveImage，按出图顺序排：
                # 取 imgs[0] 会是先跑完的草稿（这也是一直拿到 1k 图的原因），
                # pick_final 直接取最后一张（放大链末端的成品）
                im, data, wh = await comfy.pick_final(
                    img_cfg['comfyUrl'], imgs, c_hdr, note=note)
                note('ComfyUI 出图完成（%.1fs）：%s（%s）'
                     % (time.time() - t_w, im.get('filename'), wh))
                meta = {'backend': 'comfyui', 'promptId': pid,
                        'filename': im.get('filename'), 'size': wh}

            # 这张的净耗时（毫秒）：从提交到取回图片，不含排队等前面任务的时间。
            # 前端单张直接显示；一批多张时各张相加当总耗时、除以张数当平均
            meta = dict(meta, elapsed=int(round((time.time() - t_img) * 1000)))
            if count > 1:
                # 同一批用 job id 串起来：历史里按批合成一行，点开能看这一批的每张
                meta = dict(meta, batch=jid, index=idx, count=count)
            # 一张出完就入库存盘，并把 id 追加到 job.image_ids：
            # 出图台的任务行轮询到新 id 就能立刻把这张显示出来
            iid, fname = _store_image(job, data, seed_used, dict(meta, params=img_params))
            saved.append(iid)
            db.update_job(jid, image_id=iid, image_ids=json.dumps(saved))
            if job.get('kind') == 'snip' and job.get('snipId'):
                db.recount_snip_images(job['snipId'])   # 封面 / 张数每张都跟着更新
            # 先写日志再改状态：前端一看到 done 就停止轮询，日志得赶在那之前落地
            note('已保存 %s（%d KB，seed %s）' % (fname, round(len(data) / 1024), seed_used))

        if jid in CANCELED:
            raise Canceled()

        db.update_job(jid, status='done', stage='完成',
                      image_id=saved[-1], image_ids=json.dumps(saved))
    except Canceled:
        db.update_job(jid, status='canceled', stage='已取消')
        note('已取消')
    except Exception as e:
        # 实际走的是哪套后端，错误里就报哪套，别把 OpenAI 的连不上说成 ComfyUI
        if backend == 'openai':
            err = comfy.friendly_net_error(e, (img_cfg.get('openai') or {}).get('baseUrl'),
                                           'OpenAI 图像接口')
        else:
            err = comfy.friendly_net_error(e, img_cfg.get('comfyUrl'))
        note('失败：%s' % err[:300])
        db.update_job(jid, status='failed', stage='失败', error=err[:500])
    finally:
        st['running'] = False
        CANCELED.discard(jid)


async def _gen_openai(img_cfg, job, note=None):
    import httpx
    note = note or (lambda msg: None)
    conf = img_cfg.get('openai') or {}
    url = (conf.get('baseUrl') or '').rstrip('/') + '/images/generations'
    headers = {'Content-Type': 'application/json'}
    if conf.get('apiKey'):
        headers['Authorization'] = 'Bearer ' + conf['apiKey']
    body = {
        'model': conf.get('model'), 'prompt': job['prompt'], 'n': 1,
        'size': conf.get('size') or '1024x1024', 'response_format': 'b64_json',
    }
    note('POST %s · model=%s · size=%s · 提示词 %d 字'
         % (url, body['model'], body['size'], len(body['prompt'] or '')))
    async with httpx.AsyncClient(timeout=300) as cli:
        t0 = time.time()
        r = await cli.post(url, json=body, headers=headers)
        if r.status_code >= 400:
            note('接口返回 %s，去掉 response_format 重试一次' % r.status_code)
            body.pop('response_format', None)
            r = await cli.post(url, json=body, headers=headers)
        if r.status_code >= 400:
            note('接口返回 %s：%s' % (r.status_code, r.text[:200]))
            raise RuntimeError('出图接口 %s：%s' % (r.status_code, r.text[:300]))
        note('出图返回 %s，耗时 %.1fs' % (r.status_code, time.time() - t0))
        d = r.json()
    item = (d.get('data') or [{}])[0]
    if item.get('b64_json'):
        import base64
        return base64.b64decode(item['b64_json']), 0
    if item.get('url'):
        note('接口只给了图片地址，下载中…')
        async with httpx.AsyncClient(timeout=120, follow_redirects=True) as cli:
            r = await cli.get(item['url'])
            return r.content, 0
    raise RuntimeError('无法解析出图接口返回')


async def worker_loop():
    while True:
        try:
            job = await asyncio.to_thread(db.next_queued_job)
            if not job:
                await asyncio.sleep(1.0)
                continue
            await run_job(job)
        except Exception as e:
            print('[worker]', e)
            await asyncio.sleep(1.0)
