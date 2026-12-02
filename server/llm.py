"""云端 AI：角色抽取与场景抽取（提示词与前端 v1 保持一致）。"""
import json

import httpx

CHAR_SYS = """你是小说人物资料整理员。你的输出必须是合法 JSON，不要任何解释文字。
你只根据文本已有信息描写人物，缺的细节按人物设定合理补全，但绝不能与文本冲突。
禁止使用"英俊""气质非凡""倾国倾城"这类无法转化为画面的词。"""

CHAR_USER = """以下是小说开头片段。提取其中出场的人物（含被提及但会进入画面的主要人物），输出 JSON：

{"characters":[{"name":"","role":"主角|配角|次要","appearance":"","wardrobe":"","props":[],"description":"","promptEn":""}]}

字段要求：
- name：文本中最常用的称呼，不要加称号后缀
- appearance：年龄感、发型发色、脸型、肤色、身高体型、显著特征（疤/痣/眼镜/纹身）
- wardrobe：常穿服装的款式、颜色、材质
- props：标志性随身道具
- description：60-120 字中文，第三人称，把 appearance/wardrobe/props 揉成一段，具体到能画出来
- promptEn：description 的英文版，40-80 words，逗号分隔的短语，只写外观，不写动作和场景
- 主角排最前，最多 12 人

小说片段：
%s"""

SCENE_SYS = """你是小说分镜师。你的任务是把一章文字拆成可拍摄的场景，输出合法 JSON，不要任何解释。
场景的判据是"连续的时空单元"，不是段落，也不是情绪起伏。
action 字段只写摄影机拍得到的东西，禁止心理描写。"""

SCENE_USER = """章节标题：{title}

{part_note}章节正文：
{body}

把这段拆成场景。出现以下情况就切一刀：时间跳转（第二天/三日后/入夜/翌晨）、地点转换（回到住处/进了城门/推开门）、在场人群整体更换、明显分隔符。连续的一场对话算一个场景。通常 3-8 个，不要为凑数拆分。

输出 JSON：
{{"scenes":[{{"title":"","place":"","time":"","characters":[],"action":"","mood":"","shot":"","keyObjects":[],"quote":"","promptEn":""}}]}}

字段要求：
- title：4-8 字小标题，有画面感
- place：具体地点 + 内景/外景，如"老城区公寓 · 内景"
- time：时段与环境，如"深夜 · 暴雨"
- characters：只填人物姓名，从这份名单里取：{names}
- action：一到两句，只写看得见的：谁在做什么、姿态、朝向、彼此距离、手在干什么。禁止"意识到/想起/决定/仿佛"这类心理描写
- mood：2-3 个情绪词
- shot：格式"景别 · 机位 · 构图"，如"中景 · 低角度 · 双人对角"
- keyObjects：画面里的关键道具
- quote：最有画面感的一句原文，不超过 30 字
- promptEn：英文绘图描述 30-60 words，写环境、光线、动作、构图、景深；不要写人物长相（长相由角色卡提供），不要写 cinematic 这类风格词"""


class LLMError(Exception):
    pass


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


async def chat(llm, messages, temperature=0.3, max_tokens=4096, force_json=True):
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


def chunk_text(text, size=3200):
    if len(text) <= size:
        return [text]
    paras = [p for p in text.split('\n\n')]
    out, buf = [], ''
    for p in paras:
        if buf and len(buf) + len(p) > size:
            out.append(buf)
            buf = p
        else:
            buf = (buf + '\n\n' + p) if buf else p
    if buf.strip():
        out.append(buf)
    return out or [text]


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
        })
    return out


async def extract_scenes(llm, chapter, character_names):
    names = '、'.join(character_names) or '（暂无名单，按正文中的称呼填）'
    chunks = chunk_text(chapter['content'], 3200)
    collected = []
    for i, chunk in enumerate(chunks):
        note = ''
        if len(chunks) > 1:
            note = ('注意：这是本章正文的第 %d/%d 段，只处理这一段里的事件，'
                    '不要补全、不要与前文重复。\n\n' % (i + 1, len(chunks)))
        content = await chat(llm, [
            {'role': 'system', 'content': SCENE_SYS},
            {'role': 'user', 'content': SCENE_USER.format(
                title=chapter['title'], part_note=note, body=chunk, names=names)},
        ], temperature=0.45)
        data = parse_loose(content)
        arr = data if isinstance(data, list) else data.get('scenes', [])
        for s in arr:
            if s and (s.get('action') or s.get('title')):
                collected.append(s)

    out = []
    for i, s in enumerate(collected):
        out.append({
            'order': i,
            'title': s.get('title') or '场景 %d' % (i + 1),
            'place': s.get('place') or '',
            'time': s.get('time') or '',
            'characters': [x for x in (s.get('characters') or []) if x],
            'action': s.get('action') or '',
            'mood': s.get('mood') or '',
            'shot': s.get('shot') or '',
            'keyObjects': s.get('keyObjects') if isinstance(s.get('keyObjects'), list) else [],
            'quote': s.get('quote') or '',
            'promptEn': s.get('promptEn') or '',
        })
    return out
