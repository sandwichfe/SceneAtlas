"""设置与元信息：读写设置、内置提示词、接口探活、通用 meta。"""
from fastapi import APIRouter, HTTPException, Request

from .. import db, llm
from ..config import apply_style_preset, load_settings, public_settings, save_settings

router = APIRouter()


@router.get('/api/settings')
def get_settings():
    return public_settings(load_settings())


@router.put('/api/settings')
async def put_settings(req: Request):
    incoming = await req.json()
    cur = load_settings()

    def merge(dst, src, key_path=''):
        for k, v in (src or {}).items():
            if k in ('hasKey',):
                continue
            if k == 'comfyHeaders':   # 请求头整体替换：页面上删掉的那条要真的消失
                dst[k] = {str(a).strip(): str(b) for a, b in (v or {}).items() if str(a).strip()}
            elif k == 'workflows':    # 工作流模板库同理：删掉的模板别被递归合并留下来
                dst[k] = {str(a): b for a, b in (v or {}).items() if str(a).strip()}
            elif isinstance(v, dict) and isinstance(dst.get(k), dict):
                merge(dst[k], v, key_path + '.' + k)
            elif k in ('apiKey',) and (v == '' or v is None):
                continue  # 空值表示不修改
            else:
                dst[k] = v

    merge(cur, incoming)
    # 画风切换：预设是这三段词的源头，合并后按当前画风重算顶层字段；旧前端没带这两个字段就别动
    if 'stylePreset' in incoming or 'stylePresets' in incoming:
        apply_style_preset(cur)
    # 和内置默认一模一样、或者被清空的提示词都不落盘：以后改代码里的默认值仍能生效
    prompts = cur['llm'].get('prompts') or {}
    for k in [k for k, v in prompts.items()
              if v == llm.DEFAULT_PROMPTS.get(k) or not (v or '').strip()]:
        prompts.pop(k)
    if not prompts:
        cur['llm'].pop('prompts', None)
    save_settings(cur)
    return public_settings(cur)


@router.get('/api/prompts/defaults')
def prompts_defaults():
    """内置默认提示词，给设置页的「恢复默认」用"""
    return {'prompts': llm.DEFAULT_PROMPTS, 'labels': llm.PROMPT_LABELS}


@router.post('/api/llm/test')
async def llm_test(req: Request):
    """用设置表单里当前填的 baseUrl / apiKey 探活，并尽量把模型列表拉回来"""
    body = await req.json()
    saved = load_settings()['llm']
    cfg = {
        'baseUrl': (body.get('baseUrl') or '').strip() or saved.get('baseUrl', ''),
        'model': (body.get('model') or '').strip() or saved.get('model', ''),
        # Key 不会下发到浏览器，表单里通常是空的，这时用本机已保存的那把
        'apiKey': (body.get('apiKey') or '').strip() or saved.get('apiKey', ''),
    }
    try:
        models, note = await llm.probe(cfg)
    except llm.LLMError as e:
        raise HTTPException(400, str(e))
    return {'ok': True, 'models': models, 'note': note}


@router.post('/api/image/test')
async def image_test(req: Request):
    """探活 OpenAI 兼容图像接口，并尽量拉回模型列表给下拉选择"""
    body = await req.json()
    saved = load_settings()['image'].get('openai') or {}
    conf = {
        'baseUrl': (body.get('baseUrl') or '').strip() or saved.get('baseUrl', ''),
        # Key 不下发浏览器，表单里通常是空的，这时用本机已保存的那把
        'apiKey': (body.get('apiKey') or '').strip() or saved.get('apiKey', ''),
    }
    try:
        models, note = await llm.probe_image(conf)
    except llm.LLMError as e:
        raise HTTPException(400, str(e))
    return {'ok': True, 'models': models, 'note': note}


@router.get('/api/meta/{k}')
def get_meta(k: str):
    return {'v': db.get_meta(k, None)}


@router.put('/api/meta/{k}')
async def put_meta(k: str, req: Request):
    body = await req.json()
    db.set_meta(k, body.get('v'))
    return {'ok': True}
