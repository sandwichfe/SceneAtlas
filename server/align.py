"""把抽出来的场景对回原文位置，用于「看原文」对照。

思路：场景里的 quote 基本是原文摘抄，用它去原文里找最长的公共子串；
找不到（模型改写过）就退到 action，再退到 title。所有查找都在「去掉标点
和空白」的文本上做，返回时再映射回原文的下标。
"""
import bisect
import difflib
import re

_WORD = re.compile(r'[0-9a-z\u4e00-\u9fff]')

# (字段, 查询截断长度, 最低命中率)
QUERIES = (
    ('source', 120, 0.50),
    ('quote', 80, 0.45),
    ('action', 60, 0.30),
    ('title', 24, 0.60),
)


def _norm(text):
    """返回 (规整后的串, 每个字符对应原文下标)"""
    chars, idx = [], []
    for i, ch in enumerate(text or ''):
        low = ch.lower()
        if _WORD.match(low):
            chars.append(low)
            idx.append(i)
    return ''.join(chars), idx


def _longest(norm, start_from, query):
    # 只在 [start_from, len) 里找：把窗口交给 find_longest_match，
    # 不再先切片（长章节里每查一次都要复制一遍整段正文）
    if start_from >= len(norm) or not query:
        return None
    sm = difflib.SequenceMatcher(None, norm, query, autojunk=False)
    m = sm.find_longest_match(start_from, len(norm), 0, len(query))
    if m.size <= 0:
        return None
    return m.a, m.size


def _find(norm, idx, query, norm_from, min_ratio):
    """优先从游标往后找（保证场景顺序），找不到再全文找一次。"""
    starts = [norm_from, 0] if norm_from > 0 else [0]
    for start_from in starts:
        hit = _longest(norm, start_from, query)
        if not hit:
            continue
        pos, size = hit
        if size / len(query) < min_ratio:
            continue
        return idx[pos], idx[pos + size - 1] + 1, size / len(query)
    return None


def align(content, scenes):
    content = content or ''
    norm, idx = _norm(content)
    if not norm or not scenes:
        return {'items': [], 'covered': 0, 'matched': 0, 'total': len(scenes or [])}

    items = []
    cursor = 0          # 原文下标
    cursor_norm = 0     # 对应的规整下标
    for s in scenes:
        span = None
        for key, cap, min_ratio in QUERIES:
            q, _ = _norm(s.get(key) or '')
            if len(q) < 5:
                continue
            q = q[:cap]
            hit = _find(norm, idx, q, cursor_norm, min_ratio)
            if hit:
                span = hit + (key,)
                break
        if not span:
            items.append({'sceneId': s.get('id'), 'start': None, 'end': None,
                          'ratio': 0, 'source': None})
            continue
        start, end, ratio, source = span
        start = max(start, cursor)
        if end <= start:
            items.append({'sceneId': s.get('id'), 'start': None, 'end': None,
                          'ratio': 0, 'source': None})
            continue
        items.append({'sceneId': s.get('id'), 'start': start, 'end': end,
                      'ratio': round(ratio, 2), 'source': source})
        cursor = end
        cursor_norm = bisect.bisect_left(idx, cursor)

    matched = [x for x in items if x['start'] is not None]
    covered = sum(x['end'] - x['start'] for x in matched) / max(1, len(content))
    return {'items': items, 'covered': round(covered, 3),
            'matched': len(matched), 'total': len(scenes)}
