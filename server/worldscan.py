"""作品类型判断的抽样：开头密、中后段疏。

作品是古装还是现代、什么题材，前几章基本就交代完了，中后段只需要抽查几处确认没换世界。
抽出来的片段交给 llm.infer_world 判断，不追求覆盖全书，也不写库。
"""
from .namescan import is_body_chapter

WORLD_LEAD_CHAPTERS = 3     # 开头连抽几章
WORLD_LEAD_CHARS = 3000     # 开头每章取多少字（设定最密，给足）
WORLD_MID_POINTS = 2        # 中段抽几个点
WORLD_MID_CHARS = 1500      # 中段每处取多少字
WORLD_TAIL_CHARS = 2000     # 结尾那章取多少字


def world_samples(chs):
    """返回 [{'title', 'text'}]：开头 3 章各取一大段，中段等距抽 2 处、结尾 1 处各取一小段。"""
    # 感言/目录这类章节没有设定信息，先剔掉；剔空了就退回全量
    body = [ch for ch in chs if is_body_chapter(ch)] or list(chs)
    n = len(body)
    if not n:
        return []

    picks = [(i, WORLD_LEAD_CHARS) for i in range(min(WORLD_LEAD_CHAPTERS, n))]
    if n > WORLD_LEAD_CHAPTERS:
        span = list(range(WORLD_LEAD_CHAPTERS, n - 1))   # 中段：不含开头几章和结尾
        if span:
            k = min(WORLD_MID_POINTS, len(span))
            for j in range(k):
                # 取中段的前 1/3、2/3 落点，而不是中段的头尾（头尾离开头/结尾太近，等于没抽中间）
                idx = round((j + 1) * (len(span) - 1) / (k + 1))
                picks.append((span[idx], WORLD_MID_CHARS))
        picks.append((n - 1, WORLD_TAIL_CHARS))

    # 同一章被多条规则选中时，取更大的字数上限
    chars_of = {}
    for i, chars in picks:
        chars_of[i] = max(chars_of.get(i, 0), chars)
    return [{'title': body[i]['title'],
             'text': (body[i].get('content') or '')[:chars]}
            for i, chars in sorted(chars_of.items())]
