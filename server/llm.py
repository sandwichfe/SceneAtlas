"""云端 AI：角色抽取与场景抽取（提示词与前端 v1 保持一致）。"""
import asyncio
import json
import re
import time

import httpx

# 模型偶尔在 JSON 里留个尾逗号，解析失败时先去掉再试一次
_TRAILING_COMMA = re.compile(r',\s*([\]}])')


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
{{body}}"""

# 角色外观补写：用户在角色卡里挑了几段原文，只根据这几段归纳外观。
# 和上面的人物抽取不同，这里不允许补全：片段没写到的项留空，
# 前端按「只补空字段」写回，避免覆盖已经定稿的外观串。
# 这两段暂不进「设置 · 抽取提示词」：设置页保存时会整体重建 prompts 对象，
# 没登记的 key 会被一并清掉，等设置页改成动态渲染再放进去。
CHAR_FILL_SYS = """你是小说人物资料整理员。只能使用给定片段里已有的信息，不许凭空添加。
输出必须是合法 JSON，不要任何解释文字。"""

CHAR_FILL_USER = """下面是一个角色在原文里的几段描写。归纳出可以直接用于画图的外观设定。

角色名：{{name}}

原文片段：
{{body}}

输出 JSON：
{"appearance":"","wardrobe":"","props":[],"description":"","promptEn":"","promptZh":""}

字段要求：
- 片段里没写到的项一律留空（props 留空数组），不要按常理编造
- 几段之间说法冲突时，以后出现的为准
- appearance：年龄感、发型发色、脸型、肤色、身高体型、显著特征
- wardrobe：服装的款式、颜色、材质
- props：标志性随身道具
- description：60-120 字中文，第三人称，把 appearance/wardrobe/props 揉成一段
- promptZh：45-90 字中文出图串，逗号分隔的外观短语，只写外观、不写动作和场景
- promptEn：promptZh 对应的英文，40-80 words，短语式
- 不用"英俊""气质非凡"这类无法转化为画面的词"""


# 作品类型：一本书一个粗标签（古装 / 现代 / 民国 / 科幻），中英各一份。
# 只说大类，不写具体建筑、道具、服装款式——写细了反而把出图框死。
# 由「作品库 → 类型 → 分析正文」触发：worldscan 按全书抽样（开头密、中后段疏），
# 这里只负责判断类型；存到作品上后，抽场景/抽人物/补写都作为上下文带上，
# 出图时拼在风格词后面，给模型一个时代基调就够了。
# 和 CHAR_FILL 一样属于内部模板：不进「设置 · 抽取提示词」，也不进 DEFAULT_PROMPTS。
WORLD_FIELDS = ('era', 'eraEn')

WORLD_SYS = """你是小说分类员。只判断作品的大类，输出合法 JSON，不要任何解释文字。"""

WORLD_USER = """下面是同一本小说开头、中间、结尾抽出的几段正文。判断这是哪一类小说，只给粗标签。

正文：
{{body}}

输出 JSON：
{"era":"","eraEn":""}

字段要求：
- era：6-12 字的类型标签，从「古代仙侠 / 古代武侠 / 古代言情 / 古代宫廷 / 民国 / 现代都市 / 现代校园 / 现代职场 / 未来科幻 / 末世」里挑最贴近的一个，可以组合（如"古代仙侠"）
- eraEn：对应的英文类型词，3-6 个单词，如 "ancient Chinese xianxia fantasy"、"modern urban romance"、"republic-era China"
- 以多数片段为准，开头几段通常交代得最清楚；只出现一次的说法不算
- 只判断大类：不要写具体建筑、陈设、服装款式和颜色，写细了会限制出图
- 拿不准就在上述标签里挑最接近的，不要写"无法判断"，也不要写一句话描述"""


def world_block(world):
    """作品类型 → 给模型看的设定块；没设过就返回空串。"""
    if not isinstance(world, dict):
        return ''
    era = str(world.get('era') or '').strip()
    if not era:
        return ''
    return '【作品设定 · 全书统一，必须遵守】\n作品类型：%s\n\n' % era


# 人物扫描：只让模型从抽样片段里挑名字，输出极短。
# 频次不靠模型，拿到名单后在全书正文里做字面计数，覆盖率和精度都靠这一步。
SCAN_SYS = """你是小说人物识别员。只能使用给定片段里出现的信息，输出合法 JSON。
不要复述片段原文，不要点评，不要解释，直接给 JSON。"""

SCAN_USER = """下面是同一本小说不同章节的片段。找出其中出现或被提到的人物名字。

输出 JSON：
{"names":["名字", ...]}

要求：
- 只写人名，2-4 字；去掉"先生""小姐""大人""前辈"这类称呼后缀
- 不要泛称、代词和描述性指代：众人、他、女人、老者、看门汉子、满头霜白的老头 都不算
- 同一个人的不同叫法只留最完整的一个
- 片段里没出现过的人不要写；拿不准是不是人名就别写
- 最多 80 个

片段：
{{body}}"""


async def scan_names(llm, samples, progress=None):
    """samples: [{'title':..., 'text':...}]，返回去重后的人名列表。"""
    body = '\n\n'.join('【%s】\n%s' % (s.get('title') or '', s.get('text') or '') for s in samples)
    _note(progress, '扫描 %d 段样本，共 %d 字' % (len(samples), len(body)))
    content = await chat(llm, [
        {'role': 'system', 'content': SCAN_SYS},
        {'role': 'user', 'content': _fill(SCAN_USER, '人物扫描', body=body)},
    # 思考也算在 max_tokens 里，给足额度；批小 + 逐段重试兜住跑飞的情况
    ], temperature=0.1, max_tokens=16384)
    data = parse_loose(content)
    raw = data.get('names') if isinstance(data, dict) else data
    out = []
    for n in (raw or []):
        n = str(n or '').strip()
        # 描述性指代（"满头霜雪的老头"）含"的"，直接扔掉
        if 2 <= len(n) <= 5 and '的' not in n and n not in out:
            out.append(n)
    _note(progress, '模型给出 %d 个候选名字' % len(out))
    return out


# 启发式召回会把「缓缓」「点了点头」这类短语一起抓进来，让它过一遍模型剔除。
# 输入是几百个词的短列表，输出只有名字，成本可以忽略。
SCAN_CONFIRM_USER = """下面是从小说里按「名字 + 说话动词」自动抓出来的候选词，里面混着副词、动作短语和普通名词。

只挑出真正的人物名字，输出 JSON：
{"names":["..."]}

判断标准：
- 像人的姓名或固定称呼：陈平安、宋集薪、老周、阿良
- 副词和动作（缓缓、淡淡、轻轻、点了点头）、普通名词（视线、声音、院子）都不算
- 拿不准的不要写

候选：
{{body}}"""


async def confirm_names(llm, words):
    """把启发式抓到的候选词过一遍模型，剔除不是人名的。"""
    if not words:
        return []
    content = await chat(llm, [
        {'role': 'system', 'content': SCAN_SYS},
        {'role': 'user', 'content': _fill(SCAN_CONFIRM_USER, '人物确认', body='、'.join(words))},
    # 和 scan_names 一样：思考计入额度，给足；调用方按批切好候选，单批不会太长
    ], temperature=0.1, max_tokens=16384)
    data = parse_loose(content)
    raw = data.get('names') if isinstance(data, dict) else data
    return [str(n or '').strip() for n in (raw or []) if str(n or '').strip()]


SCENE_SYS = """你是小说分镜师。把一章正文切成连贯的镜头，输出合法 JSON，不要任何解释。
每个镜头的主体都是"人"：谁在做什么、和谁互动。地点与时间只是背景，不要写成没人物的空景。
景别跟着原文的身体范围走：原文写到脚、鞋袜、裙摆、全身打扮，就要拍到全身，不能只拍上半身；只写脸和神情才用特写。
正文每行开头的 [n] 是行号，不是正文内容。
用词尽量贴着原文：原文怎么称呼、怎么描写，就怎么写，只补画面必需的信息，不要换一套说法重写。
action / promptEn / promptZh 只写摄影机拍得到的东西，禁止心理描写。"""

SCENE_USER = """章节标题：{{title}}

{{part_note}}章节正文（每行一个自然段，行首 [n] 是行号，不属于正文）：
{{body}}

把这段切成镜头。只在下面几种情况切一刀：
- 时间跳转或地点转换
- 在场的人整体更换，或者谈话对象换了人
- 动作阶段推进：从说话到动手、从站着到坐下、从靠近到贴住
- 原文有明显分隔

数量够用就好：每 400-600 字 1 个，一段通常 3-8 个，不要为同一个画面重复切。

输出 JSON：
{"scenes":[{"from":1,"to":2,"title":"","place":"","time":"","characters":[],"action":"","mood":"","shot":"","keyObjects":[],"quote":"","promptEn":"","promptZh":""}]}

字段要求：
- from / to：原文行号区间，整数、含两端、from ≤ to。覆盖同一个画面的完整描述（外貌、衣着、姿态和紧接着的动作要包在一起），一般 1-4 行；相邻镜头不重叠，从左往右把全文铺满。内容只能来自这个区间
- title：4-8 字，点出这一镜里人与人的关键动作，如"抵在门边""替他擦手"
- place：具体地点 + 内景/外景，如"老城区公寓 · 内景"
- time：时段与环境，如"深夜 · 暴雨"
- characters：优先用名单里的名字：{{names}}；名单没有的照原文写
- action：40-80 字。以原文动作为主，写清谁在做什么、两个人的相对位置和距离、手在哪、有没有接触。禁止"意识到/想起/决定/仿佛"这类心理描写
- mood：2-3 个情绪词
- shot：景别 · 机位 · 构图。景别只能从「远景 / 全景 / 全身 / 中景 / 近景 / 特写」里选，按原文里人物露到哪来定，不要一律给中景：
  原文写到脚、赤足、鞋袜、裙摆、小腿、全身打扮，或者走、跑、跪、坐 → 全景或全身；
  原文只写上半身、手、脸、神情 → 中景、近景或特写；
  这一镜原文主要在写环境陈设 → 远景，人照旧在画面里，只是小；
  双人有接触、对话、对峙时才用过肩 / 双人对角这类关系镜头
- keyObjects：画面里的关键道具，以及人物正在使用、触碰的东西
- quote：区间里最有画面感的一句原文，逐字照抄，不超过 30 字
- promptZh：60-100 字，逗号分隔的短语。以 quote 和原文为骨架，只补画面必需的信息：人物动作 + 相对位置 + 原文写到的服装与姿态 + 道具 + 环境光线 + 景别构图。景别写在最后，必须和 shot 一致：原文写到脚、赤足、鞋袜、裙摆就写「全身」或「全景」，不能写「中景」「特写」，否则出图会把人裁到腰以上。保留原文用词，不换说法、不扩写、不加原文没有的东西；不写长相，不写风格词
- promptEn：promptZh 对应的英文，60-90 words，短语式，同样贴原文，不加原文没有的元素；结尾写清景别：全身 full body shot、全景 wide shot、半身 medium shot、特写 close-up shot
- 连贯：相邻镜头默认是同一段时间的连续动作，服装、时段、光源方向要接得上；只有原文明确跳转才允许换地点或换时段
- 不写省略号，不写"等等""之类"，缺具体名词就直接搬原文"""


# ---------------- 提示词取值 ----------------
# 各段常量只是内置默认值，用户可以在「设置 · 抽取提示词」里改，改过的存进设置，
# 没改过的（或留空的）继续用代码里的默认值。默认值登记在文件末尾的 DEFAULT_PROMPTS。

# 模板里用 {{name}} 做占位符，填充走纯字符串替换：用户手写 JSON 示例时
# 不用像 str.format 那样把花括号双写。
PROMPT_LABELS = {
    'charSys': '人物抽取 · 系统提示',
    'charUser': '人物抽取 · 用户提示',
    'sceneSys': '场景抽取 · 系统提示',
    'sceneUser': '场景抽取 · 用户提示',
    'fillSys': '出图串补写 · 系统提示',
    'fillUser': '出图串补写 · 用户提示',
    'labSys': '提示词台 · 系统提示',
    'labUser': '提示词台 · 用户提示',
}


def prompt_of(llm, key):
    """取用户改过的提示词，留空或没改过就用内置默认。"""
    v = (llm.get('prompts') or {}).get(key)
    return v if isinstance(v, str) and v.strip() else DEFAULT_PROMPTS[key]


def _fill(tpl, label, **values):
    """把 {{name}} 换成实际内容；缺占位符时给出能看懂的错误。"""
    for k, v in values.items():
        if '{{%s}}' % k not in tpl:
            raise LLMError('设置里的「%s」缺少占位符 {{%s}}' % (label, k))
        tpl = tpl.replace('{{%s}}' % k, str(v))
    return tpl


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
        # 带上开头一段原话，才能分辨是空响应、拒答，还是模型只写了说明文字
        raise LLMError('AI 响应里没有 JSON（共 %d 字，开头：%r）' % (len(t), t[:120]))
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
        # 模型偶尔留个尾逗号，去掉再解析一次
        return json.loads(_TRAILING_COMMA.sub(r'\1', body))


def _reply(data):
    """从响应里取 (content, finish_reason)；结构不对直接报错。"""
    try:
        choice = data['choices'][0]
        return (choice['message'].get('content') or ''), choice.get('finish_reason')
    except Exception:
        raise LLMError('AI 返回格式异常：%s' % json.dumps(data, ensure_ascii=False)[:300])


def _concurrency(llm):
    """同时发出的模型请求数，设置里可改：默认 2，夹在 1-8 之间。"""
    try:
        n = int(llm.get('concurrency') or 2)
    except (TypeError, ValueError):
        n = 2
    return max(1, min(n, 8))


async def chat(llm, messages, temperature=0.3, max_tokens=32768, force_json=True):
    body = {
        'model': llm.get('model'),
        'messages': messages,
        'temperature': temperature,
        'max_tokens': max_tokens,
        # DeepSeek 默认开思考（思维链也算进 max_tokens），长章节会在写出正文前被截断。
        # 用户要求保留思考，那就降一档强度：思考照常，但不再无限膨胀。
        # 觉得质量不够可以改回 'high'。
        'reasoning_effort': 'low',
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
        content, finish = _reply(r.json())
        # json_object 模式下模型偶发返回空内容，直接重试；
        # finish_reason=length 说明输出额度被占满，同样输入重试只会得到同样的结果
        tries = 0
        while not content.strip() and finish != 'length' and tries < 2:
            tries += 1
            await asyncio.sleep(1.5 * tries)
            r = await cli.post(_endpoint(llm), json=body, headers=headers)
            if r.status_code >= 400:
                raise LLMError('AI 接口 %s：%s' % (r.status_code, r.text[:300]))
            content, finish = _reply(r.json())

    if not content.strip() and finish == 'length':
        raise LLMError('模型在写出正文前就把 max_tokens=%d 用完了（finish_reason=length）：'
                       '确认 thinking 是否真的关掉了，或调大 max_tokens'
                       % body.get('max_tokens', 0))
    if not content.strip():
        raise LLMError('模型返回空内容（finish_reason=%s，已重试 %d 次）：'
                       'JSON 模式偶发空返回；若模型是推理型，内容可能全在 reasoning_content'
                       % (finish or '?', tries))
    return content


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


def _models_of(data):
    """/models 的返回可能是 {'data': [...]}，也可能直接是数组；统一成去重的名字列表。"""
    items = data.get('data') if isinstance(data, dict) else data
    models, seen = [], set()
    for it in (items or []):
        mid = str((it.get('id') if isinstance(it, dict) else it) or '').strip()
        if mid and mid not in seen:
            seen.add(mid)
            models.append(mid)
    return models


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

    models = _models_of(data)
    if not models:
        raise LLMError('接口通了但没返回模型列表，确认 Base URL 里要不要带 /v1')
    return models, ''


async def probe_image(conf):
    """探活 OpenAI 兼容图像接口，返回 (models, note)。

    图像接口不一定实现 /models，取不到列表时只要地址能连通就算通过，
    模型名让用户手填。
    """
    base = _base(conf)
    try:
        async with httpx.AsyncClient(timeout=20) as cli:
            r = await cli.get(base + '/models', headers=_headers(conf))
    except httpx.TimeoutException:
        raise LLMError('连接超时：%s' % base)
    except httpx.HTTPError as e:
        raise LLMError('连不上 %s：%s' % (base, e))

    if r.status_code in (404, 405):
        return [], '该接口没有 /models，只能确认地址通；模型名请手动填'
    if r.status_code in (401, 403):
        raise LLMError('鉴权失败（%s）：检查 API Key' % r.status_code)
    if r.status_code >= 400:
        raise LLMError('图像接口 %s：%s' % (r.status_code, r.text[:300]))

    models = _models_of(r.json())
    if not models:
        return [], '接口通了但没返回模型列表，确认 Base URL 里要不要带 /v1'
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
    # 先按总长定段数再均分：否则会出现「一段塞满 2600 字、另一段只剩零头」，
    # 长的那段思考最久、最容易撞上输出上限，短的那段又几乎是空跑。
    count = (len(text) + size - 1) // size
    target = (len(text) + count - 1) // count
    out = []
    start = end = None
    for u_start, u_end in _unit_spans(text, target):
        if start is None:
            start, end = u_start, u_end
        elif u_end - start > target:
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


async def infer_world(llm, text):
    """从抽样的多段正文判断作品类型，返回 {era, eraEn}。"""
    content = await chat(llm, [
        {'role': 'system', 'content': WORLD_SYS},
        # 抽样已由 worldscan 控制篇幅，这里只留一道上限兜底
        {'role': 'user', 'content': _fill(WORLD_USER, '类型判断', body=(text or '')[:16000])},
    ], temperature=0.2)
    data = parse_loose(content)
    if not isinstance(data, dict):
        raise LLMError('类型判断返回的不是 JSON 对象')
    return {k: _flat_text(data.get(k)) for k in WORLD_FIELDS}


async def extract_characters(llm, sample_text, world=None):
    content = await chat(llm, [
        {'role': 'system', 'content': prompt_of(llm, 'charSys')},
        # 类型块放在用户提示最前面：服装跟着作品类型走，角色卡才不会写成都市或西式
        {'role': 'user', 'content': world_block(world) + _fill(prompt_of(llm, 'charUser'),
                                                              PROMPT_LABELS['charUser'], body=sample_text)},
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


async def describe_character(llm, name, texts):
    """按用户选中的原文片段归纳外观。只返回结果，写不写库由前端决定。"""
    body = '\n---\n'.join(texts)
    content = await chat(llm, [
        {'role': 'system', 'content': CHAR_FILL_SYS},
        {'role': 'user', 'content': _fill(CHAR_FILL_USER, '角色外观补写', name=name, body=body)},
    ], temperature=0.2)
    data = parse_loose(content)
    if not isinstance(data, dict):
        raise LLMError('模型返回的不是 JSON 对象')

    def _s(key):
        return str(data.get(key) or '').strip()

    props = data.get('props')
    return {
        'appearance': _s('appearance'),
        'wardrobe': _s('wardrobe'),
        'props': [str(p).strip() for p in props if str(p).strip()] if isinstance(props, list) else [],
        'description': _s('description'),
        'promptEn': _s('promptEn'),
        'promptZh': _s('promptZh'),
    }


# ---------------- 出图串补写 ----------------
# 模型常在后几个场景偷懒：promptZh 直接留空，或者把整整一段原文压成一句概括。
# 抽出场景后再单独发一次请求，把不合格的出图串按原文细节重新写满。

_OMIT_RE = re.compile(r'……|…|等等|之类|若干|\.\.\.|\betc\.', re.I)

PROMPT_SYS = """你是绘图提示词写手。输出必须是合法 JSON，不要任何解释文字。
把镜头说明整理成可以直接出图的中英文提示词。
尽量沿用 source 原文里的称呼、服装、动作描写，只做必要整理，不要扩写、不要换说法。"""

PROMPT_USER = """下面每个镜头给了 action（画面动作）、place / time、shot（镜头）、keyObjects（道具）和 source（这一镜锚定的原文）。
为每个镜头写两条出图串，内容只能来自 source 和 action。

{"items":[{"i":0,"promptZh":"","promptEn":""}]}

字段要求：
- promptZh：60-100 字，逗号分隔的短语。以 source 原文为骨架：人物动作 + 相对位置 + 原文的服装与姿态（沿用原文用词）+ 道具 + 环境光线 + 景别构图。只补画面必需的信息，不扩写、不加原文没有的元素；不写长相，不写风格词
- 景别以 source 里人物的可见范围为准，别照抄 shot 字段里对不上的景别：source 写到脚、赤足、鞋袜、裙摆、小腿，结尾写「全身」或「全景」，不能写「中景」「特写」；只写上身和脸才写「半身」或「特写」；只在写环境才写「远景」
- promptEn：promptZh 对应的英文，60-90 words，短语式；结尾写清景别：full body shot / wide shot / medium shot / close-up shot
- 两条都不许留空，不许出现"……""等等""之类"

镜头：
{{items}}"""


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


async def fill_prompts(llm, scenes, force=False, batch=5, progress=None, world=None):
    """补写场景的中英出图串，返回 {场景下标: {promptZh / promptEn}}。

    force=True 时不论原来写没写都重写，用来把被压成概括的旧数据重新铺开。
    """
    need = {}
    for i, s in enumerate(scenes):
        # 门槛放低：宁可少一次补写，也别为凑字数多花一轮请求
        not_zh = force or _weak_prompt(s.get('promptZh'), 45)
        not_en = force or _weak_prompt(s.get('promptEn'), 110)
        if not_zh or not_en:
            need[i] = (not_zh, not_en)

    todo = list(need)
    if not todo:
        _note(progress, '出图串检查：%d 个场景都合格，跳过补写' % len(scenes))
        return {}
    rounds = (len(todo) + batch - 1) // batch
    sem = asyncio.Semaphore(_concurrency(llm))
    _note(progress, '出图串补写：%d/%d 个场景不合格，分 %d 批并发补（每批 %d 个，并发 %d）'
          % (len(todo), len(scenes), rounds, batch, _concurrency(llm)))

    async def run_batch(k):
        """补一批，返回 {场景下标: 补到的字段}；单批失败不影响其他批。"""
        idxs = todo[k:k + batch]
        r = k // batch + 1
        body = json.dumps(_prompt_payload(scenes, idxs), ensure_ascii=False, indent=1)
        got = {}
        t0 = time.time()
        async with sem:
            _note(progress, '补写 %d/%d 批 · 发送场景 %s …'
                  % (r, rounds, ','.join('#%d' % (i + 1) for i in idxs)))
            try:
                raw = await chat(llm, [
                    {'role': 'system', 'content': prompt_of(llm, 'fillSys')},
                    # 单镜补写也要看到全书设定，否则重写出来的服装会跟着模型默认跑
                    {'role': 'user', 'content': world_block(world) + _fill(prompt_of(llm, 'fillUser'),
                                                                           PROMPT_LABELS['fillUser'], items=body)},
                ], temperature=0.4)
                data = parse_loose(raw)
            except Exception as e:
                _note(progress, '补写 %d/%d 批 · 失败：%s' % (r, rounds, e))
                return got
        arr = data if isinstance(data, list) else (data.get('items') or data.get('scenes') or [])
        for it in arr:
            if not isinstance(it, dict):
                continue
            i = _as_int(it.get('i', it.get('index')))
            if i not in need:
                continue
            want_zh, want_en = need[i]
            patch = got.setdefault(i, {})
            zh = _flat_text(it.get('promptZh'))
            en = _flat_text(it.get('promptEn'))
            if want_zh and not _weak_prompt(zh, 40):
                patch['promptZh'] = zh
            if want_en and len(en.split()) >= 20:
                patch['promptEn'] = en
        _note(progress, '补写 %d/%d 批 · 补回 %d 个场景（%.1fs）'
              % (r, rounds, len(got), time.time() - t0))
        return got

    filled = {}
    for part in await asyncio.gather(*[run_batch(k) for k in range(0, len(todo), batch)]):
        filled.update(part)
    return {i: p for i, p in filled.items() if p}


# ---------------- 章节切段：边界上下文 ----------------
# 段与段之间模型互相看不到，边界最容易断（同一个动作被切成两半、光线方向换了）。
# 给每段附上"上一段结尾"当只读上下文，能明显减少接缝。

_CTX_CHARS = 300


def _context_before(text, pos, n_sent=2):
    """pos 之前最后 n_sent 句，作为下一段的接续上下文。"""
    if pos <= 0:
        return ''
    head = text[max(0, pos - _CTX_CHARS):pos]
    idx, seen = len(head), 0
    for i in range(len(head) - 1, -1, -1):
        if head[i] in '。！？!?…':
            seen += 1
            # 数到 n_sent+1 个句末，之间刚好是 n_sent 整句
            if seen > n_sent:
                idx = i + 1
                break
    if idx >= len(head):      # 窗口里没凑够整句，就整段当上下文
        return head.strip()
    return head[idx:].strip()


def _split_point(text, a, b):
    """在区间中点附近找最近的句末，作为失败重试时的切分点。"""
    mid = (a + b) // 2
    for d in range(0, 400):
        for p in (mid - d, mid + d):
            if a + 50 < p < b - 50 and text[p - 1] in '\n。！？!?；;':
                return p
    return mid


async def extract_scenes(llm, chapter, character_names, progress=None, world=None):
    names = '、'.join(character_names) or '（暂无名单，按正文中的称呼填）'
    content = (chapter.get('content') or '').replace('\r\n', '\n')
    sys_msg = prompt_of(llm, 'sceneSys')
    user_tpl = prompt_of(llm, 'sceneUser')
    spans = chunks_with_spans(content)
    _note(progress, '接口 %s · 模型 %s' % (_endpoint_name(llm), llm.get('model') or '(未填)'))
    _note(progress, '正文 %d 字，切成 %d 段；并发发送，全部返回后合并'
          % (len(content), len(spans)))

    sem = asyncio.Semaphore(_concurrency(llm))

    async def run_chunk(a, b, tag):
        """抽一段区间，返回这一段认领的 [(场景, 段起点, 行偏移)]。"""
        chunk = content[a:b]
        numbered, line_spans = _number_lines(chunk)
        notes = []
        if len(spans) > 1:
            notes.append('注意：这是本章正文的第 %s 段，只处理这一段里的事件，'
                         '不要补全、不要与前文重复。' % tag)
        ctx = _context_before(content, a)
        if ctx:
            notes.append('上一段的结尾（只当上下文，不要为它抽镜头；'
                         '用来接住人物位置、姿态和光线）：\n%s' % ctx)
        note = ('\n\n'.join(notes) + '\n\n') if notes else ''
        user_msg = world_block(world) + _fill(
            user_tpl, PROMPT_LABELS['sceneUser'],
            title=chapter['title'], part_note=note, body=numbered, names=names)
        async with sem:  # 并发上限由设置里的「并发数」控制
            _note(progress, '第 %s 段 · 发送 %d 字，等待模型返回 …' % (tag, len(numbered)))
            t0 = time.time()
            raw = await chat(llm, [
                {'role': 'system', 'content': sys_msg},
                {'role': 'user', 'content': user_msg},
            ], temperature=0.45)
            data = parse_loose(raw)
        arr = data if isinstance(data, list) else data.get('scenes', [])
        kept = [s for s in arr if s and (s.get('action') or s.get('title'))]
        _note(progress, '第 %s 段 · 返回 %d 字，拆出 %d 个镜头（%.1fs）'
              % (tag, len(raw or ''), len(kept), time.time() - t0))
        return [(s, a, line_spans) for s in kept]

    async def retry_split(a, b, tag):
        """整段失败时对半拆开重试，还不行就放弃这两半。"""
        mid = _split_point(content, a, b)
        out = []
        for k, (s, e) in enumerate(((a, mid), (mid, b))):
            if e - s < 200:      # 太碎就别试了，多半还是会失败
                continue
            sub = '%s%s' % (tag, 'ab'[k])
            try:
                out += await run_chunk(s, e, sub)
            except Exception as e2:
                _note(progress, '第 %s 段 · 仍然失败，跳过：%s' % (sub, e2))
        return out

    # 各段互不依赖，并发跑；return_exceptions 保证单段失败不拖垮整章，
    # gather 保序，合并出来的场景仍按原文从左到右
    results = await asyncio.gather(
        *[run_chunk(a, b, '%d/%d' % (i + 1, len(spans))) for i, (a, b) in enumerate(spans)],
        return_exceptions=True)
    picked = []
    for i, (res, (a, b)) in enumerate(zip(results, spans)):
        if isinstance(res, Exception):
            _note(progress, '第 %d/%d 段失败，对半重试：%s' % (i + 1, len(spans), res))
            picked += await retry_split(a, b, '%d/%d' % (i + 1, len(spans)))
        else:
            picked += res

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
        patch = await fill_prompts(llm, out, progress=progress, world=world)
    except Exception as e:
        _note(progress, '出图串补写整体失败：%s' % e)
        patch = {}
    for i, p in patch.items():
        out[i].update(p)
    return out


# ---------------- 独立提示词台 ----------------
# 不导入项目、不落库：粘一段正文进来，直接拆镜头 + 写中英出图串，用来快速试模型和调提示词。

LAB_SYS = """你是小说分镜师兼绘图提示词写手。输出必须是合法 JSON，不要任何解释文字。
镜头的主体是"人"：谁在做什么、和谁互动。地点与光线只是背景。
用词尽量贴着原文，只补画面必需的信息，不要重写。
action / promptZh / promptEn 只写摄影机拍得到的东西，禁止"意识到""想起""决心"这类心理描写。"""

LAB_USER = """把下面这段小说原文拆成 {{limit}} 个镜头，并为每个镜头写出可以直接出图的中英提示词。

原文：
{{body}}

输出 JSON：
{"scenes":[{"title":"","place":"","time":"","characters":[],"action":"","shot":"","keyObjects":[],"promptZh":"","promptEn":""}]}

字段要求：
- title：4-8 字，点出这一镜里人与人的关键动作
- place：具体地点 + 内景/外景；time：时段与环境
- characters：用原文里的称呼
- action：40-80 字，写清谁在做什么、相对位置和距离、手在哪、有没有接触
- shot：景别 · 机位 · 构图。景别只能从「远景 / 全景 / 全身 / 中景 / 近景 / 特写」里选，按原文里人物露到哪来定：写到脚、赤足、鞋袜、裙摆、全身打扮就是全景或全身，只写上身和脸才是中景或特写；双人有接触、对话时才用过肩 / 双人对角这类关系镜头
- keyObjects：画面里的关键道具，以及人物正在使用、触碰的东西
- promptZh：60-100 字，逗号短语。以原文为骨架：动作 + 相对位置 + 原文的服装姿态 + 道具 + 环境光线 + 景别构图，不扩写、不写长相、不写风格词；景别写在最后，原文写到脚、赤足、鞋袜、裙摆就写「全身」「全景」，不能写「中景」「特写」，否则出图会裁掉下半身
- promptEn：promptZh 的英文，60-90 words，短语式；结尾写清景别：full body shot / wide shot / medium shot / close-up shot
- 每个镜头都要写满，两条提示词都不许留空"""


async def quick_prompts(llm, text, limit=4, progress=None, world=None):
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
        {'role': 'system', 'content': prompt_of(llm, 'labSys')},
        {'role': 'user', 'content': world_block(world) + _fill(
            prompt_of(llm, 'labUser'), PROMPT_LABELS['labUser'], limit=limit, body=text[:4000])},
    ], temperature=0.5)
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


# 内置默认提示词：放在文件末尾，等各段常量都定义好再登记。
# 「设置 · 抽取提示词」里留空或与这里完全相同的段落，都按这里的值走。
DEFAULT_PROMPTS = {
    'charSys': CHAR_SYS,
    'charUser': CHAR_USER,
    'sceneSys': SCENE_SYS,
    'sceneUser': SCENE_USER,
    'fillSys': PROMPT_SYS,
    'fillUser': PROMPT_USER,
    'labSys': LAB_SYS,
    'labUser': LAB_USER,
}
