"""SQLite 数据层。所有函数都是同步的，由 FastAPI 线程池调用。"""
import json
import os
import sqlite3
import time
import uuid

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(BASE_DIR)
DATA_DIR = os.path.join(ROOT, 'data')
IMG_DIR = os.path.join(DATA_DIR, 'images')
THUMB_DIR = os.path.join(DATA_DIR, 'thumbs')
REF_DIR = os.path.join(DATA_DIR, 'refs')
DB_PATH = os.path.join(DATA_DIR, 'app.db')
SETTINGS_PATH = os.path.join(DATA_DIR, 'settings.json')

for d in (DATA_DIR, IMG_DIR, THUMB_DIR, REF_DIR):
    os.makedirs(d, exist_ok=True)

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT
);
CREATE TABLE IF NOT EXISTS books (
  id TEXT PRIMARY KEY,
  title TEXT,
  source TEXT,
  source_hash TEXT,
  source_size INTEGER,
  note TEXT,
  created_at INTEGER,
  updated_at INTEGER,
  ord INTEGER
);
CREATE TABLE IF NOT EXISTS chapters (
  id TEXT PRIMARY KEY,
  book_id TEXT,
  idx INTEGER,
  title TEXT,
  content TEXT,
  words INTEGER
);
CREATE TABLE IF NOT EXISTS scenes (
  id TEXT PRIMARY KEY,
  book_id TEXT,
  chapter_id TEXT,
  ord INTEGER,
  title TEXT,
  place TEXT,
  time TEXT,
  chars TEXT,
  action TEXT,
  mood TEXT,
  shot TEXT,
  objects TEXT,
  quote TEXT,
  prompt_en TEXT,
  prompt_override TEXT,
  status TEXT,
  latest_image_id TEXT,
  image_count INTEGER,
  source TEXT,
  src_start INTEGER,
  src_end INTEGER,
  prompt_zh TEXT
);
CREATE INDEX IF NOT EXISTS idx_scenes_chapter ON scenes(chapter_id);
CREATE TABLE IF NOT EXISTS characters (
  id TEXT PRIMARY KEY,
  book_id TEXT,
  name TEXT,
  role TEXT,
  appearance TEXT,
  wardrobe TEXT,
  props TEXT,
  description TEXT,
  prompt_en TEXT,
  prompt_zh TEXT,
  ref_path TEXT,
  ord INTEGER
);
CREATE TABLE IF NOT EXISTS images (
  id TEXT PRIMARY KEY,
  book_id TEXT,
  scene_id TEXT,
  chapter_id TEXT,
  path TEXT,
  thumb_path TEXT,
  prompt TEXT,
  seed INTEGER,
  created_at INTEGER,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS idx_images_scene ON images(scene_id);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  scene_id TEXT,
  status TEXT,
  stage TEXT,
  error TEXT,
  image_id TEXT,
  prompt TEXT,
  seed INTEGER,
  ref_ids TEXT,
  created_at INTEGER,
  updated_at INTEGER
);
"""


def conn():
    c = sqlite3.connect(DB_PATH, timeout=15)
    c.row_factory = sqlite3.Row
    c.execute('PRAGMA journal_mode=WAL')
    return c


def init():
    with conn() as c:
        c.executescript(SCHEMA)
        # 老库补列：场景对应的原文片段与字符区间
        have = {r[1] for r in c.execute('PRAGMA table_info(scenes)')}
        for col, kind in (('source', 'TEXT'), ('src_start', 'INTEGER'), ('src_end', 'INTEGER'),
                          ('prompt_zh', 'TEXT')):
            if col not in have:
                c.execute('ALTER TABLE scenes ADD COLUMN %s %s' % (col, kind))
        # 角色卡也补一列中文出图串
        have = {r[1] for r in c.execute('PRAGMA table_info(characters)')}
        if 'prompt_zh' not in have:
            c.execute('ALTER TABLE characters ADD COLUMN prompt_zh TEXT')
        # 多作品：老库补 book_id 列，再把没有归属的旧数据挂到第一本书上
        for table in ('chapters', 'scenes', 'characters', 'images'):
            have = {r[1] for r in c.execute('PRAGMA table_info(%s)' % table)}
            if 'book_id' not in have:
                c.execute('ALTER TABLE %s ADD COLUMN book_id TEXT' % table)
            c.execute('CREATE INDEX IF NOT EXISTS idx_%s_book ON %s(book_id)' % (table, table))
        # 作品按小说文件内容去重：补 source_hash / source_size
        have = {r[1] for r in c.execute('PRAGMA table_info(books)')}
        for col, kind in (('source_hash', 'TEXT'), ('source_size', 'INTEGER')):
            if col not in have:
                c.execute('ALTER TABLE books ADD COLUMN %s %s' % (col, kind))
        c.execute('CREATE INDEX IF NOT EXISTS idx_books_hash ON books(source_hash)')
        _ensure_book(c)


def _ensure_book(c):
    """保证至少有一本书，且 currentBook 指向一本真实存在的书。"""
    row = c.execute("SELECT v FROM meta WHERE k='currentBook'").fetchone()
    cur = _loads(row['v'], None) if row else None
    ids = [r['id'] for r in c.execute('SELECT id FROM books ORDER BY ord, created_at')]
    if not ids:
        trow = c.execute("SELECT v FROM meta WHERE k='meta'").fetchone()
        old = _loads(trow['v'], {}) if trow else {}
        bid = new_id('b')
        now = int(time.time() * 1000)
        c.execute('INSERT INTO books (id, title, source, note, created_at, updated_at, ord) '
                  'VALUES (?,?,?,?,?,?,?)',
                  (bid, (old or {}).get('title') or '未命名作品', '', '', now, now, 0))
        ids = [bid]
    if cur not in ids:
        cur = ids[0]
    # 历史数据（或异常写入）没有 book_id 的，归到当前书
    for table in ('chapters', 'scenes', 'characters', 'images'):
        c.execute("UPDATE %s SET book_id=? WHERE book_id IS NULL OR book_id=''" % table, (cur,))
    c.execute("INSERT INTO meta (k, v) VALUES ('currentBook', ?) "
              "ON CONFLICT(k) DO UPDATE SET v=excluded.v", (json.dumps(cur),))


def new_id(prefix):
    return '%s_%s' % (prefix, uuid.uuid4().hex[:10])


def _loads(v, dflt):
    if not v:
        return dflt
    try:
        return json.loads(v)
    except Exception:
        return dflt


# ---------------- books（作品 / 小说书库） ----------------

def _now():
    return int(time.time() * 1000)


def book_out(r):
    keys = r.keys()
    return {
        'id': r['id'],
        'title': r['title'] or '未命名作品',
        'source': r['source'] or '',
        'sourceSize': (r['source_size'] or 0) if 'source_size' in keys else 0,
        'note': r['note'] or '',
        'createdAt': r['created_at'] or 0,
        'updatedAt': r['updated_at'] or 0,
    }


def current_book_id():
    with conn() as c:
        r = c.execute("SELECT v FROM meta WHERE k='currentBook'").fetchone()
        bid = _loads(r['v'], None) if r else None
        if bid and c.execute('SELECT 1 FROM books WHERE id=?', (bid,)).fetchone():
            return bid
        row = c.execute('SELECT id FROM books ORDER BY ord, created_at LIMIT 1').fetchone()
    return row['id'] if row else None


def set_current_book(bid):
    set_meta('currentBook', bid)


def get_book(bid=None):
    bid = bid or current_book_id()
    with conn() as c:
        r = c.execute('SELECT * FROM books WHERE id=?', (bid,)).fetchone()
    return book_out(r) if r else None


def _book_stats(bid):
    with conn() as c:
        ch = c.execute('SELECT COUNT(*) n, COALESCE(SUM(words),0) w FROM chapters WHERE book_id=?',
                       (bid,)).fetchone()
        sc = c.execute('SELECT COUNT(*) n FROM scenes WHERE book_id=?', (bid,)).fetchone()
        im = c.execute('SELECT COUNT(*) n FROM images WHERE book_id=?', (bid,)).fetchone()
        cover = c.execute('SELECT id FROM images WHERE book_id=? ORDER BY created_at DESC LIMIT 1',
                          (bid,)).fetchone()
    return {
        'chapters': ch['n'], 'words': ch['w'], 'scenes': sc['n'], 'images': im['n'],
        'coverId': cover['id'] if cover else None,
    }


def list_books():
    with conn() as c:
        rows = c.execute('SELECT * FROM books ORDER BY updated_at DESC, ord').fetchall()
    out = []
    for r in rows:
        d = book_out(r)
        d.update(_book_stats(r['id']))
        out.append(d)
    return out


def find_book_by_hash(h):
    """同一个小说文件（内容哈希一致）视为同一本作品。"""
    if not h:
        return None
    with conn() as c:
        r = c.execute('SELECT * FROM books WHERE source_hash=? ORDER BY updated_at DESC LIMIT 1',
                      (h,)).fetchone()
    if not r:
        return None
    d = book_out(r)
    d.update(_book_stats(r['id']))
    return d


def create_book(title, source='', source_hash='', source_size=0):
    bid = new_id('b')
    now = _now()
    title = (title or '').strip() or '未命名作品'
    with conn() as c:
        r = c.execute('SELECT COALESCE(MAX(ord), -1) m FROM books').fetchone()
        c.execute('INSERT INTO books (id, title, source, source_hash, source_size, note, '
                  'created_at, updated_at, ord) VALUES (?,?,?,?,?,?,?,?,?)',
                  (bid, title, source or '', source_hash or '', int(source_size or 0), '',
                   now, now, r['m'] + 1))
    set_current_book(bid)
    return get_book(bid)


BOOK_COLS = {
    'title': 'title', 'source': 'source', 'note': 'note',
    'sourceHash': 'source_hash', 'sourceSize': 'source_size',
}


def update_book(bid, **fields):
    vals = {}
    for k, col in BOOK_COLS.items():
        if k in fields:
            v = fields[k]
            vals[col] = int(v or 0) if col == 'source_size' else v
    if 'title' in vals:
        vals['title'] = (vals['title'] or '').strip() or '未命名作品'
    vals['updated_at'] = _now()
    with conn() as c:
        c.execute('UPDATE books SET %s WHERE id=?' % ','.join('%s=?' % k for k in vals),
                  list(vals.values()) + [bid])
    return get_book(bid)


def touch_book(bid=None):
    with conn() as c:
        c.execute('UPDATE books SET updated_at=? WHERE id=?', (_now(), bid or current_book_id()))


def purge_images(bid=None):
    """删掉某本书的图片记录和磁盘文件。"""
    with conn() as c:
        rows = c.execute('SELECT id FROM images WHERE book_id=?', (bid or current_book_id(),)).fetchall()
    for r in rows:
        delete_image(r['id'])


def delete_characters(bid=None):
    with conn() as c:
        cids = [r['id'] for r in c.execute('SELECT id FROM characters WHERE book_id=?',
                                           (bid or current_book_id(),))]
    for cid in cids:
        delete_character(cid)


def delete_book(bid):
    bid = bid or current_book_id()
    if not get_book(bid):
        return False
    purge_images(bid)
    delete_characters(bid)
    with conn() as c:
        sids = [r['id'] for r in c.execute('SELECT id FROM scenes WHERE book_id=?', (bid,))]
        c.execute('DELETE FROM scenes WHERE book_id=?', (bid,))
        c.execute('DELETE FROM chapters WHERE book_id=?', (bid,))
        c.execute('DELETE FROM images WHERE book_id=?', (bid,))
        if sids:
            c.execute('DELETE FROM jobs WHERE scene_id IN (%s)' % ','.join('?' * len(sids)), sids)
        c.execute('DELETE FROM books WHERE id=?', (bid,))
    if not list_books():
        create_book('未命名作品')
    set_current_book(current_book_id())
    return True


# ---------------- chapters ----------------

def chapter_out(r):
    return {
        'id': r['id'], 'idx': r['idx'], 'title': r['title'],
        'content': r['content'], 'words': r['words'],
    }


def list_chapters(with_content=True):
    bid = current_book_id()
    with conn() as c:
        rows = c.execute('SELECT * FROM chapters WHERE book_id=? ORDER BY idx', (bid,)).fetchall()
    out = []
    for r in rows:
        d = chapter_out(r)
        if not with_content:
            d.pop('content', None)
        out.append(d)
    return out


def replace_chapters(items):
    """导入：只替换当前这本书的章节，连带清掉它的场景与图片（角色库保留）。"""
    bid = current_book_id()
    purge_images(bid)
    with conn() as c:
        sids = [r['id'] for r in c.execute('SELECT id FROM scenes WHERE book_id=?', (bid,))]
        c.execute('DELETE FROM scenes WHERE book_id=?', (bid,))
        c.execute('DELETE FROM chapters WHERE book_id=?', (bid,))
        if sids:
            c.execute('DELETE FROM jobs WHERE scene_id IN (%s)' % ','.join('?' * len(sids)), sids)
        for i, ch in enumerate(items):
            c.execute(
                'INSERT INTO chapters (id, book_id, idx, title, content, words) VALUES (?,?,?,?,?,?)',
                (ch['id'], bid, i, ch['title'], ch.get('content', ''), ch.get('words', 0)),
            )
    touch_book(bid)
    # 只回元信息：导入后前端还要重拉一次列表，避免把整本正文再传一遍
    return list_chapters(with_content=False)


def clear_chapters():
    bid = current_book_id()
    purge_images(bid)
    with conn() as c:
        c.execute('DELETE FROM scenes WHERE book_id=?', (bid,))
        c.execute('DELETE FROM chapters WHERE book_id=?', (bid,))


def get_chapter(cid):
    with conn() as c:
        r = c.execute('SELECT * FROM chapters WHERE id=?', (cid,)).fetchone()
    return chapter_out(r) if r else None


def update_chapter(cid, **fields):
    if not fields:
        return get_chapter(cid)
    keys = list(fields.keys())
    with conn() as c:
        c.execute('UPDATE chapters SET %s WHERE id=?' % ','.join('%s=?' % k for k in keys),
                  [fields[k] for k in keys] + [cid])
    return get_chapter(cid)


# ---------------- scenes ----------------

def scene_out(r):
    return {
        'id': r['id'],
        'chapterId': r['chapter_id'],
        'order': r['ord'],
        'title': r['title'] or '',
        'place': r['place'] or '',
        'time': r['time'] or '',
        'characters': _loads(r['chars'], []),
        'action': r['action'] or '',
        'mood': r['mood'] or '',
        'shot': r['shot'] or '',
        'keyObjects': _loads(r['objects'], []),
        'quote': r['quote'] or '',
        'promptEn': r['prompt_en'] or '',
        'promptOverride': r['prompt_override'] or '',
        'status': r['status'] or 'pending',
        'latestImageId': r['latest_image_id'],
        'imageCount': r['image_count'] or 0,
        'source': r['source'] or '',
        'srcStart': r['src_start'],
        'srcEnd': r['src_end'],
        'promptZh': r['prompt_zh'] or '',
    }


SCENE_COLS = {
    'chapterId': 'chapter_id', 'order': 'ord', 'title': 'title', 'place': 'place',
    'time': 'time', 'action': 'action', 'mood': 'mood', 'shot': 'shot',
    'quote': 'quote', 'promptEn': 'prompt_en', 'promptZh': 'prompt_zh',
    'promptOverride': 'prompt_override',
    'status': 'status', 'latestImageId': 'latest_image_id', 'imageCount': 'image_count',
    'source': 'source', 'srcStart': 'src_start', 'srcEnd': 'src_end',
}
SCENE_JSON = {'characters': 'chars', 'keyObjects': 'objects'}


def _text(v):
    """SQLite 只认标量，数组/对象先压成文本，避免 ProgrammingError。"""
    if isinstance(v, (list, tuple)):
        return ' · '.join(t for t in (_text(x) for x in v) if t)
    if isinstance(v, dict):
        parts = [t for t in (_text(x) for x in v.values()) if t]
        return ' · '.join(parts)
    if isinstance(v, (str, int, float)) or v is None:
        return v
    return str(v)


def _json_list(v):
    if isinstance(v, str):
        v = [v] if v.strip() else []
    elif isinstance(v, dict):
        v = list(v.values())
    elif not isinstance(v, list):
        v = [] if v is None else [v]
    return json.dumps([_text(x) for x in v if _text(x)], ensure_ascii=False)


def _scene_values(s):
    vals = {}
    for k, col in SCENE_COLS.items():
        if k in s:
            vals[col] = _text(s[k])
    for k, col in SCENE_JSON.items():
        if k in s:
            vals[col] = _json_list(s[k])
    return vals


def list_scenes(chapter_id=None):
    bid = current_book_id()
    with conn() as c:
        if chapter_id:
            rows = c.execute('SELECT * FROM scenes WHERE chapter_id=? ORDER BY ord', (chapter_id,)).fetchall()
        else:
            rows = c.execute('SELECT * FROM scenes WHERE book_id=? ORDER BY chapter_id, ord', (bid,)).fetchall()
    return [scene_out(r) for r in rows]


def get_scene(sid):
    with conn() as c:
        r = c.execute('SELECT * FROM scenes WHERE id=?', (sid,)).fetchone()
    return scene_out(r) if r else None


def put_scene(s):
    vals = _scene_values(s)
    with conn() as c:
        exists = c.execute('SELECT 1 FROM scenes WHERE id=?', (s['id'],)).fetchone()
        if exists:
            if vals:
                cols = list(vals.keys())
                c.execute('UPDATE scenes SET %s WHERE id=?' % ','.join('%s=?' % k for k in cols),
                          [vals[k] for k in cols] + [s['id']])
        else:
            base = {
                'chapter_id': s.get('chapterId'),
                'ord': s.get('order', 0),
                'status': s.get('status') or 'pending',
                'chars': json.dumps(s.get('characters') or [], ensure_ascii=False),
                'objects': json.dumps(s.get('keyObjects') or [], ensure_ascii=False),
                'image_count': s.get('imageCount', 0),
            }
            base.update(vals)
            # 场景归属：优先用章节所属的书，避免跨书串数据
            row = c.execute('SELECT book_id FROM chapters WHERE id=?', (s.get('chapterId'),)).fetchone()
            base['book_id'] = s.get('bookId') or (row['book_id'] if row else None) or current_book_id()
            cols = ['id'] + list(base.keys())
            c.execute('INSERT INTO scenes (%s) VALUES (%s)' % (
                ','.join(cols), ','.join('?' * len(cols))),
                [s['id']] + [base[k] for k in base])
        own = c.execute('SELECT book_id FROM scenes WHERE id=?', (s['id'],)).fetchone()
    touch_book(own['book_id'] if own else None)
    return get_scene(s['id'])


def put_scenes(items):
    for s in items:
        put_scene(s)
    return len(items)


def delete_scenes(chapter_id=None):
    bid = current_book_id()
    with conn() as c:
        if chapter_id:
            c.execute('DELETE FROM scenes WHERE chapter_id=?', (chapter_id,))
        else:
            c.execute('DELETE FROM scenes WHERE book_id=?', (bid,))


# ---------------- characters ----------------

def char_out(r):
    ref_url = None
    if r['ref_path']:
        full = os.path.join(REF_DIR, r['ref_path'])
        v = int(os.path.getmtime(full)) if os.path.exists(full) else 0
        ref_url = '/api/refs/%s?v=%d' % (r['id'], v)
    return {
        'id': r['id'], 'name': r['name'] or '', 'role': r['role'] or '配角',
        'appearance': r['appearance'] or '', 'wardrobe': r['wardrobe'] or '',
        'props': _loads(r['props'], []), 'description': r['description'] or '',
        'promptEn': r['prompt_en'] or '', 'promptZh': r['prompt_zh'] or '',
        'refUrl': ref_url,
        'hasRef': bool(r['ref_path']),
    }


def list_characters():
    bid = current_book_id()
    with conn() as c:
        rows = c.execute('SELECT * FROM characters WHERE book_id=? ORDER BY ord, name', (bid,)).fetchall()
    return [char_out(r) for r in rows]


def put_character(ch):
    with conn() as c:
        exists = c.execute('SELECT 1 FROM characters WHERE id=?', (ch['id'],)).fetchone()
        vals = {
            'name': ch.get('name', ''),
            'role': ch.get('role', '配角'),
            'appearance': ch.get('appearance', ''),
            'wardrobe': ch.get('wardrobe', ''),
            'props': json.dumps(ch.get('props') or [], ensure_ascii=False),
            'description': ch.get('description', ''),
            'prompt_en': ch.get('promptEn', ''),
            'prompt_zh': ch.get('promptZh', ''),
            'ord': ch.get('ord', 0),
        }
        if exists:
            c.execute('UPDATE characters SET %s WHERE id=?' % ','.join('%s=?' % k for k in vals),
                      list(vals.values()) + [ch['id']])
        else:
            vals['book_id'] = ch.get('bookId') or current_book_id()
            cols = ['id'] + list(vals.keys())
            c.execute('INSERT INTO characters (%s) VALUES (%s)' % (','.join(cols), ','.join('?' * len(cols))),
                      [ch['id']] + list(vals.values()))
    with conn() as c:
        r = c.execute('SELECT * FROM characters WHERE id=?', (ch['id'],)).fetchone()
    touch_book()
    return char_out(r)


def put_characters(items):
    for i, ch in enumerate(items):
        ch = dict(ch)
        ch.setdefault('ord', i)
        put_character(ch)
    return list_characters()


def replace_characters(items):
    """只替换当前这本书的角色，其它作品的角色不动。"""
    with conn() as c:
        c.execute('DELETE FROM characters WHERE book_id=?', (current_book_id(),))
    return put_characters(items)


def delete_character(cid):
    with conn() as c:
        r = c.execute('SELECT ref_path FROM characters WHERE id=?', (cid,)).fetchone()
        if r and r['ref_path']:
            p = os.path.join(REF_DIR, r['ref_path'])
            if os.path.exists(p):
                os.remove(p)
        c.execute('DELETE FROM characters WHERE id=?', (cid,))


def set_character_ref(cid, path):
    with conn() as c:
        c.execute('UPDATE characters SET ref_path=? WHERE id=?', (path, cid))


def clear_character_ref(cid):
    with conn() as c:
        r = c.execute('SELECT ref_path FROM characters WHERE id=?', (cid,)).fetchone()
        if r and r['ref_path']:
            p = os.path.join(REF_DIR, r['ref_path'])
            if os.path.exists(p):
                os.remove(p)
        c.execute('UPDATE characters SET ref_path=NULL WHERE id=?', (cid,))


def recount_scene_images(scene_id):
    with conn() as c:
        rows = c.execute('SELECT id FROM images WHERE scene_id=? ORDER BY created_at DESC',
                         (scene_id,)).fetchall()
        latest = rows[0]['id'] if rows else None
        c.execute('UPDATE scenes SET image_count=?, latest_image_id=? WHERE id=?',
                  (len(rows), latest, scene_id))


def get_character_row(cid):
    with conn() as c:
        return c.execute('SELECT * FROM characters WHERE id=?', (cid,)).fetchone()


# ---------------- images ----------------

def image_out(r, url_prefix='/api/images'):
    return {
        'id': r['id'], 'sceneId': r['scene_id'], 'chapterId': r['chapter_id'],
        'bookId': r['book_id'] if 'book_id' in r.keys() else None,
        'prompt': r['prompt'] or '', 'seed': r['seed'] or 0,
        'createdAt': r['created_at'] or 0,
        'meta': _loads(r['meta'], {}),
        'url': '%s/%s/file' % (url_prefix, r['id']),
        'thumbUrl': '%s/%s/thumb' % (url_prefix, r['id']),
    }


def add_image(rec):
    with conn() as c:
        bid = rec.get('book_id')
        if not bid:
            r = c.execute('SELECT book_id FROM chapters WHERE id=?', (rec.get('chapter_id'),)).fetchone()
            bid = r['book_id'] if r else current_book_id()
        c.execute(
            'INSERT INTO images (id, book_id, scene_id, chapter_id, path, thumb_path, prompt, seed, created_at, meta) '
            'VALUES (?,?,?,?,?,?,?,?,?,?)',
            (rec['id'], bid, rec['scene_id'], rec['chapter_id'], rec['path'], rec.get('thumb_path'),
             rec.get('prompt', ''), rec.get('seed', 0), int(time.time() * 1000),
             json.dumps(rec.get('meta') or {}, ensure_ascii=False)),
        )
        r = c.execute('SELECT * FROM images WHERE id=?', (rec['id'],)).fetchone()
    touch_book(bid)
    return image_out(r)


def get_image(img_id):
    with conn() as c:
        r = c.execute('SELECT * FROM images WHERE id=?', (img_id,)).fetchone()
    return r


def list_images(scene_id=None):
    with conn() as c:
        if scene_id:
            rows = c.execute('SELECT * FROM images WHERE scene_id=? ORDER BY created_at DESC', (scene_id,)).fetchall()
        else:
            rows = c.execute('SELECT * FROM images WHERE book_id=? ORDER BY created_at DESC',
                             (current_book_id(),)).fetchall()
    return [image_out(r) for r in rows]


def delete_image(img_id):
    with conn() as c:
        r = c.execute('SELECT path, thumb_path FROM images WHERE id=?', (img_id,)).fetchone()
        if r:
            for k in ('path', 'thumb_path'):
                if r[k]:
                    p = os.path.join(IMG_DIR if k == 'path' else THUMB_DIR, os.path.basename(r[k]))
                    if os.path.exists(p):
                        os.remove(p)
            c.execute('DELETE FROM images WHERE id=?', (img_id,))
    return r


# ---------------- jobs ----------------

def job_out(r):
    return {
        'id': r['id'], 'sceneId': r['scene_id'], 'status': r['status'],
        'stage': r['stage'] or '', 'error': r['error'] or '',
        'imageId': r['image_id'], 'prompt': r['prompt'] or '', 'seed': r['seed'],
        'createdAt': r['created_at'], 'updatedAt': r['updated_at'],
    }


def add_job(scene_id, prompt, seed, ref_ids):
    jid = new_id('job')
    now = int(time.time() * 1000)
    with conn() as c:
        c.execute(
            'INSERT INTO jobs (id, scene_id, status, stage, prompt, seed, ref_ids, created_at, updated_at) '
            'VALUES (?,?,?,?,?,?,?,?,?)',
            (jid, scene_id, 'queued', '排队中', prompt, seed,
             json.dumps(ref_ids or []), now, now),
        )
        r = c.execute('SELECT * FROM jobs WHERE id=?', (jid,)).fetchone()
    return job_out(r)


def get_job(jid):
    with conn() as c:
        r = c.execute('SELECT * FROM jobs WHERE id=?', (jid,)).fetchone()
    return job_out(r) if r else None


def update_job(jid, **fields):
    if not fields:
        return
    fields['updated_at'] = int(time.time() * 1000)
    keys = list(fields.keys())
    with conn() as c:
        c.execute('UPDATE jobs SET %s WHERE id=?' % ','.join('%s=?' % k for k in keys),
                  [fields[k] for k in keys] + [jid])


def next_queued_job():
    with conn() as c:
        r = c.execute("SELECT * FROM jobs WHERE status='queued' ORDER BY created_at LIMIT 1").fetchone()
    return job_out(r) if r else None


def job_ref_ids(jid):
    with conn() as c:
        r = c.execute('SELECT ref_ids FROM jobs WHERE id=?', (jid,)).fetchone()
    return _loads(r['ref_ids'], []) if r else []


# ---------------- meta ----------------

def set_meta(k, v):
    with conn() as c:
        c.execute('INSERT INTO meta (k, v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v',
                  (k, json.dumps(v, ensure_ascii=False)))


def get_meta(k, dflt=None):
    with conn() as c:
        r = c.execute('SELECT v FROM meta WHERE k=?', (k,)).fetchone()
    return _loads(r['v'], dflt) if r else dflt
