"""ComfyUI 客户端：上传参考图、提交任务、轮询状态、取图。"""
import asyncio
import json
import re
import time
import urllib.parse
import uuid

import httpx

DEFAULT_WORKFLOW = """{
  "3": {
    "class_type": "KSampler",
    "inputs": {
      "seed": "{{seed}}", "steps": "{{steps}}", "cfg": "{{cfg}}",
      "sampler_name": "{{sampler}}", "scheduler": "{{scheduler}}", "denoise": 1,
      "model": ["4", 0], "positive": ["6", 0], "negative": ["7", 0], "latent_image": ["5", 0]
    }
  },
  "4": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "{{ckpt}}" } },
  "5": { "class_type": "EmptyLatentImage", "inputs": { "width": "{{width}}", "height": "{{height}}", "batch_size": 1 } },
  "6": { "class_type": "CLIPTextEncode", "inputs": { "text": "{{prompt}}", "clip": ["4", 1] } },
  "7": { "class_type": "CLIPTextEncode", "inputs": { "text": "{{negative}}", "clip": ["4", 1] } },
  "8": { "class_type": "VAEDecode", "inputs": { "samples": ["3", 0], "vae": ["4", 2] } },
  "9": { "class_type": "SaveImage", "inputs": { "filename_prefix": "{{prefix}}", "images": ["8", 0] } }
}"""

CORS_HINT = ('连不上 ComfyUI。请确认服务在运行，并用 --enable-cors-header 参数启动'
             '（其实后端代理已绕开浏览器 CORS，这里连不通通常是地址写错或 ComfyUI 没开）。')


def _base(url):
    return (url or '').rstrip('/')


class ComfyError(Exception):
    pass


async def ping(url):
    async with httpx.AsyncClient(timeout=10) as cli:
        r = await cli.get(_base(url) + '/system_stats')
        r.raise_for_status()
        return r.json()


# 分组 -> (目录名, 节点名, 输入字段)，用来兼容没有 /models/{folder} 的老版本
MODEL_GROUPS = (
    ('checkpoints', 'checkpoints', 'CheckpointLoaderSimple', 'ckpt_name'),
    ('unet', 'diffusion_models', 'UNETLoader', 'unet_name'),
    ('clip', 'text_encoders', 'CLIPLoader', 'clip_name'),
    ('vae', 'vae', 'VAELoader', 'vae_name'),
)


async def _folder_models(cli, base, folder):
    """优先用 /models/{folder}（轻量）；接口不存在时返回 None 交给 object_info 兜底。"""
    try:
        r = await cli.get(base + '/models/' + folder)
    except Exception:
        return None
    if r.status_code != 200:
        return None
    try:
        d = r.json()
    except Exception:
        return None
    if not isinstance(d, list):
        return None
    return [x for x in d if isinstance(x, str)]


async def _object_info_models(base, node, field):
    async with httpx.AsyncClient(timeout=20) as cli:
        r = await cli.get(base + '/object_info/' + node)
        r.raise_for_status()
        d = r.json()
    try:
        arr = d[node]['input']['required'][field][0]
    except Exception:
        return []
    return [x for x in arr if isinstance(x, str)] if isinstance(arr, list) else []


async def models(url):
    """返回 {'checkpoints': [...], 'unet': [...], 'clip': [...], 'vae': [...]}

    checkpoints 目录存的是整合包，unet 对应 diffusion_models（分离式 UNET），
    clip 对应 text_encoders，vae 对应 vae。单个目录失败不影响其他目录。
    """
    base = _base(url)
    out = {}
    async with httpx.AsyncClient(timeout=20) as cli:
        for key, folder, node, field in MODEL_GROUPS:
            got = await _folder_models(cli, base, folder)
            if got is None:
                try:
                    got = await _object_info_models(base, node, field)
                except Exception:
                    got = []
            out[key] = got or []
    return out


async def workflows(url):
    """列出 ComfyUI 用户目录下 workflows/ 里保存的工作流。"""
    async with httpx.AsyncClient(timeout=20) as cli:
        r = await cli.get(_base(url) + '/userdata', params={
            'dir': 'workflows', 'recurse': 'true', 'split': 'false', 'full_info': 'true',
        })
        r.raise_for_status()
        items = r.json()
    out = []
    for it in items if isinstance(items, list) else []:
        path = (it or {}).get('path') if isinstance(it, dict) else None
        if not path or not path.lower().endswith('.json'):
            continue
        name = path.split('/')[-1].rsplit('.json', 1)[0]
        out.append({'path': path, 'name': name,
                    'size': it.get('size'), 'modified': it.get('modified')})
    # 备份目录排后面，其余按名字排
    out.sort(key=lambda x: (x['path'].startswith('_'), x['path'].lower()))
    return out


async def read_workflow(url, path):
    """读单个工作流 json。aiohttp 的 {file} 只匹配单段路径，斜杠要编码成 %2F。"""
    q = urllib.parse.quote(path, safe='')
    async with httpx.AsyncClient(timeout=30, follow_redirects=True) as cli:
        r = await cli.get(_base(url) + '/userdata/workflows%2F' + q)
        r.raise_for_status()
        return r.json()


_OBJECT_INFO_CACHE = {}


async def object_info(url, ttl=300):
    """整份节点定义（几 MB），按地址缓存几分钟，避免每次转换都拉。"""
    base = _base(url)
    now = time.time()
    hit = _OBJECT_INFO_CACHE.get(base)
    if hit and now - hit[0] < ttl:
        return hit[1]
    async with httpx.AsyncClient(timeout=90) as cli:
        r = await cli.get(base + '/object_info')
        r.raise_for_status()
        data = r.json()
    _OBJECT_INFO_CACHE[base] = (now, data)
    return data


async def upload_image(url, data: bytes, filename: str) -> str:
    async with httpx.AsyncClient(timeout=60) as cli:
        files = {'image': (filename, data, 'image/png')}
        r = await cli.post(_base(url) + '/upload/image', files=files,
                           data={'overwrite': 'true', 'type': 'input'})
        r.raise_for_status()
        d = r.json()
    return (d['subfolder'] + '/' + d['name']) if d.get('subfolder') else d['name']


def _esc(v):
    return str(v).replace('\\', '\\\\').replace('"', '\\"').replace('\r', ' ').replace('\n', ' ')


def build_workflow(tpl: str, vars_: dict) -> dict:
    s = tpl
    for k, v in vars_.items():
        # 对应 JS 的 str.split('{{k}}').join(value)
        s = _esc('' if v is None else v).join(s.split('{{' + k + '}}'))
    try:
        obj = json.loads(s)
    except Exception as e:
        raise ComfyError('workflow 模板不是合法 JSON：%s' % e)
    return _normalize(obj)


def _normalize(o):
    if isinstance(o, list):
        return [_normalize(x) for x in o]
    if isinstance(o, dict):
        out = {}
        for k, v in o.items():
            # 模型文件名 / 提示词一律保持字符串，别被当成数字
            keep_str = k in ('text', 'filename_prefix', 'prefix') or k.endswith('_name')
            if isinstance(v, str) and not keep_str and re.fullmatch(r'-?\d+(\.\d+)?', v):
                out[k] = float(v) if '.' in v else int(v)
            else:
                out[k] = _normalize(v)
        return out
    return o


async def queue_prompt(url, workflow):
    async with httpx.AsyncClient(timeout=30) as cli:
        r = await cli.post(_base(url) + '/prompt',
                           json={'prompt': workflow, 'client_id': 'atlas_' + uuid.uuid4().hex[:8]})
        if r.status_code != 200:
            raise ComfyError('ComfyUI 拒绝了任务（%s）：%s' % (r.status_code, r.text[:300]))
        d = r.json()
    if d.get('error'):
        raise ComfyError('ComfyUI 拒绝了任务：%s' % json.dumps(d['error'], ensure_ascii=False)[:300])
    if not d.get('prompt_id'):
        raise ComfyError('ComfyUI 没有返回 prompt_id')
    return d['prompt_id']


async def queue_state(url):
    """返回 (running_ids, pending_ids)"""
    try:
        async with httpx.AsyncClient(timeout=8) as cli:
            r = await cli.get(_base(url) + '/queue')
            d = r.json()
        running = [x[1] for x in d.get('queue_running', []) if len(x) > 1]
        pending = [x[1] for x in d.get('queue_pending', []) if len(x) > 1]
        return running, pending
    except Exception:
        return [], []


async def wait_for(url, prompt_id, on_stage=None, timeout=600):
    t0 = asyncio.get_event_loop().time()
    while True:
        if asyncio.get_event_loop().time() - t0 > timeout:
            raise ComfyError('等待出图超时')
        async with httpx.AsyncClient(timeout=15) as cli:
            r = await cli.get(_base(url) + '/history/' + prompt_id)
            h = r.json()
        entry = h.get(prompt_id)
        if entry:
            st = (entry.get('status') or {}).get('status_str')
            if st == 'error':
                raise ComfyError('ComfyUI 执行出错：%s' % json.dumps(
                    (entry.get('status') or {}).get('messages', ''), ensure_ascii=False)[:300])
            outs = entry.get('outputs') or {}
            imgs = []
            for _node, o in outs.items():
                for im in (o.get('images') or []):
                    if im.get('type') != 'temp':
                        imgs.append(im)
            if imgs:
                return imgs
            if (entry.get('status') or {}).get('completed'):
                raise ComfyError('任务完成但没有产出图片')
        if on_stage:
            running, pending = await queue_state(url)
            if prompt_id in running:
                on_stage('生成中')
            elif prompt_id in pending:
                on_stage('排队中 %d' % (pending.index(prompt_id) + 1))
        await asyncio.sleep(1.0)


async def fetch_image(url, im):
    async with httpx.AsyncClient(timeout=60, follow_redirects=True) as cli:
        r = await cli.get(_base(url) + '/view', params={
            'filename': im['filename'],
            'subfolder': im.get('subfolder', ''),
            'type': im.get('type', 'output'),
        })
        r.raise_for_status()
        return r.content


async def interrupt(url):
    try:
        async with httpx.AsyncClient(timeout=10) as cli:
            await cli.post(_base(url) + '/interrupt')
    except Exception:
        pass
