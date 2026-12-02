"""ComfyUI 客户端：上传参考图、提交任务、轮询状态、取图。"""
import asyncio
import json
import re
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


async def models(url):
    async with httpx.AsyncClient(timeout=15) as cli:
        r = await cli.get(_base(url) + '/object_info/CheckpointLoaderSimple')
        r.raise_for_status()
        d = r.json()
    try:
        arr = d['CheckpointLoaderSimple']['input']['required']['ckpt_name'][0]
        return arr if isinstance(arr, list) else []
    except Exception:
        return []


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
            if isinstance(v, str) and re.fullmatch(r'-?\d+(\.\d+)?', v) and k not in ('ckpt_name', 'text'):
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
