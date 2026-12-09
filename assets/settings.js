/* 设置弹窗：全局设置（语言模型 / 画风 / 出图后端 / 模板库）都在这里改。
   作品页与出图台共用这一份，读写的是后端 data/settings.json，改完两边都生效。
   依赖 core.js：toast / openModal / confirmModal / esc / saveSettings / isZh 等。 */

/* 自定义请求头（ComfyUI 挂了认证反代时用）：一行一个 key/value，读成 { 名: 值 } */
function hdrRowHtml(k, v) {
  return `<div class="hdr-row">
    <input class="hdr-k" placeholder="Authorization" value="${esc(k)}">
    <input class="hdr-v" placeholder="Basic xxx" value="${esc(v)}">
    <button class="mini-btn hdr-del" title="删除这条">✕</button>
  </div>`;
}
function hdrRowsHtml(obj) {
  return Object.keys(obj || {}).map(k => hdrRowHtml(k, obj[k])).join('');
}
/* 把容器里的行收集成 { 名: 值 }，名字留空的行直接忽略 */
function readHdrRows(box) {
  const out = {};
  box.querySelectorAll('.hdr-row').forEach(row => {
    const k = row.querySelector('.hdr-k').value.trim();
    if (k) out[k] = row.querySelector('.hdr-v').value.trim();
  });
  return out;
}
function bindHdrRows(box) {
  box.querySelectorAll('.hdr-del').forEach(b => { b.onclick = () => b.closest('.hdr-row').remove(); });
}

function openSettings() {
  const s = APP.settings;
  // 出图参数（尺寸 / 采样 / 负向词 / 请求头）不再摊在页面上，页里只显示一行摘要，
  // 编辑走弹框。这里存弹框里改的临时值，点底部「保存」才写进 settings.json。
  const imgParams = {
    width: s.image.width || 1024,
    height: s.image.height || 576,
    steps: s.image.steps || 28,
    cfg: s.image.cfg || 7,
    sampler: s.image.sampler || '',
    scheduler: s.image.scheduler || '',
    negative: s.image.negative || '',
    comfyHeaders: JSON.parse(JSON.stringify(s.image.comfyHeaders || {})),
  };
  // 提示词字段与输入框 id 的对照表：保存和「恢复默认」共用
  const PROMPT_FIELDS = {
    charSys: '#setPCharSys', charUser: '#setPCharUser',
    sceneSys: '#setPSceneSys', sceneUser: '#setPSceneUser',
    fillSys: '#setPFillSys', fillUser: '#setPFillUser',
    labSys: '#setPLabSys', labUser: '#setPLabUser',
  };
  const m = openModal('设置', `
    <div class="mfield" style="max-width:300px;"><label>出图方式 · 决定出图走哪套后端</label>
      <select id="setProv">
        <option value="comfyui" ${s.image.provider === 'comfyui' ? 'selected' : ''}>本地 ComfyUI</option>
        <option value="openai" ${s.image.provider === 'openai' ? 'selected' : ''}>OpenAI 兼容图像接口</option>
      </select></div>
    <div class="note">选「本地 ComfyUI」时用「ComfyUI 出图」页的参数与工作流；选「OpenAI 兼容图像接口」时用「OpenAI 图像」页的配置。两套互斥：所选那套没配全时，出图会自动走另一套，不会互相要求。</div>

    <div class="set-tabs" id="setTabs">
      <button data-tab="llm" class="on">语言模型</button>
      <button data-tab="prompt">提示词 / 风格词</button>
      <button data-tab="comfy">ComfyUI 出图</button>
      <button data-tab="openai">OpenAI 图像</button>
    </div>

    <div class="set-pane on" data-pane="llm">
    <div class="sect-title">云端 AI · 抽场景用的语言模型</div>
    <div class="note">填 OpenAI 兼容端点即可，请求由本地后端转发，不受浏览器 CORS 限制。Key 只存在本机 <code>data/settings.json</code>，不会下发到浏览器。点「测试连接」会用当前填写的内容探活，并把该接口的模型列表拉下来供选择。</div>
    <div class="mrow">
      <div class="mfield"><label>Base URL</label><input id="setBase" value="${esc(s.llm.baseUrl)}" placeholder="https://api.siliconflow.cn/v1"></div>
      <div class="mfield"><label>模型</label><input id="setModel" value="${esc(s.llm.model)}" list="modelList" placeholder="Qwen/Qwen2.5-72B-Instruct"><datalist id="modelList"></datalist></div>
      <div class="mfield" style="flex:0 0 118px;"><label>&nbsp;</label><button class="btn sm" id="btnPingLlm" style="white-space:nowrap;">测试连接</button></div>
    </div>
    <div class="mfield"><label>API Key</label><input id="setKey" type="password" value="" placeholder="${s.llm.hasKey ? '已保存 · 留空则不修改' : 'sk-...'}"></div>
    <div class="mfield"><label>并发数 · 同时发出的模型请求，1 最稳、越大越快（1-8）；抽场景和补写出图串都按这个数并发</label>
      <input id="setConc" type="number" min="1" max="8" value="${s.llm.concurrency || 2}"></div>
    </div>

    <div class="set-pane" data-pane="prompt">
    <div class="sect-title">画风 · 一换就整套风格词</div>
    <div class="mrow">
      <div class="mfield" style="max-width:220px;"><label>画风预设</label>
        <select id="setStylePreset">
          <option value="film" ${s.stylePreset === 'anime' ? '' : 'selected'}>电影写实</option>
          <option value="anime" ${s.stylePreset === 'anime' ? 'selected' : ''}>动漫</option>
        </select></div>
      <div class="mfield"><label>最终提示词语言 · 点一下立即生效</label>
        <div id="setLang" class="lang-switch" style="align-self:flex-start;" title="场景和角色都存了中英两套出图串，这里决定「最终提示词」框拼哪一份、复制出去用哪种语言。只记在本机浏览器，不写进 settings.json。">
          <button data-lang="zh" class="${isZh() ? 'on' : ''}">中文</button><button data-lang="en" class="${isZh() ? '' : 'on'}">EN</button>
        </div></div>
    </div>
    <div class="mrow">
      <div class="mfield"><label>英文风格词 · 拼在每条英文出图串最前面</label>
        <textarea id="setStyle" rows="2">${esc(s.style)}</textarea></div>
      <div class="mfield"><label>中文风格词 · 留空则沿用左边那份</label>
        <textarea id="setStyleZh" rows="2">${esc(s.styleZh || '')}</textarea></div>
    </div>
    <div class="note">换画风会把上面两段词整份换掉，并连带「ComfyUI 出图 → 出图参数」里的负向提示词（写实压卡通、动漫压照片质感）；两种画风各存一份，来回切不丢改动，选完点「保存」生效。<br>作品类型（古装 / 现代 / 民国…）是每本书自己的设定，不在这里：「作品库 → 当前作品 · 类型」点「分析正文」自动判断，也能手填。</div>

    <div class="sect-title sect-row"><span>抽取提示词 · 发给模型的原话</span>
      <button class="mini-btn" id="btnPromptReset">恢复默认</button></div>
    <div class="note">占位符必须保留：人物 <code>{{body}}</code>；场景 <code>{{title}}</code> <code>{{part_note}}</code> <code>{{body}}</code> <code>{{names}}</code>（角色名单）；出图串补写 <code>{{items}}</code>；提示词台 <code>{{limit}}</code> <code>{{body}}</code>。JSON 示例照正常写法即可，不用双写花括号。和默认完全一样的段落不存盘。</div>
    <details class="pgroup" data-group="char">
      <summary>人物抽取</summary>
      <div class="pgroup-body">
        <div class="mfield"><label>系统提示</label><textarea id="setPCharSys" rows="4">${esc((s.llm.prompts || {}).charSys || '')}</textarea></div>
        <div class="mfield"><label>用户提示</label><textarea id="setPCharUser" rows="10">${esc((s.llm.prompts || {}).charUser || '')}</textarea></div>
      </div>
    </details>
    <details class="pgroup" data-group="scene">
      <summary>场景抽取</summary>
      <div class="pgroup-body">
        <div class="mfield"><label>系统提示</label><textarea id="setPSceneSys" rows="5">${esc((s.llm.prompts || {}).sceneSys || '')}</textarea></div>
        <div class="mfield"><label>用户提示</label><textarea id="setPSceneUser" rows="14">${esc((s.llm.prompts || {}).sceneUser || '')}</textarea></div>
      </div>
    </details>
    <details class="pgroup" data-group="fill">
      <summary>出图串补写</summary>
      <div class="pgroup-body">
        <div class="mfield"><label>系统提示</label><textarea id="setPFillSys" rows="4">${esc((s.llm.prompts || {}).fillSys || '')}</textarea></div>
        <div class="mfield"><label>用户提示</label><textarea id="setPFillUser" rows="10">${esc((s.llm.prompts || {}).fillUser || '')}</textarea></div>
      </div>
    </details>
    <details class="pgroup" data-group="lab">
      <summary>提示词台</summary>
      <div class="pgroup-body">
        <div class="mfield"><label>系统提示</label><textarea id="setPLabSys" rows="4">${esc((s.llm.prompts || {}).labSys || '')}</textarea></div>
        <div class="mfield"><label>用户提示</label><textarea id="setPLabUser" rows="10">${esc((s.llm.prompts || {}).labUser || '')}</textarea></div>
      </div>
    </details>
    </div>

    <div class="set-pane" data-pane="comfy">
    <div class="sect-title">ComfyUI · 本地出图</div>
    <div class="mrow">
      <div class="mfield"><label>ComfyUI 地址</label><input id="setComfy" value="${esc(s.image.comfyUrl)}"></div>
    </div>
    <div class="mrow">
      <div class="mfield"><label>Checkpoint / UNET</label><input id="setCkpt" value="${esc(s.image.ckpt)}" list="ckptList" placeholder="sd_xl_base_1.0.safetensors"><datalist id="ckptList"></datalist></div>
      <div class="mfield" style="flex:0 0 118px;"><label>&nbsp;</label><button class="btn sm" id="btnPingComfy" style="white-space:nowrap;">测试连接</button></div>
    </div>
    <div class="note hidden" id="ckptNote"></div>
    <div class="note warn" id="comfyWarn" style="display:none;"></div>
    <!-- 参数条：一行摘要 + 两颗弹框入口。档位 / 比例 / 宽高 / 采样 / 负向词 / 请求头
         全收进弹框，页面上只留一眼能看懂的当前值，别让这几组输入框占掉半屏 -->
    <div class="set-bar">
      <span class="set-bar-sum" id="setParamSum"></span>
      <button class="btn sm ghost" id="btnImgParams">出图参数</button>
      <button class="btn sm ghost" id="btnImgHdrs">请求头</button>
    </div>

    <div class="sect-title">模板库 · 从 ComfyUI 同步工作流</div>
    <div class="note">点「同步工作流」读 ComfyUI 里保存的工作流（画布格式也行，后端会当场转成 API 格式），模板会把工作流自带的 checkpoint / 步数 / CFG / 采样器保存转换，。<br>点「管理模板」同样是分组列表：<b>载入</b> 立刻覆盖当前生效的模板并写盘（不用再点底部的「保存」），<b>编辑</b> 改内容，<b>−</b> 把这份从库里删掉。</div>
    <div class="mrow">
      <div class="mfield"><label>ComfyUI 里保存的工作流</label><button type="button" class="pick-box" id="wfPickBox"><span id="wfPickName" class="muted">未选择 · 点「同步工作流」</span><i class="pick-caret">▾</i></button></div>
      <div class="mfield" style="flex:0 0 118px;"><label>&nbsp;</label><button class="btn sm" id="btnWfSync" style="white-space:nowrap;">同步工作流</button></div>
    </div>
    <div class="mrow">
      <div class="mfield"><label>已存的模板 · 点开可按分类查看 / 编辑 / 删除</label><button type="button" class="pick-box" id="wfLibBox"><span id="wfLibName" class="muted">（还没有模板）</span><i class="pick-caret">▾</i></button></div>
      <div class="mfield" style="flex:0 0 118px;"><label>&nbsp;</label><button class="btn sm ghost" id="btnWfLibOpen" style="white-space:nowrap;">管理模板</button></div>
    </div>
    <div class="note" id="wfNote"></div>

    <div class="sect-title">当前生效的模板 · 出图真正用的就是这份</div>
    <div class="note">ComfyUI 的 API 格式 JSON，用占位符标记要替换的位置：<code>{{prompt}}</code> <code>{{negative}}</code> <code>{{seed}}</code> <code>{{steps}}</code> <code>{{cfg}}</code> <code>{{width}}</code> <code>{{height}}</code> <code>{{ckpt}}</code> <code>{{prefix}}</code> <code>{{ref_image}}</code>。<br>要融合参考图，就把模板换成带 LoadImage / IPAdapter 的版本，并在 LoadImage 节点的 image 字段写 <code>{{ref_image}}</code>。<br>这里手改完要点底部「保存」才写盘；在「管理模板」里点「载入」则是整份换掉并立刻生效。</div>
    <div class="mfield">
      <textarea id="setWf" rows="10" style="font-size:11px;">${esc(s.image.workflow)}</textarea>
      <button class="mini-btn" id="btnResetWf" style="align-self:flex-start;">恢复默认 txt2img 模板</button>
    </div>
    </div>

    <div class="set-pane" data-pane="openai">
    <div class="note">和 ComfyUI 二选一：这里填好 Base URL + 模型就不用再选 Checkpoint。请求由本地后端转发，Key 同样只存在本机。点「测试连接」会把该接口的模型列表拉下来，模型框可以直接下拉选。</div>
    <div class="mrow">
      <div class="mfield"><label>Base URL</label><input id="setImgBase" value="${esc(s.image.openai.baseUrl)}" placeholder="https://api.openai.com/v1"></div>
      <div class="mfield"><label>模型</label><input id="setImgModel" value="${esc(s.image.openai.model)}" list="imgModelList" placeholder="gpt-image-1 / dall-e-3"><datalist id="imgModelList"></datalist></div>
      <div class="mfield" style="flex:0 0 118px;"><label>&nbsp;</label><button class="btn sm" id="btnPingImage" style="white-space:nowrap;">测试连接</button></div>
    </div>
    <div class="mrow">
      <div class="mfield"><label>API Key</label><input id="setImgKey" type="password" value="" placeholder="${s.image.openai.hasKey ? '已保存 · 留空则不修改' : 'sk-...'}"></div>
      <div class="mfield"><label>尺寸</label><input id="setImgSize" value="${esc(s.image.openai.size)}" placeholder="1024x1024"></div>
    </div>
    </div>
  `, [
    { text: '取消', act: closeModal },
    { text: '保存', primary: true, act: async () => {
      s.llm.baseUrl = m.querySelector('#setBase').value.trim();
      s.llm.model = m.querySelector('#setModel').value.trim();
      s.llm.apiKey = m.querySelector('#setKey').value.trim();
      s.llm.concurrency = Math.max(1, Math.min(8, +m.querySelector('#setConc').value || 2));
      // 提示词原样保存，不 trim，保留用户自己的排版
      s.llm.prompts = {};
      Object.keys(PROMPT_FIELDS).forEach(k => {
        s.llm.prompts[k] = m.querySelector(PROMPT_FIELDS[k]).value;
      });
      s.style = m.querySelector('#setStyle').value.trim();
      s.styleZh = m.querySelector('#setStyleZh').value.trim();
      s.image.provider = m.querySelector('#setProv').value;
      s.image.comfyUrl = m.querySelector('#setComfy').value.trim();
      // 这些值都在「出图参数 / 请求头」弹框里改，弹框关掉也留在 imgParams 里
      s.image.comfyHeaders = imgParams.comfyHeaders;
      s.image.ckpt = m.querySelector('#setCkpt').value.trim();
      s.image.width = imgParams.width || 1024;
      s.image.height = imgParams.height || 576;
      s.image.steps = imgParams.steps || 28;
      s.image.cfg = imgParams.cfg || 7;
      s.image.sampler = imgParams.sampler.trim();
      s.image.scheduler = imgParams.scheduler.trim();
      s.image.negative = imgParams.negative;
      // 画风：把表单里的三段词存回当前画风，再整体下发；后端保存时会按 stylePreset 重算生效值
      s.stylePreset = m.querySelector('#setStylePreset').value;
      stylePresets[s.stylePreset] = { style: s.style, styleZh: s.styleZh, negative: s.image.negative };
      s.stylePresets = stylePresets;
      try { JSON.parse(m.querySelector('#setWf').value); s.image.workflow = m.querySelector('#setWf').value; }
      catch (e) { toast('workflow 模板不是合法 JSON，未保存该字段', 'err'); }
      s.image.workflows = wfLib;   // 模板库整份覆盖，删掉的模板就是真删了
      s.image.openai.baseUrl = m.querySelector('#setImgBase').value.trim();
      s.image.openai.model = m.querySelector('#setImgModel').value.trim();
      s.image.openai.apiKey = m.querySelector('#setImgKey').value.trim();
      s.image.openai.size = m.querySelector('#setImgSize').value.trim();
      await saveSettings();
      const provState = measureProviders();   // 关弹窗前读输入框，关掉后就读不到了
      closeModal();
      if (typeof render === 'function') render();   // 作品页才需要重绘工作台，出图台跳过
      // 选了 ComfyUI 却没配全时，别只报「已保存」，把实际会走哪套说清楚
      if (provState.prov === 'comfyui' && !provState.comfyReady) {
        toast(provState.openaiReady
          ? '已保存：ComfyUI 没配全，出图会自动走 OpenAI 兼容图像接口'
          : '已保存：但两套出图后端都没配全，出图会失败', 'err');
      } else {
        toast('已保存', 'ok');
      }
    } },
  ], 'wide');

  // 分页切换：只切显示，输入框一直都在，保存时统一读取
  const setTabs = m.querySelector('#setTabs');
  setTabs.querySelectorAll('button').forEach(b => {
    b.onclick = () => {
      setTabs.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
      m.querySelectorAll('.set-pane').forEach(p => p.classList.toggle('on', p.dataset.pane === b.dataset.tab));
    };
  });
  // 提示词语言：点一下立即生效并写 localStorage，不跟底部「保存」走
  m.querySelectorAll('#setLang button').forEach(b => {
    b.onclick = () => setLang(b.dataset.lang);
  });

  // 画风预设：每种画风各存一份「英文风格词 / 中文风格词 / 负向提示词」，
  // 切换时先把手上的编辑存回当前画风，再填另一份，来回切不丢；仍要点「保存」才生效
  const stylePresets = JSON.parse(JSON.stringify(s.stylePresets || {}));
  if (!stylePresets.film) {
    stylePresets.film = { style: s.style || '', styleZh: s.styleZh || '', negative: s.image.negative || '' };
  }
  if (!stylePresets.anime) {
    stylePresets.anime = { style: '', styleZh: '', negative: '' };
  }
  const presetSel = m.querySelector('#setStylePreset');
  const styleBoxes = {
    style: m.querySelector('#setStyle'),
    styleZh: m.querySelector('#setStyleZh'),
  };
  let curPreset = presetSel.value;
  // 负向提示词在「出图参数」弹框里，切画风时直接换 imgParams 里那份
  const fillStylePreset = p => {
    styleBoxes.style.value = p.style || '';
    styleBoxes.styleZh.value = p.styleZh || '';
    imgParams.negative = p.negative || '';
  };
  presetSel.onchange = () => {
    // 先把手上的编辑存回旧画风，避免切过去再切回来时被默认值盖掉
    stylePresets[curPreset] = {
      style: styleBoxes.style.value,
      styleZh: styleBoxes.styleZh.value,
      negative: imgParams.negative,
    };
    curPreset = presetSel.value;
    fillStylePreset(stylePresets[curPreset]);
    toast(`已填好「${presetSel.selectedOptions[0].textContent}」的风格词，点「保存」生效`, 'ok');
  };

  // 换出图方式时跳到对应页，免得改了方式还翻不到要填的配置
  const provBox = m.querySelector('#setProv');
  provBox.onchange = () => {
    const tab = setTabs.querySelector(`button[data-tab="${provBox.value === 'openai' ? 'openai' : 'comfy'}"]`);
    if (tab) tab.click();
  };

  // 参数条摘要：页面只显示当前值，改参数点「出图参数」/「请求头」开弹框
  const paramSum = m.querySelector('#setParamSum');
  function refreshParamSum() {
    const bits = [`${imgParams.width} × ${imgParams.height}`];
    bits.push(`${imgParams.steps} 步`);
    bits.push(`CFG ${imgParams.cfg}`);
    if (imgParams.sampler) {
      bits.push(imgParams.scheduler ? `${imgParams.sampler} / ${imgParams.scheduler}` : imgParams.sampler);
    }
    const hdrN = Object.keys(imgParams.comfyHeaders).length;
    if (hdrN) bits.push(`${hdrN} 条请求头`);
    paramSum.textContent = bits.join(' · ');
    paramSum.title = `当前出图参数：${bits.join(' · ')}（点「出图参数」修改）`;
  }
  refreshParamSum();

  // 出图参数弹框：档位 / 比例 / 宽高 / 采样参数 / 负向提示词。
  // 输入即时写回 imgParams（关掉弹框也不丢），仍要点底部「保存」才落盘。
  const TIER_CHIPS = `<button class="chip" data-edge="1024">1K</button><button class="chip" data-edge="2048">2K</button><button class="chip" data-edge="4096">4K</button>`;
  const RATIO_CHIPS = SIZE_RATIOS.map(k => `<button class="chip" data-ratio="${k}">${k}</button>`).join('');
  function openParamModal() {
    const box = openModal('出图参数', `
      <div class="mrow">
        <div class="mfield" style="flex:0 0 178px;"><label>尺寸档位 · 按总像素算</label>
          <div class="chip-picker" id="ipTier">${TIER_CHIPS}</div>
        </div>
        <div class="mfield"><label>画面比例 · 点一下按档位换算宽高</label>
          <div class="chip-picker" id="ipRatio">${RATIO_CHIPS}</div>
        </div>
      </div>
      <div class="mrow">
        <div class="mfield"><label>宽</label><input id="ipW" type="number" step="64" value="${imgParams.width}"></div>
        <div class="mfield"><label>高</label><input id="ipH" type="number" step="64" value="${imgParams.height}"></div>
        <div class="mfield"><label>步数</label><input id="ipSteps" type="number" value="${imgParams.steps}"></div>
        <div class="mfield"><label>CFG</label><input id="ipCfg" type="number" step="0.5" value="${imgParams.cfg}"></div>
      </div>
      <div class="mrow">
        <div class="mfield"><label>采样器</label><input id="ipSampler" value="${esc(imgParams.sampler)}"></div>
        <div class="mfield"><label>调度器</label><input id="ipScheduler" value="${esc(imgParams.scheduler)}"></div>
      </div>
      <div class="mfield"><label>负向提示词 · 随画风预设各存一份</label><textarea id="ipNeg" rows="3">${esc(imgParams.negative)}</textarea></div>
      <div class="note">档位按总像素算：1K≈1MP、2K≈2MP、4K≈4MP；基准用 SDXL 常用桶（Flux / Krea 同为 1MP 训练桶，可直接用）。边长一律对齐 64 的倍数，否则 SD / SDXL / Flux 易出构图异常、边缘重复。4K 本地直出显存和耗时都吃紧，更适合当「放大目标」，实际生成建议 1K / 2K；9:16、21:9 这类极端比例构图不稳，先出一张试再批量。</div>
    `, [{ text: '完成', primary: true, act: closeModal }]);

    const wIn = box.querySelector('#ipW');
    const hIn = box.querySelector('#ipH');
    const stepsIn = box.querySelector('#ipSteps');
    const cfgIn = box.querySelector('#ipCfg');
    const samplerIn = box.querySelector('#ipSampler');
    const schedulerIn = box.querySelector('#ipScheduler');
    const negIn = box.querySelector('#ipNeg');
    // 数字框留空时保留原值：别在打字中途把 1024 变成 0
    const numOr = (v, old) => (+v > 0 ? +v : old);
    function syncParams() {
      imgParams.width = numOr(wIn.value, imgParams.width);
      imgParams.height = numOr(hIn.value, imgParams.height);
      imgParams.steps = numOr(stepsIn.value, imgParams.steps);
      imgParams.cfg = numOr(cfgIn.value, imgParams.cfg);
      imgParams.sampler = samplerIn.value.trim();
      imgParams.scheduler = schedulerIn.value.trim();
      imgParams.negative = negIn.value;
      refreshParamSum();
    }
    // 档位 / 比例联动和设置页原来那套是同一个 bindSizePicker
    bindSizePicker({
      tierBox: box.querySelector('#ipTier'),
      ratioBox: box.querySelector('#ipRatio'),
      wIn, hIn,
    });
    [wIn, hIn, stepsIn, cfgIn, samplerIn, schedulerIn, negIn]
      .forEach(el => el.addEventListener('input', syncParams));
    // 点档位 / 比例时宽高由 chip 自己算（不触发 input），冒泡到这里再收一次值
    ['#ipTier', '#ipRatio'].forEach(sel => box.querySelector(sel)
      .addEventListener('click', syncParams));
    // 宽高失焦对齐 64 的倍数；只对齐不封顶，4K 档本来就会超过 2048
    [wIn, hIn].forEach(el => el.addEventListener('blur', () => {
      const v = snap64(+el.value || (el === wIn ? imgParams.width : imgParams.height));
      if (String(v) !== el.value) el.value = v;
      syncParams();
    }));
  }

  // 自定义请求头弹框：一行一个「名称 / 值」，改完即时写回 imgParams
  function openHdrModal() {
    const box = openModal('自定义请求头', `
      <div class="note">ComfyUI 前面挂了认证（Basic Auth 等）时填，所有出图请求都会带上。左边写名称、右边写值；名称留空的那行会被忽略。</div>
      <div class="hdr-list" id="ipHdrs">${hdrRowsHtml(imgParams.comfyHeaders)}</div>
      <button class="mini-btn" id="ipAddHdr" style="align-self:flex-start;">+ 添加请求头</button>
    `, [{ text: '完成', primary: true, act: closeModal }]);
    const hdrBox = box.querySelector('#ipHdrs');
    const sync = () => { imgParams.comfyHeaders = readHdrRows(hdrBox); refreshParamSum(); };
    bindHdrRows(hdrBox);
    hdrBox.addEventListener('input', sync);
    hdrBox.addEventListener('click', sync);   // 删掉一行也要跟着更新摘要里的条数
    box.querySelector('#ipAddHdr').onclick = () => {
      hdrBox.insertAdjacentHTML('beforeend', hdrRowHtml('', ''));
      bindHdrRows(hdrBox);
      const row = hdrBox.lastElementChild;
      if (row) row.querySelector('.hdr-k').focus();
    };
  }
  m.querySelector('#btnImgParams').onclick = openParamModal;
  m.querySelector('#btnImgHdrs').onclick = openHdrModal;

  // 出图后端自检：选了 ComfyUI 但没配全时，后端会静默回退到另一套，
  // 这里提前把原因写在 ComfyUI 页上，免得用户以为切换已经生效（判定与后端 pick_image_backend 对齐）
  const comfyWarn = m.querySelector('#comfyWarn');
  function measureProviders() {
    // 模板留空时后端会用默认模板，默认模板带 {{ckpt}}，所以同样需要 Checkpoint
    const wf = m.querySelector('#setWf').value.trim();
    const needCkpt = wf ? wf.indexOf('{{ckpt}}') >= 0 : true;
    const lacks = [];
    if (!m.querySelector('#setComfy').value.trim()) lacks.push('ComfyUI 地址为空');
    if (needCkpt && !m.querySelector('#setCkpt').value.trim()) lacks.push('没选 Checkpoint / UNET（当前模板要用 {{ckpt}}）');
    return {
      prov: m.querySelector('#setProv').value,
      lacks: lacks,
      comfyReady: lacks.length === 0,
      // OpenAI 那套要 Base URL + 模型名都填了才算配全
      openaiReady: !!m.querySelector('#setImgBase').value.trim() && !!m.querySelector('#setImgModel').value.trim(),
    };
  }
  function updateComfyWarn() {
    const p = measureProviders();
    let msg = '';
    let cls = '';
    if (p.prov === 'comfyui' && !p.comfyReady) {
      if (p.openaiReady) {
        msg = '已选「本地 ComfyUI」，但还没配全：' + p.lacks.join('；') +
              '。现在出图会自动改走「OpenAI 兼容图像接口」，选了 ComfyUI 也不会生效。';
        cls = 'note warn';
      } else {
        msg = '已选「本地 ComfyUI」，但还没配全：' + p.lacks.join('；') +
              '；「OpenAI 兼容图像接口」也没填 Base URL + 模型，现在出图会直接失败。';
        cls = 'note err';
      }
    }
    comfyWarn.textContent = msg;
    comfyWarn.className = cls;
    comfyWarn.style.display = msg ? '' : 'none';
  }
  ['#setProv', '#setComfy', '#setCkpt', '#setWf', '#setImgBase', '#setImgModel'].forEach(sel => {
    const el = m.querySelector(sel);
    if (!el) return;
    el.addEventListener('input', updateComfyWarn);
    el.addEventListener('change', updateComfyWarn);
  });
  updateComfyWarn();


  // 提示词折叠组：和内置默认比一比，改过的组在标题上挂「已改」，
  // 免得改动收进折叠里看不见，改坏了也找不到是哪一组
  const PROMPT_GROUPS = {
    char: ['charSys', 'charUser'],
    scene: ['sceneSys', 'sceneUser'],
    fill: ['fillSys', 'fillUser'],
    lab: ['labSys', 'labUser'],
  };
  let promptDefaults = null;
  async function markPromptChanged() {
    if (!promptDefaults) {
      try { promptDefaults = (await API.promptDefaults()).prompts || {}; } catch (e) { return; }
    }
    Object.keys(PROMPT_GROUPS).forEach(g => {
      const group = m.querySelector(`.pgroup[data-group="${g}"]`);
      if (!group) return;
      const changed = PROMPT_GROUPS[g].some(k => {
        const el = m.querySelector(PROMPT_FIELDS[k]);
        return el && el.value.trim() !== (promptDefaults[k] || '').trim();
      });
      const sum = group.querySelector('summary');
      const old = sum.querySelector('.pgroup-tag');
      if (old) old.remove();
      group.classList.toggle('changed', changed);
      if (changed) {
        const tag = document.createElement('span');
        tag.className = 'pgroup-tag';
        tag.textContent = '已改';
        sum.appendChild(tag);
      }
    });
  }
  markPromptChanged();
  // 提示词恢复默认：只回填输入框，仍需点「保存」才生效
  m.querySelector('#btnPromptReset').onclick = async () => {
    try {
      const res = await API.promptDefaults();
      const p = res.prompts || {};
      Object.keys(PROMPT_FIELDS).forEach(k => {
        m.querySelector(PROMPT_FIELDS[k]).value = p[k] || '';
      });
      promptDefaults = p;
      markPromptChanged();
      toast('已填回默认提示词，点「保存」生效', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  // 云端 AI 探活：成功就把模型列表灌进 datalist，模型框可直接选
  m.querySelector('#btnPingLlm').onclick = async (e) => {
    const btn = e.target;
    btn.disabled = true;
    btn.textContent = '连接中…';
    try {
      const res = await API.llmTest({
        baseUrl: m.querySelector('#setBase').value.trim(),
        model: m.querySelector('#setModel').value.trim(),
        apiKey: m.querySelector('#setKey').value.trim(),
      });
      const models = res.models || [];
      m.querySelector('#modelList').innerHTML = models.map(x => `<option value="${esc(x)}">`).join('');
      const box = m.querySelector('#setModel');
      if (models.length && !box.value) box.value = models[0];
      if (models.length && box.value && models.indexOf(box.value) < 0) {
        toast(`连上了，但列表里没有「${box.value}」，确认模型名拼写`, 'err');
      } else {
        toast(models.length ? `连接成功，拉到 ${models.length} 个模型`
          : ('连接成功' + (res.note ? '：' + res.note : '')), 'ok');
      }
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '测试连接';
    }
  };
  // OpenAI 兼容图像接口探活：同样把模型列表灌进 datalist，模型框可直接下拉选
  m.querySelector('#btnPingImage').onclick = async (e) => {
    const btn = e.target;
    btn.disabled = true;
    btn.textContent = '连接中…';
    try {
      const res = await API.imageTest({
        baseUrl: m.querySelector('#setImgBase').value.trim(),
        apiKey: m.querySelector('#setImgKey').value.trim(),
      });
      const models = res.models || [];
      m.querySelector('#imgModelList').innerHTML = models.map(x => `<option value="${esc(x)}">`).join('');
      const box = m.querySelector('#setImgModel');
      if (models.length && !box.value) box.value = models[0];
      if (models.length && box.value && models.indexOf(box.value) < 0) {
        toast(`连上了，但列表里没有「${box.value}」，确认模型名拼写`, 'err');
      } else {
        toast(models.length ? `连接成功，拉到 ${models.length} 个模型`
          : ('连接成功' + (res.note ? '：' + res.note : '')), 'ok');
      }
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '测试连接';
    }
  };
  m.querySelector('#btnPingComfy').onclick = async (e) => {
    const btn = e.target;
    btn.disabled = true;
    btn.textContent = '连接中…';
    try {
      const url = m.querySelector('#setComfy').value.trim();
      const res = await API.comfyPing(url, imgParams.comfyHeaders);
      if (!res.ok) throw new Error(res.error || '连接失败');
      // 服务端按目录分组返回，这里合成一个下拉，选项上标出所属目录
      const groups = res.groups || {};
      const order = ['checkpoints', 'unet', 'clip', 'vae'];
      const label = { checkpoints: 'checkpoints', unet: 'diffusion_models', clip: 'text_encoders', vae: 'vae' };
      const all = [];
      order.forEach(k => (groups[k] || []).forEach(n => { if (all.indexOf(n) < 0) all.push(n); }));
      m.querySelector('#ckptList').innerHTML = order.map(k => (groups[k] || [])
        .map(n => `<option value="${esc(n)}" label="${label[k]} · ${esc(n)}">`).join('')).join('');
      const counts = order.map(k => `${label[k]} ${(groups[k] || []).length}`).join(' · ');
      m.querySelector('#ckptNote').textContent = counts + (res.note ? '。' + res.note : '');
      m.querySelector('#ckptNote').classList.remove('hidden');
      const box = m.querySelector('#setCkpt');
      const cps = groups.checkpoints || [];
      if (!box.value && cps.length) box.value = cps[0];
      updateComfyWarn();   // 自动填了 Checkpoint，提示要跟着变（仍需点「保存」才写盘）
      if (box.value && cps.indexOf(box.value) < 0) {
        toast(`共 ${all.length} 个模型；但「${box.value}」不在 checkpoints 里，当前默认模板提交会失败`, 'err');
      } else if (all.length) {
        toast(`连接成功，共 ${all.length} 个模型，点模型框可下拉选择`, 'ok');
      } else {
        toast('连接成功，但 ComfyUI 没有找到任何模型文件', 'err');
      }
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '测试连接';
    }
  };
  // 模板库：先改内存里的副本，存 / 删 / 载入都立刻落盘
  const wfLib = JSON.parse(JSON.stringify(s.image.workflows || {}));
  const wfNote = m.querySelector('#wfNote');
  const wfArea = m.querySelector('#setWf');
  const pickNameEl = m.querySelector('#wfPickName');
  const libNameEl = m.querySelector('#wfLibName');
  let comfyWfs = [];   // 最近一次从 ComfyUI 读到的 [{name, path}]，再开弹框先用它渲染
  let pickSel = null;  // 同步弹框里刚存过的那份，只用来回显，不参与出图
  // 一条模板 = {workflow, defaults}；早期只存了 JSON 字符串，这里统一成新结构再取
  function wfOf(entry) {
    return typeof entry === 'string' ? { workflow: entry, defaults: {} } : (entry || {});
  }
  // 模板内容统一取成字符串：老数据可能是字符串，也可能被存成了对象
  function wfTextOf(entry) {
    const w = wfOf(entry).workflow;
    return typeof w === 'string' ? w : JSON.stringify(w || {}, null, 2);
  }
  // 库里有没有一份和「当前生效」完全一致：有就说明那份正在用
  function isActiveTpl(name) {
    return !!name && !!wfLib[name] && wfTextOf(wfLib[name]).trim() === (wfArea.value || '').trim();
  }
  // 状态提示统一走这里：空内容时整块藏起来，免得留一张空卡片
  function setWfNote(txt) {
    wfNote.textContent = txt || '';
    wfNote.classList.toggle('hidden', !txt);
  }
  // 顶栏两块「选择框」只做回显：左边是刚同步进来的那份，右边是当前生效的模板
  function paintTop() {
    const names = Object.keys(wfLib);
    const active = names.find(isActiveTpl);
    pickNameEl.textContent = pickSel ? pickSel.name : '未选择 · 点「同步工作流」';
    pickNameEl.classList.toggle('muted', !pickSel);
    libNameEl.textContent = active || (names.length ? `已存 ${names.length} 份 · 点开管理` : '（还没有模板）');
    libNameEl.classList.toggle('muted', !active);
  }
  paintTop();

  // 按名字前缀分组：ComfyUI 的工作流名基本都是「前缀-描述」，取第一个分隔符前那段当前缀。
  // 组名按中文排、组内按名字排，几十个长名字里找一份比翻一条长下拉快得多。
  function groupByPrefix(items, nameOf) {
    const map = new Map();
    items.forEach(it => {
      const raw = String(nameOf(it) || '').trim();
      const i = raw.search(/[-—_]/);
      const key = (i > 0 ? raw.slice(0, i).trim() : '') || '其他';
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(it);
    });
    return Array.from(map, ([key, list]) => ({
      key,
      list: list.slice().sort((a, b) => String(nameOf(a)).localeCompare(String(nameOf(b)), 'zh-Hans-CN')),
    })).sort((a, b) => a.key.localeCompare(b.key, 'zh-Hans-CN'));
  }
  // 分组树：组头可折叠，行内容由调用方给。一次 innerHTML 画完，点击在容器上做委托
  function treeHtml(groups, rowFn, empty) {
    if (!groups.length) return `<div class="wf-empty">${esc(empty)}</div>`;
    return groups.map(g => `
      <div class="wf-grp">
        <div class="wf-grp-head"><i class="wf-caret">▾</i><span class="wf-grp-name">${esc(g.key)}</span><span class="wf-count">${g.list.length}</span></div>
        <div class="wf-grp-body">${g.list.map(rowFn).join('')}</div>
      </div>`).join('');
  }
  // 过滤框统一按小写子串匹配
  const wfMatch = (q, name) => !q || String(name).toLowerCase().indexOf(q) >= 0;
  // 模板库自己立刻落盘：存 / 删马上写进 settings.json，不等底部「保存」（其余表单项仍走「保存」）
  async function saveWfLib() {
    s.image.workflows = wfLib;
    paintTop();
    try {
      await saveSettings();
    } catch (e) {
      toast('模板库没存进设置：' + e.message, 'err');
    }
  }

  // 同步工作流：弹框里按前缀分组列 ComfyUI 的工作流，每行右边 + 存进模板库。
  // 拉到的结果不再塞回下拉框——这么长的名字挤进一百来像素的下拉里根本看不清。
  function openSyncModal() {
    const box = openModal('从 ComfyUI 同步工作流', `
      <div class="note">这里是 ComfyUI 里保存的工作流（<code>user/default/workflows</code>），按名字前缀分组。点每行右边的 <b>+</b> 就存进模板库，<b>点完即存盘</b>，名字用工作流文件名；同名时会先问一句再覆盖。画布格式也行，后端当场转成 API 格式，并把工作流自带的模型 / 步数 / CFG / 采样器一起记下来。</div>
      <div class="wf-tools">
        <input class="wf-search" id="wfSearch" placeholder="按名字过滤…">
        <button class="btn sm ghost" id="wfReload">刷新列表</button>
      </div>
      <div class="wf-tree" id="wfTree"><div class="wf-empty">正在读取 ComfyUI 的工作流…</div></div>
      <div class="note" id="wfSyncNote" style="display:none;"></div>
    `, [{ text: '关闭', act: closeModal }], 'wide');
    const tree = box.querySelector('#wfTree');
    const searchBox = box.querySelector('#wfSearch');
    const noteBox = box.querySelector('#wfSyncNote');
    const say = txt => {
      noteBox.textContent = txt || '';
      noteBox.style.display = txt ? '' : 'none';
    };
    function paint() {
      const q = searchBox.value.trim().toLowerCase();
      const list = comfyWfs.filter(x => wfMatch(q, x.name));
      tree.innerHTML = treeHtml(groupByPrefix(list, x => x.name), x => `
        <div class="wf-row">
          <i class="wf-ico">▸</i>
          <span class="wf-name" title="${esc(x.name)}">${esc(x.name)}</span>
          <button class="wf-act" data-add="${esc(x.path)}" data-name="${esc(x.name)}" title="存为模板">+</button>
        </div>`, q ? '没有匹配的工作流' : 'ComfyUI 里没有保存的工作流');
    }
    // 存一份：拉这份（画布格式当场转 API 格式）→ 进模板库，存完立刻落盘，不用再点「保存」
    async function addOne(btn) {
      const path = btn.dataset.add;
      const name = btn.dataset.name || '未命名模板';
      if (!path) return;
      if (wfLib[name] && !confirm(`模板库里已经有「${name}」，用这份覆盖它？`)) return;
      btn.disabled = true;
      btn.textContent = '…';
      try {
        const url = m.querySelector('#setComfy').value.trim();
        const res = await API.comfyPullWorkflow({ url, path, headers: imgParams.comfyHeaders });
        // 模板不只存图结构：把工作流自带的模型 / 采样参数一起存下来，
        // 否则出图时这些占位符仍按全局设置填，画风还是全局那套
        const d = res.defaults || {};
        wfLib[name] = {
          workflow: res.workflow,
          defaults: {
            ckpt: d.ckpt || '', steps: d.steps, cfg: d.cfg,
            sampler: d.sampler || '', scheduler: d.scheduler || '',
          },
        };
        pickSel = { name, path };
        await saveWfLib();
        btn.textContent = '✓';
        btn.classList.add('done');
        btn.insertAdjacentHTML('beforebegin', '<span class="wf-tag">已入库</span>');
        const bound = (res.bound || []).join(' / ');
        say(`已存入「${name}」：${res.nodes} 个节点`
          + (bound ? `，占位符：${bound}` : '，没有自动绑定占位符')
          + (d.ckpt ? `；自带模型 ${d.ckpt}` : '')
          + ((res.warnings || []).length ? '。' + res.warnings.join('；') : '')
          + '。要它当全局默认，去「管理模板」点「载入」。');
        toast(`已存入模板库：${name}`, 'ok');
      } catch (err) {
        btn.disabled = false;
        btn.textContent = '+';
        toast(err.message, 'err');
      }
    }
    tree.addEventListener('click', e => {
      const head = e.target.closest('.wf-grp-head');
      if (head) { head.parentElement.classList.toggle('off'); return; }
      const btn = e.target.closest('.wf-act');
      if (btn && !btn.disabled) addOne(btn);
    });
    searchBox.addEventListener('input', paint);
    box.querySelector('#wfReload').onclick = async () => {
      const btn = box.querySelector('#wfReload');
      btn.disabled = true;
      btn.textContent = '读取中…';
      try {
        const url = m.querySelector('#setComfy').value.trim();
        const res = await API.comfyWorkflows(url, imgParams.comfyHeaders);
        if (!res.ok) throw new Error(res.error || '读取失败');
        comfyWfs = res.items || [];
        paint();
        say(comfyWfs.length
          ? `共 ${comfyWfs.length} 个工作流，点行尾的 + 存进模板库`
          : '没读到工作流：先在 ComfyUI 里点保存，工作流会存到 user/default/workflows。');
      } catch (err) {
        tree.innerHTML = `<div class="wf-empty err">读取失败：${esc(err.message)}</div>`;
        toast(err.message, 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = '刷新列表';
      }
    };
    // 打开时直接用上次读到的列表，别让人每次都干等一遍；要最新就点「刷新列表」
    if (comfyWfs.length) {
      paint();
      say(`共 ${comfyWfs.length} 个工作流，点行尾的 + 存进模板库；要看 ComfyUI 里的最新结果，点「刷新列表」。`);
    } else {
      box.querySelector('#wfReload').onclick();
    }
  }
  m.querySelector('#btnResetWf').onclick = async () => {
    try {
      const d = await API.defaultWorkflow();
      m.querySelector('#setWf').value = d.workflow;
    } catch (e) { toast(e.message, 'err'); }
  };

  // 载入为当前：立刻把这份模板写成当前生效的工作流并落盘，不等底部「保存」。
  // 模板自带的模型 / 采样参数一起覆盖，否则占位符还按全局那套填，画风和模板对不上。
  async function loadAsCurrent(name) {
    if (!name || !wfLib[name]) { toast('先选一份模板', 'err'); return false; }
    const entry = wfOf(wfLib[name]);
    const wfText = wfTextOf(wfLib[name]);
    try {
      JSON.parse(wfText);
    } catch (err) {
      toast(`模板「${name}」不是合法 JSON，没法载入`, 'err');
      return false;
    }
    const d = entry.defaults || {};
    const applied = [];
    [
      ['ckpt', '模型', String],
      ['steps', '步数', Number],
      ['cfg', 'CFG', Number],
      ['sampler', '采样器', String],
      ['scheduler', '调度器', String],
    ].forEach(([key, label, cast]) => {
      const v = d[key];
      if (v === undefined || v === null || v === '') return;
      if (key === 'ckpt') m.querySelector('#setCkpt').value = v;
      else imgParams[key] = cast(v);   // 采样参数在「出图参数」弹框里，改内存值再刷摘要
      s.image[key] = cast(v);
      applied.push(`${label} ${v}`);
    });
    refreshParamSum();
    wfArea.value = wfText;
    s.image.workflow = wfText;
    s.image.workflows = wfLib;
    try {
      await saveSettings();
    } catch (err) {
      toast('载入失败：' + err.message, 'err');
      return false;
    }
    updateComfyWarn();
    paintTop();
    setWfNote(`已载入「${name}」并立即生效`
      + (applied.length ? `：${applied.join(' · ')}` : '（模板没带模型 / 采样参数，沿用当前设置）'));
    toast(`已载入为当前：${name}`, 'ok');
    return true;
  }
  // 查看 / 编辑：把模板库里这份内容整份摊在弹窗里，改完直接写回模板库并落盘。
  // onChange 让调用方（模板库弹框）在存完 / 改完名之后重画一遍列表。
  function openTemplateEditor(name, onChange) {
    if (!name || !wfLib[name]) { toast('先选一份模板', 'err'); return; }
    const entry = wfOf(wfLib[name]);
    const oldText = wfTextOf(wfLib[name]);
    const d = entry.defaults || {};
    const isCur = (oldText || '').trim() === (wfArea.value || '').trim();
    // 节点数只是给个直观量级，解析失败就按 0 显示，真正的校验留给「保存模板」
    let nodes = 0;
    try { nodes = Object.keys(JSON.parse(oldText)).length; } catch (e) { nodes = 0; }
    const box = openModal(`模板 · ${name}`, `
      <div class="note">这是模板库里存的 ComfyUI <b>API 格式</b> JSON，可以直接改。占位符 <code>{{prompt}}</code> <code>{{negative}}</code> <code>{{seed}}</code> <code>{{steps}}</code> <code>{{cfg}}</code> <code>{{width}}</code> <code>{{height}}</code> <code>{{ckpt}}</code> <code>{{prefix}}</code> <code>{{ref_image}}</code> 由出图时按值替换。<br>点「保存模板」只写模板库（<b>立刻落盘</b>），不会动「当前生效的模板」；要让它生效，回「管理模板」里点这份的「载入」。</div>
      <div class="mrow">
        <div class="mfield"><label>模板名 · 改名会顶替同名模板</label><input id="wfEditName" value="${esc(name)}"></div>
        <div class="mfield"><label>模型 · 留空则沿用设置</label><input id="wfEditCkpt" value="${esc(d.ckpt || '')}" placeholder="sd_xl_base_1.0.safetensors"></div>
      </div>
      <div class="mrow">
        <div class="mfield"><label>步数</label><input id="wfEditSteps" type="number" value="${d.steps == null ? '' : esc(d.steps)}"></div>
        <div class="mfield"><label>CFG</label><input id="wfEditCfg" type="number" step="0.5" value="${d.cfg == null ? '' : esc(d.cfg)}"></div>
        <div class="mfield"><label>采样器</label><input id="wfEditSampler" value="${esc(d.sampler || '')}"></div>
        <div class="mfield"><label>调度器</label><input id="wfEditScheduler" value="${esc(d.scheduler || '')}"></div>
      </div>
      <div class="mfield">
        <label>工作流 JSON · ${nodes} 个节点</label>
        <textarea id="wfEditBody" rows="16" style="font-size:11px;">${esc(oldText)}</textarea>
      </div>
      <button class="mini-btn" id="wfEditFmt" style="align-self:flex-start;">格式化 / 校验 JSON</button>
      <div class="note${isCur ? ' warn' : ''}" id="wfEditNote">${isCur ? '这份正是「当前生效的模板」；保存会直接同步生效（不用再点「载入」）。' : ''}</div>
    `, [
      { text: '取消', act: closeModal },
      { text: '保存模板', primary: true, act: async (bx) => {
        const note = bx.querySelector('#wfEditNote');
        const say = (txt) => { note.textContent = txt; note.classList.remove('hidden'); };
        let parsed;
        try {
          parsed = JSON.parse(bx.querySelector('#wfEditBody').value);
        } catch (err) {
          say('JSON 不合法，未保存：' + err.message);
          toast('模板 JSON 不合法，未保存', 'err');
          return;
        }
        // 没有提示词占位符的模板出图能跑通，但写进去的词根本不会进 ComfyUI，
        // 事后只能靠看图猜，所以存之前先把这话说清楚
        const flat = JSON.stringify(parsed);
        if (flat.indexOf('{{prompt}}') < 0 && flat.indexOf('{{positive}}') < 0) {
          say('注意：模板里没有 {{prompt}} 占位符，出图时提示词不会送进 ComfyUI。');
          if (!confirm('这份模板里没有 {{prompt}} 占位符，出图时写的提示词不会送进 ComfyUI。\n\n仍然保存吗？')) return;
        }
        const newName = bx.querySelector('#wfEditName').value.trim();
        if (!newName) { say('模板名不能为空'); toast('模板名不能为空', 'err'); return; }
        if (newName !== name && wfLib[newName] && !confirm(`模板库里已经有「${newName}」，覆盖它？`)) return;
        // 数字框留空就存空串，出图时那些占位符照旧按全局设置填
        const num = v => (v === '' || isNaN(+v)) ? '' : +v;
        wfLib[newName] = {
          workflow: JSON.stringify(parsed, null, 2),
          defaults: {
            ckpt: bx.querySelector('#wfEditCkpt').value.trim(),
            steps: num(bx.querySelector('#wfEditSteps').value.trim()),
            cfg: num(bx.querySelector('#wfEditCfg').value.trim()),
            sampler: bx.querySelector('#wfEditSampler').value.trim(),
            scheduler: bx.querySelector('#wfEditScheduler').value.trim(),
          },
        };
        if (newName !== name) delete wfLib[name];
        // 改的正好是当前生效那份：顺手同步到下面的模板框，免得库和生效值是两份不同的内容
        if (isCur) {
          wfArea.value = wfLib[newName].workflow;
          s.image.workflow = wfLib[newName].workflow;
          updateComfyWarn();
        }
        await saveWfLib();
        closeModal();
        if (onChange) onChange();
        setWfNote(`模板「${newName}」已更新${isCur ? '，并已同步为当前生效的模板' : ''}；在「管理模板」里点「载入」即可让它生效。`);
        toast(`已保存模板：${newName}`, 'ok');
      } },
    ], 'wide');
    box.querySelector('#wfEditFmt').onclick = () => {
      const ta = box.querySelector('#wfEditBody');
      const note = box.querySelector('#wfEditNote');
      try {
        const p = JSON.parse(ta.value);
        ta.value = JSON.stringify(p, null, 2);
        note.textContent = `JSON 合法，共 ${Object.keys(p).length} 个节点；保存时会再校验一次。`;
      } catch (err) {
        note.textContent = 'JSON 不合法：' + err.message;
      }
      note.classList.remove('hidden');
    };
  };
  // 删除模板：走站内确认框（原生 confirm 会被浏览器拦、样式也断档），
  // 点下去先留一份备份，删完的提示条上给「撤销」，6 秒内反悔能原样放回去
  function delTemplate(name, onChange) {
    if (!name || !wfLib[name]) { toast('先选一份模板', 'err'); return; }
    const inUse = isActiveTpl(name);
    confirmModal('删除模板',
      `从模板库里删掉「${name}」？只删库里的这份。`
      + (inUse ? '它现在正是「当前生效的模板」：出图照旧，只是库里不再有这条记录。' : ''),
      '删除', async () => {
        const backup = wfLib[name];
        delete wfLib[name];
        await saveWfLib();
        if (onChange) onChange();
        toast(`已删除模板：${name}`, 'ok', {
          text: '撤销',
          fn: async () => {
            if (!backup || wfLib[name]) return;   // 已经又加回来了就别盖掉
            wfLib[name] = backup;
            await saveWfLib();
            if (onChange) onChange();
            toast(`已恢复模板：${name}`, 'ok');
          },
        });
      }, true);
  }

  // 模板库弹框：分组列已存的模板，行内直接「载入 / 编辑 / −」，
  // 不用再先在下拉里选一份、再跑去点下面那排按钮
  function openLibModal() {
    const box = openModal('模板库 · 已存的模板', `
      <div class="note">按名字前缀分组。<b>载入</b> 立刻覆盖当前生效的模板并写盘（不用再点底部「保存」）；<b>编辑</b> 改名字 / 模型参数 / JSON；行尾 <b>−</b> 把这份从库里删掉（只删记录，正在生效的内容不受影响，删完还能撤销）。</div>
      <div class="wf-tools">
        <input class="wf-search" id="libSearch" placeholder="按名字过滤…">
        <span class="wf-tip" id="libCount"></span>
      </div>
      <div class="wf-tree" id="libTree"></div>
    `, [{ text: '关闭', act: closeModal }], 'wide');
    const tree = box.querySelector('#libTree');
    const searchBox = box.querySelector('#libSearch');
    function paint() {
      const names = Object.keys(wfLib);
      const q = searchBox.value.trim().toLowerCase();
      const list = names.filter(n => wfMatch(q, n));
      tree.innerHTML = treeHtml(groupByPrefix(list, n => n), n => {
        const on = isActiveTpl(n);
        return `<div class="wf-row${on ? ' on' : ''}">
          <i class="wf-ico">▸</i>
          <span class="wf-name" title="${esc(n)}">${esc(n)}</span>
          ${on ? '<span class="wf-tag">当前生效</span>' : ''}
          <button class="mini-btn wf-load" data-name="${esc(n)}">载入</button>
          <button class="mini-btn" data-edit="${esc(n)}">编辑</button>
          <button class="mini-btn danger" data-del="${esc(n)}" title="从模板库删除">−</button>
        </div>`;
      }, names.length ? '没有匹配的模板' : '模板库还是空的：先点「同步工作流」，在列表里按 + 存进来。');
      box.querySelector('#libCount').textContent = names.length
        ? `${names.length} 份${q ? ` · 命中 ${list.length}` : ''}` : '';
    }
    tree.addEventListener('click', async e => {
      const head = e.target.closest('.wf-grp-head');
      if (head) { head.parentElement.classList.toggle('off'); return; }
      const loadBtn = e.target.closest('.wf-load');
      if (loadBtn) {
        loadBtn.disabled = true;
        await loadAsCurrent(loadBtn.dataset.name);
        paint();   // 画完会把「当前生效」的标签挪到新的那份上
        return;
      }
      const editBtn = e.target.closest('[data-edit]');
      if (editBtn) { openTemplateEditor(editBtn.dataset.edit, paint); return; }
      const delBtn = e.target.closest('[data-del]');
      if (delBtn) delTemplate(delBtn.dataset.del, paint);
    });
    searchBox.addEventListener('input', paint);
    paint();
  }

  // 顶栏：两块选择框点开就是对应弹框，旁边各配一个按钮，功能一样
  m.querySelector('#btnWfSync').onclick = openSyncModal;
  m.querySelector('#btnWfLibOpen').onclick = openLibModal;
  m.querySelector('#wfPickBox').onclick = openSyncModal;
  m.querySelector('#wfLibBox').onclick = openLibModal;
}
