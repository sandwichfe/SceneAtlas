"""ComfyUI 客户端：上传参考图、提交任务、轮询状态、取图。"""
import asyncio
import json
import os
import re
import socket
import ssl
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


def _hdr(headers):
    """自定义请求头（如反代要求的 Authorization）：过滤掉空名，没有就返回 None 用 httpx 默认头。"""
    if not headers:
        return None
    out = {str(k).strip(): str(v) for k, v in headers.items() if str(k).strip()}
    return out or None


def _log(msg):
    """打到 run.py 的控制台：每个请求一行，连不上时能看出卡在哪一步、报什么错。"""
    print('[comfy] %s %s' % (time.strftime('%H:%M:%S'), msg), flush=True)


def _hdr_names(headers):
    """日志里只打请求头的名字，不打值（Authorization 里是凭据）。"""
    h = _hdr(headers)
    return ('附加头 ' + ', '.join(h)) if h else '无附加头'


def err_chain(e, depth=4):
    """把异常链摊平：httpx 的真实原因常藏在 __cause__ 里，只打 str(e) 会是一片空白。"""
    out = []
    cur = e
    while cur is not None and len(out) < depth:
        out.append('%s: %r' % (type(cur).__name__, cur))
        subs = getattr(cur, 'exceptions', None)   # ExceptionGroup（Python 3.11+）拆开看
        if subs:
            out.extend('  内部: %s: %r' % (type(s).__name__, s) for s in subs[:3])
        cur = cur.__cause__ or cur.__context__
    return ' <- '.join(out)


def _is_reset(e):
    """判断是不是「连接被对端重置」。Windows 上表现为 WinError 64（指定的网络名不再可用）。"""
    cur, depth = e, 0
    while cur is not None and depth < 6:
        if isinstance(cur, (ConnectionResetError, ConnectionAbortedError)):
            return True
        low = str(cur).lower()
        if 'reset' in low or '10054' in low or 'netname' in low or '网络名不再可用' in low:
            return True
        cur = cur.__cause__ or cur.__context__
        depth += 1
    return False


def _addr_hint(url):
    """连不上时补一行 DNS 结果：解析到哪几个 IP，好判断是解析错还是多 IP 只有坏的先被选中。"""
    try:
        u = urllib.parse.urlsplit(_base(url))
        port = u.port or (443 if u.scheme == 'https' else 80)
        ips = sorted({i[4][0] for i in socket.getaddrinfo(u.hostname, port, proto=socket.IPPROTO_TCP)})
        return ' · 解析到 %s' % ', '.join(ips)
    except Exception as e:
        return ' · 解析失败 %r' % e


_PROXY_LOGGED = False


def _proxy_hint():
    """首次探测时打一次代理变量：httpx 默认 trust_env，挂了系统代理会走代理连。"""
    global _PROXY_LOGGED
    if _PROXY_LOGGED:
        return ''
    _PROXY_LOGGED = True
    keys = ('http_proxy', 'https_proxy', 'all_proxy')
    ps = ['%s=%s' % (k, v) for k, v in os.environ.items() if k.lower() in keys]
    return '，'.join(ps) if ps else ''


# 重试退避（秒），按次递增；放模块级，不必每次请求都重新建一遍
_BACKOFF = (0.8, 1.8, 4.0, 8.0)


# 一条连接打天下：云端 ComfyUI 的网关对「同时开几条连接」很敏感（第二条常被 RST），
# 所以共用同一个 client、最多一条连接，请求排队串行。不按 follow_redirects 分 client——
# 多一个 client 就是多一条连接，正是被重置的原因；重定向改成手动跟一跳。
# key -> (事件循环, AsyncClient)
# 必须带上是哪个循环创建的：httpx 的连接池绑定在创建它的 loop 上，
# 换一个 loop 再用同一个 client 会报 "Event loop is closed"，看日志像是网络问题，其实是复用错了对象。
_CLIENTS = {}


def _ckey(headers):
    return tuple(sorted((_hdr(headers) or {}).items()))


# 强制 TLS 1.3 的 SSL 上下文。
#
# 背景：comfy.yun.yiruserene.top 这条链路有一层会按 SNI 过滤的设备，
# 对「带 SNI 的 TLS 1.2 ClientHello」直接回 RST，只有 TLS 1.3 能过去
# （openssl s_client -tls1_2 -noservername 能通，-servername 就断，就是这么判出来的）。
# httpx 默认协商是从 1.2 开始握手的，所以必须显式把下限提到 1.3。
#
# 只影响 https 地址；http://127.0.0.1:8188 这种本地地址不经过 TLS，不受影响。
# 万一以后要接只开 TLS 1.2 的 https 服务，设环境变量 COMFY_ALLOW_TLS12=1 退回默认协商。
_SSL_CTX = None


def ssl_ctx():
    global _SSL_CTX
    if os.environ.get('COMFY_ALLOW_TLS12') == '1':
        return True                       # True = httpx 用默认校验（自动协商 1.2/1.3）
    if _SSL_CTX is None:
        ctx = ssl.create_default_context()
        ctx.minimum_version = ssl.TLSVersion.TLSv1_3
        _SSL_CTX = ctx
    return _SSL_CTX


def _client(headers):
    key = _ckey(headers)
    loop = asyncio.get_running_loop()
    ent = _CLIENTS.get(key)
    if ent is not None:
        old_loop, cli = ent
        if old_loop is loop and not cli.is_closed:
            return cli
        # 旧 client 属于别的（或已关闭的）事件循环，直接丢掉重建
        _CLIENTS.pop(key, None)
    cli = httpx.AsyncClient(
        headers=_hdr(headers),
        timeout=httpx.Timeout(120, connect=20),
        limits=httpx.Limits(max_connections=1, max_keepalive_connections=1),
        verify=ssl_ctx(),
    )
    _CLIENTS[key] = (loop, cli)
    return cli


async def _drop_client(headers):
    """连接一出错就丢掉这个 client：httpx 池子里会留半死的连接，重试时又拿它用，0.0 秒就再失败一次。"""
    ent = _CLIENTS.pop(_ckey(headers), None)
    if ent is not None:
        try:
            await ent[1].aclose()
        except Exception:
            pass


async def _follow_once(url, r, headers, timeout=30):
    """手动跟一跳重定向，替代 httpx 的 follow_redirects（那个得单开一个 client）。"""
    loc = r.headers.get('location') or ''
    if not loc:
        return r
    _log('跟随重定向 -> %s' % loc)
    if loc.startswith('/'):
        return await _call('GET', url, loc, headers, timeout=timeout)
    return await _call('GET', loc, '', headers, timeout=timeout)


async def _call(method, url, path, headers=None, timeout=10,
                quiet=False, retry=True, **kw):
    """统一发请求：URL / 状态码 / 耗时都记一行，传输层错误带上完整异常链再往上抛。

    非 2xx 会把响应前 200 字打到日志里——被反代拦住（401/403/502）时一眼看出原因。
    quiet=True 用于每秒一次的轮询，避免刷屏；出错照样记。
    retry=False 用于「失败也有兜底」的探测（拉模型列表、队列状态），免得一个坏接口拖慢整轮。

    连接层失败会自动重试：GET 连不上 / 连接被对端提前断开都重试（幂等），
    POST 只在「连接没建起来」时重试，避免 /prompt 被提交两次。
    重试前先把这条连接池丢掉，否则拿到的是那条已经半死的连接，0.0 秒就再失败一次。
    """
    full = _base(url) + path
    # 这条链路会间歇性地把 TLS 握手中的连接 RST 掉（同一分钟里时通时断，一次窗口能持续几十秒），
    # 所以 GET 多给两次机会、退避拉到秒级以上：死磕 3 次且间隔 1~2 秒，正好整段落在窗口里。
    attempts = (5 if method in ('GET', 'HEAD') else 2) if retry else 1
    for attempt in range(1, attempts + 1):
        t0 = time.time()
        try:
            r = await _client(headers).request(method, full, timeout=timeout, **kw)
            break
        except Exception as e:
            cost = time.time() - t0
            # 能安全重试的：连接根本没建起来；GET 还额外容忍对端断开空闲长连接
            safe = isinstance(e, (httpx.ConnectError, httpx.ConnectTimeout)) or (
                method in ('GET', 'HEAD')
                and isinstance(e, (httpx.ReadError, httpx.RemoteProtocolError)))
            if attempt >= attempts or not safe:
                _log('%s %s 失败（%.1fs）%s%s' % (method, full, cost, err_chain(e), _addr_hint(url)))
                raise
            _log('%s %s 第 %d 次失败（%.1fs）%s，%.1fs 后重试：%s'
                 % (method, full, attempt, cost,
                    '（链接被重置，通常是出口对 TLS 握手的间歇干扰）' if _is_reset(e) else '重建连接',
                    _BACKOFF[min(attempt - 1, len(_BACKOFF) - 1)], err_chain(e, 2)))
            await _drop_client(headers)
            await asyncio.sleep(_BACKOFF[min(attempt - 1, len(_BACKOFF) - 1)])
    if quiet and r.status_code < 400:
        return r
    cost = '%.1fs' % (time.time() - t0)
    if r.status_code >= 400:
        _log('%s %s -> %s（%s）%s' % (method, full, r.status_code, cost, r.text[:200].replace('\n', ' ')))
    else:
        _log('%s %s -> %s（%s）' % (method, full, r.status_code, cost))
    return r


class ComfyError(Exception):
    pass


async def ping(url, headers=None):
    proxy = _proxy_hint()
    _log('探测 %s（%s）%s' % (_base(url), _hdr_names(headers),
                            ('，系统代理 ' + proxy) if proxy else '，无系统代理'))
    r = await _call('GET', url, '/system_stats', headers, timeout=10)
    r.raise_for_status()
    try:
        return r.json()
    except Exception:
        # 常见于地址指到了别的网站 / 反代返回了 HTML 登录页
        raise ComfyError('%s/system_stats 返回的不是 JSON（HTTP %s）：地址可能指到了别的服务，'
                         '响应开头：%s' % (_base(url), r.status_code,
                                          r.text[:120].replace('\n', ' ')))


# 分组 -> (目录名, 节点名, 输入字段)，用来兼容没有 /models/{folder} 的老版本
MODEL_GROUPS = (
    ('checkpoints', 'checkpoints', 'CheckpointLoaderSimple', 'ckpt_name'),
    ('unet', 'diffusion_models', 'UNETLoader', 'unet_name'),
    ('clip', 'text_encoders', 'CLIPLoader', 'clip_name'),
    ('vae', 'vae', 'VAELoader', 'vae_name'),
)


async def _folder_models(url, folder, headers=None):
    """优先用 /models/{folder}（轻量）；接口不存在时返回 None 交给 object_info 兜底。"""
    try:
        r = await _call('GET', url, '/models/' + folder, headers, timeout=20, retry=False)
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


async def _object_info_models(url, node, field, headers=None):
    # 和 /models/{folder} 一样属于「拿不到就跳过」的探测，不重试免得拖慢整轮
    r = await _call('GET', url, '/object_info/' + node, headers, timeout=20, retry=False)
    r.raise_for_status()
    d = r.json()
    try:
        arr = d[node]['input']['required'][field][0]
    except Exception:
        return []
    return [x for x in arr if isinstance(x, str)] if isinstance(arr, list) else []


async def models(url, headers=None):
    """返回 {'checkpoints': [...], 'unet': [...], 'clip': [...], 'vae': [...]}

    checkpoints 目录存的是整合包，unet 对应 diffusion_models（分离式 UNET），
    clip 对应 text_encoders，vae 对应 vae。单个目录失败不影响其他目录。
    """
    out = {}
    for key, folder, node, field in MODEL_GROUPS:
        got = await _folder_models(url, folder, headers)
        if got is None:
            try:
                got = await _object_info_models(url, node, field, headers)
            except Exception:
                got = []
        out[key] = got or []
    return out


async def workflows(url, headers=None):
    """列出 ComfyUI 用户目录下 workflows/ 里保存的工作流。"""
    r = await _call('GET', url, '/userdata', headers, timeout=20, params={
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


async def read_workflow(url, path, headers=None):
    """读单个工作流 json。aiohttp 的 {file} 只匹配单段路径，斜杠要编码成 %2F。"""
    q = urllib.parse.quote(path, safe='')
    r = await _call('GET', url, '/userdata/workflows%2F' + q, headers, timeout=30)
    if 300 <= r.status_code < 400:
        r = await _follow_once(url, r, headers, 30)
    r.raise_for_status()
    return r.json()


_OBJECT_INFO_CACHE = {}


async def object_info(url, ttl=300, headers=None):
    """整份节点定义（几 MB），按地址缓存几分钟，避免每次转换都拉。"""
    base = _base(url)
    now = time.time()
    hit = _OBJECT_INFO_CACHE.get(base)
    if hit and now - hit[0] < ttl:
        return hit[1]
    r = await _call('GET', url, '/object_info', headers, timeout=90)
    r.raise_for_status()
    data = r.json()
    _OBJECT_INFO_CACHE[base] = (now, data)
    return data


async def upload_image(url, data: bytes, filename: str, headers=None) -> str:
    files = {'image': (filename, data, 'image/png')}
    r = await _call('POST', url, '/upload/image', headers, timeout=60,
                    files=files, data={'overwrite': 'true', 'type': 'input'})
    r.raise_for_status()
    d = r.json()
    return (d['subfolder'] + '/' + d['name']) if d.get('subfolder') else d['name']


_CTRL_ESC = {'\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f'}


def _esc(v):
    """把值转义成能塞进 JSON 字符串字面量的样子。

    只转义 JSON 语法真正要求的字符：反斜杠、双引号、控制字符。
    换行必须写成 \\n（转义后仍是 JSON 里的一个换行），别换成空格——
    ComfyUI 的文本节点接受多行，压成一行会把标签之间的分隔、换行留白一起吞掉，
    生成出来的构图和源头那次就对不上了。
    """
    out = []
    for ch in str(v):
        if ch == '\\':
            out.append('\\\\')
        elif ch == '"':
            out.append('\\"')
        elif ch in _CTRL_ESC:
            out.append(_CTRL_ESC[ch])
        elif ch < ' ' or ch == '\x7f':
            out.append('\\u%04x' % ord(ch))
        else:
            out.append(ch)
    return ''.join(out)


# 模板里被当成字符串塞进来的数字：转成 JSON 数字再提交（编译一次，别在每层递归里重编）
_NUM = re.compile(r'-?\d+(\.\d+)?')

# 模板占位符 {{名字}}。只认变量表里那几个，剩下的当场报错——
# 不认识的占位符会被原样提交给 ComfyUI（比如把提示词框写成 {{positive}}，
# 模型实际收到的正向词就是字符串 "{{positive}}"），出图看着「提示词没生效」，很难查。
_PH = re.compile(r'\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}')


def unknown_placeholders(tpl: str, vars_: dict) -> list:
    """模板里出现、但变量表填不上的占位符名字（去重后按出现顺序）。"""
    out = []
    for name in _PH.findall(tpl or ''):
        if name not in vars_ and name not in out:
            out.append(name)
    return out


def build_workflow(tpl: str, vars_: dict) -> dict:
    unknown = unknown_placeholders(tpl, vars_)
    if unknown:
        raise ComfyError('工作流模板里有认不出的占位符：%s。可用的只有 %s；'
                         '正向提示词要写成 {{prompt}}，改好再出图。'
                         % ('、'.join('{{%s}}' % u for u in unknown),
                            '、'.join('{{%s}}' % k for k in vars_)))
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
            if isinstance(v, str) and not keep_str and _NUM.fullmatch(v):
                out[k] = float(v) if '.' in v else int(v)
            else:
                out[k] = _normalize(v)
        return out
    return o


async def queue_prompt(url, workflow, headers=None):
    r = await _call('POST', url, '/prompt', headers, timeout=30,
                    json={'prompt': workflow, 'client_id': 'atlas_' + uuid.uuid4().hex[:8]})
    if r.status_code != 200:
        raise ComfyError('ComfyUI 拒绝了任务（%s）：%s' % (r.status_code, r.text[:300]))
    d = r.json()
    if d.get('error'):
        raise ComfyError('ComfyUI 拒绝了任务：%s' % json.dumps(d['error'], ensure_ascii=False)[:300])
    if not d.get('prompt_id'):
        raise ComfyError('ComfyUI 没有返回 prompt_id')
    return d['prompt_id']


async def queue_state(url, headers=None):
    """返回 (running_ids, pending_ids)"""
    try:
        r = await _call('GET', url, '/queue', headers, timeout=8, quiet=True, retry=False)
        d = r.json()
        running = [x[1] for x in d.get('queue_running', []) if len(x) > 1]
        pending = [x[1] for x in d.get('queue_pending', []) if len(x) > 1]
        return running, pending
    except Exception:
        return [], []


async def wait_for(url, prompt_id, on_stage=None, timeout=600, headers=None):
    # get_event_loop() 在 3.12+ 已弃用、3.14 之后更容易出警告，协程里统一用 get_running_loop()
    loop = asyncio.get_running_loop()
    t0 = loop.time()
    next_queue = 0.0          # /queue 只用来报进度，隔几秒问一次就够，不必跟着 /history 每秒打
    while True:
        if loop.time() - t0 > timeout:
            # 超时不能只做到「不等了」：任务还留在 ComfyUI 那边继续跑、继续占显存，
            # 排在后面的任务全被它堵着，而这边已经报失败——两边状态对不上，没人知道它还在跑。
            # 和「取消」走同一套收尾：排队中的从队列删掉，正在跑的发 interrupt。
            stopped = await cancel_prompt(url, prompt_id, headers)
            mins = '%g' % round(timeout / 60.0, 1)
            if stopped == 'pending':
                raise ComfyError('等待出图超时（%s 分钟）：任务一直没轮到，已从 ComfyUI 队列里删掉'
                                 % mins)
            if stopped == 'running':
                raise ComfyError('等待出图超时（%s 分钟）：ComfyUI 还在跑这个任务，已请求它中断；'
                                 '要是显存没放开，去 ComfyUI 里再看一眼' % mins)
            raise ComfyError('等待出图超时（%s 分钟）：ComfyUI 里已经找不到这个任务了'
                             '（被手动中断过，或服务重启过）' % mins)
        r = await _call('GET', url, '/history/' + prompt_id, headers, timeout=15, quiet=True)
        r.raise_for_status()   # 401/403 之类直接抛出来，别在 json 解析处报个看不懂的错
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
        if on_stage and loop.time() >= next_queue:
            next_queue = loop.time() + 3.0
            running, pending = await queue_state(url, headers)
            if prompt_id in running:
                on_stage('生成中')
            elif prompt_id in pending:
                on_stage('排队中 %d' % (pending.index(prompt_id) + 1))
        await asyncio.sleep(1.0)


async def fetch_image(url, im, headers=None):
    r = await _call('GET', url, '/view', headers, timeout=60, params={
        'filename': im['filename'],
        'subfolder': im.get('subfolder', ''),
        'type': im.get('type', 'output'),
    })
    if 300 <= r.status_code < 400:
        r = await _follow_once(url, r, headers, 60)
    r.raise_for_status()
    return r.content


def _px_and_size(data):
    """从图片字节里读出 (像素面积, 'WxH')；解不出来就退回用字节数当权重。"""
    try:
        from io import BytesIO
        from PIL import Image
        with Image.open(BytesIO(data)) as im:
            return im.width * im.height, '%dx%d' % (im.width, im.height)
    except Exception:
        return len(data), '?'


async def pick_final(url, imgs, headers=None, note=None):
    """一个工作流里往往有好几个 SaveImage：草稿 / 中间图 / 成品。

    /history 的 outputs 按「图跑出来的先后顺序」排：草稿节点最先跑完，
    成品在放大链最末端、永远最后出图 —— 所以直接取最后一张就是成品。
    （取第一张会拿到草稿：分辨率 = 用户填的宽高、体积最小。）
    最后一张万一取不回来，往前退一张，不至于整单失败。
    """
    cands = [im for im in imgs if im.get('type') != 'temp']
    if not cands:
        raise ComfyError('ComfyUI 没有产出可用的图片')
    last_err = None
    for im in reversed(cands):
        try:
            data = await fetch_image(url, im, headers)
        except Exception as e:
            last_err = e
            continue
        _, wh = _px_and_size(data)
        if note:
            note('共 %d 张输出，取最后一张 %s（%s，%d KB）'
                 % (len(cands), im.get('filename'), wh, round(len(data) / 1024)))
        return im, data, wh
    raise ComfyError('输出图片都取不回来：%s' % (last_err or '未知错误'))


async def interrupt(url, headers=None):
    try:
        await _call('POST', url, '/interrupt', headers, timeout=10)
    except Exception:
        pass


async def cancel_prompt(url, prompt_id, headers=None):
    """在 ComfyUI 侧收掉一个任务，返回 'pending' / 'running' / ''（没找到）。

    顺序有讲究：先看它是不是还在排队，排队中的用 /queue delete 干净摘掉；
    只有它确实在跑才 interrupt——倒过来先 interrupt 会是「停掉别人正在跑的那个，
    我们的还在队列里排着」，越弄越乱。超时和手动取消都走这里。
    """
    running, pending = await queue_state(url, headers)
    if prompt_id in pending:
        try:
            await _call('POST', url, '/queue', headers, timeout=10,
                        json={'delete': [prompt_id]})
        except Exception:
            return ''
        return 'pending'
    if prompt_id in running:
        await interrupt(url, headers)
        return 'running'
    return ''


def friendly_net_error(err, url, label='ComfyUI'):
    """把 httpx 的底层连接错误翻译成人话；label 是后端的名字（ComfyUI / OpenAI 图像接口）。

    放在这里是因为翻译要用的异常链在 err_chain，出图 worker 与 ComfyUI 相关的接口都走它。
    """
    msg = str(err)
    low = msg.lower()
    # 控制台留一行原始异常（带完整异常链），排查时不用猜是哪层报的
    print('[net] %s %s · %s' % (label, url, err_chain(err)), flush=True)
    if '401' in msg or '403' in msg or 'unauthorized' in low or 'forbidden' in low:
        return ('%s 拒绝了请求（%s）：服务前面可能挂了认证，去设置 → ComfyUI 出图 → '
                '自定义请求头里加 Authorization。原始错误：%s' % (label, url, msg))
    if 'getaddrinfo' in low or 'name or service not known' in low or 'nodename' in low:
        return ('解析不了 %s 的域名（%s）：地址拼错，或本机 DNS 查不到这个域名。原始错误：%s'
                % (label, url, msg))
    if 'ssl' in low or 'tls' in low or 'handshake' in low or 'certificate' in low:
        return ('和 %s 的 TLS 握手被中断（%s）：这条链路会把「TLS1.2 + 该域名」的连接直接 RST，'
                '只有 TLS1.3 能过。客户端已强制 TLS1.3；若仍失败，检查 https_proxy 是否接管了连接，'
                '或对方 https 只开了 TLS1.2（设 COMFY_ALLOW_TLS12=1 可退回自动协商）。原始错误：%s'
                % (label, url, msg))
    if 'connect' in low or 'connection' in low or 'timeout' in low:
        return '连不上 %s（%s）：确认它已启动、地址端口对得上。原始错误：%s' % (label, url, msg)
    return msg
