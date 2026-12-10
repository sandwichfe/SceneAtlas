"""AI 相关接口：抽取（人物/场景/出图串）、提示词台，以及 ComfyUI 工作流的探测与转换。

抽取与出图都是耗时活，进度通过 progress 模块的日志给前端轮询。
"""
import json
import time

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

from .. import comfy, db, llm, wf2api, worldscan
from ..config import comfy_headers, load_settings
from ..progress import EXTRACT_LOG, start_extract_log

router = APIRouter()


# ---------------- extract ----------------

@router.get('/api/extract/log/{cid}')
def extract_log(cid: str):
    st = EXTRACT_LOG.get(cid)
    if not st:
        return {'running': False, 'lines': []}
    return {'running': st['running'], 'lines': st['lines'], 'elapsed': round(time.time() - st['t0'], 1)}


@router.post('/api/extract/characters')
async def extract_characters():
    settings = load_settings()
    chs = db.list_chapters()
    if not chs:
        raise HTTPException(400, '还没有导入正文')
    sample = ('\n\n'.join(c['title'] + '\n' + c['content'] for c in chs[:3]) or '')[:14000]
    try:
        # 已设过类型的书，抽人口时也要带上：服装才不会是模型自己那套
        items = await llm.extract_characters(settings['llm'], sample,
                                             world=(db.get_book() or {}).get('world'))
    except Exception as e:
        raise HTTPException(400, str(e))

    # 保留已有角色的 id 与参考图；别名是手工维护的，重抽时原样带过来
    existing = {c['name']: c for c in db.list_characters()}
    merged = []
    for c in items:
        old = existing.get(c['name'])
        c['id'] = old['id'] if old else db.new_id('c')
        c['aliases'] = (old.get('aliases') or []) if old else []
        c['ord'] = len(merged)
        merged.append(c)
    keep = [c for n, c in existing.items() if n not in {x['name'] for x in items}]
    for i, c in enumerate(keep):
        c['ord'] = len(merged) + i
        merged.append({k: c[k] for k in ('id', 'name', 'aliases', 'role', 'appearance', 'wardrobe',
                                         'props', 'description', 'promptEn', 'promptZh')})

    bid = db.current_book_id()
    with db.conn() as conn:
        old_refs = {r['id']: r['ref_path'] for r in conn.execute(
            'SELECT id, ref_path FROM characters WHERE book_id=?', (bid,))}
        conn.execute('DELETE FROM characters WHERE book_id=?', (bid,))
    for c in merged:
        db.put_character(c)
        if old_refs.get(c['id']):
            db.set_character_ref(c['id'], old_refs[c['id']])
    return db.list_characters()


@router.post('/api/extract/scenes')
async def extract_scenes(req: Request):
    body = await req.json()
    cid = body.get('chapterId')
    ch = db.get_chapter(cid)
    if not ch:
        raise HTTPException(404, 'chapter not found')
    names = [c['name'] for c in db.list_characters()]
    st, note = start_extract_log(cid)
    cfg = load_settings()['llm']
    world = (db.get_book() or {}).get('world') or {}
    try:
        # 作品类型由「作品库 → 分析正文」单独判断，这里只负责带上；没有就提示一句，不偷偷调模型
        if not any((world.get(k) or '').strip() for k in llm.WORLD_FIELDS):
            note('作品还没设类型：出图不会带古装/现代基调，可在「作品库 → 类型」点「分析正文」')
        raw = await llm.extract_scenes(cfg, ch, names, progress=note, world=world)
    except Exception as e:
        note('中断：%s' % e)
        st['running'] = False
        raise HTTPException(400, str(e))

    db.delete_scenes(cid)
    rows = []
    for r in raw:
        rows.append({
            'id': db.new_id('s'),
            'chapterId': cid,
            'order': r['order'],
            'title': r['title'],
            'place': r['place'],
            'time': r['time'],
            'characters': r['characters'],
            'action': r['action'],
            'mood': r['mood'],
            'shot': r['shot'],
            'keyObjects': r['keyObjects'],
            'quote': r['quote'],
            'promptEn': r['promptEn'],
            'promptZh': r.get('promptZh') or '',
            'promptOverride': '',
            'status': 'pending',
            'latestImageId': None,
            'imageCount': 0,
            'source': r.get('source') or '',
            'srcStart': r.get('srcStart'),
            'srcEnd': r.get('srcEnd'),
        })
    # 整批落库：一条连接写完，不用一个场景开关一次
    db.put_scenes(rows)
    scenes = db.list_scenes(cid)
    note('落库完成：%d 个场景，总耗时 %.1fs' % (len(scenes), time.time() - st['t0']))
    st['running'] = False
    return scenes


@router.post('/api/world/analyze')
async def analyze_world():
    """按全书抽样判断作品类型（古装/现代这类粗标签），直接存到当前作品。

    抽样规则见 worldscan：开头几章各取一大段（类型交代得最清楚），中段抽两处、结尾抽一处确认没换世界。
    """
    chs = db.list_chapters()
    if not chs:
        raise HTTPException(400, '还没有导入正文')
    samples = worldscan.world_samples(chs)
    if not samples:
        raise HTTPException(400, '没有取到可用的正文片段')
    body = '\n\n'.join('【%s】\n%s' % (s['title'], s['text']) for s in samples)
    try:
        world = await llm.infer_world(load_settings()['llm'], body)
    except Exception as e:
        raise HTTPException(400, str(e))
    if not any((world.get(k) or '').strip() for k in llm.WORLD_FIELDS):
        raise HTTPException(400, '模型没有给出可用的类型，换个模型或手动填写')
    bid = db.current_book_id()
    db.update_book(bid, world=world)
    return {'world': world, 'book': db.get_book(bid), 'samples': len(samples), 'chars': len(body)}


@router.post('/api/extract/prompts')
async def extract_prompts(req: Request):
    """不重新抽场景，只按原文把中英出图串补写一遍（force 则全部重写）"""
    body = await req.json()
    cid = body.get('chapterId')
    force = bool(body.get('force'))
    scenes = db.list_scenes(cid) if cid else db.list_scenes()
    if not scenes:
        raise HTTPException(400, '这一章还没有场景')
    key = cid or '__all__'
    st, note = start_extract_log(key)
    try:
        filled = await llm.fill_prompts(load_settings()['llm'], scenes, force=force, progress=note,
                                       world=(db.get_book() or {}).get('world'))
    except Exception as e:
        note('中断：%s' % e)
        st['running'] = False
        raise HTTPException(400, str(e))
    # 只补回改动过的那几条，仍然整批写一次
    patched = []
    for i, patch in filled.items():
        scenes[i].update(patch)
        patched.append(scenes[i])
    db.put_scenes(patched)
    note('落库完成：补回 %d 个场景，总耗时 %.1fs' % (len(filled), time.time() - st['t0']))
    st['running'] = False
    return {'filled': len(filled), 'scenes': db.list_scenes(cid) if cid else db.list_scenes()}


# 独立的提示词台：粘一段正文直接拆镜头 + 写出图串，不导入、不落库
@router.post('/api/prompt/preview')
async def prompt_preview(req: Request):
    body = await req.json()
    text = (body.get('text') or '').strip()
    if not text:
        raise HTTPException(400, '先把小说正文粘进来')
    st, note = start_extract_log('__lab__')
    try:
        items = await llm.quick_prompts(load_settings()['llm'], text,
                                        body.get('limit') or 4, progress=note,
                                        world=(db.get_book() or {}).get('world'))
    except Exception as e:
        note('中断：%s' % e)
        st['running'] = False
        raise HTTPException(400, str(e))
    note('完成：%d 个镜头，总耗时 %.1fs' % (len(items), time.time() - st['t0']))
    st['running'] = False
    return {'items': items}


# ---------------- comfy helpers ----------------

@router.get('/api/comfy/ping')
async def comfy_ping(url: str = None, headers: str = None):
    # headers 是页面里当前填着的自定义请求头（JSON），不传就用已保存的设置
    u = url or load_settings()['image'].get('comfyUrl')
    h = comfy_headers(headers)
    try:
        stats = await comfy.ping(u, h)
    except Exception as e:
        return JSONResponse({'ok': False, 'error': comfy.friendly_net_error(e, u)}, status_code=200)
    groups = await comfy.models(u, h)
    flat = []
    for k, _f, _n, _d in comfy.MODEL_GROUPS:
        for name in groups.get(k) or []:
            if name not in flat:
                flat.append(name)
    note = ''
    if not groups.get('checkpoints'):
        note = ('ComfyUI 的 models/checkpoints 目录是空的。默认 workflow 用的是 '
                'CheckpointLoaderSimple，只能填整合包 checkpoint；下拉里的 '
                'diffusion_models 是分离式 UNET，需要换成 UNETLoader 的模板才能出图。')
    return {'ok': True, 'models': flat, 'groups': groups, 'note': note, 'stats': stats}


@router.get('/api/default-workflow')
def default_workflow():
    return {'workflow': comfy.DEFAULT_WORKFLOW}


@router.get('/api/comfy/convert-version')
def comfy_convert_version():
    """当前转换口径版本：模板记的版本比它小时，前端提示重新拉一份。"""
    return {'version': wf2api.CONVERT_VERSION}


@router.get('/api/comfy/workflows')
async def comfy_workflows(url: str = None, headers: str = None):
    """列出 ComfyUI 里保存的工作流（画布格式的 .json）。"""
    u = url or load_settings()['image'].get('comfyUrl')
    h = comfy_headers(headers)
    try:
        items = await comfy.workflows(u, h)
    except Exception as e:
        return JSONResponse({'ok': False, 'error': comfy.friendly_net_error(e, u)}, status_code=200)
    return {'ok': True, 'items': items}


def _prompt_slot_warnings(text):
    """模板里没有提示词占位符时给出的提醒，拉工作流时就该让人看到。

    API 格式的工作流不经转换，正向前提框里是什么就提交什么；
    一旦那里没有 {{prompt}}，出图时写的提示词根本不会进 ComfyUI。
    """
    if '{{prompt}}' in (text or '') or '{{positive}}' in (text or ''):
        return []
    return ['这份工作流里没有提示词占位符（{{prompt}}），'
            '出图时写的提示词不会送进 ComfyUI，出图前请把正向前提的文本框改成 {{prompt}}']


@router.post('/api/comfy/workflow')
async def comfy_pull_workflow(req: Request):
    """拉一份工作流并转成 API 格式；画布格式会顺手把关键参数换成占位符。"""
    body = await req.json()
    u = (body.get('url') or '').strip() or load_settings()['image'].get('comfyUrl')
    h = comfy_headers(body.get('headers'))
    path = (body.get('path') or '').strip()
    if not path:
        raise HTTPException(400, '没有指定工作流')
    try:
        graph = await comfy.read_workflow(u, path, h)
    except Exception as e:
        raise HTTPException(400, comfy.friendly_net_error(e, u))

    # 已经是 API 格式就原样用（没经过转换，也就没有自动绑占位符，这里补一句提醒）
    if wf2api.looks_like_api(graph):
        text = json.dumps(graph, ensure_ascii=False, indent=2)
        return {'ok': True, 'workflow': text,
                'nodes': len(graph), 'bound': [], 'warnings': _prompt_slot_warnings(text)}

    try:
        info = await comfy.object_info(u, headers=h)
    except Exception as e:
        raise HTTPException(400, '拉不到节点定义（object_info）：%s' % e)
    try:
        res = wf2api.convert(graph, info, bind=body.get('bind', True))
    except wf2api.ConvertError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        raise HTTPException(400, '转换失败：%s' % e)
    text = json.dumps(res['prompt'], ensure_ascii=False, indent=2)
    return {'ok': True, 'workflow': text,
            'nodes': res['nodes'], 'bound': res['bound'], 'defaults': res['defaults'],
            'convVersion': wf2api.CONVERT_VERSION,
            'warnings': res['warnings'] + _prompt_slot_warnings(text)}
