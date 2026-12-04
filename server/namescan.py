"""全书人物扫描的本地部分：抽样章节、启发式召回候选名、全书字面计数。

名字发现靠抽样交给模型（见 llm.scan_names / confirm_names），
出现次数靠这里的全文检索，覆盖全书且不花 token。
"""
import re
from collections import Counter

from .textindex import name_pattern

SCAN_PER_CHAPTER = 50        # 每多少章取一个采样点
SCAN_MIN_SEGMENTS = 12       # 章节少的书也至少抽这么多
SCAN_MAX_SEGMENTS = 80       # 上限：再多，命中率的提升也抵不过请求量
SCAN_SAMPLE_CHARS = 3000     # 每段只取开头多少字
SCAN_BATCH_SEGMENTS = 3      # 一次请求最多喂几段：段数少，单次思考就短，失败损失也小
SCAN_MIN_CHAPTER_CHARS = 500  # 再短的基本是封面/目录/说明，不当正文抽样
# 标题里带这些词的章节也不是正文：感言、请假条、完本后记之类
_SKIP_TITLE_WORDS = ('感言', '说明', '请假', '目录', '公告', '作品相关', '完本', '后记')


def is_body_chapter(ch):
    """是否正文章节：感言/目录/请假这类，以及短得不像正文的都不要。
    作品类型判断的抽样（worldscan）也用这个过滤，所以不写成私有。"""
    if any(w in (ch.get('title') or '') for w in _SKIP_TITLE_WORDS):
        return False
    return len(ch.get('content') or '') >= SCAN_MIN_CHAPTER_CHARS


def _scan_plan(n_chapters):
    """采样点数跟着章节数走：每 50 章一个点，夹在 12~80 之间。
    固定段数在长书上必然漏人；无上限又会把上下文撑爆，所以定上限再分批发。"""
    k = (n_chapters + SCAN_PER_CHAPTER - 1) // SCAN_PER_CHAPTER
    return max(SCAN_MIN_SEGMENTS, min(SCAN_MAX_SEGMENTS, k))


def scan_samples(chs, k=None):
    """均匀抽章节：先剔掉封面/感言/请假这类非正文，再在正文里等距取样。
    等距取到最后一章，避免样本全挤在书的前半段。"""
    body = [ch for ch in chs if is_body_chapter(ch)]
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


def guess_names(chs):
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
    # 全文计数用一条正则扫一遍，比「每个候选各 str.count 一次」快一两个数量级。
    names = [n for n, _ in raw]
    total = Counter()
    pat = name_pattern(names)
    if pat is not None:
        for ch in chs:
            total.update(m.group(0) for m in pat.finditer(ch.get('content') or ''))
    return [(n, c) for n, c in raw if total[n] <= c * SCAN_GUESS_RATIO][:SCAN_GUESS_CAP]


def count_names_in_book(names, chs):
    """全书字面计数：名字发现靠抽样，出现次数靠这一步，覆盖全书。
    名单里互为子串时（"陈平安" 和 "平安"），正则按「长名字优先」匹配，
    短名字不会把"陈平安"里的两个字也数一遍。"""
    stats = {n: {'name': n, 'count': 0, 'chapters': []} for n in names}
    pat = name_pattern(names)
    if pat is None:
        return []
    for ch in chs:
        text = ch.get('content') or ''
        if not text:
            continue
        here = Counter(m.group(0) for m in pat.finditer(text))
        for n, c in here.items():
            stats[n]['count'] += c
            stats[n]['chapters'].append({'idx': ch['idx'], 'title': ch['title'], 'count': c})
    items = [v for v in stats.values() if v['count']]
    for v in items:
        v['chapters'].sort(key=lambda x: x['idx'])
    return sorted(items, key=lambda x: -x['count'])
