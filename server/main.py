"""场景绘卷 · 本地后端（FastAPI）

职责：
  - SQLite 存章节 / 场景 / 角色 / 图片元数据
  - 图片落盘到 data/images，缩略图落 data/thumbs
  - 云端 LLM 抽角色、抽场景（密钥只在服务端）
  - ComfyUI 代理 + 串行任务队列，前端只轮询 job 状态
"""
import asyncio
import hashlib
import json
import os
import re
import time
import uuid
from collections import Counter

from fastapi import FastAPI, HTTPException, UploadFile, File, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from . import db, comfy, importer, llm, wf2api
from . import align as textalign

APP_ROOT = db.ROOT

DEFAULT_SETTINGS = {
    'llm': {
        'baseUrl': 'https://api.siliconflow.cn/v1',
        'apiKey': '',
        'model': 'Qwen/Qwen2.5-72B-Instruct',
        # 同时发出的模型请求数：抽场景的分段、补写出图串的批次都按这个并发
        'concurrency': 2,
        # 抽取提示词：只存用户改过的那几段，没改的用 llm.DEFAULT_PROMPTS
        'prompts': {},
    },
    'style': ('cinematic film still, photorealistic, 35mm lens, natural light, '
              'shallow depth of field, muted teal and amber color grade, subtle film grain, high detail'),
    'styleZh': ('电影剧照, 写实摄影, 35mm 镜头, 自然光, 浅景深, '
                '青橙低饱和色调, 细腻胶片颗粒, 高细节'),
    'image': {
        'provider': 'comfyui',
        # 云端 ComfyUI（https）。本机部署就改回 http://127.0.0.1:8188
        # 注意：这台机器出口对「TLS1.2 + 该 SNI」会被 RST，客户端已强制走 TLS1.3，见 comfy.ssl_ctx()
        'comfyUrl': 'https://comfy.yun.yiruserene.top',
        # 自定义请求头：{名称: 值}，给挂了认证的反代用（如 Authorization: Basic xxx）
        'comfyHeaders': {},
        'ckpt': '',
        'width': 1024,
        'height': 576,
        'steps': 28,
        'cfg': 7,
        'sampler': 'dpmpp_2m',
        'scheduler': 'karras',
        'negative': ('cartoon, anime, illustration, painting, 3d render, plastic skin, '
                     'deformed hands, extra fingers, bad anatomy, text, watermark, logo, '
                     'lowres, oversaturated, oversmooth'),
        'workflow': comfy.DEFAULT_WORKFLOW,
        'openai': {'baseUrl': '', 'apiKey': '', 'model': '', 'size': '1024x1024'},
    },
}


# ---------------- settings ----------------

def load_settings():
    s = json.loads(json.dumps(DEFAULT_SETTINGS))
    if os.path.exists(db.SETTINGS_PATH):
        try:
            with open(db.SETTINGS_PATH, 'r', encoding='utf-8') as f:
                saved = json.load(f)
            for k, v in saved.items():
                if isinstance(v, dict) and isinstance(s.get(k), dict):
                    s[k].update(v)
                    if k == 'image' and isinstance(v.get('openai'), dict):
                        s['image']['openai'].update(v['openai'])
                else:
                    s[k] = v
        except Exception:
            pass
    return s


def save_settings(s):
    with open(db.SETTINGS_PATH, 'w', encoding='utf-8') as f:
        json.dump(s, f, ensure_ascii=False, indent=2)


def comfy_headers(raw=None, cfg=None):
    """ComfyUI 的自定义请求头，返回 {名称: 值}。

    raw 是前端传来的（页面里可能还没保存的）请求头，dict 或 JSON 字符串都行；
    没传就用设置里的 image.comfyHeaders。空名一律丢掉，否则 httpx 会拒发。
    """
    src = raw
    if isinstance(src, str):
        try:
            src = json.loads(src)
        except Exception:
            src = None
    if not isinstance(src, dict):
        src = (cfg if cfg is not None else load_settings()['image']).get('comfyHeaders') or {}
    return {str(k).strip(): str(v) for k, v in src.items() if str(k).strip()}


def public_settings(s):
    d = json.loads(json.dumps(s))
    d['llm']['hasKey'] = bool(d['llm'].get('apiKey'))
    d['llm']['apiKey'] = ''
    # 提示词下发时补齐内置默认，前端才能看到完整文本再改
    d['llm']['prompts'] = dict(llm.DEFAULT_PROMPTS, **(d['llm'].get('prompts') or {}))
    d['image']['openai']['hasKey'] = bool(d['image']['openai'].get('apiKey'))
    d['image']['openai']['apiKey'] = ''
    return d


# ---------------- app ----------------

app = FastAPI(title='场景绘卷')

CANCELED = set()


@app.on_event('startup')
async def _startup():
    db.init()
    asyncio.create_task(worker_loop())


# ---------------- meta / settings ----------------

@app.get('/api/settings')
def get_settings():
    return public_settings(load_settings())


@app.put('/api/settings')
async def put_settings(req: Request):
    incoming = await req.json()
    cur = load_settings()

    def merge(dst, src, key_path=''):
        for k, v in (src or {}).items():
            if k in ('hasKey',):
                continue
            if k == 'comfyHeaders':   # 请求头整体替换：页面上删掉的那条要真的消失
                dst[k] = {str(a).strip(): str(b) for a, b in (v or {}).items() if str(a).strip()}
            elif isinstance(v, dict) and isinstance(dst.get(k), dict):
                merge(dst[k], v, key_path + '.' + k)
            elif k in ('apiKey',) and (v == '' or v is None):
                continue  # 空值表示不修改
            else:
                dst[k] = v

    merge(cur, incoming)
    # 和内置默认一模一样、或者被清空的提示词都不落盘：以后改代码里的默认值仍能生效
    prompts = cur['llm'].get('prompts') or {}
    for k in [k for k, v in prompts.items()
              if v == llm.DEFAULT_PROMPTS.get(k) or not (v or '').strip()]:
        prompts.pop(k)
    if not prompts:
        cur['llm'].pop('prompts', None)
    save_settings(cur)
    return public_settings(cur)


@app.get('/api/prompts/defaults')
def prompts_defaults():
    """内置默认提示词，给设置页的「恢复默认」用"""
    return {'prompts': llm.DEFAULT_PROMPTS, 'labels': llm.PROMPT_LABELS}


@app.post('/api/llm/test')
async def llm_test(req: Request):
    """用设置表单里当前填的 baseUrl / apiKey 探活，并尽量把模型列表拉回来"""
    body = await req.json()
    saved = load_settings()['llm']
    cfg = {
        'baseUrl': (body.get('baseUrl') or '').strip() or saved.get('baseUrl', ''),
        'model': (body.get('model') or '').strip() or saved.get('model', ''),
        # Key 不会下发到浏览器，表单里通常是空的，这时用本机已保存的那把
        'apiKey': (body.get('apiKey') or '').strip() or saved.get('apiKey', ''),
    }
    try:
        models, note = await llm.probe(cfg)
    except llm.LLMError as e:
        raise HTTPException(400, str(e))
    return {'ok': True, 'models': models, 'note': note}


@app.post('/api/image/test')
async def image_test(req: Request):
    """探活 OpenAI 兼容图像接口，并尽量拉回模型列表给下拉选择"""
    body = await req.json()
    saved = load_settings()['image'].get('openai') or {}
    conf = {
        'baseUrl': (body.get('baseUrl') or '').strip() or saved.get('baseUrl', ''),
        # Key 不下发浏览器，表单里通常是空的，这时用本机已保存的那把
        'apiKey': (body.get('apiKey') or '').strip() or saved.get('apiKey', ''),
    }
    try:
        models, note = await llm.probe_image(conf)
    except llm.LLMError as e:
        raise HTTPException(400, str(e))
    return {'ok': True, 'models': models, 'note': note}


@app.get('/api/meta/{k}')
def get_meta(k: str):
    return {'v': db.get_meta(k, None)}


@app.put('/api/meta/{k}')
async def put_meta(k: str, req: Request):
    body = await req.json()
    db.set_meta(k, body.get('v'))
    return {'ok': True}


# ---------------- books（作品库：多本小说互不覆盖） ----------------

@app.get('/api/books')
def books_list():
    return {'current': db.current_book_id(), 'books': db.list_books()}


@app.get('/api/books/lookup')
def book_lookup(sourceHash: str = None):
    """按小说文件内容哈希找作品：同一个文件不重复建书。"""
    return {'book': db.find_book_by_hash(sourceHash)}


@app.post('/api/books')
async def book_create(req: Request):
    body = await req.json()
    book = db.create_book((body.get('title') or '').strip(), body.get('source') or '',
                          body.get('sourceHash') or '', body.get('sourceSize') or 0)
    return {'book': book, 'current': book['id'], 'books': db.list_books()}


@app.put('/api/books/{bid}')
async def book_put(bid: str, req: Request):
    body = await req.json()
    db.update_book(bid, **{k: body[k] for k in ('title', 'source', 'note') if k in body})
    return {'book': db.get_book(bid), 'current': db.current_book_id(), 'books': db.list_books()}


@app.post('/api/books/{bid}/open')
def book_open(bid: str):
    """切换当前作品。"""
    if not db.get_book(bid):
        raise HTTPException(404, '作品不存在')
    db.set_current_book(bid)
    return {'book': db.get_book(bid), 'current': bid, 'books': db.list_books()}


@app.delete('/api/books/{bid}')
def book_delete(bid: str):
    if not db.delete_book(bid):
        raise HTTPException(404, '作品不存在')
    return {'current': db.current_book_id(), 'books': db.list_books()}


# ---------------- chapters ----------------

@app.get('/api/chapters')
def chapters(withContent: bool = True):
    """章节列表。withContent=0 只给元信息，正文由前端点开哪章再单独取，整本一次灌进浏览器会卡。"""
    return db.list_chapters(with_content=withContent)


@app.post('/api/chapters/bulk')
async def chapters_bulk(req: Request):
    items = await req.json()
    return db.replace_chapters(items)


@app.delete('/api/chapters')
def chapters_clear():
    db.clear_chapters()
    return {'ok': True}


@app.get('/api/chapters/{cid}')
def chapter_get(cid: str):
    """单章详情（含正文）：右侧原文面板按需拉取用。"""
    ch = db.get_chapter(cid)
    if not ch:
        raise HTTPException(404, 'chapter not found')
    return ch


@app.put('/api/chapters/{cid}')
async def chapter_put(cid: str, req: Request):
    body = await req.json()
    allowed = {k: body[k] for k in ('title', 'content', 'words') if k in body}
    return db.update_chapter(cid, **allowed)


@app.get('/api/search')
def search(q: str = '', perChapter: int = 5):
    """全书关键字搜索：返回命中的章节标题与命中段落，侧栏搜索结果列表用。"""
    return db.search_chapters(q, per_chapter=max(1, min(perChapter, 20)))


# ---------------- 导入解析（切章在后端做，前端只负责传文本/文件） ----------------

MAX_IMPORT_BYTES = 40 * 1024 * 1024


@app.post('/api/import/text')
async def import_text(req: Request):
    """粘贴进来的正文：切章后返回章节列表 + 内容哈希（同文本不重复建书）"""
    body = await req.json()
    text = body.get('text') or ''
    if not text.strip():
        raise HTTPException(400, '正文是空的')
    chs = importer.split_chapters(text)
    if not chs:
        raise HTTPException(400, '没有切出章节')
    raw = text.encode('utf-8')
    return {
        'chapters': chs,
        'sourceHash': hashlib.sha256(raw).hexdigest(),
        'sourceName': '',
        'sourceSize': len(raw),
    }


@app.post('/api/import/file')
async def import_file(file: UploadFile = File(...)):
    """上传 txt / md / epub：解析切章后返回章节列表 + 文件哈希（不落库）"""
    data = await file.read()
    if len(data) > MAX_IMPORT_BYTES:
        raise HTTPException(413, '文件太大（上限 40MB）')

    filename = file.filename or ''
    low = filename.lower()
    try:
        if low.endswith('.epub'):
            chs = importer.epub_chapters(data)
        else:
            chs = importer.split_chapters(importer.decode_text(data))
    except ValueError as e:
        raise HTTPException(400, str(e))
    if not chs:
        raise HTTPException(400, '没有解析出章节')
    return {
        'chapters': chs,
        'sourceHash': hashlib.sha256(data).hexdigest(),
        'sourceName': filename,
        'sourceSize': len(data),
    }


# ---------------- scenes ----------------

@app.get('/api/scenes')
def scenes(chapter_id: str = None):
    return db.list_scenes(chapter_id)


@app.post('/api/scenes/bulk')
async def scenes_bulk(req: Request):
    items = await req.json()
    db.put_scenes(items)
    return {'ok': True, 'count': len(items)}


@app.delete('/api/scenes')
def scenes_clear(chapter_id: str = None):
    if chapter_id:
        db.delete_scenes(chapter_id)
    else:
        db.delete_scenes()
        db.purge_images()
    return {'ok': True}


@app.get('/api/scenes/{sid}')
def scene_get(sid: str):
    s = db.get_scene(sid)
    if not s:
        raise HTTPException(404, 'scene not found')
    return s


@app.put('/api/scenes/{sid}')
async def scene_put(sid: str, req: Request):
    body = await req.json()
    body['id'] = sid
    return db.put_scene(body)


@app.get('/api/scenes/{sid}/images')
def scene_images(sid: str):
    return db.list_images(sid)


# ---------------- characters ----------------

@app.get('/api/characters')
def characters():
    return db.list_characters()


@app.post('/api/characters/bulk')
async def characters_bulk(req: Request):
    items = await req.json()
    return db.replace_characters(items)


@app.put('/api/characters/{cid}')
async def character_put(cid: str, req: Request):
    body = await req.json()
    body['id'] = cid
    return db.put_character(body)


@app.delete('/api/characters/{cid}')
def character_del(cid: str):
    db.delete_character(cid)
    return {'ok': True}


# ---------------- 角色出场索引 / 外观补写 ----------------
# 「补齐外观」的选段来源：纯本地检索全书正文，不调模型。
# 一个角色常被多个称呼指代，name + aliases 一并参与匹配，命中的段落原文回给前端挑。

OCC_HIT_LIMIT = 12   # 列表页每个角色最多回多少处片段，够看就行
OCC_PAGE_SIZE = 20   # 出场片段弹窗一页给几段
OCC_WIN = 110        # 段落过长时，围绕命中点前后各取多少字
_SENT_END = '。！？!?…”」』\n'


def _char_names(ch):
    """名字 + 别名：去重、去空、丢掉单字（单字检索误命中太多）。"""
    out = []
    for n in [ch.get('name')] + list(ch.get('aliases') or []):
        n = (n or '').strip()
        if len(n) >= 2 and n not in out:
            out.append(n)
    return out


def _piece_at(text, start, end):
    """把命中区间扩成一段可读原文，返回 (start, end, snippet)。
    优先整段；段落太长就围绕命中点取窗口，再往两侧对齐到句末。"""
    ps = text.rfind('\n', 0, start) + 1
    pe = text.find('\n', end)
    if pe < 0:
        pe = len(text)
    if pe - ps > OCC_WIN * 2:
        ps = max(ps, start - OCC_WIN)
        pe = min(pe, end + OCC_WIN)
        while ps > 0 and text[ps - 1] not in _SENT_END:
            ps -= 1
        while pe < len(text) and text[pe] not in _SENT_END:
            pe += 1
        pe = min(len(text), pe + 1)
    return ps, pe, text[ps:pe].strip()


def _collect_occurrences(chs, name_list):
    """在一本书的全部章节里检索一组称呼，返回 (次数, 涉及章节, 片段)。
    次数按全量算，片段只留前 OCC_HIT_LIMIT 处。"""
    count = 0
    chapters = []
    hits = []
    for ch in chs:
        text = ch.get('content') or ''
        if not text:
            continue
        n_here = 0
        for n in name_list:
            cnt = text.count(n)
            if not cnt:
                continue
            n_here += cnt
            pos = text.find(n)
            while pos >= 0 and len(hits) < OCC_HIT_LIMIT:
                ps, pe, snip = _piece_at(text, pos, pos + len(n))
                if snip and not any(h['chapterId'] == ch['id'] and h['start'] == ps for h in hits):
                    hits.append({'chapterId': ch['id'], 'idx': ch['idx'], 'title': ch['title'],
                                 'start': ps, 'end': pe, 'snippet': snip, 'name': n})
                pos = text.find(n, pos + len(n))
        if n_here:
            count += n_here
            chapters.append({'id': ch['id'], 'idx': ch['idx'],
                             'title': ch['title'], 'count': n_here})
    return count, chapters, hits


def _occurrence_page(chs, name_list, offset=0, limit=OCC_PAGE_SIZE):
    """分页取片段：整本扫一遍，次数和片段总数按全量算，只留 [offset, offset+limit) 这一页。
    和 _collect_occurrences 的区别是不提前收手，否则翻到后面就没内容了。"""
    count = 0
    chapters = []
    hits = []
    seen = set()       # (章节, 段落起点)：同一段原文只算一处
    total = 0
    for ch in chs:
        text = ch.get('content') or ''
        if not text:
            continue
        n_here = 0
        for n in name_list:
            cnt = text.count(n)
            if not cnt:
                continue
            n_here += cnt
            pos = text.find(n)
            while pos >= 0:
                ps, pe, snip = _piece_at(text, pos, pos + len(n))
                key = (ch['id'], ps)
                if snip and key not in seen:
                    seen.add(key)
                    if offset <= total < offset + limit:
                        hits.append({'chapterId': ch['id'], 'idx': ch['idx'], 'title': ch['title'],
                                     'start': ps, 'end': pe, 'snippet': snip, 'name': n})
                    total += 1
                pos = text.find(n, pos + len(n))
        if n_here:
            count += n_here
            chapters.append({'id': ch['id'], 'idx': ch['idx'],
                             'title': ch['title'], 'count': n_here})
    return count, chapters, hits, total


@app.get('/api/characters/occurrences')
def character_occurrences():
    """一次扫完全书，返回每个角色的出场次数、涉及章节和若干原文片段。"""
    chs = db.list_chapters()
    stats = {}
    for c in db.list_characters():
        count, chapters, hits = _collect_occurrences(chs, _char_names(c))
        stats[c['id']] = {'id': c['id'], 'name': c['name'], 'aliases': c.get('aliases') or [],
                          'count': count, 'chapters': chapters, 'hits': hits}
    # 出场多的排前面，前端直接按这个顺序显示
    return {'items': sorted(stats.values(), key=lambda x: -x['count']), 'chapters': len(chs)}


@app.get('/api/characters/occurrences/preview')
def character_occurrences_preview(name: str = '', offset: int = 0, limit: int = OCC_PAGE_SIZE):
    """建卡前的出场预览：只按名字在全书里检索，不落库、不建卡。
    前端点候选名时先看这个，确认之后才真正建卡。片段按页给。"""
    name = (name or '').strip()
    if len(name) < 2:
        raise HTTPException(400, '名字太短，先在正文里确认一下')
    offset = max(0, offset)
    limit = max(1, min(limit, 50))
    count, chapters, hits, total = _occurrence_page(db.list_chapters(), [name], offset, limit)
    return {'id': '', 'name': name, 'aliases': [], 'count': count, 'chapters': chapters,
            'hits': hits, 'total': total, 'offset': offset, 'limit': limit}


@app.get('/api/characters/{cid}/occurrences')
def character_occurrence_page(cid: str, offset: int = 0, limit: int = OCC_PAGE_SIZE):
    """单个角色的全部出场片段，按页取：弹窗里可以一页页翻完，不再只给前 12 处。"""
    c = db.get_character_row(cid)
    if not c:
        raise HTTPException(404, 'character not found')
    ch = db.char_out(c)
    offset = max(0, offset)
    limit = max(1, min(limit, 50))
    count, chapters, hits, total = _occurrence_page(db.list_chapters(), _char_names(ch), offset, limit)
    return {'id': cid, 'name': ch['name'], 'aliases': ch['aliases'], 'count': count,
            'chapters': chapters, 'hits': hits, 'total': total, 'offset': offset, 'limit': limit}


@app.post('/api/characters/{cid}/describe')
async def character_describe(cid: str, req: Request):
    """按选中的原文片段归纳外观。只返回结果不落库：
    写哪些字段由前端决定，默认只补空字段，不覆盖已经定稿的外观串。"""
    row = db.get_character_row(cid)
    if not row:
        raise HTTPException(404, 'character not found')
    body = await req.json()
    texts = [t.strip() for t in (body.get('texts') or []) if (t or '').strip()]
    if not texts:
        raise HTTPException(400, '先选一段原文')
    try:
        return await llm.describe_character(load_settings()['llm'], row['name'], texts)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(400, str(e))


SCAN_PER_CHAPTER = 50        # 每多少章取一个采样点
SCAN_MIN_SEGMENTS = 12       # 章节少的书也至少抽这么多
SCAN_MAX_SEGMENTS = 80       # 上限：再多，命中率的提升也抵不过请求量
SCAN_SAMPLE_CHARS = 3000     # 每段只取开头多少字
SCAN_BATCH_SEGMENTS = 3      # 一次请求最多喂几段：段数少，单次思考就短，失败损失也小
SCAN_MIN_CHAPTER_CHARS = 500  # 再短的基本是封面/目录/说明，不当正文抽样
# 标题里带这些词的章节也不是正文：感言、请假条、完本后记之类
_SKIP_TITLE_WORDS = ('感言', '说明', '请假', '目录', '公告', '作品相关', '完本', '后记')


def _is_body_chapter(ch):
    if any(w in (ch.get('title') or '') for w in _SKIP_TITLE_WORDS):
        return False
    return len(ch.get('content') or '') >= SCAN_MIN_CHAPTER_CHARS


def _scan_plan(n_chapters):
    """采样点数跟着章节数走：每 50 章一个点，夹在 12~80 之间。
    固定段数在长书上必然漏人；无上限又会把上下文撑爆，所以定上限再分批发。"""
    k = (n_chapters + SCAN_PER_CHAPTER - 1) // SCAN_PER_CHAPTER
    return max(SCAN_MIN_SEGMENTS, min(SCAN_MAX_SEGMENTS, k))


def _scan_samples(chs, k=None):
    """均匀抽章节：先剔掉封面/感言/请假这类非正文，再在正文里等距取样。
    等距取到最后一章，避免样本全挤在书的前半段。"""
    body = [ch for ch in chs if _is_body_chapter(ch)]
    if not body:
        body = chs
    n = len(body)
    k = max(1, min(k or _scan_plan(n), n))
    if k == 1:
        picks = [0]
    else:
        # 从第一章到最后一章均匀落点，round 去重后可能略少于 k，没关系
        picks = sorted({round(i * (n - 1) / (k - 1)) for i in range(k)})
    return [{'title': body[i]['title'],
             'text': (body[i].get('content') or '')[:SCAN_SAMPLE_CHARS]} for i in picks]


# 启发式召回：小说里「名字 + 说话动词」是最密集的指代方式，用它从全书捞候选，零 token。
# 噪声交给两道闸门：全书出现次数下限，以及让模型确认一次。
_SAY_VERB = r'(?:说道|问道|笑道|喊道|答道|叹道|叫道|骂道|沉声道|低声道|轻声道|淡淡道|点头道|摇头道)'
_NAME_SAY = re.compile(r'([\u4e00-\u9fa5]{2,4})' + _SAY_VERB)
_LEAD_CHARS = '对和跟向朝与给冲被让把将同于'   # "对陈平安说道" 会把介词一起抓进来
_NAME_STOP = {
    '众人', '大家', '所有人', '旁白', '有人', '对方', '两人', '三人', '那人', '这人',
    '男人', '女人', '少年', '少女', '老人', '孩子', '老者', '汉子', '妇人', '青年',
    '他们', '她们', '我们', '你们', '自己', '此时', '然后', '忽然', '顿时', '终于',
    # 副词 / 动作短语：它们经常紧挨着"说道"，会被一起抓进来
    '轻声', '低声', '沉声', '大声', '小声', '冷笑', '苦笑', '微笑', '嗤笑', '哈哈',
    '缓缓', '淡淡', '轻轻', '冷冷', '随口', '好奇', '突然', '连忙', '急忙', '不禁',
    '点头', '摇头', '开口', '转头', '继续', '咧嘴', '自顾', '只是', '左右',
    '顿了顿', '想了想', '摇了摇', '忍不住', '自顾自', '试探性', '直截了当',
    '压低嗓音', '小心翼翼', '以心声', '忍不住', '小心', '道士', '和尚', '少年郎',
    '硬着头皮', '一本正经', '老老实实', '扯开嗓子', '开门见山', '壮起胆子',
    '皮笑肉不', '老实实回', '白发童子', '以心声笑',
}
# 尾巴上黏着的副词/动作："平安突然说道" → 抓成"平安突然"，去掉尾巴才是名字
_TAIL_WORDS = ('突然', '摇头', '点头', '好奇', '继续', '转头', '开口', '反问', '追问',
               '笑道', '说道', '问道', '轻声', '低声', '沉声', '大声', '小声',
               '冷笑', '苦笑', '微笑', '缓缓', '淡淡', '轻轻', '随口', '出声',
               '心声', '翼翼', '起来', '之后', '一句', '两句', '试探性', '自顾自')
SCAN_GUESS_MIN = 5     # 启发式候选在全书写法出现至少这么多次才留下
SCAN_GUESS_CAP = 400   # 最多拿多少个候选去让模型确认，控制提示词长度
# 普通词的判别器：「还是说道」偶尔出现，但"还是"全书到处都是。
# 全文出现次数 ÷ 说话次数，人名的比值一般在 10~30，副词/名词轻松破百。
SCAN_GUESS_RATIO = 40
SCAN_CONFIRM_BATCH = 60   # 确认环节每批多少个候选词，太多会让模型思考失控


def _clean_guess(n):
    """去掉尾巴上黏的副词，把"平安突然"还原成"平安"。"""
    for w in _TAIL_WORDS:
        if n.endswith(w) and len(n) - len(w) >= 2:
            return n[:-len(w)]
    return n


def _prune_guess(items):
    """候选互相包含时丢掉"黏了副词"的那些：
    '陈平安微' 296 次、'陈平安' 4906 次 → 前者是后者多截一个字，扔掉。"""
    keep = []
    for name, c in items:
        if any(other != name and other in name and cc >= c * 2 for other, cc in items):
            continue
        keep.append((name, c))
    return keep


def _guess_names(chs):
    """按「名字 + 说话动词」抓候选，返回 [(名字, 次数)]，按次数降序。"""
    cnt = Counter()
    for ch in chs:
        text = ch.get('content') or ''
        if not text:
            continue
        for m in _NAME_SAY.finditer(text):
            n = m.group(1)
            if n and n[0] in _LEAD_CHARS:
                n = n[1:]
            n = _clean_guess(n)   # "平安突然" → "平安"
            if 2 <= len(n) <= 4 and '的' not in n and n not in _NAME_STOP:
                cnt[n] += 1
    # 先多留点候选再裁剪，免得真名在裁剪前就被截断丢掉
    raw = [(n, c) for n, c in cnt.most_common() if c >= SCAN_GUESS_MIN]
    raw = _prune_guess(raw[:SCAN_GUESS_CAP * 2])

    # 再用「全文次数 ÷ 说话次数」把普通词筛掉：人名一直以同一个称呼登场，
    # 副词和名词（还是、已经、说道）则撒得到处都是，比值会畸高。
    names = [n for n, _ in raw]
    total = Counter()
    for ch in chs:
        text = ch.get('content') or ''
        if not text:
            continue
        for n in names:
            total[n] += text.count(n)
    return [(n, c) for n, c in raw if total[n] <= c * SCAN_GUESS_RATIO][:SCAN_GUESS_CAP]


def _count_names_in_book(names, chs):
    """全书字面计数：名字发现靠抽样，出现次数靠这一步，覆盖全书。
    名单里互为子串时（"陈平安" 和 "平安"），长名字先统计再占位替换，
    否则"平安"会把"陈平安"里的两个字也数一遍。"""
    stats = {n: {'name': n, 'count': 0, 'chapters': []} for n in names}
    ordered = sorted(names, key=len, reverse=True)
    # 统计完"含有别人的长名字"之后把它挖掉，短名字就不会重复数到它的字数。
    # 只挑这类名字做替换，大多数情况下零额外开销。
    mask_after = {m for m in names if any(m != n and n in m for n in names)}
    for ch in chs:
        text = ch.get('content') or ''
        if not text:
            continue
        for n in ordered:
            c = text.count(n)
            if c:
                stats[n]['count'] += c
                stats[n]['chapters'].append({'idx': ch['idx'], 'title': ch['title'], 'count': c})
            if n in mask_after:
                text = text.replace(n, '\x00')
    return sorted((v for v in stats.values() if v['count']), key=lambda x: -x['count'])


@app.post('/api/characters/scan')
async def characters_scan(req: Request):
    """抽样若干章节让模型只输出人名，再到全书正文里做字面计数。
    段数按章节数自动定（每 50 章一个采样点，12~80 段），分批发避免上下文超限。
    名字发现是抽样的，出现次数是全书精确的（本地检索）。"""
    body = await req.json()
    chs = db.list_chapters()
    if not chs:
        raise HTTPException(400, '还没有导入正文')
    samples = _scan_samples(chs, body.get('chapters') or None)
    if not samples:
        raise HTTPException(400, '没有取到正文样本')

    cfg = load_settings()['llm']
    st, note = start_extract_log('__scan__')
    note('全书 %d 章 → 抽 %d 段，每段取开头 %d 字' % (len(chs), len(samples), SCAN_SAMPLE_CHARS))

    # 分批喂模型：一次塞太多段会撑爆上下文，也看不出进度。
    # 单批失败（模型复读把输出额度耗尽）只跳过这一批，前面攒到的名字照样用。
    names, seen = [], set()
    batches = (len(samples) + SCAN_BATCH_SEGMENTS - 1) // SCAN_BATCH_SEGMENTS
    step = -(-len(samples) // batches)   # 段数均摊到各批，避免最后一批只剩孤零零一段

    async def scan_part(part):
        try:
            return await llm.scan_names(cfg, part)
        except Exception as e:
            note('  这批失败：%s' % e)
        if len(part) == 1:
            note('  跳过 %s' % (part[0].get('title') or ''))
            return []
        # 整批跑飞时改成逐段重试：输入越短，思考越短，通常能救回来
        note('  改成逐段重试')
        out = []
        for one in part:
            title = one.get('title') or ''
            try:
                got = await llm.scan_names(cfg, [one])
                out += got
                note('  %s · %d 个名字' % (title, len(got)))
            except Exception as e:
                note('  跳过 %s：%s' % (title, e))
        return out

    for i in range(batches):
        part = samples[i * step:(i + 1) * step]
        note('第 %d/%d 批 · %s' % (i + 1, batches, '、'.join(s['title'] for s in part)))
        for n in await scan_part(part):
            if n not in seen:
                seen.add(n)
                names.append(n)
        note('累计 %d 个候选名字' % len(names))
    if not names:
        note('抽样没拿到名字，继续走台词召回')

    # 启发式召回：把抽样没碰到、但有台词的角色补进来
    note('启发式召回：扫全书「名字 + 说话动词」…')
    guessed = _guess_names(chs)
    fresh = [n for n, _ in guessed if n not in seen]
    note('抓到 %d 个高频候选，其中 %d 个是新的' % (len(guessed), len(fresh)))
    if fresh:
        # 候选可能几百个，一次全塞进去模型容易在思考阶段就耗尽额度，按小批切
        parts = [fresh[i:i + SCAN_CONFIRM_BATCH]
                 for i in range(0, len(fresh), SCAN_CONFIRM_BATCH)]
        note('让模型确认这 %d 个候选（分 %d 批）…' % (len(fresh), len(parts)))
        for i, part in enumerate(parts):
            try:
                got = await llm.confirm_names(cfg, part)
            except Exception as e:
                # 这一批确认不出来就先不塞，免得噪声污染排名
                note('  第 %d/%d 批确认失败，跳过：%s' % (i + 1, len(parts), e))
                continue
            for n in got:
                if n not in seen:
                    seen.add(n)
                    names.append(n)
            note('  第 %d/%d 批完成，累计 %d 个候选名字' % (i + 1, len(parts), len(names)))

    if not names:
        st['running'] = False
        raise HTTPException(400, '没扫到任何人物：AI 接口可能不可用，看「调用过程」里的报错')

    note('开始全书计数：%d 个名字 × %d 章' % (len(names), len(chs)))
    items = _count_names_in_book(names, chs)
    note('完成：%d 个名字在正文里出现过' % len(items))
    # 落库：扫描要花钱，结果按作品留一份，重扫直接覆盖
    saved = db.save_char_scan(items, [s['title'] for s in samples], len(samples), len(guessed))
    st['running'] = False
    return saved


@app.get('/api/characters/scan')
def characters_scan_saved():
    """当前作品上一次的扫描结果：刷新/切书回来直接显示，重扫会覆盖它。"""
    return db.get_char_scan()


@app.post('/api/characters/{cid}/ref')
async def character_ref(cid: str, file: UploadFile = File(...)):
    data = await file.read()
    name = cid + '.png'
    with open(os.path.join(db.REF_DIR, name), 'wb') as f:
        f.write(data)
    db.set_character_ref(cid, name)
    return {'ok': True}


@app.get('/api/refs/{cid}')
def get_ref(cid: str):
    row = db.get_character_row(cid)
    if not row or not row['ref_path']:
        raise HTTPException(404, 'no ref')
    p = os.path.join(db.REF_DIR, row['ref_path'])
    if not os.path.exists(p):
        raise HTTPException(404, 'no ref')
    return FileResponse(p, headers={'Cache-Control': 'no-store'})


@app.delete('/api/characters/{cid}/ref')
def character_ref_clear(cid: str):
    db.clear_character_ref(cid)
    return {'ok': True}


# ---------------- images ----------------

@app.get('/api/images')
def images(scene_id: str = None):
    return db.list_images(scene_id)


@app.get('/api/images/{iid}')
def image_get(iid: str):
    r = db.get_image(iid)
    if not r:
        raise HTTPException(404, 'image not found')
    return db.image_out(r)


@app.get('/api/images/{iid}/file')
def image_file(iid: str):
    r = db.get_image(iid)
    if not r or not r['path']:
        raise HTTPException(404, 'image not found')
    p = os.path.join(db.IMG_DIR, os.path.basename(r['path']))
    if not os.path.exists(p):
        raise HTTPException(404, 'file missing')
    return FileResponse(p, headers={'Cache-Control': 'no-store'})


@app.get('/api/images/{iid}/thumb')
def image_thumb(iid: str):
    r = db.get_image(iid)
    if not r:
        raise HTTPException(404, 'image not found')
    if r['thumb_path']:
        p = os.path.join(db.THUMB_DIR, os.path.basename(r['thumb_path']))
        if os.path.exists(p):
            return FileResponse(p, headers={'Cache-Control': 'no-store'})
    return image_file(iid)


@app.delete('/api/images/{iid}')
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


@app.post('/api/images/{iid}/as-ref/{cid}')
def image_as_ref(iid: str, cid: str):
    r = db.get_image(iid)
    if not r:
        raise HTTPException(404, 'image not found')
    src = os.path.join(db.IMG_DIR, os.path.basename(r['path']))
    if not os.path.exists(src):
        raise HTTPException(404, 'file missing')
    with open(src, 'rb') as f:
        data = f.read()
    name = cid + '.png'
    with open(os.path.join(db.REF_DIR, name), 'wb') as f:
        f.write(data)
    db.set_character_ref(cid, name)
    return {'ok': True}


# ---------------- extract ----------------

# 抽取过程中的实时进度：chapterId -> {running, lines, t0}
# 前端在等 /api/extract/scenes 返回的同时轮询 /api/extract/log/{cid} 显示调用过程。
EXTRACT_LOG = {}


def start_extract_log(cid, tag='AI'):
    """通用的调用日志：前端轮询 /api/extract/log/{key} 贴到「调用过程」面板，同时打到控制台。
    抽取用章节 id 作 key，出图用 job id 作 key，互不影响。"""
    st = {'running': True, 'lines': [], 't0': time.time()}
    EXTRACT_LOG[cid] = st
    # 出图按 job 建日志，数量会一直涨：超过 40 份就把已结束的老日志清掉
    if len(EXTRACT_LOG) > 40:
        for k in [k for k, v in EXTRACT_LOG.items() if not v['running']][:20]:
            EXTRACT_LOG.pop(k, None)

    def note(msg):
        st['lines'].append('%s · %s' % (time.strftime('%H:%M:%S'), msg))
        if len(st['lines']) > 600:
            del st['lines'][:300]
        print('[%s] %s' % (tag, msg), flush=True)  # 同时打到 run.py 那个控制台窗口

    return st, note


@app.get('/api/extract/log/{cid}')
def extract_log(cid: str):
    st = EXTRACT_LOG.get(cid)
    if not st:
        return {'running': False, 'lines': []}
    return {'running': st['running'], 'lines': st['lines'], 'elapsed': round(time.time() - st['t0'], 1)}


@app.post('/api/extract/characters')
async def extract_characters():
    settings = load_settings()
    chs = db.list_chapters()
    if not chs:
        raise HTTPException(400, '还没有导入正文')
    sample = ('\n\n'.join(c['title'] + '\n' + c['content'] for c in chs[:3]) or '')[:14000]
    try:
        items = await llm.extract_characters(settings['llm'], sample)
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


@app.post('/api/extract/scenes')
async def extract_scenes(req: Request):
    body = await req.json()
    cid = body.get('chapterId')
    ch = db.get_chapter(cid)
    if not ch:
        raise HTTPException(404, 'chapter not found')
    names = [c['name'] for c in db.list_characters()]
    st, note = start_extract_log(cid)
    try:
        raw = await llm.extract_scenes(load_settings()['llm'], ch, names, progress=note)
    except Exception as e:
        note('中断：%s' % e)
        st['running'] = False
        raise HTTPException(400, str(e))

    db.delete_scenes(cid)
    scenes = []
    for r in raw:
        s = {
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
        }
        scenes.append(db.put_scene(s))
    note('落库完成：%d 个场景，总耗时 %.1fs' % (len(scenes), time.time() - st['t0']))
    st['running'] = False
    return scenes


@app.post('/api/extract/prompts')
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
        filled = await llm.fill_prompts(load_settings()['llm'], scenes, force=force, progress=note)
    except Exception as e:
        note('中断：%s' % e)
        st['running'] = False
        raise HTTPException(400, str(e))
    for i, patch in filled.items():
        scenes[i].update(patch)
        db.put_scene(scenes[i])
    note('落库完成：补回 %d 个场景，总耗时 %.1fs' % (len(filled), time.time() - st['t0']))
    st['running'] = False
    return {'filled': len(filled), 'scenes': db.list_scenes(cid) if cid else db.list_scenes()}


# 独立的提示词台：粘一段正文直接拆镜头 + 写出图串，不导入、不落库
@app.post('/api/prompt/preview')
async def prompt_preview(req: Request):
    body = await req.json()
    text = (body.get('text') or '').strip()
    if not text:
        raise HTTPException(400, '先把小说正文粘进来')
    st, note = start_extract_log('__lab__')
    try:
        items = await llm.quick_prompts(load_settings()['llm'], text,
                                        body.get('limit') or 4, progress=note)
    except Exception as e:
        note('中断：%s' % e)
        st['running'] = False
        raise HTTPException(400, str(e))
    note('完成：%d 个镜头，总耗时 %.1fs' % (len(items), time.time() - st['t0']))
    st['running'] = False
    return {'items': items}


# ---------------- generate / jobs ----------------

@app.post('/api/generate')
async def generate(req: Request):
    body = await req.json()
    sid = body.get('sceneId')
    scene = db.get_scene(sid)
    if not scene:
        raise HTTPException(404, 'scene not found')
    prompt = (body.get('prompt') or '').strip()
    if not prompt:
        raise HTTPException(400, '提示词是空的')
    seed = body.get('seed')
    if seed in (None, ''):
        seed = int(time.time() * 1000) % (10 ** 15)
    ref_ids = body.get('refCharacterIds') or []
    job = db.add_job(sid, prompt, seed, ref_ids)
    return job


# ---------------- snips（原文里选中一段直接出图） ----------------
# 和分镜分开存：选段在 snips 表，图挂 images.snip_id，不写 scenes、不进出图串补写。

@app.get('/api/snips')
def snips_list(chapterId: str = None):
    return db.list_snips(chapterId)


@app.post('/api/snips')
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
    seed = body.get('seed')
    if seed in (None, ''):
        seed = int(time.time() * 1000) % (10 ** 15)
    job = db.add_job(None, prompt, seed, [], snip_id=snip['id'], kind='snip')
    return {'snip': snip, 'job': job}


@app.post('/api/snips/{sid}/generate')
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
    seed = body.get('seed')
    if seed in (None, ''):
        seed = int(time.time() * 1000) % (10 ** 15)
    job = db.add_job(None, prompt, seed, [], snip_id=sid, kind='snip')
    return {'snip': snip, 'job': job}


@app.get('/api/snips/{sid}/images')
def snips_images(sid: str):
    return db.list_images(snip_id=sid)


@app.post('/api/snips/{sid}/pick/{iid}')
def snips_pick(sid: str, iid: str):
    rec = db.set_snip_image(sid, iid)
    if not rec:
        raise HTTPException(404, 'snip not found')
    return rec


@app.delete('/api/snips/{sid}')
def snips_delete(sid: str):
    db.delete_snip(sid)
    return {'ok': True}


# ---------------- 自定义出图（不挂分镜/选段，只按作品留历史） ----------------
# 提示词台出来的图存这里：images.kind='custom'，历史列表按时间倒序取。

@app.get('/api/custom/images')
def custom_images():
    return db.list_images(kind='custom')


@app.post('/api/custom/generate')
async def custom_generate(req: Request):
    """自定义提示词出图：入库时打上 kind=custom，和分镜图、选段图彻底分开。"""
    body = await req.json()
    prompt = (body.get('prompt') or '').strip()
    if not prompt:
        raise HTTPException(400, '提示词是空的')
    seed = body.get('seed')
    if seed in (None, ''):
        seed = int(time.time() * 1000) % (10 ** 15)
    ref_ids = body.get('refCharacterIds') or []
    return db.add_job(None, prompt, seed, ref_ids, kind='custom')


@app.get('/api/jobs/{jid}')
def job_get(jid: str):
    j = db.get_job(jid)
    if not j:
        raise HTTPException(404, 'job not found')
    return j


@app.post('/api/jobs/{jid}/cancel')
async def job_cancel(jid: str):
    j = db.get_job(jid)
    if not j:
        raise HTTPException(404, 'job not found')
    CANCELED.add(jid)
    db.update_job(jid, status='canceled', stage='已取消')
    if j['status'] == 'running':
        img = load_settings()['image']
        await comfy.interrupt(img.get('comfyUrl'), comfy_headers(None, img))
    return {'ok': True}


class Canceled(Exception):
    pass


def friendly_net_error(err, url, label='ComfyUI'):
    """把 httpx 的底层连接错误翻译成人话；label 是后端的名字（ComfyUI / OpenAI 图像接口）"""
    msg = str(err)
    low = msg.lower()
    # 控制台留一行原始异常（带完整异常链），排查时不用猜是哪层报的
    print('[net] %s %s · %s' % (label, url, comfy.err_chain(err)), flush=True)
    if '401' in msg or '403' in msg or 'unauthorized' in low or 'forbidden' in low:
        return ('%s 拒绝了请求（%s）：服务前面可能挂了认证，去设置 → ComfyUI 出图 → '
                '自定义请求头里加 Authorization。原始错误：%s' % (label, url, msg))
    if 'getaddrinfo' in low or 'name or service not known' in low or 'nodename' in low:
        return ('解析不了 %s 的域名（%s）：地址拼错，或本机 DNS 查不到这个域名。原始错误：%s'
                % (label, url, msg))
    if 'ssl' in low or 'tls' in low or 'handshake' in low or 'certificate' in low:
        return ('和 %s 的 TLS 握手被中断（%s）：这条链路会把「TLS1.2 + 该域名」的连接直接 RST，'
                '只有 TLS1.3 能过。客户端已强制 TLS1.3；若仍失败，检查 https_proxy 是否接管了连接，'
                '或对方 https 只开了 TLS1.2（设 COMFY_ALLOW_TLS12=1 可退回自动协商）。原始错误：%s'
                % (label, url, msg))
    if 'connect' in low or 'connection' in low or 'timeout' in low:
        return '连不上 %s（%s）：确认它已启动、地址端口对得上。原始错误：%s' % (label, url, msg)
    return msg


def _save_thumb(src, dst, size=512):
    try:
        from PIL import Image
        im = Image.open(src)
        im.thumbnail((size, size))
        if im.mode not in ('RGB', 'L'):
            im = im.convert('RGB')
        im.save(dst, 'JPEG', quality=82)
    except Exception:
        pass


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


async def run_job(job):
    jid = job['id']
    img_cfg = load_settings()['image']
    c_hdr = comfy_headers(None, img_cfg)              # ComfyUI 的自定义请求头，下面每个请求都带上
    backend = img_cfg.get('provider') or 'comfyui'   # 出错时用来决定错误信息里报哪个后端
    st, note = start_extract_log(jid, '出图')        # 调用日志：前端按 job id 轮询
    try:
        db.update_job(jid, status='running', stage='准备中')
        if jid in CANCELED:
            raise Canceled()

        backend = pick_image_backend(img_cfg)
        if backend == 'openai':
            note('后端：OpenAI 兼容图像接口 · 模型 %s'
                 % ((img_cfg.get('openai') or {}).get('model') or '(未填)'))
        else:
            note('后端：本地 ComfyUI · checkpoint %s' % (img_cfg.get('ckpt') or '(模板不需要)'))
        note('任务 %s · %d 字提示词' % (jid, len(job['prompt'] or '')))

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

        if backend == 'openai':
            data, seed_used = await _gen_openai(img_cfg, job, note)
            meta = {'backend': 'openai'}
        else:
            seed_used = job['seed']
            tpl = img_cfg.get('workflow') or comfy.DEFAULT_WORKFLOW
            if '{{ckpt}}' in tpl and not img_cfg.get('ckpt'):
                raise comfy.ComfyError('还没选模型：设置 → Checkpoint / UNET 里选一个再出图')
            wf = comfy.build_workflow(tpl, {
                'prompt': job['prompt'],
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
            db.update_job(jid, stage='提交任务')
            note('POST %s/prompt · %dx%d · %s 步 · cfg %s · seed %s'
                 % (img_cfg['comfyUrl'], img_cfg.get('width', 1024), img_cfg.get('height', 576),
                    img_cfg.get('steps', 28), img_cfg.get('cfg', 7), seed_used))
            t_q = time.time()
            pid = await comfy.queue_prompt(img_cfg['comfyUrl'], wf, c_hdr)
            note('ComfyUI 接收任务，prompt_id=%s（%.2fs），排队等待出图…' % (pid, time.time() - t_q))

            def on_stage(text):
                if jid in CANCELED:
                    raise Canceled()
                db.update_job(jid, stage=text)

            t_w = time.time()
            imgs = await comfy.wait_for(img_cfg['comfyUrl'], pid, on_stage, headers=c_hdr)
            note('ComfyUI 出图完成（%.1fs）：%s' % (time.time() - t_w, imgs[0].get('filename')))
            data = await comfy.fetch_image(img_cfg['comfyUrl'], imgs[0], c_hdr)
            note('取回图片 %d KB' % round(len(data) / 1024))
            meta = {'backend': 'comfyui', 'promptId': pid, 'filename': imgs[0].get('filename')}

        if jid in CANCELED:
            raise Canceled()

        iid = db.new_id('img')
        fname = iid + '.png'
        path = os.path.join(db.IMG_DIR, fname)
        with open(path, 'wb') as f:
            f.write(data)
        thumb = iid + '.jpg'
        _save_thumb(path, os.path.join(db.THUMB_DIR, thumb))

        if job.get('kind') == 'snip' and job.get('snipId'):
            # 原文选段配图：只挂 images.snip_id，不碰 scenes，两套图互不影响
            snip = db.get_snip(job['snipId'])
            db.add_image({
                'id': iid, 'scene_id': None, 'snip_id': job['snipId'],
                'chapter_id': (snip or {}).get('chapterId'), 'kind': 'snip',
                'path': fname, 'thumb_path': thumb, 'prompt': job['prompt'],
                'seed': seed_used, 'meta': meta,
            })
            db.recount_snip_images(job['snipId'])
        elif job.get('kind') == 'custom':
            # 自定义出图：不挂场景也不挂选段，只按作品留一份历史，和两套配图完全分开
            db.add_image({
                'id': iid, 'scene_id': None, 'snip_id': None, 'chapter_id': None,
                'kind': 'custom',
                'path': fname, 'thumb_path': thumb, 'prompt': job['prompt'],
                'seed': seed_used, 'meta': meta,
            })
        else:
            db.add_image({
                'id': iid, 'scene_id': job['sceneId'], 'kind': 'scene',
                'chapter_id': (db.get_scene(job['sceneId']) or {}).get('chapterId'),
                'path': fname, 'thumb_path': thumb, 'prompt': job['prompt'],
                'seed': seed_used, 'meta': meta,
            })

            scene = db.get_scene(job['sceneId'])
            if scene:
                scene['latestImageId'] = iid
                scene['imageCount'] = (scene.get('imageCount') or 0) + 1
                db.put_scene(scene)

        # 先写日志再改状态：前端一看到 done 就停止轮询，日志得赶在那之前落地
        note('已保存 %s（%d KB，seed %s）' % (fname, round(len(data) / 1024), seed_used))
        db.update_job(jid, status='done', stage='完成', image_id=iid)
    except Canceled:
        db.update_job(jid, status='canceled', stage='已取消')
        note('已取消')
    except Exception as e:
        # 实际走的是哪套后端，错误里就报哪套，别把 OpenAI 的连不上说成 ComfyUI
        if backend == 'openai':
            err = friendly_net_error(e, (img_cfg.get('openai') or {}).get('baseUrl'), 'OpenAI 图像接口')
        else:
            err = friendly_net_error(e, img_cfg.get('comfyUrl'))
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


# ---------------- comfy helpers ----------------

@app.get('/api/comfy/ping')
async def comfy_ping(url: str = None, headers: str = None):
    # headers 是页面里当前填着的自定义请求头（JSON），不传就用已保存的设置
    u = url or load_settings()['image'].get('comfyUrl')
    h = comfy_headers(headers)
    try:
        stats = await comfy.ping(u, h)
    except Exception as e:
        return JSONResponse({'ok': False, 'error': friendly_net_error(e, u)}, status_code=200)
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


@app.post('/api/chapters/{cid}/align')
def align_chapter(cid: str):
    """把本章场景对回原文位置，前端据此做「原文对照」。"""
    ch = db.get_chapter(cid)
    if not ch:
        raise HTTPException(404, 'chapter not found')
    return textalign.align(ch.get('content') or '', db.list_scenes(cid))


@app.get('/api/default-workflow')
def default_workflow():
    return {'workflow': comfy.DEFAULT_WORKFLOW}


@app.get('/api/comfy/workflows')
async def comfy_workflows(url: str = None, headers: str = None):
    """列出 ComfyUI 里保存的工作流（画布格式的 .json）。"""
    u = url or load_settings()['image'].get('comfyUrl')
    h = comfy_headers(headers)
    try:
        items = await comfy.workflows(u, h)
    except Exception as e:
        return JSONResponse({'ok': False, 'error': friendly_net_error(e, u)}, status_code=200)
    return {'ok': True, 'items': items}


@app.post('/api/comfy/workflow')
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
        raise HTTPException(400, friendly_net_error(e, u))

    # 已经是 API 格式就原样用
    if wf2api.looks_like_api(graph):
        return {'ok': True, 'workflow': json.dumps(graph, ensure_ascii=False, indent=2),
                'nodes': len(graph), 'bound': [], 'warnings': []}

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
    return {'ok': True, 'workflow': json.dumps(res['prompt'], ensure_ascii=False, indent=2),
            'nodes': res['nodes'], 'bound': res['bound'], 'defaults': res['defaults'],
            'warnings': res['warnings']}


# ---------------- export ----------------

@app.get('/api/export')
def export_all():
    book = db.get_book() or {}
    return {
        'version': 2,
        'exportedAt': time.strftime('%Y-%m-%dT%H:%M:%S'),
        'book': {'id': book.get('id'), 'title': book.get('title') or ''},
        'meta': {'title': book.get('title') or db.get_meta('meta', {}).get('title', '')},
        'chapters': db.list_chapters(),
        'scenes': db.list_scenes(),
        'characters': db.list_characters(),
    }


# ---------------- 静态站点 ----------------

if os.path.isdir(os.path.join(APP_ROOT, 'assets')):
    app.mount('/', StaticFiles(directory=APP_ROOT, html=True), name='static')
