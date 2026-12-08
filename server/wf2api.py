"""把 ComfyUI 画布格式（nodes / links）的工作流转成 /prompt 需要的 API 格式。

ComfyUI 里「保存」下来的 workflow 是画布格式，而提交任务要的是
{节点id: {class_type, inputs}}。这里用 /object_info 推断每个节点的
控件输入顺序，做一次尽力而为的转换：

  - Reroute / PrimitiveNode / rgthree 的虚拟节点会被透明处理
  - mode=4（bypass）的节点按同类型输入穿透，不提交
  - mode=2（永不执行）的节点直接报错，因为下游拿不到值
  - 可选地把 checkpoint / 种子 / 正负提示词 / 分辨率换成占位符

只支持平面图；带子图（definitions）的工作流会明确报错。
"""
import json
import math
import re

BYPASS_MODE = 4
MUTE_MODE = 2

CONTROL_TYPES = {'INT', 'FLOAT', 'STRING', 'BOOLEAN', 'COMBO'}
CONTROL_VALUES = {'fixed', 'randomize', 'increment', 'decrement'}
SEED_NAMES = {'seed', 'noise_seed'}
# 这些类型是「连线」而不是控件，其余字符串类型一律当控件处理
LINK_TYPES = {
    'MODEL', 'CLIP', 'VAE', 'CONDITIONING', 'LATENT', 'IMAGE', 'MASK', 'CONTROL_NET',
    'STYLE_MODEL', 'CLIP_VISION', 'CLIP_VISION_OUTPUT', 'UPSCALE_MODEL', 'GUIDER',
    'SIGMAS', 'SAMPLER', 'NOISE', 'AUDIO', 'VIDEO', 'PIXEL_IMAGE', 'WEBCAM',
    'POINT_CLOUD', 'TRACKS', 'MESH', 'VOXEL',
}

PRIMITIVE_TYPES = {'PrimitiveNode'}
TRANSPARENT_TYPES = {'Reroute'}
# 纯画布装饰 / 虚拟控制节点，服务端并不存在
SKIP_TYPES = {
    'Note', 'MarkdownNote',
    'Label (rgthree)', 'Bookmark (rgthree)',
    'Fast Groups Bypasser (rgthree)', 'Fast Groups Muter (rgthree)',
    'Image Comparer (rgthree)', 'Note (rgthree)',
}
# 虚拟节点，但它的值会被前端塞进连着的输入里，当常量处理
VIRTUAL_VALUE_TYPES = {'Seed (rgthree)'}

# 模型链上可以继续往上游追的节点
MODEL_PATCH_TYPES = {
    'LoraLoaderModelOnly', 'LoraLoader', 'ModelAttentionBackend',
    'SkipLayerGuidanceDiTSimple', 'SkipLayerGuidanceDIT', 'ModelSamplingFlux',
    'ModelSamplingSD3', 'ModelSamplingAuraFlow', 'ModelSamplingDiscrete',
    'FreeU', 'FreeU_V2', 'PatchModelAddDownscale', 'DiffControlNetLoader',
    'LoraLoaderModelOnly_Spectrum', 'TESpeedMoss',
}
CHECKPOINT_TYPES = {'UNETLoader', 'CheckpointLoaderSimple', 'ImageOnlyCheckpointLoader'}
SIZE_NODE_TYPES = {'EmptyLatentImage', 'EmptySD3LatentImage'}
SAMPLER_TYPES = {'KSampler', 'KSamplerAdvanced', 'KSamplerSelect', 'SamplerCustom',
                 'SamplerCustomAdvanced'}

# 接口开放的占位符。想多开一个（比如想能换底模），把名字加进来即可，
# 下面各个绑定分支已经按名字 gate 好了。
PLACEHOLDERS = ('prompt', 'width', 'height', 'steps', 'cfg', 'seed')
# 文本类节点里可能存放字面量的字段名
TEXT_FIELDS = ('prompt', 'text', 'string', 'value')


class ConvertError(Exception):
    pass


def _as_link(item):
    if isinstance(item, list) and len(item) >= 5:
        return {'id': item[0], 'origin': item[1], 'oslot': item[2],
                'target': item[3], 'tslot': item[4], 'type': item[5] if len(item) > 5 else None}
    if isinstance(item, dict):
        return {'id': item.get('id'), 'origin': item.get('origin_id'),
                'oslot': item.get('origin_slot'), 'target': item.get('target_id'),
                'tslot': item.get('target_slot'), 'type': item.get('type')}
    return None


def _parse_ratio(text):
    """'9:16 (Portrait Widescreen)' → (9, 16)"""
    m = re.search(r'(\d+)\s*[:xX/]\s*(\d+)', str(text or ''))
    if not m:
        return None
    a, b = int(m.group(1)), int(m.group(2))
    return (a, b) if a > 0 and b > 0 else None


def _input_names(info):
    """object_info 里声明的全部输入名（required + optional，保持顺序）。"""
    names = []
    inp = (info or {}).get('input') or {}
    for group in ('required', 'optional'):
        for name in (inp.get(group) or {}):
            names.append(name)
    return names


def _widget_names(info):
    """按 object_info 里 required → optional 的顺序，列出所有控件输入名。"""
    names = []
    inp = (info or {}).get('input') or {}
    for group in ('required', 'optional'):
        for name, ent in (inp.get(group) or {}).items():
            t = ent[0] if isinstance(ent, (list, tuple)) and ent else ent
            if isinstance(t, list) or (isinstance(t, dict) and 'options' in t):
                names.append(name)          # 下拉框
            elif isinstance(t, str) and t not in LINK_TYPES:
                names.append(name)          # 数字 / 文本 / 开关 / 动态下拉
    return names


def _node_widgets(node, info):
    """取出节点的控件值：新版前端给了 widgets_values_named，直接按名字取。"""
    vals = node.get('widgets_values')
    named = node.get('widgets_values_named')
    if not isinstance(named, dict) and isinstance(vals, dict):
        named = vals
    if isinstance(named, dict):
        # 只保留真正的输入名。注意动态下拉（COMFY_DYNAMICCOMBO_V3）的子控件
        # 在 named 里是 "resize_type.multiplier" 这种带前缀的键，而 /prompt 里
        # 要的正是这个带前缀的全名——不能按顶层输入名过滤掉，否则像
        # ResizeImageMaskNode 就会少了 multiplier，ComfyUI 直接报
        # 「Required input is missing: multiplier」并把整条下游支路忽略。
        allowed = set(_input_names(info))
        return {k: v for k, v in named.items()
                if k in allowed or ('.' in k and k.split('.', 1)[0] in allowed)}
    names = _widget_names(info)
    if not names or not isinstance(vals, list):
        return {}
    # 老格式：按顺序塞；被转成连线的控件不在 widgets_values 里，先剔掉
    linked = set()
    for inp in node.get('inputs') or []:
        if inp.get('link') is not None:
            w = inp.get('widget') or {}
            name = inp.get('name') or w.get('name')
            if name:
                linked.add(name)
    order = [n for n in names if n not in linked]
    out = {}
    i = 0
    for name in order:
        if i >= len(vals):
            break
        out[name] = vals[i]
        i += 1
        if name in SEED_NAMES and i < len(vals) and isinstance(vals[i], str) and vals[i] in CONTROL_VALUES:
            i += 1  # control_after_generate
    return out


class _Converter:
    def __init__(self, graph, object_info):
        self.graph = graph
        self.info = object_info or {}
        self.nodes = {}
        for n in graph.get('nodes') or []:
            if isinstance(n, dict) and n.get('id') is not None:
                self.nodes[n['id']] = n
        self.links = {}
        for item in graph.get('links') or []:
            l = _as_link(item)
            if l and l['id'] is not None:
                self.links[l['id']] = l
        self.warnings = []
        self.unknown = set()

    # ---------- 工具 ----------
    def _is_skip(self, node):
        t = node.get('type')
        if t in SKIP_TYPES or t in TRANSPARENT_TYPES or t in PRIMITIVE_TYPES or t in VIRTUAL_VALUE_TYPES:
            return True
        if t not in self.info and not (node.get('outputs') or node.get('inputs')):
            return True   # 纯 UI 节点
        return False

    def _mode(self, node):
        return node.get('mode') or 0

    def _input_name(self, inp):
        return inp.get('name') or (inp.get('widget') or {}).get('name')

    def resolve(self, link_id, want_type, seen=None):
        """把一条连线解析成 API 格式里的 [节点id, 输出槽]，顺带穿掉 Reroute / bypass。"""
        seen = seen or set()
        if link_id in seen:
            raise ConvertError('连线成环（link %s）' % link_id)
        seen.add(link_id)
        l = self.links.get(link_id)
        if not l:
            raise ConvertError('引用了不存在的连线 %s' % link_id)
        origin = l['origin']
        node = self.nodes.get(origin)
        if node is None:
            raise ConvertError('连线指向不存在的节点 #%s' % origin)
        t = node.get('type')
        info = self.info.get(t)
        if t in PRIMITIVE_TYPES or t in VIRTUAL_VALUE_TYPES:
            vals = node.get('widgets_values')
            if isinstance(vals, list) and vals:
                v = vals[0]
            elif isinstance(vals, dict):
                v = next(iter(vals.values()), 0)
            else:
                v = 0
            if isinstance(v, str) and v in CONTROL_VALUES:
                v = 0
            return v
        if self._mode(node) == MUTE_MODE:
            raise ConvertError('节点 #%s（%s）被设成「永不执行」，下游拿不到值，请改成 bypass 或启用'
                               % (origin, t))
        if self._mode(node) == BYPASS_MODE:
            cands = [i for i in (node.get('inputs') or [])
                     if i.get('link') is not None and i.get('type') in (want_type, '*', None)]
            if not cands:
                raise ConvertError('节点 #%s（%s）被 bypass，但找不到 %s 类型的输入可以穿透'
                                   % (origin, t, want_type))
            return self.resolve(cands[0]['link'], want_type, seen)
        if t in TRANSPARENT_TYPES or t in SKIP_TYPES:
            inner = [i for i in (node.get('inputs') or []) if i.get('link') is not None]
            same = [i for i in inner if i.get('type') in (want_type, '*', None)]
            cand = same or inner
            if not cand:
                raise ConvertError('节点 #%s（%s）只是画布控件却被连线引用' % (origin, t))
            return self.resolve(cand[0]['link'], want_type, seen)
        if info is None and not node.get('outputs'):
            raise ConvertError('节点 #%s（%s）没有输出，却被连线引用' % (origin, t))
        return [str(origin), l['oslot']]

    # ---------- 转换 ----------
    def to_prompt(self):
        prompt = {}
        for node in self.graph.get('nodes') or []:
            if not isinstance(node, dict):
                continue
            t = node.get('type')
            if self._is_skip(node):
                continue
            if self._mode(node) == BYPASS_MODE:
                continue   # bypass 的节点不提交，连线已经穿透
            info = self.info.get(t)
            if info is None:
                self.unknown.add(t)
                prompt[str(node['id'])] = {'class_type': t, 'inputs': {}}
                continue
            inputs = {}
            for inp in node.get('inputs') or []:
                name = self._input_name(inp)
                lid = inp.get('link')
                if lid is None or not name:
                    continue
                inputs[name] = self.resolve(lid, inp.get('type'))
            for k, v in _node_widgets(node, info).items():
                if k not in inputs:
                    inputs[k] = v
            ent = {'class_type': t, 'inputs': inputs}
            title = node.get('title')
            if title:
                ent['_meta'] = {'title': title}
            prompt[str(node['id'])] = ent
        return prompt

    # ---------- 文本链 ----------
    def _text_leaves(self, prompt, node, depth=0):
        """沿 text / string_* 等输入往下找，返回所有「存字面量文本」的 (节点id, 字段, 文本)。"""
        out = []
        if depth > 8:
            return out
        for _k, v in (node.get('inputs') or {}).items():
            if not (isinstance(v, list) and len(v) == 2):
                continue
            child = prompt.get(str(v[0]))
            if not child:
                continue
            ins = child.get('inputs') or {}
            hit = next((f for f in TEXT_FIELDS if isinstance(ins.get(f), str)), None)
            if hit:
                out.append((str(v[0]), hit, ins[hit]))
            else:
                out.extend(self._text_leaves(prompt, child, depth + 1))
        return out

    def _marked_text_nodes(self, prompt):
        """按节点标题里的 {{xxx}} 标记，返回 {占位符名: [(节点id, 字段), ...]}。

        工作流里把标题写成 "画面描述 · {{prompt}}"，就是显式告诉转换器
        「这个节点是提示词注入口」——比猜长度可靠，也不影响在 ComfyUI 里直接跑。
        """
        out = {}
        for nid, ent in prompt.items():
            title = (ent.get('_meta') or {}).get('title') or ''
            for ph in re.findall(r'\{\{\s*(\w+)\s*\}\}', title):
                ins = ent.get('inputs') or {}
                field = next((f for f in TEXT_FIELDS if f in ins), None)
                if field:
                    out.setdefault(ph, []).append((nid, field))
        return out

    def _inject_text(self, prompt, cid, ph):
        """把占位符写进 text 链路；返回真正写入的节点 id，没写返回 None。

        - text 是字面量：直接替换
        - text 是连线：链上只有一个文本叶子就注入叶子（拼接链得以保留）
        - 链上有多个叶子又没标记：退回覆盖编码节点，并警告（提示词能进，但拼接链被旁路）
        """
        ent = prompt[cid]
        cur = ent['inputs'].get('text')
        if isinstance(cur, str) and '{{' in cur:
            return None                      # 模板作者自己写了占位符，尊重
        if not isinstance(cur, list):
            ent['inputs']['text'] = ph
            return cid
        leaves = [l for l in self._text_leaves(prompt, ent) if '{{' not in (l[2] or '')]
        if len(leaves) == 1:
            nid, field, _txt = leaves[0]
            prompt[nid]['inputs'][field] = ph
            return nid
        if len(leaves) > 1:
            self.warnings.append(
                '提示词链上挂着 %d 个文本节点（%s），%s 只能落在编码节点 #%s 上，'
                '上游拼接链会被旁路；想保留就在真正的源头节点标题里写上 %s'
                % (len(leaves), '、'.join('#' + x[0] for x in leaves), ph, cid, ph))
        ent['inputs']['text'] = ph
        return cid

    # ---------- 占位符 ----------
    def _trace(self, src, kind, max_hops=10):
        """从 [id, slot] 出发，沿 kind 类型的输入往上游走，返回途经的节点。"""
        chain = []
        seen = set()
        cur = src
        while isinstance(cur, list) and len(cur) == 2 and len(chain) < max_hops:
            nid = cur[0]
            if nid in seen:
                break
            seen.add(nid)
            node = self.nodes.get(int(nid)) if str(nid).isdigit() else None
            if node is None:
                break
            chain.append(node)
            nxt = None
            for inp in node.get('inputs') or []:
                if inp.get('link') is not None and inp.get('type') == kind:
                    nxt = self.resolve(inp['link'], kind)
                    break
            if nxt is None:
                break
            cur = nxt
        return chain

    def _seed_owner(self, prompt, src, max_hops=4):
        """种子是连线来的（SeedNode / 种子拼接节点）时，找到真正存种子的那个节点。

        返回 (node_id, field)：直接把 {{seed}} 写到源头节点上，
        而不是把采样器的 seed 输入改成字符串 —— 那样会把这根线剪掉、留下孤儿节点。
        """
        cur = src
        seen = set()
        while isinstance(cur, list) and len(cur) == 2 and len(seen) < max_hops:
            nid = str(cur[0])
            if nid in seen:
                break
            seen.add(nid)
            ent = prompt.get(nid)
            if not ent:
                break
            ins = ent.get('inputs') or {}
            for key in ('seed', 'noise_seed'):
                if key in ins:
                    return (nid, key)
            nxt = None
            for v in ins.values():
                if isinstance(v, list) and len(v) == 2:
                    nxt = v
                    break
            cur = nxt
        return None

    def _linked_size(self, node, prompt):
        """宽高被 ResolutionSelector 这类节点算出来时，把真实像素算出来。"""
        src = None
        for inp in node.get('inputs') or []:
            if self._input_name(inp) == 'width' and inp.get('link') is not None:
                try:
                    src = self.resolve(inp['link'], inp.get('type'))
                except ConvertError:
                    src = None
                break
        if not isinstance(src, list):
            return None
        src_node = self.nodes.get(int(src[0])) if str(src[0]).isdigit() else None
        if not src_node or 'ResolutionSelector' not in str(src_node.get('type')):
            return None
        vals = _node_widgets(src_node, self.info.get(src_node.get('type')))
        ratio = _parse_ratio(vals.get('aspect_ratio'))
        if not ratio:
            return None
        wr, hr = ratio
        try:
            mp = float(vals.get('megapixels') or 1)
            mult = max(1, int(vals.get('multiple') or 8))
        except (TypeError, ValueError):
            return None
        if mp <= 0:
            return None
        # 与 comfy_extras/nodes_resolution.py 同式
        scale = math.sqrt(mp * 1024 * 1024 / (wr * hr))
        return (round(wr * scale / mult) * mult, round(hr * scale / mult) * mult)

    @staticmethod
    def _new_node_id(prompt):
        """给复制出来的节点挑个没被占用的 id（沿用数字 id，挑最大的 +1）。"""
        nums = [int(k) for k in prompt if str(k).isdigit()]
        return str((max(nums) + 1) if nums else 1)

    @staticmethod
    def _rewire(prompt, start, target_id, new_id, slot=0):
        """从采样器的某个输入出发，把链路上第一个直接引用 target_id 的输入改指 new_id。"""
        cur = start
        seen = set()
        while isinstance(cur, list) and len(cur) == 2:
            nid = str(cur[0])
            if nid in seen:
                return False
            seen.add(nid)
            node = prompt.get(nid)
            if not node:
                return False
            nxt = None
            for k, v in (node.get('inputs') or {}).items():
                if not isinstance(v, list) or len(v) != 2:
                    continue
                if str(v[0]) == str(target_id) and int(v[1] or 0) == int(slot or 0):
                    node['inputs'][k] = [new_id, slot]
                    return True
                if nxt is None:
                    nxt = v
            cur = nxt
        return False

    def bind_placeholders(self, prompt):
        """把工作流里的值换成模板占位符。

        默认只开 PLACEHOLDERS 里那 5 个：提示词 / 宽 / 高 / 步数 / CFG。
        其余（底模、采样器、种子、负向词、LoRA 权重、补充词……）一律按工作流里的
        实际值原样写死 —— 也就是「转换时画图用什么值，接口里就是什么值」，
        不会再出现模板里改了一句词、出图毫无反应。
        """
        bound = []
        defaults = {}
        active = [(nid, n) for nid, n in self.nodes.items()
                  if self._mode(n) == 0 and str(nid) in prompt]

        samplers = [(nid, n) for nid, n in active if n.get('type') in SAMPLER_TYPES]

        # 主干采样器：潜变量直接来自 EmptyLatent* 的那个，找不到就退化成第一个
        def latent_of(nid):
            ins = prompt[str(nid)]['inputs']
            return ins.get('latent_image') or ins.get('latent')

        base_id = None
        for nid, _node in samplers:
            src = latent_of(nid)
            if not isinstance(src, list):
                continue
            if any(c.get('type') in SIZE_NODE_TYPES for c in self._trace(src, 'LATENT')):
                base_id = nid
                break
        if base_id is None and samplers:
            base_id = samplers[0][0]
        order = ([s for s in samplers if s[0] == base_id]
                 + [s for s in samplers if s[0] != base_id])

        # --- 1) 标题标记优先：写了 {{prompt}} 的节点就是注入口，不问、不猜 ---
        marked = self._marked_text_nodes(prompt) if 'prompt' in PLACEHOLDERS else {}
        for ph, targets in marked.items():
            if ph not in PLACEHOLDERS:
                continue
            for nid, field in targets:
                prompt[nid]['inputs'][field] = '{{%s}}' % ph
            bound.append('正向提示词' if ph == 'prompt' else ph)

        # --- 2) 种子 / 底模（默认不开放） ---
        if 'seed' in PLACEHOLDERS:
            touched = set()
            for nid, _node in samplers:
                ent = prompt[str(nid)]
                for key in ('seed', 'noise_seed'):
                    if key not in ent['inputs']:
                        continue
                    val = ent['inputs'][key]
                    if isinstance(val, list):
                        owner = self._seed_owner(prompt, val)
                        if owner:
                            oid, ofield = owner
                            _old = prompt[oid]['inputs'][ofield]
                            if isinstance(_old, (int, float)):
                                defaults['seed'] = int(_old)
                            prompt[oid]['inputs'][ofield] = '{{seed}}'
                            if oid not in touched:
                                touched.add(oid)
                                bound.append('种子')
                        # 找不到源头就保持原样（宁可固定，也不剪断连线）
                    else:
                        if isinstance(val, (int, float)):
                            defaults['seed'] = int(val)
                        ent['inputs'][key] = '{{seed}}'
                        bound.append('种子')
                    break

        if 'ckpt' in PLACEHOLDERS:
            for nid, _node in order:
                src = prompt[str(nid)]['inputs'].get('model')
                if not isinstance(src, list):
                    continue
                loader = None
                for cand in self._trace(src, 'MODEL'):
                    if cand.get('type') in CHECKPOINT_TYPES:
                        loader = cand
                        break
                if loader is None:
                    continue
                ent = prompt.get(str(loader['id']))
                if not ent:
                    continue
                key = 'ckpt_name' if 'ckpt_name' in ent['inputs'] else 'unet_name'
                if key not in ent['inputs']:
                    break
                defaults['ckpt'] = ent['inputs'][key]
                ent['inputs'][key] = '{{ckpt}}'
                bound.append('checkpoint' if key == 'ckpt_name' else 'UNET')
                break

        # --- 3) 提示词：标记优先，没标记才自动识别 ---
        prompt_target = None
        if 'prompt' in PLACEHOLDERS and 'prompt' not in marked:
            for nid, _node in order:
                src = prompt[str(nid)]['inputs'].get('positive')
                if not isinstance(src, list):
                    continue
                for cand in self._trace(src, 'CONDITIONING'):
                    cid = str(cand['id'])
                    ent = prompt.get(cid)
                    if not ent or 'text' not in ent['inputs']:
                        continue
                    if not ent['class_type'].startswith('CLIPTextEncode'):
                        continue
                    prompt_target = self._inject_text(prompt, cid, '{{prompt}}')
                    if prompt_target is not None:
                        bound.append('正向提示词')
                    break
                break

        # --- 4) 负向（默认不开放；开了会把和正向共用文本框的节点复制一份） ---
        if 'negative' in PLACEHOLDERS:
            for nid, _node in order:
                src = prompt[str(nid)]['inputs'].get('negative')
                if not isinstance(src, list):
                    continue
                for cand in self._trace(src, 'CONDITIONING'):
                    cid = str(cand['id'])
                    ent = prompt.get(cid)
                    if not ent or 'text' not in ent['inputs']:
                        continue
                    if not ent['class_type'].startswith('CLIPTextEncode'):
                        continue
                    if isinstance(ent['inputs']['text'], list) or cid == prompt_target:
                        new_id = self._new_node_id(prompt)
                        copy = json.loads(json.dumps(ent))
                        copy['inputs']['text'] = '{{negative}}'
                        prompt[new_id] = copy
                        self._rewire(prompt, src, cid, new_id)
                        self.warnings.append(
                            '正向和负向原本共用文本框 #%s，已复制一份 #%s 单独放负向提示词'
                            % (cid, new_id))
                    else:
                        ent['inputs']['text'] = '{{negative}}'
                    bound.append('负向提示词')
                    break

        # --- 5) 采样参数：只绑主干，细化 / 放大那几段保持工作流原值 ---
        if base_id is not None:
            ent = prompt[str(base_id)]
            for src_key, ph in (('steps', 'steps'), ('cfg', 'cfg'),
                                ('sampler_name', 'sampler'), ('scheduler', 'scheduler')):
                if ph not in PLACEHOLDERS:
                    continue
                val = ent['inputs'].get(src_key)
                if val is None or isinstance(val, list):
                    continue
                ent['inputs'][src_key] = '{{%s}}' % ph
                defaults[ph] = val
            if any(k in defaults for k in ('steps', 'cfg', 'sampler', 'scheduler')):
                bound.append('采样参数')

        # --- 6) 尺寸：ResolutionSelector 算出来的真实像素，顺手填进表单默认值 ---
        for nid, node in active:
            if node.get('type') not in SIZE_NODE_TYPES:
                continue
            ent = prompt[str(nid)]
            linked = {self._input_name(i) for i in (node.get('inputs') or [])
                      if i.get('link') is not None}
            size = self._linked_size(node, prompt) if linked & {'width', 'height'} else None
            if size:
                # 工作流用 ResolutionSelector 算尺寸，把算出来的值带进设置
                defaults['width'], defaults['height'] = size
                self.warnings.append('宽高原先由 ResolutionSelector 计算，已按 %d×%d 填进设置' % size)
            else:
                widgets = _node_widgets(node, self.info.get(node.get('type')))
                linked_w = linked & {'width', 'height'}
                if linked_w:
                    # 换算不出来就别乱覆盖，保留工作流自己的尺寸
                    self.warnings.append('宽高由工作流里的节点控制（换算不出来），'
                                         '设置里的宽/高对这个模板无效')
                    break
                if widgets.get('width') is not None:
                    defaults['width'] = widgets['width']
                if widgets.get('height') is not None:
                    defaults['height'] = widgets['height']
            if 'width' in PLACEHOLDERS and 'height' in PLACEHOLDERS:
                ent['inputs']['width'] = '{{width}}'
                ent['inputs']['height'] = '{{height}}'
                bound.append('分辨率')
            break

        return bound, defaults


def looks_like_api(obj):
    """判断是不是已经是 /prompt 需要的 API 格式（{id: {class_type, inputs}}）。"""
    if not isinstance(obj, dict) or not obj or 'nodes' in obj:
        return False
    return all(isinstance(v, dict) and 'class_type' in v for v in obj.values())


def convert(graph, object_info, bind=True):
    """返回 {'prompt': {...}, 'warnings': [...], 'bound': [...], 'nodes': n}"""
    if not isinstance(graph, dict) or not isinstance(graph.get('nodes'), list):
        raise ConvertError('这不是 ComfyUI 画布格式的工作流（缺少 nodes 数组）。'
                           'API 格式的 JSON 可以直接用，不需要转换。')
    if graph.get('definitions') or graph.get('subgraphs'):
        raise ConvertError('工作流里用了子图（subgraph），暂不支持；'
                           '请在 ComfyUI 里展开成普通节点再保存一份。')
    conv = _Converter(graph, object_info)
    prompt = conv.to_prompt()
    if not prompt:
        raise ConvertError('转换后没有任何节点，确认工作流不是空的')
    if conv.unknown:
        raise ConvertError('这些节点没在 ComfyUI 里注册（缺少对应的 custom node）：%s'
                           % ', '.join(sorted(conv.unknown)))
    bound, defaults = conv.bind_placeholders(prompt) if bind else ([], {})
    if not any(e['class_type'] in ('SaveImage', 'BatchImageSaverCN', 'Image Save')
               for e in prompt.values()):
        conv.warnings.append('没有启用的 SaveImage 节点，任务跑完也取不到图片')
    return {'prompt': prompt, 'warnings': conv.warnings,
            'bound': sorted(set(bound), key=bound.index),
            'defaults': defaults, 'nodes': len(prompt)}
