"""云端 AI：角色抽取与场景抽取（提示词与前端 v1 保持一致）。"""
import json
import re
import time

import httpx


def _flat_text(v):
    """模型偶尔把单值字段写成数组 / 对象，统一压成一行文本。"""
    if v is None:
        return ''
    if isinstance(v, str):
        return v.strip()
    if isinstance(v, (list, tuple)):
        parts = [_flat_text(x) for x in v]
        return ' · '.join(p for p in parts if p)
    if isinstance(v, dict):
        return _flat_text([x for x in v.values()])
    return str(v).strip()


def _flat_list(v):
    """字符串 / 数组都收成干净的字符串数组。"""
    if v is None:
        return []
    if isinstance(v, str):
        items = re.split(r'[、,，;；/|\n]+', v)
    elif isinstance(v, (list, tuple)):
        items = []
        for x in v:
            if isinstance(x, dict):
                x = x.get('name') or x.get('title') or _flat_text(x)
            items.append(_flat_text(x))
    elif isinstance(v, dict):
        items = [_flat_text(v)]
    else:
        items = [str(v)]
    return [i for i in (x.strip() for x in items if isinstance(x, str)) if i]

CHAR_SYS = """你是小说人物资料整理员。你的输出必须是合法 JSON，不要任何解释文字。
你只根据文本已有信息描写人物，缺的细节按人物设定合理补全，但绝不能与文本冲突。
禁止使用"英俊""气质非凡""倾国倾城"这类无法转化为画面的词。"""

CHAR_USER = """以下是小说开头片段。提取其中出场的人物（含被提及但会进入画面的主要人物），输出 JSON：

{"characters":[{"name":"","role":"主角|配角|次要","appearance":"","wardrobe":"","props":[],"description":"","promptEn":"","promptZh":""}]}

字段要求：
- name：文本中最常用的称呼，不要加称号后缀
- appearance：年龄感、发型发色、脸型、肤色、身高体型、显著特征（疤/痣/眼镜/纹身）
- wardrobe：常穿服装的款式、颜色、材质
- props：标志性随身道具
- description：60-120 字中文，第三人称，把 appearance/wardrobe/props 揉成一段，具体到能画出来
- promptEn：description 的英文版，40-80 words，逗号分隔的短语，只写外观，不写动作和场景
- promptZh：description 的中文出图串，45-90 字，逗号分隔的外观短语（如"三十岁男性, 短黑发, 深灰呢子大衣, 细框眼镜"），与 promptEn 同内容，只写外观，不写动作和场景
- 主角排最前，最多 12 人

小说片段：
%s"""

SCENE_SYS = """你是小说分镜师。把一章正文拆成可以拍出来的镜头，输出合法 JSON，不要任何解释。
每个场景都是一个独立镜头，画面的主体是"人"：人在做什么、和谁互动。
地点与时间只是人物的容器，不要写成没人物的空景。
正文是按行编号给的，行首的 [n] 是行号，不是正文内容。每个镜头都要标出它依据的原文行号。
原文里的细节就是这一镜的血肉：衣服的款式颜色材质、身体的姿态与轮廓、手在哪、表情、道具、陈设与光线，都要落进画面描述，不许压成一句概况。
action / promptEn / promptZh 只写摄影机拍得到的东西，禁止心理描写。"""

SCENE_USER = """章节标题：{title}

{part_note}章节正文（每行一个自然段，行首 [n] 是行号，不属于正文）：
{body}

把这段拆成场景。命中任意一条就切一刀：
- 时间跳转（第二天/三日后/入夜/翌晨）或地点转换（回到住处/进了城门/推开门/换房间）
- 在场人物整体更换，或者谈话对象换了人、主客关系变了
- 一段对话里动作阶段推进了：从说话到动手、从靠近到贴住、从站着到坐下/躺下、从争执到沉默
- 明显分隔符

数量按篇幅给：每 400-600 字至少 1 个场景，长对话只要人物位置、距离、动作有明显推进就再拆一个。这一段通常 4-10 个，够用就好，不要重复同一画面。

输出 JSON：
{{"scenes":[{{"from":1,"to":2,"title":"","place":"","time":"","characters":[],"action":"","mood":"","shot":"","keyObjects":[],"quote":"","promptEn":"","promptZh":""}}]}}

字段要求：
- from / to：这一镜对应的原文行号区间，整数、含两端、from ≤ to。必须覆盖描写同一个画面的完整段落（比如人物的外貌、衣着、姿态与紧接着的动作要一起包进来），一般 1-4 行；相邻场景不要重叠，按原文顺序从左往右，尽量把全文铺满。action 和 promptEn 只能依据这个区间里的内容，不许引入区间外的情节
- title：4-8 字小标题，点出这一镜里人与人的关键动作，如"抵在门边""替他擦手"
- place：具体地点 + 内景/外景，如"老城区公寓 · 内景"
- time：时段与环境，如"深夜 · 暴雨"
- characters：这一镜里出现的人，优先用名单里的名字：{names}；正文里有但名单没有的，照原文写名字
- action：2-4 句、80-140 字。必须写人：谁在做什么、两个人的相对位置与朝向、距离远近、手和身体在哪、有没有接触、视线落在谁身上。双人场景要写清 A 对 B 做了什么、B 如何反应。单人场景写清姿态以及与环境的接触（扶着门框、坐在床沿、背靠墙）。禁止"意识到/想起/决定/仿佛"这类心理描写
- 原文细节：from-to 区间里写到的可见细节必须一条条落进 action 和两条出图串——衣服的款式颜色材质（白衬衫、职业套裙、黑丝）、身体的姿态与轮廓、头发、表情、手在做什么、手里的东西、环境陈设与光线来源。不许把一个人抹平成"一个女人""一个男人""有人"，也不许把三四行原文压成一句概况；原文写得细，你就写细，宁可写满字数上限，也不要写空泛的短句
- 禁止省略：任何字段里都不许出现"……""…""等等""之类""若干"，也不许用"等细节"一笔带过；写不全就把原文里的名词直接搬进来
- mood：2-3 个情绪词
- shot：格式"景别 · 机位 · 构图"；双人互动优先用关系镜头（过肩 / 双人对角 / 一前一后虚实）
- keyObjects：画面里的关键道具，以及人物此刻正在使用、触碰的东西
- quote：从 from-to 区间里挑一句最有画面感的原文，逐字照抄，不超过 30 字
- promptEn：90-130 words 的英文绘图描述，内容严格来自 from-to 区间，必须包含：主体人物的动作 + 与谁或什么互动 + 姿态朝向 + 原文里的服装与身体细节 + 关键道具 + 环境 + 光线 + 景别与构图。不要写人物长相（长相由角色卡提供），不要写 cinematic 这类风格词，不要用 etc. 略过细节
- promptZh：promptEn 的中文版，90-140 字，逗号分隔的短语，与 promptEn 一一对应：动作 + 互动 + 姿态朝向 + 原文里的服装与身体细节 + 道具 + 环境 + 光线 + 景别构图。同样不写人物长相、不写风格词、不用省略号
- action / promptEn / promptZh 三个字段，每个场景都必须写满，promptZh 绝不允许留空"""


class LLMError(Exception):
    pass


def _note(progress, msg):
    """把调用进度喂给上层（前端轮询显示），出错也不能影响主流程。"""
    if not progress:
        return
    try:
        progress(msg)
    except Exception:
        pass


def _endpoint_name(llm):
    try:
        return _endpoint(llm)
    except Exception:
        return '(未配置 Base URL)'


def _base(llm):
    base = (llm.get('baseUrl') or '').rstrip('/')
    if not base:
        raise LLMError('还没配置 AI 接口的 Base URL')
    return base


def _endpoint(llm):
    return _base(llm) + '/chat/completions'


def _headers(llm):
    h = {'Content-Type': 'application/json'}
    if llm.get('apiKey'):
        h['Authorization'] = 'Bearer ' + llm['apiKey']
    return h


def parse_loose(text):
    t = (text or '').strip()
    if t.startswith('```'):
        t = t.split('\n', 1)[1] if '\n' in t else t
        t = t.rsplit('```', 1)[0]
    t = t.strip()
    start = -1
    for i, ch in enumerate(t):
        if ch in '[{':
            start = i
            break
    if start < 0:
        raise LLMError('AI 响应里没有 JSON')
    t = t[start:]
    depth, in_str, esc, end = 0, False, False, -1
    for i, ch in enumerate(t):
        if in_str:
            if esc:
                esc = False
            elif ch == '\\':
                esc = True
            elif ch == '"':
                in_str = False
        elif ch == '"':
            in_str = True
        elif ch in '[{':
            depth += 1
        elif ch in ']}':
            depth -= 1
            if depth == 0:
                end = i + 1
                break
    body = t[:end] if end > 0 else t
    try:
        return json.loads(body)
    except Exception:
        import re
        body = re.sub(r',\s*([\]}])', r'\1', body)
        return json.loads(body)


async def chat(llm, messages, temperature=0.3, max_tokens=8192, force_json=True):
    body = {
        'model': llm.get('model'),
        'messages': messages,
        'temperature': temperature,
        'max_tokens': max_tokens,
    }
    headers = _headers(llm)

    async with httpx.AsyncClient(timeout=180) as cli:
        if force_json:
            body['response_format'] = {'type': 'json_object'}
        r = await cli.post(_endpoint(llm), json=body, headers=headers)
        if r.status_code >= 400 and force_json:
            body.pop('response_format', None)
            r = await cli.post(_endpoint(llm), json=body, headers=headers)
        if r.status_code >= 400 and body.get('max_tokens', 0) > 4096:
            # 有些兼容网关卡 4096 输出上限
            body['max_tokens'] = 4096
            r = await cli.post(_endpoint(llm), json=body, headers=headers)
        if r.status_code >= 400:
            raise LLMError('AI 接口 %s：%s' % (r.status_code, r.text[:300]))
        data = r.json()

    try:
        return data['choices'][0]['message']['content']
    except Exception:
        raise LLMError('AI 返回格式异常：%s' % json.dumps(data, ensure_ascii=False)[:300])


async def _tiny_chat(cli, llm):
    """最小对话探活：有的兼容网关没有 /models，用它确认 Key 和连通性"""
    if not llm.get('model'):
        raise LLMError('该接口没有 /models，请先手动填一个模型名再测')
    body = {
        'model': llm['model'],
        'messages': [{'role': 'user', 'content': 'ping'}],
        'max_tokens': 1,
    }
    r = await cli.post(_endpoint(llm), json=body, headers=_headers(llm))
    if r.status_code >= 400:
        raise LLMError('AI 接口 %s：%s' % (r.status_code, r.text[:300]))


async def probe(llm):
    """测试连接 + 拉模型列表，返回 (models, note)"""
    base = _base(llm)
    headers = _headers(llm)
    try:
        async with httpx.AsyncClient(timeout=30) as cli:
            r = await cli.get(base + '/models', headers=headers)
            if r.status_code in (404, 405):
                await _tiny_chat(cli, llm)
                return [], '该接口没有 /models，已用一次极小的对话请求确认连通'
            if r.status_code >= 400:
                raise LLMError('AI 接口 %s：%s' % (r.status_code, r.text[:300]))
            data = r.json()
    except httpx.TimeoutException:
        raise LLMError('连接超时：%s' % base)
    except httpx.HTTPError as e:
        raise LLMError('连不上 %s：%s' % (base, e))

    items = data.get('data') if isinstance(data, dict) else data
    models, seen = [], set()
    for it in (items or []):
        mid = str((it.get('id') if isinstance(it, dict) else it) or '').strip()
        if mid and mid not in seen:
            seen.add(mid)
            models.append(mid)
    if not models:
        raise LLMError('接口通了但没返回模型列表，确认 Base URL 里要不要带 /v1')
    return models, ''


def _blocks(text):
    """按空行切块，返回 [(start, end)]"""
    out, i, n = [], 0, len(text)
    while i < n:
        j = text.find('\n\n', i)
        if j < 0:
            out.append((i, n))
            break
        out.append((i, j))
        i = j + 2
    return out


def _cut(start, end, size):
    """超长片段按 size 硬切"""
    while end - start > size:
        yield start, start + size
        start += size
    if end > start:
        yield start, end


def _unit_spans(text, size):
    """把正文拆成不超过 size 的片段，返回精确的 (start, end)：空行 → 单行 → 句子 → 硬切。"""
    for b_start, b_end in _blocks(text):
        if not text[b_start:b_end].strip():
            continue
        if b_end - b_start <= size:
            yield b_start, b_end
            continue
        pos = b_start
        while pos < b_end:
            nl = text.find('\n', pos, b_end)
            line_end = b_end if nl < 0 else nl
            if text[pos:line_end].strip():
                if line_end - pos <= size:
                    yield pos, line_end
                else:
                    last = pos
                    for m in re.finditer(r'[。！？!?；;\n]', text[pos:line_end]):
                        seg_end = pos + m.end()
                        if seg_end > last:
                            for seg in _cut(last, seg_end, size):
                                yield seg
                        last = seg_end
                    if last < line_end:
                        for seg in _cut(last, line_end, size):
                            yield seg
            pos = line_end + 1


def chunks_with_spans(text, size=2600):
    """把正文切成不超过 size 的块，返回 [(start, end)]。

    text[start:end] 就是一块原文（精确切片），这样才能把模型给的行号
    换算回原文里的字符位置。很多 txt 只有单换行、没有空行，所以按
    空行 → 单行 → 句子 → 硬切 逐级降级。
    """
    text = (text or '').replace('\r\n', '\n')
    if not text.strip():
        return []
    if len(text) <= size:
        return [(0, len(text))]
    out = []
    start = end = None
    for u_start, u_end in _unit_spans(text, size):
        if start is None:
            start, end = u_start, u_end
        elif u_end - start > size:
            out.append((start, end))
            start, end = u_start, u_end
        else:
            end = u_end
    if start is not None:
        out.append((start, end))
    return out or [(0, len(text))]


def chunk_text(text, size=2600):
    t = (text or '').replace('\r\n', '\n')
    return [t[a:b] for a, b in chunks_with_spans(t, size)]


def _number_lines(chunk):
    """给每行加 [n] 前缀，返回 (带行号的文本, 每行的 (start, end) 偏移)。"""
    lines = chunk.split('\n')
    parts, spans = [], []
    pos = 0
    for i, line in enumerate(lines, 1):
        spans.append((pos, pos + len(line)))
        parts.append('[%d] %s' % (i, line))
        pos += len(line) + 1
    return '\n'.join(parts), spans


def _as_int(v):
    if isinstance(v, bool):
        return None
    if isinstance(v, int):
        return v
    if isinstance(v, float):
        return int(v)
    m = re.search(r'-?\d+', str(v or ''))
    return int(m.group(0)) if m else None


async def extract_characters(llm, sample_text):
    content = await chat(llm, [
        {'role': 'system', 'content': CHAR_SYS},
        {'role': 'user', 'content': CHAR_USER % sample_text},
    ], temperature=0.2)
    data = parse_loose(content)
    items = data if isinstance(data, list) else data.get('characters', [])
    out = []
    for c in items:
        if not c or not c.get('name'):
            continue
        out.append({
            'name': str(c['name']).strip(),
            'role': c.get('role') or '配角',
            'appearance': c.get('appearance') or '',
            'wardrobe': c.get('wardrobe') or '',
            'props': c.get('props') if isinstance(c.get('props'), list) else [],
            'description': c.get('description') or '',
            'promptEn': c.get('promptEn') or '',
            'promptZh': c.get('promptZh') or '',
        })
    return out


# ---------------- 出图串补写 ----------------
# 模型常在后几个场景偷懒：promptZh 直接留空，或者把整整一段原文压成一句概括。
# 抽出场景后再单独发一次请求，把不合格的出图串按原文细节重新写满。

_OMIT_RE = re.compile(r'……|…|等等|之类|若干|\.\.\.|\betc\.', re.I)

PROMPT_SYS = """你是绘图提示词写手。输出必须是合法 JSON，不要任何解释文字。
你的任务是把镜头说明扩写成可以直接拿去出图的中英文提示词。
原文里的可见细节必须全部保留：衣服的款式颜色材质、身体的姿态与轮廓、手的位置、道具、环境陈设、光线。
禁止把人抹平成"一个女人""一个男人"，禁止用"……""等""之类"省略细节。"""

PROMPT_USER = """下面每个镜头都给了 action（画面动作）、place / time（地点时段）、shot（镜头）、keyObjects（道具）和 source（这一镜锚定的原文）。
为每个镜头写两条出图串，内容只能来自 source 和 action，不许编区间外的情节。

{{"items":[{{"i":0,"promptZh":"","promptEn":""}}]}}

字段要求：
- promptZh：中文，90-140 字，逗号分隔的短语。顺序是：人物动作 + 与谁或什么互动 + 姿态朝向 + source 里的服装与身体细节 + 关键道具 + 环境 + 光线 + 景别与构图。source 写到的细节（衬衫的轮廓、套裙的剪裁、黑丝、手里的手机、坐在哪）必须逐条落地，不许换成笼统说法，宁可写满字数上限
- promptEn：和 promptZh 同内容的英文版，90-130 words，短语式，不要用 etc. 略过细节
- 两条都不写人物长相（长相由角色卡提供）、不写 cinematic 这类风格词、不写心理活动
- 任何一个镜头都不许留空，也不许出现"……""等""之类"

镜头：
{items}"""


def _weak_prompt(text, min_len):
    """空、太短、或者拿省略号糊过去的出图串都算不合格"""
    t = (text or '').strip()
    if len(t) < min_len:
        return True
    return bool(_OMIT_RE.search(t))


def _prompt_payload(scenes, idxs):
    items = []
    for i in idxs:
        s = scenes[i]
        items.append({
            'i': i,
            'action': s.get('action') or '',
            'place': s.get('place') or '',
            'time': s.get('time') or '',
            'shot': s.get('shot') or '',
            'keyObjects': s.get('keyObjects') or [],
            'source': (s.get('source') or '')[:600],
        })
    return items


async def fill_prompts(llm, scenes, force=False, batch=5, progress=None):
    """补写场景的中英出图串，返回 {场景下标: {promptZh / promptEn}}。

    force=True 时不论原来写没写都重写，用来把被压成概括的旧数据重新铺开。
    """
    need = {}
    for i, s in enumerate(scenes):
        not_zh = force or _weak_prompt(s.get('promptZh'), 55)
        not_en = force or _weak_prompt(s.get('promptEn'), 140)
        if not_zh or not_en:
            need[i] = (not_zh, not_en)

    todo = list(need)
    filled = {}
    if not todo:
        _note(progress, '出图串检查：%d 个场景都合格，跳过补写' % len(scenes))
        return {}
    rounds = (len(todo) + batch - 1) // batch
    _note(progress, '出图串补写：%d/%d 个场景不合格，分 %d 批串行补（每批 %d 个）'
          % (len(todo), len(scenes), rounds, batch))
    for k in range(0, len(todo), batch):
        idxs = todo[k:k + batch]
        r = k // batch + 1
        body = json.dumps(_prompt_payload(scenes, idxs), ensure_ascii=False, indent=1)
        _note(progress, '补写 %d/%d 批 · 发送场景 %s …'
              % (r, rounds, ','.join('#%d' % (i + 1) for i in idxs)))
        t0 = time.time()
        before = len(filled)
        try:
            raw = await chat(llm, [
                {'role': 'system', 'content': PROMPT_SYS},
                {'role': 'user', 'content': PROMPT_USER.format(items=body)},
            ], temperature=0.4, max_tokens=4096)
            data = parse_loose(raw)
        except Exception as e:
            _note(progress, '补写 %d/%d 批 · 失败：%s' % (r, rounds, e))
            continue
        arr = data if isinstance(data, list) else (data.get('items') or data.get('scenes') or [])
        for it in arr:
            if not isinstance(it, dict):
                continue
            i = _as_int(it.get('i', it.get('index')))
            if i not in need:
                continue
            want_zh, want_en = need[i]
            patch = filled.setdefault(i, {})
            zh = _flat_text(it.get('promptZh'))
            en = _flat_text(it.get('promptEn'))
            if want_zh and not _weak_prompt(zh, 40):
                patch['promptZh'] = zh
            if want_en and len(en.split()) >= 25:
                patch['promptEn'] = en
        _note(progress, '补写 %d/%d 批 · 补回 %d 个场景（%.1fs）'
              % (r, rounds, len(filled) - before, time.time() - t0))
    return {i: p for i, p in filled.items() if p}


async def extract_scenes(llm, chapter, character_names, progress=None):
    names = '、'.join(character_names) or '（暂无名单，按正文中的称呼填）'
    content = (chapter.get('content') or '').replace('\r\n', '\n')
    spans = chunks_with_spans(content)
    _note(progress, '接口 %s · 模型 %s' % (_endpoint_name(llm), llm.get('model') or '(未填)'))
    _note(progress, '正文 %d 字，切成 %d 段；串行调用，一段返回后才发下一段'
          % (len(content), len(spans)))
    picked = []
    for i, (c_start, c_end) in enumerate(spans):
        chunk = content[c_start:c_end]
        numbered, line_spans = _number_lines(chunk)
        note = ''
        if len(spans) > 1:
            note = ('注意：这是本章正文的第 %d/%d 段，只处理这一段里的事件，'
                    '不要补全、不要与前文重复。\n\n' % (i + 1, len(spans)))
        _note(progress, '第 %d/%d 段 · 发送 %d 字，等待模型返回 …'
              % (i + 1, len(spans), len(numbered)))
        t0 = time.time()
        try:
            raw = await chat(llm, [
                {'role': 'system', 'content': SCENE_SYS},
                {'role': 'user', 'content': SCENE_USER.format(
                    title=chapter['title'], part_note=note, body=numbered, names=names)},
            ], temperature=0.45)
            data = parse_loose(raw)
        except Exception as e:
            _note(progress, '第 %d/%d 段 · 失败：%s' % (i + 1, len(spans), e))
            raise
        arr = data if isinstance(data, list) else data.get('scenes', [])
        kept = 0
        for s in arr:
            if s and (s.get('action') or s.get('title')):
                picked.append((s, c_start, line_spans))
                kept += 1
        _note(progress, '第 %d/%d 段 · 返回 %d 字，拆出 %d 个镜头（%.1fs）'
              % (i + 1, len(spans), len(raw or ''), kept, time.time() - t0))

    _note(progress, '切分完成：共 %d 个场景，开始核对出图串' % len(picked))

    out = []
    for i, (s, c_start, line_spans) in enumerate(picked):
        a = _as_int(s.get('from', s.get('startLine')))
        b = _as_int(s.get('to', s.get('endLine')))
        src_start = src_end = None
        source = ''
        if line_spans and a is not None:
            a = max(1, min(a, len(line_spans)))
            b = max(a, min(b or a, len(line_spans)))
            src_start = c_start + line_spans[a - 1][0]
            src_end = c_start + line_spans[b - 1][1]
            source = content[src_start:src_end].strip()
        out.append({
            'order': i,
            'title': _flat_text(s.get('title')) or '场景 %d' % (i + 1),
            'place': _flat_text(s.get('place')),
            'time': _flat_text(s.get('time')),
            'characters': _flat_list(s.get('characters')),
            'action': _flat_text(s.get('action')),
            'mood': _flat_text(s.get('mood')),
            'shot': _flat_text(s.get('shot')),
            'keyObjects': _flat_list(s.get('keyObjects')),
            'quote': _flat_text(s.get('quote')),
            'promptEn': _flat_text(s.get('promptEn')),
            'promptZh': _flat_text(s.get('promptZh')),
            'source': source,
            'srcStart': src_start,
            'srcEnd': src_end,
        })

    try:
        patch = await fill_prompts(llm, out, progress=progress)
    except Exception as e:
        _note(progress, '出图串补写整体失败：%s' % e)
        patch = {}
    for i, p in patch.items():
        out[i].update(p)
    return out


# ---------------- 独立提示词台 ----------------
# 不导入项目、不落库：粘一段正文进来，直接拆镜头 + 写中英出图串，用来快速试模型和调提示词。

LAB_SYS = """你是小说分镜师兼绘图提示词写手。输出必须是合法 JSON，不要任何解释文字。
每个镜头的主体都是"人"：谁在做什么、和谁互动、手和身体在哪、表情如何。地点与光线只是容器，不要写成没人物的空景。
action / promptZh / promptEn 只写摄影机拍得到的东西，禁止"意识到""想起""决心"这类心理描写。"""

LAB_USER = """把下面这段小说原文拆成 {limit} 个镜头，并为每个镜头写出可以直接出图的中英提示词。

原文：
{body}

输出 JSON：
{{"scenes":[{{"title":"","place":"","time":"","characters":[],"action":"","shot":"","keyObjects":[],"promptZh":"","promptEn":""}}]}}

字段要求：
- title：4-8 字，点出这一镜里人与人的关键动作，如"抵在门边"
- place：具体地点 + 内景/外景；time：时段与环境
- characters：这一镜里出现的人，用原文里的称呼
- action：80-140 字。写清谁在做什么、两个人的相对位置与朝向、距离远近、手和身体在哪、有没有接触、视线落在谁身上
- shot：格式"景别 · 机位 · 构图"，双人互动优先关系镜头（过肩 / 双人对角）
- keyObjects：画面里的关键道具，以及人物正在使用、触碰的东西
- promptZh：90-140 字，逗号分隔的短语，顺序是：主体动作 + 与谁或什么互动 + 姿态朝向 + 原文里的服装与身体细节 + 关键道具 + 环境 + 光线 + 景别构图
- promptEn：promptZh 的英文版，90-130 words，短语式，不要用 etc. 略过细节
- 两条提示词都不写人物长相、不写 cinematic 这类风格词（风格词由前端统一拼接）、不许用"……""等""之类"省略细节
- 每个镜头都必须写满，promptZh / promptEn 绝不允许留空"""


async def quick_prompts(llm, text, limit=4, progress=None):
    """一次性把一段正文拆成镜头并写出中英出图串。不碰数据库。"""
    text = (text or '').strip()
    if not text:
        raise LLMError('先粘一段小说正文')
    try:
        limit = int(limit)
    except (TypeError, ValueError):
        limit = 4
    limit = max(1, min(limit, 8))

    _note(progress, '接口 %s · 模型 %s' % (_endpoint_name(llm), llm.get('model') or '(未填)'))
    _note(progress, '正文 %d 字，目标 %d 个镜头，单次请求等待模型返回 …' % (len(text), limit))
    t0 = time.time()
    raw = await chat(llm, [
        {'role': 'system', 'content': LAB_SYS},
        {'role': 'user', 'content': LAB_USER.format(limit=limit, body=text[:4000])},
    ], temperature=0.5, max_tokens=4096)
    _note(progress, '返回 %d 字，解析中（%.1fs）' % (len(raw or ''), time.time() - t0))
    data = parse_loose(raw)
    arr = data if isinstance(data, list) else (data.get('scenes') or data.get('items') or [])

    out = []
    for s in arr:
        if not isinstance(s, dict):
            continue
        if not (s.get('action') or s.get('promptZh') or s.get('promptEn')):
            continue
        out.append({
            'title': _flat_text(s.get('title')) or '镜头 %d' % (len(out) + 1),
            'place': _flat_text(s.get('place')),
            'time': _flat_text(s.get('time')),
            'characters': _flat_list(s.get('characters')),
            'action': _flat_text(s.get('action')),
            'shot': _flat_text(s.get('shot')),
            'keyObjects': _flat_list(s.get('keyObjects')),
            'promptZh': _flat_text(s.get('promptZh')),
            'promptEn': _flat_text(s.get('promptEn')),
        })
    _note(progress, '得到 %d 个镜头（总耗时 %.1fs）' % (len(out), time.time() - t0))
    if not out:
        raise LLMError('模型没有返回可用的镜头，换个模型或把正文粘长一点再试')
    return out
