"""设置读写：默认值、合并、对外脱敏，以及 ComfyUI 的自定义请求头。

密钥只在服务端，`public_settings()` 下发给前端时一律清空。
"""
import json
import os

from . import comfy, db, llm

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
    'style': ('cinematic film still, photorealistic, 35mm lens, natural light, '
              'shallow depth of field, muted teal and amber color grade, subtle film grain, high detail'),
    'styleZh': ('电影剧照, 写实摄影, 35mm 镜头, 自然光, 浅景深, '
                '青橙低饱和色调, 细腻胶片颗粒, 高细节'),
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
        'negative': ('cartoon, anime, illustration, painting, 3d render, plastic skin, '
                     'deformed hands, extra fingers, bad anatomy, text, watermark, logo, '
                     'lowres, oversaturated, oversmooth'),
        'workflow': comfy.DEFAULT_WORKFLOW,
        'openai': {'baseUrl': '', 'apiKey': '', 'model': '', 'size': '1024x1024'},
    },
}


def load_settings():
    s = json.loads(json.dumps(DEFAULT_SETTINGS))
    if os.path.exists(db.SETTINGS_PATH):
        try:
            with open(db.SETTINGS_PATH, 'r', encoding='utf-8') as f:
                saved = json.load(f)
            for k, v in saved.items():
                if isinstance(v, dict) and isinstance(s.get(k), dict):
                    s[k].update(v)
                    if k == 'image' and isinstance(v.get('openai'), dict):
                        s['image']['openai'].update(v['openai'])
                else:
                    s[k] = v
        except Exception:
            pass
    return s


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
