"""图片与出图任务：图片取用/删除、原文选段配图、自定义出图、任务队列。

真正出图在 worker.run_job 里串行跑，这里只建任务、查状态、取消。
"""
import json
import os
import time

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse

from .. import comfy, db
from ..config import comfy_headers, load_settings
from ..worker import CANCELED, save_ref

router = APIRouter()

# 按文件头定 Content-Type：库里既有正常的 png，也有早年一律按 .png 存下来的 jpeg
_MEDIA = {'png': 'image/png', 'jpg': 'image/jpeg', 'jpeg': 'image/jpeg',
          'webp': 'image/webp', 'gif': 'image/gif', 'bmp': 'image/bmp'}


def _media_type(path):
    """读 12 个字节认格式，而不是凭扩展名。

    Krea2 那条链末端是 BatchImageSaverCN，出的是 JPEG 却按 .png 返回 image/png，
    浏览器把 JPG 当 PNG 解码（多数能显示，但另存下来就打不开了）。
    """
    try:
        with open(path, 'rb') as f:
            head = f.read(16)
    except OSError:
        head = b''
    if head[:3] == b'\xff\xd8\xff':
        return 'image/jpeg'
    if head[:8] == b'\x89PNG\r\n\x1a\n':
        return 'image/png'
    if head[:4] == b'RIFF' and head[8:12] == b'WEBP':
        return 'image/webp'
    if head[:6] in (b'GIF87a', b'GIF89a'):
        return 'image/gif'
    if head[:2] == b'BM':
        return 'image/bmp'
    ext = os.path.splitext(path)[1].lower().lstrip('.')
    return _MEDIA.get(ext, 'application/octet-stream')


# ---------------- images ----------------

@router.get('/api/images')
def images(scene_id: str = None):
    return db.list_images(scene_id)


@router.get('/api/images/{iid}')
def image_get(iid: str):
    r = db.get_image(iid)
    if not r:
        raise HTTPException(404, 'image not found')
    return db.image_out(r)


@router.get('/api/images/{iid}/file')
def image_file(iid: str):
    r = db.get_image(iid)
    if not r or not r['path']:
        raise HTTPException(404, 'image not found')
    p = os.path.join(db.IMG_DIR, os.path.basename(r['path']))
    if not os.path.exists(p):
        raise HTTPException(404, 'file missing')
    return FileResponse(p, media_type=_media_type(p),
                        headers={'Cache-Control': 'no-store'})


@router.get('/api/images/{iid}/thumb')
def image_thumb(iid: str):
    r = db.get_image(iid)
    if not r:
        raise HTTPException(404, 'image not found')
    if r['thumb_path']:
        p = os.path.join(db.THUMB_DIR, os.path.basename(r['thumb_path']))
        if os.path.exists(p):
            return FileResponse(p, media_type=_media_type(p),
                                headers={'Cache-Control': 'no-store'})
    return image_file(iid)


@router.delete('/api/images/{iid}')
def image_del(iid: str):
    r = db.get_image(iid)
    db.delete_image(iid)
    if r:
        # 场景图和选段图分开回算，各自更新自己的封面；自定义出图不挂卡片，不用回算
        kind = r['kind'] if 'kind' in r.keys() else None
        if kind != 'custom':
            if 'snip_id' in r.keys() and r['snip_id']:
                db.recount_snip_images(r['snip_id'])
            else:
                db.recount_scene_images(r['scene_id'])
    return {'ok': True}


@router.post('/api/images/{iid}/as-ref/{cid}')
def image_as_ref(iid: str, cid: str):
    """拿已有的一张图当角色参考图（和上传参考图落到同一套文件上）。"""
    r = db.get_image(iid)
    if not r:
        raise HTTPException(404, 'image not found')
    src = os.path.join(db.IMG_DIR, os.path.basename(r['path']))
    if not os.path.exists(src):
        raise HTTPException(404, 'file missing')
    with open(src, 'rb') as f:
        save_ref(cid, f.read())
    return {'ok': True}


# ---------------- generate / jobs ----------------

def _seed_of(body):
    """没给种子就按毫秒生成一个，保证每次出图都不一样。"""
    seed = body.get('seed')
    if seed in (None, ''):
        seed = int(time.time() * 1000) % (10 ** 15)
    return seed


@router.post('/api/generate')
async def generate(req: Request):
    body = await req.json()
    sid = body.get('sceneId')
    scene = db.get_scene(sid)
    if not scene:
        raise HTTPException(404, 'scene not found')
    prompt = (body.get('prompt') or '').strip()
    if not prompt:
        raise HTTPException(400, '提示词是空的')
    ref_ids = body.get('refCharacterIds') or []
    return db.add_job(sid, prompt, _seed_of(body), ref_ids)


@router.get('/api/jobs/{jid}')
def job_get(jid: str):
    j = db.get_job(jid)
    if not j:
        raise HTTPException(404, 'job not found')
    return j


@router.post('/api/jobs/{jid}/cancel')
async def job_cancel(jid: str):
    j = db.get_job(jid)
    if not j:
        raise HTTPException(404, 'job not found')
    # 排队中的任务把状态改成 canceled 就行（worker 只取 status='queued' 的）；
    # 只有正在跑的那个才需要打标记让 run_job 尽早收手，
    # 否则没被 worker 取走的 id 会一直留在 CANCELED 里清不掉。
    running = j['status'] == 'running'
    if running:
        CANCELED.add(jid)
    db.update_job(jid, status='canceled', stage='已取消')
    if running:
        img = load_settings()['image']
        await comfy.interrupt(img.get('comfyUrl'), comfy_headers(None, img))
    return {'ok': True}


# ---------------- snips（原文里选中一段直接出图） ----------------
# 和分镜分开存：选段在 snips 表，图挂 images.snip_id，不写 scenes、不进出图串补写。

@router.get('/api/snips')
def snips_list(chapterId: str = None):
    return db.list_snips(chapterId)


@router.post('/api/snips')
async def snips_create(req: Request):
    body = await req.json()
    cid = body.get('chapterId')
    if not db.get_chapter(cid):
        raise HTTPException(404, 'chapter not found')
    text = (body.get('text') or '').strip()
    if not text:
        raise HTTPException(400, '没有选中任何文字')
    prompt = (body.get('prompt') or '').strip()
    if not prompt:
        raise HTTPException(400, '提示词是空的')
    snip = db.put_snip({
        'id': db.new_id('sp'),
        'chapterId': cid,
        'srcStart': body.get('srcStart'),
        'srcEnd': body.get('srcEnd'),
        'text': text,
        'prompt': prompt,
        'promptZh': body.get('promptZh') or '',
        'promptEn': body.get('promptEn') or '',
    })
    job = db.add_job(None, prompt, _seed_of(body), [], snip_id=snip['id'], kind='snip')
    return {'snip': snip, 'job': job}


@router.post('/api/snips/{sid}/generate')
async def snips_generate(sid: str, req: Request):
    """同一个选段再出一张（可带改过的提示词），历史图全部保留。"""
    snip = db.get_snip(sid)
    if not snip:
        raise HTTPException(404, 'snip not found')
    body = await req.json()
    prompt = (body.get('prompt') or snip['prompt'] or '').strip()
    if not prompt:
        raise HTTPException(400, '提示词是空的')
    if body.get('prompt'):
        snip = db.put_snip(dict(snip, prompt=prompt))
    job = db.add_job(None, prompt, _seed_of(body), [], snip_id=sid, kind='snip')
    return {'snip': snip, 'job': job}


@router.get('/api/snips/{sid}/images')
def snips_images(sid: str):
    return db.list_images(snip_id=sid)


@router.post('/api/snips/{sid}/pick/{iid}')
def snips_pick(sid: str, iid: str):
    rec = db.set_snip_image(sid, iid)
    if not rec:
        raise HTTPException(404, 'snip not found')
    return rec


@router.delete('/api/snips/{sid}')
def snips_delete(sid: str):
    db.delete_snip(sid)
    return {'ok': True}


# ---------------- 出图台 / 自定义出图（不挂分镜、不挂选段、不挂作品） ----------------
# 出图台出来的图存这里：images.kind='custom'，book_id 统一是 STUDIO_BOOK，
# 历史列表按时间倒序取，换哪本书都是同一份记录。

CUSTOM_PAGE_SIZE = 20   # 历史一页多少条，前端滚到底再来要下一页
CUSTOM_QUEUE_MAX = 100    # 排队中的自定义出图最多这么多：worker 是串行的，堆太多只是白等
CUSTOM_COUNT_MAX = 8    # 一次提交最多出几张：串行出图，张数越多这一条占队列越久


@router.get('/api/custom/images')
def custom_images(offset: int = 0, limit: int = CUSTOM_PAGE_SIZE):
    """出图历史分页：一页 20 条，回当页的图 + 总数，前端滚到底自动取下一页。"""
    offset = max(0, offset)
    limit = max(1, min(limit, 60))
    items, total = db.page_images(kind='custom', offset=offset, limit=limit)
    return {'items': items, 'total': total, 'offset': offset, 'limit': limit}


@router.get('/api/custom/pending')
def custom_pending():
    """进行中的自定义出图任务：前端轮询它画「出图历史」顶部的「出图中」行。

    只回画一行需要的字段——opts.workflow 是整份模板 JSON（几十 KB），
    一秒一次轮询不能带出去。还没轮到的排队任务顺带给「前面还有几个」。
    宽高 / 模板名 / 比例都按 opts 原样回：出图台提交时这几项一定带着。
    """
    jobs = db.list_active_jobs(kind='custom')
    items = []
    ahead = 0                      # 按入队顺序累计，正在跑的那个也算在前面
    for j in jobs:
        o = j.get('opts') or {}
        items.append({
            'id': j['id'],
            'prompt': j['prompt'] or '',
            'status': j['status'],
            'stage': j['stage'] or '',
            'createdAt': j['createdAt'],
            'width': o.get('width'), 'height': o.get('height'),
            'ratio': o.get('ratio') or '',
            'workflowName': o.get('wfName') or '',
            'count': o.get('count') or 1,
            # 已经出好的那几张：worker 每张都会写回 job.image_ids，
            # 前端按它把缩略图一张一张铺出来，不用等整批结束
            'imageIds': j.get('imageIds') or [],
            'waiting': ahead,
        })
        ahead += 1
    items.reverse()                # 最新的排最上面，和已完成列表的方向一致
    return {'items': items}


def _custom_opts(raw):
    """自定义出图的覆盖项：宽高 + 工作流 + 那份工作流自带的模型 / 采样参数。

    坏数据直接拒掉，别让 worker 去兜底。宽高只对齐 8 的倍数并钳在 256-2048：
    GPU 侧的潜在空间本来按 8 分块，8 的倍数就是可用值；以前对齐 64 会把模板默认的
    1088×1928 改成 1088×1920，比例和构图跟着变，等于偷偷改掉了作者定的尺寸。
    工作流必须是能解析的 JSON，出图时整份替换设置里的模板。
    """
    if not isinstance(raw, dict):
        return {}
    out = {}
    for key in ('width', 'height'):
        val = raw.get(key)
        if val in (None, ''):
            continue
        try:
            n = int(val)
        except (TypeError, ValueError):
            raise HTTPException(400, '尺寸必须是整数')
        out[key] = max(256, min(2048, int(round(n / 8.0)) * 8))
    # 一次出几张：同一份提示词、同一套参数，worker 串着出，种子逐张加一
    cnt = raw.get('count')
    if cnt not in (None, ''):
        try:
            out['count'] = max(1, min(CUSTOM_COUNT_MAX, int(cnt)))
        except (TypeError, ValueError):
            raise HTTPException(400, '出图数量必须是整数')
    steps = raw.get('steps')
    if steps not in (None, ''):
        try:
            out['steps'] = max(1, min(200, int(steps)))
        except (TypeError, ValueError):
            raise HTTPException(400, '步数必须是整数')
    cfg = raw.get('cfg')
    if cfg not in (None, ''):
        try:
            out['cfg'] = max(0.0, min(30.0, float(cfg)))
        except (TypeError, ValueError):
            raise HTTPException(400, 'CFG 必须是数字')
    for key in ('ckpt', 'sampler', 'scheduler'):
        val = raw.get(key)
        if isinstance(val, str) and val.strip():
            out[key] = val.strip()
    # 种子模式：first = 只换主段（和 ComfyUI 里各段独立种子一致）；same = 全段同种子
    sm = raw.get('seedMode')
    if isinstance(sm, str) and sm in ('first', 'same'):
        out['seedMode'] = sm
    # 只用于回看：模板名（模板库里的 key）与画面比例，出图时不会读到它们，
    # worker 会把它们快照进图片 meta，历史里就能看出「哪份模板、什么比例」
    for key in ('wfName', 'ratio'):
        val = raw.get(key)
        if isinstance(val, str) and val.strip():
            out[key] = val.strip()[:80]
    wf = raw.get('workflow')
    if isinstance(wf, str) and wf.strip():
        try:
            json.loads(wf)
        except Exception as e:
            raise HTTPException(400, '工作流不是合法 JSON：%s' % e)
        out['workflow'] = wf
    return out


@router.post('/api/custom/generate')
async def custom_generate(req: Request):
    """自定义提示词出图：入库时打上 kind=custom，和分镜图、选段图彻底分开。"""
    body = await req.json()
    prompt = (body.get('prompt') or '').strip()
    if not prompt:
        raise HTTPException(400, '提示词是空的')
    ref_ids = body.get('refCharacterIds') or []
    opts = _custom_opts(body.get('opts'))
    # worker 串行，排队的任务只能一张一张等；攒太多就先拦住，别让人以为「提交了就等于快出了」
    queued = sum(1 for j in db.list_active_jobs(kind='custom') if j['status'] == 'queued')
    if queued >= CUSTOM_QUEUE_MAX:
        raise HTTPException(429, '前面还有 %d 个在排队，等出几张再提交' % queued)
    return db.add_job(None, prompt, _seed_of(body), ref_ids, kind='custom', opts=opts)
