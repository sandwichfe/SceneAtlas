"""全文称呼检索：给「角色出场索引」和「建卡前出场预览」用，纯本地计算、不调模型。

一个角色常被多个称呼指代，name + aliases 一并参与匹配，命中的段落原文回给前端挑。
"""
import re

OCC_HIT_LIMIT = 12   # 列表页每个角色最多回多少处片段，够看就行
OCC_PAGE_SIZE = 20   # 出场片段弹窗一页给几段
OCC_WIN = 110        # 段落过长时，围绕命中点前后各取多少字
_SENT_END = '。！？!?…”」』\n'


def char_names(ch):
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


def name_pattern(names):
    """把一组称呼编成一条正则：长名字排在前面，短名字不会抢走长名字里的字。"""
    names = [n for n in (names or []) if n]
    if not names:
        return None
    return re.compile('|'.join(re.escape(n) for n in sorted(names, key=len, reverse=True)))


def occurrences(chs, name_list, offset=0, limit=None):
    """全书检索一组称呼，返回 (次数, 涉及章节, 片段, 片段总数)。

    次数按全量算；片段只留一页：列表页传 limit=None 就取前 OCC_HIT_LIMIT 处，
    弹窗翻页传 offset/limit 就取 [offset, offset+limit) 这一页（这时第四个返回值 total
    才是全量片段数，前端靠它判断还有没有下一页；列表页那两个值不用）。
    同一段原文只算一处，按 (章节, 段落起点) 去重。
    一条正则扫一遍，比「每个称呼各 count 一次、再 find 一遍」快得多。
    """
    pat = name_pattern(name_list)
    if pat is None:
        return 0, [], [], 0
    cap = OCC_HIT_LIMIT if limit is None else limit
    count, chapters, hits, total = 0, [], [], 0
    seen = set()
    for ch in chs:
        text = ch.get('content') or ''
        if not text:
            continue
        n_here = 0
        for m in pat.finditer(text):
            n_here += 1
            if limit is None and len(hits) >= cap:
                continue      # 列表页只看前 cap 处，攒够了就不必再切片段，次数照样数
            ps, pe, snip = _piece_at(text, m.start(), m.end())
            key = (ch['id'], ps)
            if not snip or key in seen:
                continue
            seen.add(key)
            # 翻页模式只收落在本页窗口里的；列表页上面已保证没攒够 cap
            if limit is None or offset <= total < offset + cap:
                hits.append({'chapterId': ch['id'], 'idx': ch['idx'], 'title': ch['title'],
                             'start': ps, 'end': pe, 'snippet': snip, 'name': m.group(0)})
            total += 1
        if n_here:
            count += n_here
            chapters.append({'id': ch['id'], 'idx': ch['idx'],
                             'title': ch['title'], 'count': n_here})
    return count, chapters, hits, total
