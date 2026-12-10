"""把 ComfyUI 画布格式（nodes / links）的工作流转成 /prompt 需要的 API 格式。

ComfyUI 里「保存」下来的 workflow 是画布格式，而提交任务要的是
{节点id: {class_type, inputs}}。这里用 /object_info 推断每个节点的
控件输入顺序，做一次尽力而为的转换：

  - Reroute / PrimitiveNode / rgthree 的虚拟节点会被透明处理
  - mode=4（bypass）的节点按同类型输入穿透，不提交
  - mode=2（静音 / 永不执行）的节点及其死分支不提交（和画布行为一致），
    只有剪不断的情况才报错
  - 可选地把 checkpoint / 种子 / 正负提示词 / 分辨率换成占位符
  - 提示词注入不做猜测：文本链上不止一个输入框时，只认标题里写了
    {{prompt}} 的那个；没有就直接报错，让作者在工作流里标清楚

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
# 能把图落盘的节点：一个都没有的话，任务跑完也取不到成品
OUTPUT_TYPES = {'SaveImage', 'BatchImageSaverCN', 'Image Save'}

# 接口开放的占位符。想多开一个（比如想能换底模），把名字加进来即可，
# 下面各个绑定分支已经按名字 gate 好了。
PLACEHOLDERS = ('prompt', 'width', 'height', 'steps', 'cfg', 'seed')

# 转换口径版本：占位符怎么绑、输出里放什么变了就 +1。
# 前端把拉取时的版本记进模板来源里，比当前值小的标「旧版转换」，提示重新拉——
# 否则转换逻辑改了，模板还是老口径，用户看着「已最新」却永远享受不到修正。
#   1 → 2：种子只绑主段（不再全段同种子）、后续段原值记进 defaults.seedStages
CONVERT_VERSION = 2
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


# 这两类是「输入容器」而不是控件：matchtype 只是个类型选择器，autogrow 会长出
# 一堆以 prefix 开头的真实输入（image_0、image_1…），都不占 widgets_values 的格子。
NON_WIDGET_TYPES = {'COMFY_MATCHTYPE_V3', 'COMFY_AUTOGROW_V3'}


def _widget_names(info):
    """按 object_info 里 required → optional 的顺序，列出所有控件输入名。"""
    names = []
    inp = (info or {}).get('input') or {}
    for group in ('required', 'optional'):
        for name, ent in (inp.get(group) or {}).items():
            t = ent[0] if isinstance(ent, (list, tuple)) and ent else ent
            opt = ent[1] if isinstance(ent, (list, tuple)) and len(ent) > 1 else None
            if isinstance(opt, dict) and opt.get('forceInput'):
                continue                    # 纯插座（只能连线），从来不是控件
            if isinstance(t, str) and t in NON_WIDGET_TYPES:
                continue
            if isinstance(t, list) or (isinstance(t, dict) and 'options' in t):
                names.append(name)          # 下拉框
            elif isinstance(t, str) and t not in LINK_TYPES:
                names.append(name)          # 数字 / 文本 / 开关 / 动态下拉
    return names


def _widget_entry(info, name):
    """object_info 里某个输入的声明（形如 [类型, 选项] 或裸类型）。"""
    inp = (info or {}).get('input') or {}
    for group in ('required', 'optional'):
        ent = (inp.get(group) or {}).get(name)
        if ent is not None:
            return ent
    return None


def _subwidget_names(info, name, selected):
    """动态下拉（COMFY_DYNAMICCOMBO_V3）的子控件名。

    这些子控件的值在位置表里各占一格，而输入名是 "resize_type.multiplier" 这种
    带前缀的写法，随当前选中的选项变化（选「按倍率」才有多倍率这一格）。
    """
    ent = _widget_entry(info, name)
    t = ent[0] if isinstance(ent, (list, tuple)) and ent else ent
    if not (isinstance(t, list) and t and t[0] == 'COMFY_DYNAMICCOMBO_V3'):
        return []
    opt_meta = t[1] if len(t) > 1 and isinstance(t[1], dict) else {}
    for opt in opt_meta.get('options') or []:
        if not isinstance(opt, dict) or opt.get('key') != selected:
            continue
        ins = opt.get('inputs') or {}
        names = []
        for group in ('required', 'optional'):
            names.extend((ins.get(group) or {}).keys())
        return names
    return []


def _positional_widgets(node, info, named=None):
    """把位置表 widgets_values 按 object_info 的声明顺序映射成 {控件名: 值}。"""
    vals = node.get('widgets_values')
    if not isinstance(vals, list):
        return {}
    all_names = _widget_names(info)
    if not all_names or not vals:
        return {}
    # 哪些控件真的占了一个格子？命名表最可靠——它相当于「节点上现有控件」的快照。
    # 同一个控件被转成连线后，有的仍占格子（如 seed 连 rgthree 的 Seed），有的已经
    # 不占（forceInput、动态增删的插座），只看 object_info 分不出来；命名表里出现过
    # 这个名字（或它的子控件 "父.子"）才算占格。
    names = all_names
    if isinstance(named, dict) and named:
        parents = {k.split('.', 1)[0] for k in named}
        names = [n for n in all_names if n in named or n in parents]
    if not names:
        return {}
    # 动态下拉子控件占的格子用命名表确认（命名表带 "父.子" 的键，顺序即槽位顺序）；
    # 命名表没有这份信息时，按 object_info 里当前选项的 inputs 推。
    subs = {}
    if isinstance(named, dict):
        for key in named:
            if '.' in key:
                parent = key.split('.', 1)[0]
                if parent in names:
                    subs.setdefault(parent, []).append(key)
    out = {}
    i = 0
    for name in names:
        if i >= len(vals):
            break
        out[name] = vals[i]
        i += 1
        if name in SEED_NAMES and i < len(vals) and isinstance(vals[i], str) and vals[i] in CONTROL_VALUES:
            i += 1  # control_after_generate
        children = subs.get(name) or [name + '.' + s for s in _subwidget_names(info, name, out[name])]
        for child in children:
            if i >= len(vals):
                break
            out[child] = vals[i]
            i += 1
    return out


def _node_widgets(node, info, warn=None):
    """取出节点的控件值。

    ComfyUI 前端把同一批控件值存了两份：位置表 widgets_values（数组，靠顺序对位，
    不带名字）和命名表 widgets_values_named（字典，靠控件名）。两者权威性不对等：
    「按名字还原」的开关 Comfy.Workflow.NamedValuesRestore 在 0.45 前端里仍是
    experimental + defaultValue:false，所以画布读文件、排队执行、保存都以位置表为准，
    命名表只是随文件附带的一份副本。两份一旦不一致（跨版本迁移时前端会漏同步），
    谁优先就读到了不同的参数——这里必须跟源头同口径，以位置表为主。

    命名表只剩两个用途：一是补动态下拉的子控件（"resize_type.multiplier" 这类键在
    位置表里没有独立名字，必须带上，否则 ComfyUI 报 Required input is missing）；
    二是位置表完全没有可用信息时（老格式把值存成 dict、或 object_info 里查不到控件名）
    整体退回命名表。

    两份都有但值不一致时通过 warn 回调抛一条提示：这种文件本身已经自相矛盾，
    继续安静地跑，出图就会和画布上看到的不是同一组参数。
    """
    vals = node.get('widgets_values')
    named = node.get('widgets_values_named')
    if not isinstance(named, dict) and isinstance(vals, dict):
        named = vals          # 老格式：值直接存成 dict，本身就是命名表
    if not isinstance(named, dict):
        named = None

    pos = _positional_widgets(node, info, named)
    if pos:
        allowed = set(_input_names(info))
        for key, val in (named or {}).items():
            if key in pos:
                if pos[key] != val and warn:
                    warn('节点 #%s(%s) 的 %s：位置表=%r / 命名表=%r，按位置表执行（与 ComfyUI 画布一致）'
                         % (node.get('id'), node.get('type'), key, pos[key], val))
            elif '.' in key and key.split('.', 1)[0] in allowed:
                pos[key] = val   # 位置表没给到这格（旧文件没存子控件槽位）才用命名表补
        return pos

    if named:
        allowed = set(_input_names(info))
        return {k: v for k, v in named.items()
                if k in allowed or ('.' in k and k.split('.', 1)[0] in allowed)}
    return {}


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
        self._widget_warned = 0
        self.skipped_muted = []

    # ---------- 工具 ----------
    def _warn_widget(self, msg):
        """控件值两份不一致的提示，同一份工作流里最多列 8 条，免得刷屏。"""
        if self._widget_warned < 8:
            self.warnings.append(msg)
        elif self._widget_warned == 8:
            self.warnings.append('还有其它节点的「位置表 / 命名表」不一致，已省略')
        self._widget_warned += 1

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

    def _muted_nodes(self):
        """画布上被静音（mode=2，右键「永不执行」）的节点。"""
        return {nid: n for nid, n in self.nodes.items() if self._mode(n) == MUTE_MODE}

    def _origin_ids(self, link_id, want_type, seen=None):
        """一条连线真正供数据的节点 id 集合（穿透 reroute / bypass，跳过纯画布节点）。

        返回集合而不是单个 id：bypass 节点会把上游按同类型穿透，理论上只有一个来源，
        但多个同类型输入时取全部，宁可多算也不漏掉「某一路来自静音节点」。
        """
        seen = set(seen or ())
        if link_id is None or link_id in seen:
            return set()
        seen.add(link_id)
        l = self.links.get(link_id)
        if not l:
            return set()
        origin = l['origin']
        node = self.nodes.get(origin)
        if node is None:
            return set()
        t = node.get('type')
        if t in PRIMITIVE_TYPES or t in VIRTUAL_VALUE_TYPES or t in SKIP_TYPES:
            return set()        # 常量 / 画布装饰，不是数据来源
        if self._mode(node) == BYPASS_MODE:
            same = [i for i in (node.get('inputs') or [])
                    if i.get('link') is not None and i.get('type') in (want_type, '*', None)]
            out = set()
            for i in same:
                out |= self._origin_ids(i['link'], want_type, seen)
            return out
        if t in TRANSPARENT_TYPES:
            out = set()
            for i in (node.get('inputs') or []):
                if i.get('link') is not None:
                    out |= self._origin_ids(i['link'], want_type, seen)
            return out
        return {origin}

    def _dead_nodes(self):
        """静音节点 + 只能靠它供数据的下游，合成整条「死分支」。

        语义和 ComfyUI 画布一致：mode=2 的节点不执行，需要它输出的下游也跑不起来。
        判定用不动点迭代——某节点只要有一个输入的真源头落在死集合里，它就是死的；
        这样末端（如被静音的 SaveImage / PreviewImage）会被剪掉，而跟它并行的另一条
        分支只要源头还活着就不受影响，不会被误伤。
        """
        muted = self._muted_nodes()
        if not muted:
            return set(), muted
        dead = set(muted)
        changed = True
        while changed:
            changed = False
            for nid, node in self.nodes.items():
                if nid in dead or self._is_skip(node):
                    continue
                for inp in node.get('inputs') or []:
                    if inp.get('link') is None:
                        continue
                    if self._origin_ids(inp['link'], inp.get('type')) & dead:
                        dead.add(nid)
                        changed = True
                        break
        return dead, muted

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
        # 静音节点（mode=2）连同它的死分支一起剪掉。以前是把静音节点照样提交，
        # 结果被静音的 SaveImage/PreviewImage 在 ComfyUI 里真的出图（白跑一遍），
        # pick_final 取「最后一张」时还可能把它当成成品入库。
        dead, muted = self._dead_nodes()
        skipped_muted = []
        for node in self.graph.get('nodes') or []:
            if not isinstance(node, dict):
                continue
            t = node.get('type')
            if self._is_skip(node):
                continue
            nid = node.get('id')
            if nid in dead:
                if nid in muted:
                    skipped_muted.append(node)
                continue
            if self._mode(node) == BYPASS_MODE:
                continue   # bypass 的节点不提交，连线已经穿透
            info = self.info.get(t)
            if info is None:
                self.unknown.add(t)
                prompt[str(nid)] = {'class_type': t, 'inputs': {}}
                continue
            inputs = {}
            for inp in node.get('inputs') or []:
                name = self._input_name(inp)
                lid = inp.get('link')
                if lid is None or not name:
                    continue
                inputs[name] = self.resolve(lid, inp.get('type'))
            for k, v in _node_widgets(node, info, self._warn_widget).items():
                if k not in inputs:
                    inputs[k] = v
            ent = {'class_type': t, 'inputs': inputs}
            title = node.get('title')
            if title:
                ent['_meta'] = {'title': title}
            prompt[str(nid)] = ent

        self.skipped_muted = skipped_muted
        if skipped_muted:
            # 剪干净了不报错，只说清楚剪了谁——不然「怎么少了一步」很难查
            extra = len(dead) - len(muted)
            self.warnings.append(
                '已跳过 %d 个静音节点（画布上 mode=2，永不执行）：%s%s'
                % (len(skipped_muted),
                   '、'.join('#%s(%s)' % (n.get('id'), n.get('type')) for n in skipped_muted),
                   ('，连同依赖它们的 %d 个下游节点一并跳过' % extra) if extra > 0 else ''))

        # 兜底：静音节点被别处当上游引用、又剪不断（下游还被别的活分支共用）时，
        # 只能报错——静默地把它当成品跑出来，比报错更糟。
        stuck = []
        for nid, ent in prompt.items():
            for k, v in (ent.get('inputs') or {}).items():
                if isinstance(v, list) and len(v) == 2 and str(v[0]) in dead:
                    stuck.append('#%s(%s).%s' % (nid, ent['class_type'], k))
        if stuck:
            raise ConvertError(
                '这些输入的数据来自被静音的节点，剪不掉也跑不通：%s。'
                '请在 ComfyUI 里把相关节点改成 bypass 或启用后重新保存'
                % '、'.join(sorted(stuck)))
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

    def _describe_leaves(self, prompt, leaves):
        """把文本叶子列成「#id「标题」"文本开头…"」的形式，报错时让人一眼认出来。"""
        parts = []
        for nid, _field, txt in leaves:
            title = ((prompt.get(nid) or {}).get('_meta') or {}).get('title') or '(无标题)'
            preview = ' '.join((txt or '').split())
            if len(preview) > 16:
                preview = preview[:16] + '…'
            parts.append('#%s「%s」%s' % (nid, title, ('“%s”' % preview) if preview else '(空)'))
        return '、'.join(parts)

    def _inject_text(self, prompt, cid, ph):
        """把占位符写进 text 链路；返回真正写入的节点 id，没写返回 None。

        只认两条确定性规则，不做任何猜测：

        - text 是字面量：这个编码节点自己就是唯一的输入框，直接替换；
        - text 是连线、链上只有一个文本框：注入那个框（拼接链天然保留）；
        - text 是连线、链上有多个文本框：**只认标题里写了 {{prompt}} 的那个**，
          一个都没有就直接报错。

        为什么不做「取空框 / 取最长」这类兜底：猜错时提示词会被悄悄换掉，
        图和源头不一致却不报错，比直接失败难查得多。多个输入框属于工作流的
        设计问题，应该在 ComfyUI 里把「哪个框收用户输入」标清楚来解决。
        """
        ent = prompt[cid]
        cur = ent['inputs'].get('text')
        if isinstance(cur, str) and '{{' in cur:
            return None                      # 模板作者自己写了占位符，尊重
        if not isinstance(cur, list):
            ent['inputs']['text'] = ph
            return cid
        leaves = self._text_leaves(prompt, ent)
        if any('{{' in (txt or '') for _n, _f, txt in leaves):
            return None                      # 链上已经有作者写好的占位符，别再塞一个
        if len(leaves) == 1:
            nid, field, _txt = leaves[0]
            prompt[nid]['inputs'][field] = ph
            return nid
        if not leaves:
            raise ConvertError(
                '正向提示词接的是连线，但沿着链找不到能写入的文本框：'
                '#%s(%s).text ← #%s。请把提示词直接写在编码节点上，'
                '或在链末端接一个文本节点（CR Prompt Text 之类）后重新保存工作流'
                % (cid, ent['class_type'], cur[0]))
        raise ConvertError(
            '正向提示词链上挂着 %d 个文本框，转换器不猜该写哪一个：%s。'
            '请在「真正接收用户输入」的那个框的标题里加上 %s'
            '（例如标题改成「画面描述 · %s」），在 ComfyUI 里重新保存后再拉取。'
            '其余文本框会原样保留工作流里写死的词，不需要改'
            % (len(leaves), self._describe_leaves(prompt, leaves), ph, ph))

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

        转换时和出图前都按同一套口径找，见模块级的 seed_owner()。
        """
        return seed_owner(prompt, src, max_hops)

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
                old = (prompt[nid]['inputs'] or {}).get(field)
                if isinstance(old, list):
                    # 标记打在编码节点自己身上，会把上游拼接链剪断——提醒一句，
                    # 因为这不是「标记输入框」，而是「不要那条链了」
                    self.warnings.append(
                        '节点 #%s 的标题里写了 {{%s}}，但它的文本框接的是连线（来自 #%s），'
                        '注入会切断这条链；想保留上游拼接，请把标记写在链末端的文本框标题上'
                        % (nid, ph, old[0]))
                prompt[nid]['inputs'][field] = '{{%s}}' % ph
            bound.append('正向提示词' if ph == 'prompt' else ph)

        # --- 2) 种子：只绑主段 ---
        # 三段式工作流在 ComfyUI 里各段的种子是各自独立的（主段变了、细节段的噪声仍是原值）。
        # 以前把 {{seed}} 写进所有采样器，客户端一个种子就同时改了全段，出图必然和源头不同；
        # 后续段的种子保持原值，出图时由 assign_seeds() 按用户选的模式决定改不改。
        if 'seed' in PLACEHOLDERS:
            seen_targets = set()      # 多个采样器共用一个种子节点时，只记一次
            for i, (nid, _node) in enumerate(order):
                ent = prompt[str(nid)]
                for key in ('seed', 'noise_seed'):
                    if key not in ent['inputs']:
                        continue
                    val = ent['inputs'][key]
                    if isinstance(val, list):
                        target = self._seed_owner(prompt, val)
                        if target is None:
                            # 找不到源头就保持原样（宁可固定，也不剪断连线）
                            break
                    else:
                        target = (str(nid), key)
                    if target in seen_targets:
                        break
                    seen_targets.add(target)
                    old = prompt[target[0]]['inputs'][target[1]]
                    old_n = int(old) if isinstance(old, (int, float)) else None
                    if i == 0:
                        if old_n is not None:
                            defaults['seed'] = old_n
                        prompt[target[0]]['inputs'][target[1]] = '{{seed}}'
                        bound.append('种子')
                    elif old_n is not None:
                        defaults.setdefault('seedStages', []).append(
                            {'node': target[0], 'field': target[1],
                             'value': old_n, 'stage': i})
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


def model_files(prompt):
    """从 API 格式的 prompt 里读出真正用到的模型文件（底模 / UNET）。

    设置面板里选的 checkpoint 对「自带工作流」的模板往往完全无效——模板可能用
    UNETLoader 跑别的底模，也不经过 CheckpointLoaderSimple。以前 meta.params.ckpt
    和日志都直接抄设置里的值，历史回看会误判「这张是什么模型出的」。这里按图里
    真实存在的 loader 读，多个（多段式工作流换底模）就都列出来。

    返回 [{'node': '12', 'class_type': 'UNETLoader', 'field': 'unet_name', 'value': '...'}]；
    仍是占位符（{{ckpt}}）的值不算——那说明还没填。
    """
    out = []
    for nid, ent in (prompt or {}).items():
        if not isinstance(ent, dict):
            continue
        ins = ent.get('inputs') or {}
        for field in ('unet_name', 'ckpt_name'):
            val = ins.get(field)
            if isinstance(val, str) and val.strip() and '{{' not in val:
                out.append({'node': str(nid), 'class_type': ent.get('class_type') or '',
                            'field': field, 'value': val})
    return out


def seed_owner(prompt, src, max_hops=4):
    """顺着种子连线找真正存种子的那个节点，返回 (node_id, field)，找不到就是 None。

    种子可能来自 SeedNode / rgthree 的 Seed / 种子拼接节点：直接改采样器的 seed 输入
    会把这根线剪掉、留下孤儿节点，所以要落到链路上那个带 seed 字段的节点上。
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


def _stage_samplers(prompt):
    """按「出图段」给采样器排序：从空潜变量起步的那个（主段）在最前。

    API 格式里没有画布顺序，只能按连接关系认：latent 往上追到 EmptyLatent*
    的那个就是第一段（主段），其余按出现顺序跟在后面。
    """
    samplers = [str(nid) for nid, n in (prompt or {}).items()
                if isinstance(n, dict) and n.get('class_type') in SAMPLER_TYPES]
    if not samplers:
        return []

    def from_empty(nid):
        cur = ((prompt.get(nid) or {}).get('inputs') or {}).get('latent_image')
        for _ in range(8):
            if not (isinstance(cur, list) and len(cur) == 2):
                return False
            src = prompt.get(str(cur[0])) or {}
            cls = str(src.get('class_type') or '')
            if cls in SIZE_NODE_TYPES or cls.startswith('Empty'):
                return True
            ins = src.get('inputs') or {}
            cur = ins.get('samples') or ins.get('latent_image') or ins.get('latent')
        return False

    base = next((nid for nid in samplers if from_empty(nid)), samplers[0])
    return [base] + [nid for nid in samplers if nid != base]


def seed_slots(prompt):
    """模板里所有能改的种子位置，按段排序、去重：[{'node','field','stage'}]。

    下标 0 就是主段（空潜变量那一段），后面的 stage 越大越靠后（细化 / 放大）。
    """
    slots = []
    seen = set()
    for i, nid in enumerate(_stage_samplers(prompt)):
        ins = ((prompt.get(nid) or {}).get('inputs') or {})
        for key in ('seed', 'noise_seed'):
            if key not in ins:
                continue
            val = ins[key]
            own = seed_owner(prompt, val) if isinstance(val, list) else (nid, key)
            if not own or own in seen:
                break
            seen.add(own)
            slots.append({'node': own[0], 'field': own[1], 'stage': i})
            break
    return slots


def assign_seeds(prompt, seed, mode='first'):
    """把这次的种子写进组装好的接口图，返回实际改了哪些位置。

    mode='first'（默认）：只换主段的种子，后续段保留模板里的原值——ComfyUI 里
    多段式工作流本来就是各段独立种子，全段同种子会把「主段变化、细节段固定」这层
    关系一起改掉，和源头那一次出的图对不上。
    mode='same'：所有段共用一个种子，想要「换一个种子整张重来」时用。

    {{seed}} 占位符在 build_workflow 时已经填过主段，这里再写一遍是幂等的；
    真正起作用的是后续段：只有 same 模式才会去动它们。
    """
    slots = seed_slots(prompt)
    picked = slots if mode == 'same' else slots[:1]
    done = []
    for sl in picked:
        ent = prompt.get(sl['node'])
        if not isinstance(ent, dict):
            continue
        ins = ent.setdefault('inputs', {})
        try:
            ins[sl['field']] = int(seed)
        except (TypeError, ValueError):
            continue
        done.append({'node': sl['node'], 'field': sl['field'], 'stage': sl['stage'],
                     'value': ins[sl['field']]})
    moved = {(d['node'], d['field']) for d in done}
    return {'mode': 'same' if mode == 'same' else 'first',
            'set': len(done), 'total': len(slots), 'slots': done,
            'fixed': [{'node': s['node'], 'field': s['field'], 'stage': s['stage'], 'value': (
                (prompt.get(s['node']) or {}).get('inputs') or {}).get(s['field'])}
                for s in slots if (s['node'], s['field']) not in moved]}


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
        if conv.skipped_muted:
            raise ConvertError('工作流里的节点全被静音了（mode=2），没有任何能执行的节点：%s'
                               % '、'.join('#%s' % n.get('id') for n in conv.skipped_muted))
        raise ConvertError('转换后没有任何节点，确认工作流不是空的')
    if conv.unknown:
        raise ConvertError('这些节点没在 ComfyUI 里注册（缺少对应的 custom node）：%s'
                           % ', '.join(sorted(conv.unknown)))
    bound, defaults = conv.bind_placeholders(prompt) if bind else ([], {})
    if not any(e['class_type'] in OUTPUT_TYPES for e in prompt.values()):
        if conv.skipped_muted:
            # 静音把出图链剪断了：照常提交只会跑完拿不到图，直接说清楚原因
            raise ConvertError(
                '静音节点把整条出图链剪掉了，提交后也不会有图片：%s。'
                '请在 ComfyUI 里启用它（或改成 bypass）后重新保存'
                % '、'.join('#%s(%s)' % (n.get('id'), n.get('type')) for n in conv.skipped_muted))
        conv.warnings.append('没有启用的 SaveImage 节点，任务跑完也取不到图片')
    return {'prompt': prompt, 'warnings': conv.warnings,
            'bound': sorted(set(bound), key=bound.index),
            'defaults': defaults, 'nodes': len(prompt)}
