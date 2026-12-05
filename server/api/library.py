"""作品库：作品（多本小说）、章节、全书搜索、导入解析、分镜场景、原文对照、导出。

切章在后端做，前端只负责传文本 / 文件。
"""
import hashlib
import time

from fastapi import APIRouter, HTTPException, UploadFile, File, Request

from .. import db, importer
from .. import align as textalign

router = APIRouter()


# ---------------- books（作品库：多本小说互不覆盖） ----------------

@router.get('/api/books')
def books_list():
    """closed=True 表示界面停在空白页（没有打开任何作品），current 这时给 null。"""
    closed = db.is_book_closed()
    return {'current': None if closed else db.current_book_id(),
            'closed': closed, 'books': db.list_books()}


@router.get('/api/books/lookup')
def book_lookup(sourceHash: str = None):
    """按小说文件内容哈希找作品：同一个文件不重复建书。"""
    return {'book': db.find_book_by_hash(sourceHash)}


@router.post('/api/books')
async def book_create(req: Request):
    body = await req.json()
    book = db.create_book((body.get('title') or '').strip(), body.get('source') or '',
                          body.get('sourceHash') or '', body.get('sourceSize') or 0)
    return {'book': book, 'current': book['id'], 'books': db.list_books()}


@router.put('/api/books/{bid}')
async def book_put(bid: str, req: Request):
    body = await req.json()
    db.update_book(bid, **{k: body[k] for k in ('title', 'source', 'note', 'world') if k in body})
    return {'book': db.get_book(bid), 'current': db.current_book_id(), 'books': db.list_books()}


@router.post('/api/books/close')
def book_close():
    """关闭当前作品：只把界面状态切成空白页，库里的章节 / 场景 / 图片一概不动。"""
    db.set_book_closed(True)
    return {'closed': True, 'current': None, 'books': db.list_books()}


@router.post('/api/books/{bid}/open')
def book_open(bid: str):
    """切换当前作品。"""
    if not db.get_book(bid):
        raise HTTPException(404, '作品不存在')
    db.set_current_book(bid)
    return {'book': db.get_book(bid), 'current': bid, 'closed': False, 'books': db.list_books()}


@router.delete('/api/books/{bid}')
def book_delete(bid: str):
    if not db.delete_book(bid):
        raise HTTPException(404, '作品不存在')
    return {'current': db.current_book_id(), 'books': db.list_books()}


# ---------------- chapters ----------------

@router.get('/api/chapters')
def chapters(withContent: bool = True):
    """章节列表。withContent=0 只给元信息，正文由前端点开哪章再单独取，整本一次灌进浏览器会卡。"""
    return db.list_chapters(with_content=withContent)


@router.post('/api/chapters/bulk')
async def chapters_bulk(req: Request):
    items = await req.json()
    return db.replace_chapters(items)


@router.delete('/api/chapters')
def chapters_clear():
    db.clear_chapters()
    return {'ok': True}


# 注意：这条要注册在 /api/chapters/{cid} 之前，否则会被当成 cid='stats'
@router.get('/api/chapters/stats')
def chapters_stats(filter: str = None):
    """章节侧栏的按章统计：场数 / 已出图分镜数 / 选段配图处数与张数。

    filter=scenes 只返回抽过分镜的章，filter=snips 只返回出过配图的章。
    """
    return db.chapter_stats(filter=filter)


@router.get('/api/chapters/{cid}')
def chapter_get(cid: str):
    """单章详情（含正文）：右侧原文面板按需拉取用。"""
    ch = db.get_chapter(cid)
    if not ch:
        raise HTTPException(404, 'chapter not found')
    return ch


@router.put('/api/chapters/{cid}')
async def chapter_put(cid: str, req: Request):
    body = await req.json()
    allowed = {k: body[k] for k in ('title', 'content', 'words') if k in body}
    return db.update_chapter(cid, **allowed)


@router.post('/api/chapters/{cid}/align')
def align_chapter(cid: str):
    """把本章场景对回原文位置，前端据此做「原文对照」。"""
    ch = db.get_chapter(cid)
    if not ch:
        raise HTTPException(404, 'chapter not found')
    return textalign.align(ch.get('content') or '', db.list_scenes(cid))


@router.get('/api/search')
def search(q: str = '', perChapter: int = 5):
    """全书关键字搜索：返回命中的章节标题与命中段落，侧栏搜索结果列表用。"""
    return db.search_chapters(q, per_chapter=max(1, min(perChapter, 20)))


# ---------------- 导入解析（切章在后端做，前端只负责传文本/文件） ----------------

MAX_IMPORT_BYTES = 40 * 1024 * 1024


def _import_result(chs, raw, name):
    """导入接口的统一返回：章节列表 + 内容哈希（同一个文件/同一段文本不重复建书）。"""
    return {
        'chapters': chs,
        'sourceHash': hashlib.sha256(raw).hexdigest(),
        'sourceName': name,
        'sourceSize': len(raw),
    }


@router.post('/api/import/text')
async def import_text(req: Request):
    """粘贴进来的正文：切章后返回章节列表 + 内容哈希（同文本不重复建书）"""
    body = await req.json()
    text = body.get('text') or ''
    if not text.strip():
        raise HTTPException(400, '正文是空的')
    chs = importer.split_chapters(text)
    if not chs:
        raise HTTPException(400, '没有切出章节')
    return _import_result(chs, text.encode('utf-8'), '')


@router.post('/api/import/file')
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
    return _import_result(chs, data, filename)


# ---------------- scenes ----------------

@router.get('/api/scenes')
def scenes(chapter_id: str = None):
    return db.list_scenes(chapter_id)


@router.post('/api/scenes/bulk')
async def scenes_bulk(req: Request):
    items = await req.json()
    db.put_scenes(items)
    return {'ok': True, 'count': len(items)}


@router.delete('/api/scenes')
def scenes_clear(chapter_id: str = None):
    if chapter_id:
        db.delete_scenes(chapter_id)
    else:
        db.delete_scenes()
        db.purge_images()
    return {'ok': True}


@router.get('/api/scenes/{sid}')
def scene_get(sid: str):
    s = db.get_scene(sid)
    if not s:
        raise HTTPException(404, 'scene not found')
    return s


@router.put('/api/scenes/{sid}')
async def scene_put(sid: str, req: Request):
    body = await req.json()
    body['id'] = sid
    return db.put_scene(body)


@router.get('/api/scenes/{sid}/images')
def scene_images(sid: str):
    return db.list_images(sid)


# ---------------- export ----------------

@router.get('/api/export')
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
