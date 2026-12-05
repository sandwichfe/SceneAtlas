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
    return FileResponse(p, headers={'Cache-Control': 'no-store'})


@router.get('/api/images/{iid}/thumb')
def image_thumb(iid: str):
    r = db.get_image(iid)
    if not r:
        raise HTTPException(404, 'image not found')
    if r['thumb_path']:
        p = os.path.join(db.THUMB_DIR, os.path.basename(r['thumb_path']))
        if os.path.exists(p):
            return FileResponse(p, headers={'Cache-Control': 'no-store'})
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


# ---------------- 自定义出图（不挂分镜/选段，只按作品留历史） ----------------
# 提示词台出来的图存这里：images.kind='custom'，历史列表按时间倒序取。

CUSTOM_PAGE_SIZE = 20   # 历史一页多少条，前端滚到底再来要下一页


@router.get('/api/custom/images')
def custom_images(offset: int = 0, limit: int = CUSTOM_PAGE_SIZE):
    """出图历史分页：一页 20 条，回当页的图 + 总数，前端滚到底自动取下一页。"""
    offset = max(0, offset)
    limit = max(1, min(limit, 60))
    items, total = db.page_images(kind='custom', offset=offset, limit=limit)
    return {'items': items, 'total': total, 'offset': offset, 'limit': limit}


def _custom_opts(raw):
    """自定义出图的覆盖项：宽高 + 工作流 + 那份工作流自带的模型 / 采样参数。

    坏数据直接拒掉，别让 worker 去兜底。宽高统一对齐 64 并钳在 256-2048
    （SD / SDXL / Flux 都对 64 更友好）；工作流必须是能解析的 JSON，
    出图时整份替换设置里的模板，模板里的 {{ckpt}} / {{steps}} 等占位符也按这次的参数填。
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
        out[key] = max(256, min(2048, int(round(n / 64.0)) * 64))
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
    return db.add_job(None, prompt, _seed_of(body), ref_ids, kind='custom', opts=opts)
