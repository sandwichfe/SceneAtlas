"""场景绘卷 · 正文导入解析（纯标准库，无第三方依赖）

职责：
  - txt / md：识别编码后按标题正则切章，规则与旧版前端 assets/split.js 完全一致，
    保证切章结果不变，只是把执行位置从浏览器挪到了后端
  - epub：本质是 zip，解开后读 META-INF/container.xml → OPF → spine 顺序，
    spine 里每个 XHTML 文档就是一个章节，天然避开内嵌图片和字体
"""
import io
import posixpath
import re
import zipfile
from html.parser import HTMLParser
from urllib.parse import unquote
from xml.etree import ElementTree as ET

# ---------------- txt / md 切章规则（迁移自 assets/split.js） ----------------

# 关键约束：标题后必须紧跟分隔符或行尾，避免「第三章的内容让他愣住了」被误切
_TAIL = r'(?:\s*$|[\s\u3000：:·、\-—.．]+\S.{0,26}$)'
_HEAD_PATTERNS = [
    re.compile(r'^(?:#+\s*)?第\s*[0-9零一二三四五六七八九十百千万两〇]+\s*[章回节幕篇卷部]' + _TAIL),
    re.compile(r'^(?:#+\s*)?chapter\s*[0-9ivxlcdm]+' + _TAIL, re.I),
    re.compile(r'^(?:#+\s*)?(?:序章|序言|自序|前言|引子|楔子|尾声|终章|结局|后记|附录)' + _TAIL),
    re.compile(r'^(?:#+\s*)?番外(?:\s*[0-9一二三四五六七八九十]+)?' + _TAIL),
]
MAX_HEAD_LEN = 40
MIN_CONTENT = 10
FALLBACK_SIZE = 4000

_WS = re.compile(r'\s')
_BLANK_LINE = re.compile(r'\n\s*\n')
_CRLF = re.compile(r'\r\n?')


def count_words(s):
    """去空白后的字符数，与前端 countWords 口径一致"""
    return len(_WS.sub('', s or ''))


def is_heading(line):
    t = (line or '').strip()
    if not t or len(t) > MAX_HEAD_LEN:
        return False
    return any(p.match(t) for p in _HEAD_PATTERNS)


def fallback_chunk(text):
    """没有章节标题时按段落攒块，每块约 FALLBACK_SIZE 字"""
    paras = [p.strip() for p in _BLANK_LINE.split(text) if p.strip()]
    out = []
    buf = []
    size = 0

    def flush():
        nonlocal size
        if not buf:
            return
        body = '\n\n'.join(buf)
        out.append({
            'idx': len(out),
            'title': '片段 %d' % (len(out) + 1),
            'content': body,
            'words': count_words(body),
        })
        buf.clear()
        size = 0

    for p in paras:
        if size + len(p) > FALLBACK_SIZE and buf:
            flush()
        buf.append(p)
        size += len(p)
    flush()

    if not out:
        body = text.strip()
        return [{'idx': 0, 'title': '全文', 'content': body, 'words': count_words(body)}]
    return out


def split_chapters(text):
    """按标题正则切章，返回 [{idx, title, content, words}]"""
    raw = _CRLF.sub('\n', text or '')
    lines = raw.split('\n')

    marks = []
    for i, ln in enumerate(lines):
        if is_heading(ln):
            title = re.sub(r'\s+', ' ', re.sub(r'^#+\s*', '', ln.strip()))
            marks.append((i, title))

    if len(marks) < 2:
        return fallback_chunk(raw)

    chapters = []
    head = '\n'.join(lines[:marks[0][0]]).strip()
    if count_words(head) >= 200:
        chapters.append({'idx': 0, 'title': '开篇', 'content': head, 'words': count_words(head)})

    for k, (line_no, title) in enumerate(marks):
        start = line_no + 1
        end = marks[k + 1][0] if k + 1 < len(marks) else len(lines)
        body = '\n'.join(lines[start:end]).strip()
        if count_words(body) < MIN_CONTENT:
            continue
        chapters.append({
            'idx': len(chapters),
            'title': title,
            'content': body,
            'words': count_words(body),
        })

    if not chapters:
        return fallback_chunk(raw)
    return chapters


def decode_text(data):
    """txt 编码猜测：BOM → UTF-8 → GB18030 → 兜底替换"""
    if data[:2] in (b'\xff\xfe', b'\xfe\xff'):
        return data.decode('utf-16', 'replace')
    for enc in ('utf-8-sig', 'gb18030'):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode('utf-8', 'replace')


# ---------------- epub ----------------

# 这些标签前后断行，保证段落结构
_BLOCK_TAGS = {
    'p', 'div', 'br', 'li', 'tr', 'td', 'th', 'dd', 'dt', 'hr', 'pre',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'section', 'article', 'blockquote', 'figure', 'figcaption',
}
_HEADING_TAGS = {'h1', 'h2', 'h3', 'h4'}
# 头部/脚本样式不参与正文提取
_SKIP_TAGS = {'script', 'style', 'head', 'title'}


class _TextExtractor(HTMLParser):
    """XHTML → 纯文本，顺手抓第一个 h1~h4 作为章节标题"""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self._parts = []
        self._skip = 0
        self._head_depth = 0
        self._head_buf = []
        self.heading = ''

    def handle_starttag(self, tag, attrs):
        tag = tag.lower()
        if tag in _SKIP_TAGS:
            self._skip += 1
            return
        if self._skip:
            return
        if tag in _BLOCK_TAGS:
            self._parts.append('\n')
        if tag in _HEADING_TAGS:
            self._head_depth += 1
            self._head_buf = []

    def handle_startendtag(self, tag, attrs):
        # <br/> 之类自闭合标签：只要断行，不进配对逻辑
        tag = tag.lower()
        if self._skip or tag in _SKIP_TAGS:
            return
        if tag in _BLOCK_TAGS:
            self._parts.append('\n')

    def handle_endtag(self, tag):
        tag = tag.lower()
        if tag in _SKIP_TAGS:
            self._skip = max(0, self._skip - 1)
            return
        if self._skip:
            return
        if tag in _BLOCK_TAGS:
            self._parts.append('\n')
        if tag in _HEADING_TAGS and self._head_depth:
            self._head_depth -= 1
            if not self.heading and not self._head_depth:
                self.heading = ''.join(self._head_buf).strip()

    def handle_data(self, data):
        if self._skip:
            return
        if self._head_depth:
            self._head_buf.append(data)
        self._parts.append(data)

    def text(self):
        raw = ''.join(self._parts)
        lines = [re.sub(r'[ \t\u3000\xa0]+', ' ', ln).strip() for ln in raw.split('\n')]
        return '\n'.join(ln for ln in lines if ln)


def _local(tag):
    """去掉 XML 命名空间，只留标签名"""
    return tag.rsplit('}', 1)[-1].lower()


def _opf_path(z):
    """从 META-INF/container.xml 找 OPF 清单路径"""
    try:
        root = ET.fromstring(z.read('META-INF/container.xml'))
    except (KeyError, ET.ParseError):
        return None
    for el in root.iter():
        if _local(el.tag) == 'rootfile' and el.get('full-path'):
            return el.get('full-path')
    return None


def _spine_docs(z, opf_path):
    """按 spine 顺序返回 XHTML 文档路径"""
    base = posixpath.dirname(opf_path)
    root = ET.fromstring(z.read(opf_path))

    manifest = {}
    for el in root.iter():
        if _local(el.tag) != 'item':
            continue
        iid, href = el.get('id'), el.get('href')
        if not iid or not href:
            continue
        path = posixpath.normpath(posixpath.join(base, unquote(href)))
        manifest[iid] = (path, (el.get('media-type') or '').lower())

    docs = []
    for el in root.iter():
        if _local(el.tag) != 'itemref':
            continue
        item = manifest.get(el.get('idref'))
        if item and item[1] in ('application/xhtml+xml', 'text/html'):
            docs.append(item[0])

    if not docs:  # 没有可用的 spine，退化成 manifest 顺序
        docs = [p for p, mt in manifest.values() if mt in ('application/xhtml+xml', 'text/html')]
    return docs


def epub_chapters(data):
    """解析 epub → [{idx, title, content, words}]，一个 spine 文档 = 一章"""
    try:
        z = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        raise ValueError('不是有效的 epub 文件')

    with z:
        opf = _opf_path(z)
        if not opf:
            cands = [n for n in z.namelist() if n.lower().endswith('.opf')]
            opf = cands[0] if cands else None
        if not opf:
            raise ValueError('epub 里找不到 OPF 清单')

        try:
            docs = _spine_docs(z, opf)
        except (KeyError, ET.ParseError):
            raise ValueError('epub 清单解析失败')

        chapters = []
        for path in docs:
            try:
                raw = z.read(path)
            except KeyError:
                continue

            ex = _TextExtractor()
            try:
                ex.feed(raw.decode('utf-8', 'replace'))
                ex.close()
            except Exception:
                continue

            body = ex.text()
            if count_words(body) < MIN_CONTENT:
                continue  # 封面页、版权页之类的空壳直接丢

            title = ex.heading
            if not title:
                # 没有小标题时，首行像章节名就用它，否则按序号命名（避免正文首段变成标题）
                first = body.split('\n')[0].strip()
                title = first if is_heading(first) else '章节 %d' % (len(chapters) + 1)

            chapters.append({
                'idx': len(chapters),
                'title': re.sub(r'\s+', ' ', title),
                'content': body,
                'words': count_words(body),
            })

    if not chapters:
        raise ValueError('epub 里没有解析出正文')
    return chapters
