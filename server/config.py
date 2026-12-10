"""设置读写：默认值、合并、对外脱敏，以及 ComfyUI 的自定义请求头。

密钥只在服务端，`public_settings()` 下发给前端时一律清空。
"""
import json
import os

from . import comfy, db, llm

# ---------------- 画风预设 ----------------
# 抽场景 / 抽人物的提示词（llm.DEFAULT_PROMPTS）两套画风共用：
# 里面明确要求「不写风格词」，画风统一在拼提示词时由 style / styleZh 加在最前面。
# 负向提示词里手部、结构、水印这些问题与画风无关，抽成公共部分，两套都带上。
NEGATIVE_COMMON = 'deformed hands, extra fingers, bad anatomy, text, watermark, logo, lowres'

STYLE_PRESETS = {
    # 电影写实：压掉卡通与插画质感
    'film': {
        'style': ('cinematic film still, photorealistic, 35mm lens, natural light, '
                  'shallow depth of field, muted teal and amber color grade, '
                  'subtle film grain, high detail'),
        'styleZh': ('电影剧照, 写实摄影, 35mm 镜头, 自然光, 浅景深, '
                    '青橙低饱和色调, 细腻胶片颗粒, 高细节'),
        'negative': ('cartoon, anime, illustration, painting, 3d render, plastic skin, '
                     'oversaturated, oversmooth, ' + NEGATIVE_COMMON),
    },
    # 动漫：压掉照片写实质感，保留赛璐璐上色与线稿
    'anime': {
        'style': ('anime style, key visual, cel shading, clean line art, vivid colors, '
                  'soft rim light, detailed background, cinematic composition, high detail'),
        'styleZh': ('动漫风格, 动画关键帧, 赛璐璐上色, 干净线稿, 明快色彩, '
                    '柔和轮廓光, 精细背景, 电影感构图, 高细节'),
        'negative': ('photorealistic, photoreal, realistic photo, live action, 3d render, '
                     'plastic skin, oversmooth, ' + NEGATIVE_COMMON),
    },
}

DEFAULT_SETTINGS = {
    'llm': {
        'baseUrl': 'https://api.siliconflow.cn/v1',
        'apiKey': '',
        'model': 'Qwen/Qwen2.5-72B-Instruct',
        # 同时发出的模型请求数：抽场景的分段、补写出图串的批次都按这个并发
        'concurrency': 2,
        # 抽取提示词：只存用户改过的那几段，没改的用 llm.DEFAULT_PROMPTS
        'prompts': {},
    },
    # 画风：当前生效的一份 + 每种画风各存一份，切换画风不会丢掉手改过的词。
    # style / styleZh / image.negative 只是当前画风的镜像，load_settings 时按画风重算，
    # 前端 withStyle 和出图 worker 只认这三个字段。
    'stylePreset': 'film',
    'stylePresets': {k: dict(v) for k, v in STYLE_PRESETS.items()},
    'style': STYLE_PRESETS['film']['style'],
    'styleZh': STYLE_PRESETS['film']['styleZh'],
    'image': {
        'provider': 'comfyui',
        # 云端 ComfyUI（https）。本机部署就改回 http://127.0.0.1:8188
        # 注意：这台机器出口对「TLS1.2 + 该 SNI」会被 RST，客户端已强制走 TLS1.3，见 comfy.ssl_ctx()
        'comfyUrl': 'https://comfy.yun.yiruserene.top',
        # 自定义请求头：{名称: 值}，给挂了认证的反代用（如 Authorization: Basic xxx）
        'comfyHeaders': {},
        'ckpt': '',
        'width': 1024,
        'height': 576,
        'steps': 28,
        'cfg': 7,
        'sampler': 'dpmpp_2m',
        'scheduler': 'karras',
        # 种子怎么用：first = 只换主段采样器，后续段（细化 / 放大）保持模板原值，
        # 和 ComfyUI 里各段独立种子一致；same = 所有段共用一个种子，方便「换个种子整张重来」
        'seedMode': 'first',
        'negative': STYLE_PRESETS['film']['negative'],
        # 当前生效的工作流模板；下面的 workflows 是模板库（{名字: JSON}），
        # 「自定义出图」可以按名字挑一份，出图时整份替换掉这里的默认模板。
        # activeWorkflow 记「当前生效的是库里哪一份」（设置页显示 / 判断有没有被手改），
        # 空串表示这份是手填的、不来自模板库
        'workflow': comfy.DEFAULT_WORKFLOW,
        'activeWorkflow': '',
        'workflows': {},
        'openai': {'baseUrl': '', 'apiKey': '', 'model': '', 'size': '1024x1024'},
    },
}


def apply_style_preset(s):
    """把当前画风的三段词（英文风格词 / 中文风格词 / 负向提示词）同步到顶层字段。

    前端 withStyle 与出图 worker 只认 style / styleZh / image.negative，
    所以画风切换后由这里统一覆盖，不必改调用方。
    """
    presets = s.get('stylePresets') or {}
    key = s.get('stylePreset') or 'film'
    if key not in presets:
        key = 'film'
    s['stylePreset'] = key
    preset = presets.get(key) or {}
    s['style'] = preset.get('style') or ''
    s['styleZh'] = preset.get('styleZh') or ''
    s['image']['negative'] = preset.get('negative') or ''
    return s


def load_settings():
    s = json.loads(json.dumps(DEFAULT_SETTINGS))
    saved = {}
    if os.path.exists(db.SETTINGS_PATH):
        try:
            with open(db.SETTINGS_PATH, 'r', encoding='utf-8') as f:
                saved = json.load(f)
        except Exception:
            saved = {}
    for k, v in saved.items():
        if isinstance(v, dict) and isinstance(s.get(k), dict):
            # 画风预设是「画风名 → 字段」两级结构，只存了半份也不该把默认值顶掉
            if k == 'stylePresets':
                for name, preset in v.items():
                    if isinstance(preset, dict):
                        s['stylePresets'].setdefault(name, {}).update(preset)
                continue
            s[k].update(v)
            if k == 'image' and isinstance(v.get('openai'), dict):
                s['image']['openai'].update(v['openai'])
        else:
            s[k] = v
    # 老版本 settings.json 没有 stylePresets：把已存的三段词当成「电影写实」那一份，
    # 别把用户手改过的风格词冲掉
    if 'stylePresets' not in saved:
        s['stylePresets']['film'] = {
            'style': s.get('style') or '',
            'styleZh': s.get('styleZh') or '',
            'negative': (s.get('image') or {}).get('negative') or '',
        }
    # 每种画风都补齐内置默认：settings.json 里只存了半份时也不会拼出空风格词
    for name, default in STYLE_PRESETS.items():
        s['stylePresets'][name] = dict(default, **(s['stylePresets'].get(name) or {}))
    return apply_style_preset(s)


def save_settings(s):
    with open(db.SETTINGS_PATH, 'w', encoding='utf-8') as f:
        json.dump(s, f, ensure_ascii=False, indent=2)


def comfy_headers(raw=None, cfg=None):
    """ComfyUI 的自定义请求头，返回 {名称: 值}。

    raw 是前端传来的（页面里可能还没保存的）请求头，dict 或 JSON 字符串都行；
    没传就用设置里的 image.comfyHeaders。空名一律丢掉，否则 httpx 会拒发。
    """
    src = raw
    if isinstance(src, str):
        try:
            src = json.loads(src)
        except Exception:
            src = None
    if not isinstance(src, dict):
        src = (cfg if cfg is not None else load_settings()['image']).get('comfyHeaders') or {}
    return {str(k).strip(): str(v) for k, v in src.items() if str(k).strip()}


def public_settings(s):
    d = json.loads(json.dumps(s))
    d['llm']['hasKey'] = bool(d['llm'].get('apiKey'))
    d['llm']['apiKey'] = ''
    # 提示词下发时补齐内置默认，前端才能看到完整文本再改
    d['llm']['prompts'] = dict(llm.DEFAULT_PROMPTS, **(d['llm'].get('prompts') or {}))
    d['image']['openai']['hasKey'] = bool(d['image']['openai'].get('apiKey'))
    d['image']['openai']['apiKey'] = ''
    return d
