"""SQLite 数据层。所有函数都是同步的，由 FastAPI 线程池调用。"""
import contextlib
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

# 出图台（自定义出图）的历史是全局的，不属于任何一本作品。
# 这批图用一个假 book_id 落库：既不会被「当前作品」过滤掉，
# 也不会在删作品时被连带删掉（delete_book 按真实 book_id 删）。
STUDIO_BOOK = 'studio'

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
  world TEXT,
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
  aliases TEXT,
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
-- 全书人物扫描的结果：一次扫描要调模型（花钱），按作品存一份，重扫覆盖
CREATE TABLE IF NOT EXISTS char_scans (
  book_id TEXT PRIMARY KEY,
  items TEXT,
  samples TEXT,
  segments INTEGER,
  guessed INTEGER,
  scanned_at INTEGER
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
  meta TEXT,
  kind TEXT
);
CREATE INDEX IF NOT EXISTS idx_images_scene ON images(scene_id);
-- 选段配图：原文里随手选的一段文字，和分镜是两套东西，不共用 scenes
CREATE TABLE IF NOT EXISTS snips (
  id TEXT PRIMARY KEY,
  book_id TEXT,
  chapter_id TEXT,
  src_start INTEGER,
  src_end INTEGER,
  text TEXT,
  prompt TEXT,
  prompt_zh TEXT,
  prompt_en TEXT,
  latest_image_id TEXT,
  image_count INTEGER,
  created_at INTEGER,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_snips_chapter ON snips(chapter_id);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  scene_id TEXT,
  snip_id TEXT,
  kind TEXT,
  status TEXT,
  stage TEXT,
  error TEXT,
  image_id TEXT,
  image_ids TEXT,
  prompt TEXT,
  seed INTEGER,
  ref_ids TEXT,
  opts TEXT,
  created_at INTEGER,
  updated_at INTEGER
);
"""


@contextlib.contextmanager
def conn():
    """一次调用一条连接，退出时提交并关闭。

    注意 sqlite3 的 `with conn:` 只负责事务（成功提交、异常回滚），并不会关闭连接；
    之前直接 return 连接，全靠引用计数回收，长时间跑下来文件句柄会越攒越多。
    WAL 是写在库文件里的持久设置，只在 init() 里设一次，不必每个连接都执行。
    """
    c = sqlite3.connect(DB_PATH, timeout=15)
    c.row_factory = sqlite3.Row
    try:
        yield c
        c.commit()
    except Exception:
        c.rollback()
        raise
    finally:
        c.close()


def _ensure_cols(c, table, cols):
    """老库补列：cols 里的列缺哪个补哪个，字符串形式默认按 TEXT 建。"""
    have = {r[1] for r in c.execute('PRAGMA table_info(%s)' % table)}
    for item in cols:
        name, kind = (item, 'TEXT') if isinstance(item, str) else item
        if name not in have:
            c.execute('ALTER TABLE %s ADD COLUMN %s %s' % (table, name, kind))


def init():
    with conn() as c:
        c.execute('PRAGMA journal_mode=WAL')
        c.executescript(SCHEMA)
        # 老库补列：场景对应的原文片段与字符区间
        _ensure_cols(c, 'scenes', (('source', 'TEXT'), ('src_start', 'INTEGER'),
                                   ('src_end', 'INTEGER'), ('prompt_zh', 'TEXT')))
        # 角色卡补中文出图串；
        # 别名：同一个人的其它称呼（"阿奕""林医生"），只用于检索出场位置与频次统计
        _ensure_cols(c, 'characters', ('prompt_zh', 'aliases'))
        # 选段配图：图片与任务都要能挂到 snip 上，和场景二选一；
        # 图片来源：scene=分镜 / snip=选段配图 / custom=出图台（不挂场景也不挂选段，历史全局共用）
        _ensure_cols(c, 'images', ('snip_id', 'kind'))
        c.execute('CREATE INDEX IF NOT EXISTS idx_images_snip ON images(snip_id)')
        c.execute('CREATE INDEX IF NOT EXISTS idx_images_kind ON images(kind)')
        # 任务也挂 snip_id / kind：必须排在下面那段修复之前，
        # 否则老库（jobs 还没有 snip_id）一执行 j.snip_id 就直接 OperationalError。
        # opts：本次出图自带的覆盖项（宽高 / 工作流），只影响这一条任务
        # image_ids：一次出多张时全部图片 id（JSON 数组），image_id 留最后一张兼容旧逻辑
        _ensure_cols(c, 'jobs', ('snip_id', 'kind', 'opts', 'image_ids'))
        # 老数据修复：早期 add_image 漏写 snip_id，选段配图落库后挂不上选段。
        # 用 jobs.image_id 反查补回，并把受影响选段的封面/张数重算一遍。
        fixed = c.execute(
            'SELECT j.image_id AS iid, j.snip_id AS sid FROM jobs j JOIN images i ON i.id = j.image_id '
            "WHERE j.snip_id IS NOT NULL AND (i.snip_id IS NULL OR i.snip_id = '')"
        ).fetchall()
        for row in fixed:
            c.execute('UPDATE images SET snip_id=? WHERE id=?', (row['sid'], row['iid']))
        for sid in {row['sid'] for row in fixed}:
            rows = c.execute('SELECT id FROM images WHERE snip_id=? ORDER BY created_at DESC',
                             (sid,)).fetchall()
            c.execute('UPDATE snips SET image_count=?, latest_image_id=? WHERE id=?',
                      (len(rows), rows[0]['id'] if rows else None, sid))
        # 老图补来源类型（放在上面 snip_id 修复之后）：挂选段的是选段图，其余是分镜图
        c.execute("UPDATE images SET kind=CASE WHEN snip_id IS NOT NULL THEN 'snip' ELSE 'scene' END "
                  "WHERE kind IS NULL")
        # 多作品：老库补 book_id 列，再把没有归属的旧数据挂到第一本书上
        for table in ('chapters', 'scenes', 'characters', 'images', 'snips'):
            _ensure_cols(c, table, ('book_id',))
            c.execute('CREATE INDEX IF NOT EXISTS idx_%s_book ON %s(book_id)' % (table, table))
        # 作品按小说文件内容去重：补 source_hash / source_size
        # world：作品类型标签 {era, eraEn}，存 JSON（只说古装/现代这类大类）
        _ensure_cols(c, 'books', (('source_hash', 'TEXT'), ('source_size', 'INTEGER'),
                                  ('world', 'TEXT')))
        c.execute('CREATE INDEX IF NOT EXISTS idx_books_hash ON books(source_hash)')
        _ensure_book(c)
        # 出图历史改成全局后：早年挂在各作品下的自定义出图收回到 STUDIO_BOOK，
        # 这样换作品、删作品都不再影响这批图
        c.execute("UPDATE images SET book_id=? WHERE kind='custom' AND (book_id IS NULL OR book_id<>?)",
                  (STUDIO_BOOK, STUDIO_BOOK))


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
    for table in ('chapters', 'scenes', 'characters', 'images', 'snips'):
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
        # 作品类型：{era, eraEn}
        'world': _loads(r['world'], {}) if 'world' in keys else {},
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
    # 打开 / 新建作品就等于「正在看某一本」，顺手撤掉空白页状态
    set_meta('bookClosed', 0)


def is_book_closed():
    """是否停在空白页：用户主动关掉当前作品时置位，下次进页面也照旧停在空白页。

    注意：currentBook 仍然指向最后一本打开过的书（数据作用域不变），
    这里只是「界面上有没有打开作品」的状态，不影响库里的任何数据。
    """
    return bool(get_meta('bookClosed', 0))


def set_book_closed(flag):
    set_meta('bookClosed', 1 if flag else 0)


def get_book(bid=None):
    bid = bid or current_book_id()
    with conn() as c:
        r = c.execute('SELECT * FROM books WHERE id=?', (bid,)).fetchone()
    return book_out(r) if r else None


def _book_full(r):
    """书 + 统计一起出：统计列由 _BOOK_SELECT 里的子查询带回，省掉每本书单独查四次。"""
    d = book_out(r)
    d.update({
        'chapters': r['n_chapters'], 'words': r['n_words'], 'scenes': r['n_scenes'],
        'images': r['n_images'], 'coverId': r['n_cover'],
    })
    return d


# 统计放在子查询里：列表页一次取完，不必每本书再开连接、再打四条 SQL
_BOOK_SELECT = """
SELECT b.*,
       (SELECT COUNT(*) FROM chapters c WHERE c.book_id=b.id) AS n_chapters,
       (SELECT COALESCE(SUM(words),0) FROM chapters c WHERE c.book_id=b.id) AS n_words,
       (SELECT COUNT(*) FROM scenes s WHERE s.book_id=b.id) AS n_scenes,
       (SELECT COUNT(*) FROM images i WHERE i.book_id=b.id) AS n_images,
       (SELECT i.id FROM images i WHERE i.book_id=b.id ORDER BY i.created_at DESC LIMIT 1) AS n_cover
FROM books b
"""


def list_books():
    with conn() as c:
        rows = c.execute(_BOOK_SELECT + 'ORDER BY b.updated_at DESC, b.ord').fetchall()
    return [_book_full(r) for r in rows]


def find_book_by_hash(h):
    """同一个小说文件（内容哈希一致）视为同一本作品。"""
    if not h:
        return None
    with conn() as c:
        r = c.execute(_BOOK_SELECT + 'WHERE b.source_hash=? ORDER BY b.updated_at DESC LIMIT 1',
                      (h,)).fetchone()
    return _book_full(r) if r else None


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
    'sourceHash': 'source_hash', 'sourceSize': 'source_size', 'world': 'world',
}


def update_book(bid, **fields):
    vals = {}
    for k, col in BOOK_COLS.items():
        if k in fields:
            v = fields[k]
            if col == 'source_size':
                v = int(v or 0)
            elif col == 'world' and not isinstance(v, str):
                # world 是对象，SQLite 只认标量，这里压成 JSON 文本
                v = json.dumps(v or {}, ensure_ascii=False)
            vals[col] = v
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
        pids = [r['id'] for r in c.execute('SELECT id FROM snips WHERE book_id=?', (bid,))]
        c.execute('DELETE FROM scenes WHERE book_id=?', (bid,))
        c.execute('DELETE FROM snips WHERE book_id=?', (bid,))
        c.execute('DELETE FROM chapters WHERE book_id=?', (bid,))
        c.execute('DELETE FROM images WHERE book_id=?', (bid,))
        c.execute('DELETE FROM char_scans WHERE book_id=?', (bid,))
        if sids:
            c.execute('DELETE FROM jobs WHERE scene_id IN (%s)' % ','.join('?' * len(sids)), sids)
        if pids:
            c.execute('DELETE FROM jobs WHERE snip_id IN (%s)' % ','.join('?' * len(pids)), pids)
        c.execute('DELETE FROM books WHERE id=?', (bid,))
    if not list_books():
        create_book('未命名作品')
    else:
        # 只把「当前作品」指到还存在的书上，不动空白页状态：
        # 在空白页里删书不该顺手把别的作品重新打开
        set_meta('currentBook', current_book_id())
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


def chapter_stats(filter=None):
    """章节侧栏用的按章统计：场数、已出图的分镜数、选段配图处数与张数。

    一次 GROUP BY 拿全本，别让前端为了几个数字去拉整本选段（选段带着正文，很重）。
    filter='scenes' / 'snips' 时只返回命中的章节：筛不筛是业务判断，留在服务端做，
    前端拿到的就是最终列表，不自己再按条件过滤。
    """
    bid = current_book_id()
    with conn() as c:
        scenes = c.execute(
            "SELECT chapter_id, COUNT(*) AS n, "
            "SUM(CASE WHEN latest_image_id IS NOT NULL AND latest_image_id<>'' THEN 1 ELSE 0 END) AS n_img "
            "FROM scenes WHERE book_id=? GROUP BY chapter_id", (bid,)).fetchall()
        snips = c.execute(
            "SELECT chapter_id, COUNT(*) AS n, "
            "SUM(CASE WHEN latest_image_id IS NOT NULL AND latest_image_id<>'' THEN 1 ELSE 0 END) AS n_img, "
            "COALESCE(SUM(image_count), 0) AS n_pics "
            "FROM snips WHERE book_id=? GROUP BY chapter_id", (bid,)).fetchall()
    out = {}
    for r in scenes:
        out[r['chapter_id']] = {
            'chapterId': r['chapter_id'], 'scenes': r['n'], 'images': r['n_img'] or 0,
            'snips': 0, 'snipImages': 0, 'snipPics': 0,
        }
    for r in snips:
        d = out.setdefault(r['chapter_id'], {
            'chapterId': r['chapter_id'], 'scenes': 0, 'images': 0,
        })
        d.update({'snips': r['n'], 'snipImages': r['n_img'] or 0, 'snipPics': r['n_pics'] or 0})
    rows = list(out.values())
    if filter == 'scenes':
        rows = [r for r in rows if r['scenes'] > 0]
    elif filter == 'snips':
        rows = [r for r in rows if r['snipImages'] > 0]
    return rows


def replace_chapters(items):
    """导入：只替换当前这本书的章节，连带清掉它的场景与图片（角色库保留）。"""
    bid = current_book_id()
    purge_images(bid)
    with conn() as c:
        sids = [r['id'] for r in c.execute('SELECT id FROM scenes WHERE book_id=?', (bid,))]
        pids = [r['id'] for r in c.execute('SELECT id FROM snips WHERE book_id=?', (bid,))]
        c.execute('DELETE FROM scenes WHERE book_id=?', (bid,))
        c.execute('DELETE FROM snips WHERE book_id=?', (bid,))
        c.execute('DELETE FROM chapters WHERE book_id=?', (bid,))
        # 正文重切了，上一次扫描的名单和次数都作废
        c.execute('DELETE FROM char_scans WHERE book_id=?', (bid,))
        if sids:
            c.execute('DELETE FROM jobs WHERE scene_id IN (%s)' % ','.join('?' * len(sids)), sids)
        if pids:
            c.execute('DELETE FROM jobs WHERE snip_id IN (%s)' % ','.join('?' * len(pids)), pids)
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
        c.execute('DELETE FROM snips WHERE book_id=?', (bid,))
        c.execute('DELETE FROM chapters WHERE book_id=?', (bid,))
        c.execute('DELETE FROM char_scans WHERE book_id=?', (bid,))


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


def _find_snippet(text, pos, kw_len, span=34):
    """截命中处前后各 span 个字符，压成一行，给侧栏搜索结果当预览"""
    a = max(0, pos - span)
    b = min(len(text), pos + kw_len + span)
    s = ' '.join(text[a:b].split())
    return ('…' if a > 0 else '') + s + ('…' if b < len(text) else '')


def search_chapters(q, per_chapter=5, max_chapters=200):
    """全书正文搜索：SQL LIKE 先粗筛章节，再在 Python 里逐处切片段。

    返回 [{chapterId, idx, title, count, hits:[{offset, snippet}]}]，
    offset 是该处在整章正文里的字符位置，前端跳转后靠它定位并标亮。
    """
    kw = (q or '').strip()
    res = {'q': kw, 'total': 0, 'chapters': 0, 'truncated': False, 'results': []}
    if not kw:
        return res
    # LIKE 里的 % _ 是通配符，转义掉，搜「50%」这类词才按字面匹配
    like = '%' + kw.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_') + '%'
    bid = current_book_id()
    with conn() as c:
        rows = c.execute(
            "SELECT id, idx, title, words, content FROM chapters "
            "WHERE book_id=? AND content LIKE ? ESCAPE '\\' ORDER BY idx",
            (bid, like),
        ).fetchall()

    needle = kw.lower()
    total = 0
    for r in rows:
        content = r['content'] or ''
        low = content.lower()
        pos, count, hits = 0, 0, []
        while True:
            i = low.find(needle, pos)
            if i < 0:
                break
            count += 1
            if len(hits) < per_chapter:
                hits.append({'offset': i, 'snippet': _find_snippet(content, i, len(kw))})
            pos = i + len(needle)
        if not count:
            continue
        total += count
        res['results'].append({
            'chapterId': r['id'], 'idx': r['idx'], 'title': r['title'],
            'words': r['words'], 'count': count, 'hits': hits,
        })

    if len(res['results']) > max_chapters:
        res['results'] = res['results'][:max_chapters]
        res['truncated'] = True
    res['total'] = total
    res['chapters'] = len(res['results'])
    return res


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


def _scene_upsert(c, s):
    """在给定连接上写一个场景（有则更新、无则插入），返回它所属的作品 id。"""
    vals = _scene_values(s)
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
    return own['book_id'] if own else None


def put_scene(s):
    with conn() as c:
        bid = _scene_upsert(c, s)
    touch_book(bid)
    return get_scene(s['id'])


def put_scenes(items):
    """整批写：共用一条连接、一次提交，最后只刷新一次作品时间。

    原来逐个调 put_scene，一章 20 个场景要开关 40 多次连接、写 20 次 books。
    """
    if not items:
        return 0
    books = set()
    with conn() as c:
        for s in items:
            books.add(_scene_upsert(c, s))
    for bid in books:
        touch_book(bid)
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
        'id': r['id'], 'name': r['name'] or '',
        'aliases': _loads(r['aliases'], []) if 'aliases' in r.keys() else [],
        'role': r['role'] or '配角',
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


def _char_upsert(c, ch):
    """在给定连接上写一个角色（有则更新、无则插入）。"""
    exists = c.execute('SELECT 1 FROM characters WHERE id=?', (ch['id'],)).fetchone()
    vals = {
        'name': ch.get('name', ''),
        'aliases': json.dumps(ch.get('aliases') or [], ensure_ascii=False),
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


def put_character(ch):
    with conn() as c:
        _char_upsert(c, ch)
        r = c.execute('SELECT * FROM characters WHERE id=?', (ch['id'],)).fetchone()
    touch_book()
    return char_out(r)


def put_characters(items):
    """整批写：一条连接、一次提交，最后统一刷新作品时间（原来每个角色开关一次连接）。"""
    if not items:
        return list_characters()
    with conn() as c:
        for i, ch in enumerate(items):
            ch = dict(ch)
            ch.setdefault('ord', i)
            _char_upsert(c, ch)
    touch_book()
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


# ---------------- char_scans（全书人物扫描结果） ----------------
# 扫描要调模型，结果按作品留一份：刷新、切书回来都还在，重扫直接覆盖。

def scan_out(r):
    return {
        'items': _loads(r['items'], []),
        'samples': _loads(r['samples'], []),
        'segments': r['segments'] or 0,
        'guessed': r['guessed'] or 0,
        'scannedAt': r['scanned_at'] or 0,
    }


def get_char_scan(bid=None):
    """上一次扫描的结果；没扫过就回空结构，前端照常显示扫描入口。"""
    bid = bid or current_book_id()
    with conn() as c:
        r = c.execute('SELECT * FROM char_scans WHERE book_id=?', (bid,)).fetchone()
    return scan_out(r) if r else {'items': [], 'samples': [], 'segments': 0, 'guessed': 0,
                                  'scannedAt': 0}


def save_char_scan(items, samples, segments=0, guessed=0, bid=None):
    """重扫覆盖：一本作品只留最近一次的结果。"""
    bid = bid or current_book_id()
    now = _now()
    with conn() as c:
        c.execute(
            'INSERT INTO char_scans (book_id, items, samples, segments, guessed, scanned_at) '
            'VALUES (?,?,?,?,?,?) ON CONFLICT(book_id) DO UPDATE SET '
            'items=excluded.items, samples=excluded.samples, segments=excluded.segments, '
            'guessed=excluded.guessed, scanned_at=excluded.scanned_at',
            (bid, json.dumps(items or [], ensure_ascii=False),
             json.dumps(samples or [], ensure_ascii=False),
             int(segments or 0), int(guessed or 0), now),
        )
    return get_char_scan(bid)


# ---------------- images ----------------

def _real_ext(path):
    """读文件头认真实格式（png / jpg / webp），认不出返回空串。

    只在「索引里没记 format」的老图上用：早年一律按 .png 落盘，
    其中一些其实是 JPEG，下载时按 .png 存下来就打不开了。
    """
    try:
        with open(path, 'rb') as f:
            head = f.read(12)
    except OSError:
        return ''
    if head[:3] == b'\xff\xd8\xff':
        return 'jpg'
    if head[:8] == b'\x89PNG\r\n\x1a\n':
        return 'png'
    if head[:4] == b'RIFF' and head[8:12] == b'WEBP':
        return 'webp'
    return ''


def image_out(r, url_prefix='/api/images'):
    keys = r.keys()
    meta = _loads(r['meta'], {})
    name = (r['path'] if 'path' in keys else '') or ''
    # 下载时按真实格式给扩展名：新图落盘时就按文件头存了对应后缀、meta 里也记了 format；
    # 老图（一律 .png 存下来的）这里读一次文件头认回来，别把 JPG 当 PNG 让用户存
    ext = (meta.get('format') if isinstance(meta, dict) else '') or ''
    if not ext:
        ext = _real_ext(os.path.join(IMG_DIR, os.path.basename(name))) if name else ''
    ext = ext or os.path.splitext(name)[1].lstrip('.').lower() or 'png'
    return {
        'id': r['id'], 'sceneId': r['scene_id'], 'chapterId': r['chapter_id'],
        'snipId': r['snip_id'] if 'snip_id' in keys else None,
        'bookId': r['book_id'] if 'book_id' in keys else None,
        'kind': r['kind'] if 'kind' in keys and r['kind'] else 'scene',
        'prompt': r['prompt'] or '', 'seed': r['seed'] or 0,
        'createdAt': r['created_at'] or 0,
        'meta': meta,
        'ext': ext,
        'url': '%s/%s/file' % (url_prefix, r['id']),
        'thumbUrl': '%s/%s/thumb' % (url_prefix, r['id']),
    }


def add_image(rec):
    with conn() as c:
        bid = rec.get('book_id')
        if not bid:
            r = c.execute('SELECT book_id FROM chapters WHERE id=?', (rec.get('chapter_id'),)).fetchone()
            bid = r['book_id'] if r else current_book_id()
        # 来源类型没传就按挂载位置推断：挂选段的是选段图，其余当分镜图
        kind = rec.get('kind') or ('snip' if rec.get('snip_id') else 'scene')
        # snip_id 必须一起写：选段配图靠它挂到选段上（先前漏写导致图落库后查不到）
        c.execute(
            'INSERT INTO images (id, book_id, scene_id, snip_id, chapter_id, path, thumb_path, '
            'prompt, seed, created_at, meta, kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
            (rec['id'], bid, rec['scene_id'], rec.get('snip_id'), rec['chapter_id'],
             rec['path'], rec.get('thumb_path'),
             rec.get('prompt', ''), rec.get('seed', 0), int(time.time() * 1000),
             json.dumps(rec.get('meta') or {}, ensure_ascii=False), kind),
        )
        r = c.execute('SELECT * FROM images WHERE id=?', (rec['id'],)).fetchone()
    if bid != STUDIO_BOOK:   # 全局出图历史不属于任何作品，不去动作品的 updated_at
        touch_book(bid)
    return image_out(r)


def get_image(img_id):
    with conn() as c:
        r = c.execute('SELECT * FROM images WHERE id=?', (img_id,)).fetchone()
    return r


def list_images(scene_id=None, snip_id=None, kind=None):
    with conn() as c:
        if snip_id:
            rows = c.execute('SELECT * FROM images WHERE snip_id=? ORDER BY created_at DESC',
                             (snip_id,)).fetchall()
        elif scene_id:
            rows = c.execute('SELECT * FROM images WHERE scene_id=? ORDER BY created_at DESC', (scene_id,)).fetchall()
        elif kind:
            rows = c.execute('SELECT * FROM images WHERE book_id=? AND kind=? ORDER BY created_at DESC',
                             (current_book_id(), kind)).fetchall()
        else:
            rows = c.execute('SELECT * FROM images WHERE book_id=? ORDER BY created_at DESC',
                             (current_book_id(),)).fetchall()
    return [image_out(r) for r in rows]


def page_images(kind=None, offset=0, limit=20):
    """图库按时间倒序分页：回这一页的图 + 总数，前端滚到底再要下一页。

    自定义出图（kind='custom'）是出图台的全局历史，不按当前作品过滤：
    换哪本书都能看到同一份出图记录。其余图仍按作品隔离。

    排序后面再挂 id 兜底：同一毫秒落库的两张图顺序才稳定，翻页不会重样或漏张。
    """
    if kind == 'custom':
        where, args = "kind='custom'", []
    else:
        where, args = 'book_id=?', [current_book_id()]
        if kind:
            where += ' AND kind=?'
            args.append(kind)
    with conn() as c:
        total = c.execute('SELECT COUNT(*) FROM images WHERE ' + where, args).fetchone()[0]
        rows = c.execute(
            'SELECT * FROM images WHERE ' + where +
            ' ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
            args + [int(limit), max(0, int(offset))]).fetchall()
    return [image_out(r) for r in rows], total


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


# ---------------- snips（原文选段配图） ----------------
# 和分镜完全分开：选段不进 scenes，图挂在 images.snip_id 上。

def snip_out(r):
    return {
        'id': r['id'],
        'chapterId': r['chapter_id'],
        'srcStart': r['src_start'],
        'srcEnd': r['src_end'],
        'text': r['text'] or '',
        'prompt': r['prompt'] or '',
        'promptZh': r['prompt_zh'] or '',
        'promptEn': r['prompt_en'] or '',
        'latestImageId': r['latest_image_id'],
        'imageCount': r['image_count'] or 0,
        'createdAt': r['created_at'] or 0,
    }


def list_snips(chapter_id=None):
    """某一章的选段；不给章节就列当前这本书的全部。"""
    with conn() as c:
        if chapter_id:
            rows = c.execute('SELECT * FROM snips WHERE chapter_id=? ORDER BY src_start',
                             (chapter_id,)).fetchall()
        else:
            rows = c.execute('SELECT * FROM snips WHERE book_id=? ORDER BY chapter_id, src_start',
                             (current_book_id(),)).fetchall()
    return [snip_out(r) for r in rows]


def get_snip(sid):
    with conn() as c:
        r = c.execute('SELECT * FROM snips WHERE id=?', (sid,)).fetchone()
    return snip_out(r) if r else None


def put_snip(s):
    """新建或更新一个选段，返回最新记录。"""
    now = _now()
    vals = {
        'chapter_id': s.get('chapterId'),
        'src_start': s.get('srcStart'),
        'src_end': s.get('srcEnd'),
        'text': s.get('text') or '',
        'prompt': s.get('prompt') or '',
        'prompt_zh': s.get('promptZh') or '',
        'prompt_en': s.get('promptEn') or '',
        'updated_at': now,
    }
    with conn() as c:
        exists = c.execute('SELECT 1 FROM snips WHERE id=?', (s['id'],)).fetchone()
        if exists:
            c.execute('UPDATE snips SET %s WHERE id=?' % ','.join('%s=?' % k for k in vals),
                      list(vals.values()) + [s['id']])
        else:
            vals['id'] = s['id']
            vals['book_id'] = s.get('bookId') or current_book_id()
            vals['created_at'] = now
            cols = list(vals.keys())
            c.execute('INSERT INTO snips (%s) VALUES (%s)' % (
                ','.join(cols), ','.join('?' * len(cols))), [vals[k] for k in cols])
    touch_book()
    return get_snip(s['id'])


def delete_snip(sid):
    """删选段，连带它的图和任务。"""
    with conn() as c:
        iids = [r['id'] for r in c.execute('SELECT id FROM images WHERE snip_id=?', (sid,))]
    for iid in iids:
        delete_image(iid)
    with conn() as c:
        c.execute('DELETE FROM jobs WHERE snip_id=?', (sid,))
        c.execute('DELETE FROM snips WHERE id=?', (sid,))


def recount_snip_images(snip_id):
    with conn() as c:
        rows = c.execute('SELECT id FROM images WHERE snip_id=? ORDER BY created_at DESC',
                         (snip_id,)).fetchall()
        latest = rows[0]['id'] if rows else None
        c.execute('UPDATE snips SET image_count=?, latest_image_id=? WHERE id=?',
                  (len(rows), latest, snip_id))


def set_snip_image(snip_id, img_id):
    """挑定展示用哪张图（重生成会累积历史，这里只换封面）。"""
    with conn() as c:
        c.execute('UPDATE snips SET latest_image_id=? WHERE id=?', (img_id, snip_id))
        r = c.execute('SELECT * FROM snips WHERE id=?', (snip_id,)).fetchone()
    return snip_out(r) if r else None


# ---------------- jobs ----------------

def job_out(r):
    keys = r.keys()
    return {
        'id': r['id'], 'sceneId': r['scene_id'], 'status': r['status'],
        'snipId': r['snip_id'] if 'snip_id' in keys else None,
        'kind': r['kind'] if 'kind' in keys else 'scene',
        'stage': r['stage'] or '', 'error': r['error'] or '',
        'imageId': r['image_id'],
        'imageIds': _loads(r['image_ids'], []) if 'image_ids' in keys else [],
        'prompt': r['prompt'] or '', 'seed': r['seed'],
        'opts': _loads(r['opts'], {}) if 'opts' in keys else {},
        'createdAt': r['created_at'], 'updatedAt': r['updated_at'],
    }


def add_job(scene_id, prompt, seed, ref_ids, snip_id=None, kind='scene', opts=None):
    """opts 是本次出图的覆盖项（宽高 / 工作流 JSON），worker 出图时临时盖掉设置里的值。"""
    jid = new_id('job')
    now = int(time.time() * 1000)
    with conn() as c:
        c.execute(
            'INSERT INTO jobs (id, scene_id, snip_id, kind, status, stage, prompt, seed, ref_ids, opts, '
            'created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
            (jid, scene_id, snip_id, kind, 'queued', '排队中', prompt, seed,
             json.dumps(ref_ids or []), json.dumps(opts or {}, ensure_ascii=False), now, now),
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


def list_active_jobs(kind=None):
    """还没跑完的任务（排队中 / 出图中），按入队顺序返回。

    前端拿它画「出图历史」顶部的进行中列表：任务一提交就看得见，
    不用等 worker 出完图才在 images 里出现。
    """
    sql = "SELECT * FROM jobs WHERE status IN ('queued','running')"
    args = []
    if kind:
        sql += ' AND kind=?'
        args.append(kind)
    sql += ' ORDER BY created_at'
    with conn() as c:
        rows = c.execute(sql, args).fetchall()
    return [job_out(r) for r in rows]


def fail_stale_jobs(reason='服务重启，任务已中断'):
    """启动时收尾：上个进程被杀时留在 running 的任务，worker 已经没了。

    不处理的话它们会永远停在「出图中」——前端新加的进行中列表会一直挂着一条假任务。
    """
    with conn() as c:
        cur = c.execute(
            "UPDATE jobs SET status='failed', stage='失败', error=?, updated_at=? "
            "WHERE status='running'",
            (reason, int(time.time() * 1000)),
        )
        return cur.rowcount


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
