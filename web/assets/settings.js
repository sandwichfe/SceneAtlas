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
    // 种子模式：多段工作流只换主段，还是全段同种子（和树里各段独立种子对齐）
    seedMode: s.image.seedMode === 'same' ? 'same' : 'first',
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
    <div class="note err hidden" id="setErr"></div>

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
    <div class="note">点「同步工作流」读 ComfyUI 里保存的工作流（画布格式也行，后端当场转成 API 格式），工作流自带的模型 / 步数 / CFG / 采样器也跟着存进模板。<br>存进来的每份都记着「来自 ComfyUI 哪个文件」，点「检查更新」按文件大小和修改时间比对：ComfyUI 里改过的标「可更新」，一键拉新版；在设置里手改过的标「本地改过」，不会被批量更新盖掉。</div>
    <div class="wf-lib">
      <div class="wf-lib-state">
        <div class="wf-lib-active"><span class="wf-lib-lab">当前生效</span><span id="wfActiveName" class="wf-lib-name">还没有模板</span><span class="wf-tag hidden" id="wfActiveTag"></span></div>
        <div class="wf-lib-sum" id="wfLibSum"></div>
      </div>
      <div class="wf-lib-acts">
        <button class="btn sm ghost" id="btnWfCheck" style="white-space:nowrap;">检查更新</button>
        <button class="btn sm ghost hidden" id="btnWfUpdAll" style="white-space:nowrap;">更新 0 份</button>
        <button class="btn sm" id="btnWfLibOpen" style="white-space:nowrap;">管理模板</button>
      </div>
    </div>
    <div class="mrow">
      <div class="mfield"><label>ComfyUI 里保存的工作流 · 点开同步 / 逐个入库</label><button type="button" class="pick-box" id="wfPickBox"><span id="wfPickName" class="muted">未选择 · 点「同步工作流」</span><i class="pick-caret">▾</i></button></div>
      <div class="mfield" style="flex:0 0 118px;"><label>&nbsp;</label><button class="btn sm" id="btnWfSync" style="white-space:nowrap;">同步工作流</button></div>
    </div>
    <div class="note hidden" id="wfNote"></div>

    <div class="sect-title">当前生效的模板 · 出图真正用的就是这份</div>
    <div class="note">ComfyUI 的 API 格式 JSON，用占位符标记要替换的位置：<code>{{prompt}}</code> <code>{{negative}}</code> <code>{{seed}}</code> <code>{{steps}}</code> <code>{{cfg}}</code> <code>{{width}}</code> <code>{{height}}</code> <code>{{ckpt}}</code> <code>{{prefix}}</code> <code>{{ref_image}}</code>。<br>要融合参考图，就把模板换成带 LoadImage / IPAdapter 的版本，并在 LoadImage 节点的 image 字段写 <code>{{ref_image}}</code>。<br>这里手改完要点底部「保存」才写盘；在「管理模板」里点「载入」则是整份换掉并立刻生效。</div>
    <div class="mfield">
      <textarea id="setWf" rows="10" style="font-size:11px;">${esc(s.image.workflow)}</textarea>
      <div class="note err hidden" id="wfJsonErr"></div>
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
      // 连点两下别存两遍：第一遍还没回来就忽略第二次
      if (m.dataset.saving) return;
      m.dataset.saving = '1';
      m.querySelector('.modal-foot .btn.primary').disabled = true;
      try {
        await saveAll();
      } finally {
        delete m.dataset.saving;
        const b = m.querySelector('.modal-foot .btn.primary');
        if (b) b.disabled = false;
      }
    } },
  ], 'wide', { locked: true });

  async function saveAll() {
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
      s.image.seedMode = imgParams.seedMode === 'same' ? 'same' : 'first';
      s.image.negative = imgParams.negative;
      // 画风：把表单里的三段词存回当前画风，再整体下发；后端保存时会按 stylePreset 重算生效值
      s.stylePreset = m.querySelector('#setStylePreset').value;
      stylePresets[s.stylePreset] = { style: s.style, styleZh: s.styleZh, negative: s.image.negative };
      s.stylePresets = stylePresets;
      // 当前生效的模板：JSON 不合法就整份不存，弹窗留着让人改（锁着的框，别让人点「保存」白点）
      const wfTextNow = m.querySelector('#setWf').value;
      const wfErr = m.querySelector('#wfJsonErr');
      try {
        JSON.parse(wfTextNow);
        wfErr.classList.add('hidden');
      } catch (e) {
        wfErr.textContent = '这份模板不是合法 JSON，整份设置都没保存：' + e.message;
        wfErr.classList.remove('hidden');
        toast('模板 JSON 不合法，设置未保存', 'err');
        m.querySelector('#setWf').focus();
        return;
      }
      s.image.workflow = wfTextNow;
      s.image.activeWorkflow = activeName || '';
      s.image.workflows = wfLib;   // 模板库整份覆盖，删掉的模板就是真删了
      s.image.openai.baseUrl = m.querySelector('#setImgBase').value.trim();
      s.image.openai.model = m.querySelector('#setImgModel').value.trim();
      s.image.openai.apiKey = m.querySelector('#setImgKey').value.trim();
      s.image.openai.size = m.querySelector('#setImgSize').value.trim();
      // 存后端失败就留在弹框里，把原因摆在最上面：别让人以为「点了保存 = 已经改了」
      const topErr = m.querySelector('#setErr');
      try {
        await saveSettings();
        topErr.classList.add('hidden');
      } catch (e) {
        topErr.textContent = '没存进后端：' + e.message + '。框里改好的内容还在，修好再点「保存」。';
        topErr.classList.remove('hidden');
        toast('设置保存失败：' + e.message, 'err');
        return;
      }
      const provState = measureProviders();   // 关弹窗前读输入框，关掉后就读不到了
      closeModal(m);                          // 只关设置自己这一层
      if (typeof render === 'function') render();   // 作品页才需要重绘工作台，出图台跳过
      // 选了 ComfyUI 却没配全时，别只报「已保存」，把实际会走哪套说清楚
      if (provState.prov === 'comfyui' && !provState.comfyReady) {
        toast(provState.openaiReady
          ? '已保存：ComfyUI 没配全，出图会自动走 OpenAI 兼容图像接口'
          : '已保存：但两套出图后端都没配全，出图会失败', 'err');
      } else {
        toast('已保存', 'ok');
      }
  }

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
    bits.push(imgParams.seedMode === 'same' ? '种子全段同' : '种子只换主段');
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
        <div class="mfield"><label>宽</label><input id="ipW" type="number" step="8" value="${imgParams.width}"></div>
        <div class="mfield"><label>高</label><input id="ipH" type="number" step="8" value="${imgParams.height}"></div>
        <div class="mfield"><label>步数</label><input id="ipSteps" type="number" value="${imgParams.steps}"></div>
        <div class="mfield"><label>CFG</label><input id="ipCfg" type="number" step="0.5" value="${imgParams.cfg}"></div>
      </div>
      <div class="mrow">
        <div class="mfield"><label>采样器</label><input id="ipSampler" value="${esc(imgParams.sampler)}"></div>
        <div class="mfield"><label>调度器</label><input id="ipScheduler" value="${esc(imgParams.scheduler)}"></div>
      </div>
      <div class="mrow">
        <div class="mfield"><label>种子 · 多段工作流怎么改</label>
          <div class="chip-picker" id="ipSeedMode">
            <button class="chip" data-seed="first">只换主段</button>
            <button class="chip" data-seed="same">全段同种子</button>
          </div>
        </div>
      </div>
      <div class="mfield"><label>负向提示词 · 随画风预设各存一份</label><textarea id="ipNeg" rows="3">${esc(imgParams.negative)}</textarea></div>
      <div class="note">档位按总像素算：1K≈1MP、2K≈2MP、4K≈4MP；基准用 SDXL 常用桶（Flux / Krea 同为 1MP 训练桶，可直接用）。边长只对齐 8 的倍数——GPU 潜在空间按 8 分块，8 就是可用值；模板里写的 1088×1928 这类尺寸会原样保留，不再被改成 1920。4K 本地直出显存和耗时都吃紧，更适合当「放大目标」，实际生成建议 1K / 2K；9:16、21:9 这类极端比例构图不稳，先出一张试再批量。</div>
      <div class="note">种子：「只换主段」= 每次只动第一段采样器，后续的细化 / 放大段用模板里原来的种子（和 ComfyUI 里各段独立种子一致，出图才和源头对得上）；「全段同种子」= 三段都换成同一个数，适合「换个种子整张重来」。</div>
    `, [{ text: '完成', primary: true, act: closeModal }]);

    const wIn = box.querySelector('#ipW');
    const hIn = box.querySelector('#ipH');
    const stepsIn = box.querySelector('#ipSteps');
    const cfgIn = box.querySelector('#ipCfg');
    const samplerIn = box.querySelector('#ipSampler');
    const schedulerIn = box.querySelector('#ipScheduler');
    const negIn = box.querySelector('#ipNeg');
    const seedBox = box.querySelector('#ipSeedMode');
    const markSeed = () => seedBox.querySelectorAll('[data-seed]')
      .forEach(b => b.classList.toggle('on', b.dataset.seed === imgParams.seedMode));
    seedBox.querySelectorAll('[data-seed]').forEach(b => {
      b.onclick = () => { imgParams.seedMode = b.dataset.seed; markSeed(); refreshParamSum(); };
    });
    markSeed();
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
    // 宽高失焦只对齐 8 的倍数（潜在空间按 8 分块），模板里的 1088×1928 这类值能原样留着；
    // 只对齐不封顶，4K 档本来就会超过 2048
    [wIn, hIn].forEach(el => el.addEventListener('blur', () => {
      const v = snap8(+el.value || (el === wIn ? imgParams.width : imgParams.height));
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
  // ============ 模板库 ============
  // 内存里改，存 / 删 / 更新 / 载入都立刻落盘（不等底部「保存」）。
  // 一条模板：{ workflow: API 格式 JSON 字符串, defaults: {模型 / 采样参数}, source: {...} }
  //   source 记「这份是从 ComfyUI 哪个文件来的」——检查更新全靠它：
  //   path 找到对应文件，size + modified 判断改没改过，pulledAt 记拉取时间。
  //   没有 source 的就是早前存的或手改的（老数据只有一段字符串，统一在这里归一）。
  const wfLib = JSON.parse(JSON.stringify(s.image.workflows || {}));
  Object.keys(wfLib).forEach(k => { wfLib[k] = wfEntry(wfLib[k]); });

  const wfNote = m.querySelector('#wfNote');
  const wfArea = m.querySelector('#setWf');
  const pickNameEl = m.querySelector('#wfPickName');
  const activeNameEl = m.querySelector('#wfActiveName');
  const activeTagEl = m.querySelector('#wfActiveTag');
  const libSumEl = m.querySelector('#wfLibSum');
  const btnUpdAll = m.querySelector('#btnWfUpdAll');
  const btnCheck = m.querySelector('#btnWfCheck');
  // 当前生效的是库里的哪一份：按名字认（不再拿整段 JSON 全等去猜），
  // 内容被手改过就单独标出来，免得名字指着库里的、实际跑的却是另一份
  let activeName = String(s.image.activeWorkflow || '');
  if (!wfLib[activeName]) activeName = '';
  let pickSel = null;         // 最近同步 / 更新的那份，只做回显
  let comfyWfs = [];          // 最近一次读到的 ComfyUI 文件清单
  let comfyIndex = new Map(); // path -> 清单项
  let comfyAt = 0;            // 清单什么时候读的（0 = 没检查过）
  let comfyUrlAt = '';        // 读清单时用的 ComfyUI 地址（地址改了清单就作废）
  const rowStat = new Map();  // 模板名 -> {phase:'busy'|'err', msg}，批量跑的时候画在行上
  const painters = [];        // 各弹框的 paint，批量更新时一起刷新
  let busyUpd = false;        // 批量更新进行中：不许叠加跑第二遍

  // 老数据兼容：entry 可能是一段 JSON 字符串，也可能是 {workflow, defaults}
  function wfEntry(entry) {
    if (!entry) return { workflow: '', defaults: {}, source: null };
    if (typeof entry === 'string') return { workflow: entry, defaults: {}, source: null };
    const w = entry.workflow;
    return {
      workflow: typeof w === 'string' ? w : JSON.stringify(w || {}, null, 2),
      defaults: entry.defaults || {},
      source: entry.source || null,
    };
  }
  function wfTextOf(entry) { return wfEntry(entry).workflow || ''; }
  // 只存这五个：出图时能被模板覆盖的参数就是它们
  function pickDef(d) {
    d = d || {};
    return {
      ckpt: d.ckpt || '', steps: d.steps, cfg: d.cfg,
      sampler: d.sampler || '', scheduler: d.scheduler || '',
    };
  }

  // 模板状态：没有来源 / 已最新 / 可更新 / 旧版转换 / 源头没了 / 本地改过 / 未检查
  const STATE = {
    local: { label: '无来源', cls: 'wf-tag', title: '没记录来源文件（早前存的或手改的），没法比对更新' },
    latest: { label: '已最新', cls: 'wf-tag ok', title: '和 ComfyUI 里那份一致' },
    stale: { label: '可更新', cls: 'wf-tag warn', title: 'ComfyUI 里这个文件改过了，点 ↻ 或「更新」拉新版' },
    oldConv: { label: '旧版转换', cls: 'wf-tag warn', title: '这份是按老的转换口径存的（种子 / 提示词 / 尺寸的处理已经改了），点 ↻ 重新拉一次会按新口径重转，ComfyUI 里的工作流本身不用动' },
    missing: { label: '源头没了', cls: 'wf-tag warn', title: '来源文件在 ComfyUI 里找不到（改名 / 删了），只能重新同步' },
    edited: { label: '本地改过', cls: 'wf-tag', title: '在设置里改过内容，和 ComfyUI 里那份已经不同；批量更新不会覆盖它' },
    adopted: { label: '待确认', cls: 'wf-tag muted', title: '按同名文件认回了来源，但没比对过内容；点 ↻ 拉一次就记下指纹（会用 ComfyUI 里那份覆盖当前内容）' },
    unknown: { label: '未检查', cls: 'wf-tag muted', title: '点「检查更新」读 ComfyUI 的文件清单再比对' },
  };
  // 当前转换口径版本：模板来源里记的比它小 → 旧版转换。拿不到就 0，不显示这类提示
  let convVer = 0;
  // 清单读得到、而且用的还是同一个 ComfyUI 地址，比对结果才算数
  const listFresh = () => !!comfyAt && comfyUrlAt === m.querySelector('#setComfy').value.trim();
  function stateOf(name) {
    const ent = wfLib[name];
    if (!ent) return null;
    const src = ent.source;
    if (!src || !src.path) return STATE.local;
    if (src.localEdit) return STATE.edited;
    if (src.adopted) return STATE.adopted;
    const oldConv = !!convVer && +(src.convVersion || 0) !== convVer;
    if (!listFresh()) return oldConv ? STATE.oldConv : STATE.unknown;
    const hit = comfyIndex.get(src.path);
    if (!hit) return STATE.missing;
    if (oldConv) return STATE.oldConv;
    const sameSize = src.size == null || hit.size == null || +hit.size === +src.size;
    const sameMod = src.modified == null || hit.modified == null || +hit.modified === +src.modified;
    return (sameSize && sameMod) ? STATE.latest : STATE.stale;
  }
  const stateKey = name => {
    const st = stateOf(name);
    return st ? Object.keys(STATE).find(k => STATE[k] === st) : '';
  };
  const isActive = name => !!name && name === activeName;
  // 「当前生效」标着的这份，内容是不是被手改过（改了就别说它还是库里那份）
  const isDrifted = name => isActive(name) && wfLib[name]
    && wfTextOf(wfLib[name]).trim() !== (wfArea.value || '').trim();
  // 能批量更新的：源头改过的、以及按老口径转的（重拉只是重跑转换，不改工作流）。
  // 源头没了的（文件改名 / 删了）批量拉必然失败，留给人在行上单点重试；
  // 本地改过的更不该被批量盖掉。
  const updatable = () => Object.keys(wfLib).filter(n => {
    const k = stateKey(n);
    return k === 'stale' || k === 'oldConv';
  });
  const missingOnes = () => Object.keys(wfLib).filter(n => stateKey(n) === 'missing');
  const oldConvOnes = () => Object.keys(wfLib).filter(n => stateKey(n) === 'oldConv');
  // 转换口径版本：先按「未知」画，拿到后再刷一次标签（来源里记的版本比它旧 → 旧版转换）。
  // 拿不到就一直是 0，这类提示不显示，不影响其它状态
  (API.comfyConvVersion ? API.comfyConvVersion() : Promise.resolve({ version: 0 }))
    .then(r => { convVer = +(r && r.version) || 0; })
    .catch(() => { convVer = 0; })
    .then(() => {
      if (!document.body.contains(m)) return;   // 设置框早关了，不用刷
      paintTop();
      paintAll();
    });
  function stateTag(name) {
    const st = stateOf(name);
    return st ? `<span class="${st.cls}" title="${esc(st.title)}">${esc(st.label)}</span>` : '';
  }
  // 行上的临时状态（更新中 / 失败），比 2.8 秒就消失的 toast 好查
  function statTag(name) {
    const t = rowStat.get(name);
    if (!t) return '';
    if (t.phase === 'busy') return `<span class="wf-tag muted">${esc(t.msg || '更新中…')}</span>`;
    return `<span class="wf-tag err" title="${esc(t.msg || '')}">失败 · 点 ↻ 重试</span>`;
  }

  // 状态提示统一走这里：空内容时整块藏起来，免得留一张空卡片
  function setWfNote(txt, kind) {
    wfNote.textContent = txt || '';
    wfNote.className = 'note' + (kind === 'err' ? ' err' : kind === 'warn' ? ' warn' : '') + (txt ? '' : ' hidden');
  }
  function paintAll() {
    painters.forEach(p => {
      try { p(); } catch (e) { /* 弹框已关，忽略 */ }
    });
  }
  // 顶栏状态：当前生效 + 库里概况 + 「更新 N 份」显不显示
  function paintTop() {
    const names = Object.keys(wfLib);
    if (isActive(activeName)) {
      activeNameEl.textContent = activeName;
      activeNameEl.classList.remove('muted');
      const drift = isDrifted(activeName);
      activeTagEl.textContent = drift ? '已手改' : '';
      activeTagEl.classList.toggle('hidden', !drift);
      activeTagEl.title = drift ? '库里的内容和下面「当前生效的模板」不一致：手改过，或改了没点「载入」' : '';
    } else {
      activeNameEl.textContent = (wfArea.value || '').trim() ? '手填的模板（不来自模板库）' : '还没有模板';
      activeNameEl.classList.add('muted');
      activeTagEl.classList.add('hidden');
    }
    const stale = updatable();
    const bits = [];
    bits.push(names.length ? `库里 ${names.length} 份` : '库里还没有模板');
    if (names.length) {
      if (!listFresh()) {
        // 旧版转换不用读清单就能判断：先把这句摆出来，别让它埋在「先点检查更新」后面
        const oc = oldConvOnes().length;
        bits.push(oc ? `${oc} 份按老口径转换 · 点「更新」重拉`
          : (comfyAt ? 'ComfyUI 地址变了 · 重新检查' : '点「检查更新」比对 ComfyUI'));
      } else {
        const miss = missingOnes().length;
        const marks = [];
        if (stale.length) marks.push(`${stale.length} 份可更新`);
        if (miss) marks.push(`${miss} 份源头没了`);
        bits.push(marks.length ? marks.join('、') : '都已是最新');
      }
    }
    if (comfyAt && listFresh()) bits.push(`清单 ${fmtWhen(comfyAt)}`);
    libSumEl.textContent = bits.join(' · ');
    libSumEl.classList.toggle('warn', !!stale.length);
    btnUpdAll.classList.toggle('hidden', !stale.length);
    btnUpdAll.textContent = `更新 ${stale.length} 份`;
    pickNameEl.textContent = pickSel ? pickSel.name : '未选择 · 点「同步工作流」';
    pickNameEl.classList.toggle('muted', !pickSel);
  }
  // 模板库自己立刻落盘：存 / 删 / 更新马上写进 settings.json（其余表单项仍走底部「保存」）
  async function saveWfLib() {
    s.image.workflows = wfLib;
    s.image.activeWorkflow = activeName || '';
    paintTop();
    paintAll();
    try {
      await saveSettings();
    } catch (e) {
      toast('模板库没存进设置：' + e.message, 'err');
    }
  }
  // 站内确认框的 Promise 版：批量流程要按结果分叉，又不能用原生 confirm（会被拦、样式断档）。
  // × / 点空白 / Esc 关掉都算「否」
  function askConfirm(title, text, okText, danger) {
    return new Promise(resolve => {
      let decided = false;
      const done = val => { if (decided) return; decided = true; resolve(val); };
      const box = openModal(title, `<p class="confirm-text">${esc(text)}</p>`, [
        { text: '取消', act: () => { closeModal(); done(false); } },
        { text: okText || '确定', danger: !!danger, act: () => { closeModal(); done(true); } },
      ]);
      // 不点按钮、直接关掉（×/遮罩/Esc）时把 Promise 收成 false
      const mask = box.parentElement;
      const root = document.getElementById('modalRoot');
      if (root && mask) {
        const mo = new MutationObserver(() => {
          if (mask.isConnected) return;
          mo.disconnect();
          done(false);
        });
        mo.observe(root, { childList: true });
      }
    });
  }

  // 读 ComfyUI 的文件清单（一次够所有行用），顺便记下读的地址：地址一改清单就作废
  async function readComfyList() {
    const url = m.querySelector('#setComfy').value.trim();
    const res = await API.comfyWorkflows(url, imgParams.comfyHeaders);
    if (!res.ok) throw new Error(res.error || '读取失败');
    comfyWfs = res.items || [];
    comfyIndex = new Map(comfyWfs.map(x => [x.path, x]));
    comfyAt = Date.now();
    comfyUrlAt = url;
    return comfyWfs;
  }
  // 老数据迁移：早先存进库的模板没记来源，靠「同名文件」认回来。
  // 只认唯一命中的那份（`X.json` 和 `_backup/X.json` 同名时优先非备份的）；
  // 认回来先标「待确认」——我们只知道它来自这个文件名，不知道内容还一样不一样。
  function adoptSources() {
    let n = 0;
    Object.keys(wfLib).forEach(name => {
      const ent = wfLib[name];
      if (ent.source && ent.source.path) return;
      const hits = comfyWfs.filter(x => x.name === name);
      if (!hits.length) return;
      const front = hits.filter(x => !isBakPath(x.path));
      const pickFrom = front.length ? front : hits;
      if (pickFrom.length !== 1) return;   // 同名不唯一：认不了，留给「同步」里手动 +
      const f = pickFrom[0];
      ent.source = { path: f.path, size: f.size, modified: f.modified, pulledAt: 0, comfyUrl: comfyUrlAt, adopted: true };
      n++;
    });
    return n;
  }
  // 拉一份存进库：拉取 → 转换 → 记来源指纹 → 正在生效的那份顺手同步
  async function pullInto(name, path) {
    const url = m.querySelector('#setComfy').value.trim();
    const res = await API.comfyPullWorkflow({ url, path, headers: imgParams.comfyHeaders });
    const hit = comfyIndex.get(path) || {};
    wfLib[name] = {
      workflow: res.workflow,
      defaults: pickDef(res.defaults),
      source: { path, size: hit.size, modified: hit.modified, pulledAt: Date.now(), comfyUrl: url,
                convVersion: +(res.convVersion || 0) || convVer },
    };
    if (isActive(name)) {
      wfArea.value = res.workflow;
      s.image.workflow = res.workflow;
      updateComfyWarn();
    }
    return res;
  }
  // 回执压成一行：节点数 · 绑上的占位符 · 自带模型；告警照旧单列（那些是真要看的东西）
  function pullSummary(res) {
    const bits = [`${res.nodes} 节点`];
    const bound = (res.bound || []).join(' / ');
    bits.push(bound ? bound : '没自动绑占位符');
    if (res.defaults && res.defaults.ckpt) bits.push(res.defaults.ckpt);
    return bits.join(' · ');
  }

  // 单份更新（拉新版覆盖库里的）：失败抛出去，由调用方决定怎么标
  async function updateOne(name) {
    const ent = wfLib[name];
    const src = ent && ent.source;
    if (!src || !src.path) throw new Error('没有记录来源文件，没法更新');
    return pullInto(name, src.path);
  }
  // 批量更新：一份一份来，一件失败不打断后面（批量最怕中途停下、还不知道停在哪）
  async function updateMany(names) {
    if (busyUpd) { toast('上一轮还在更新，等它跑完', 'err'); return { done: [], failed: [] }; }
    if (!names.length) return { done: [], failed: [] };
    busyUpd = true;
    btnUpdAll.disabled = true;
    const done = [];
    const failed = [];
    rowStat.clear();
    try {
      // 指纹得先有：没有清单的话更新完也记不下 size / modified，下次还是「未检查」
      if (!listFresh()) {
        try { await readComfyList(); } catch (e) { setWfNote('文件清单没读到（' + e.message + '），更新照做，但这次记不下文件指纹。', 'warn'); }
      }
      for (let i = 0; i < names.length; i++) {
        const n = names[i];
        rowStat.set(n, { phase: 'busy', msg: `更新中 ${i + 1}/${names.length}` });
        paintAll();
        try {
          await updateOne(n);
          done.push(n);
          rowStat.delete(n);
        } catch (e) {
          failed.push({ name: n, msg: e.message });
          rowStat.set(n, { phase: 'err', msg: e.message });
        }
        paintAll();
      }
      await saveWfLib();
    } finally {
      busyUpd = false;
      btnUpdAll.disabled = false;
    }
    return { done, failed };
  }
  // 检查更新：读一次清单，把所有行重新标一遍
  async function checkUpdates(btn) {
    const label = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '检查中…'; }
    try {
      await readComfyList();
      const adopted = adoptSources();
      if (adopted) await saveWfLib();
      paintTop();
      paintAll();
      const stale = Object.keys(wfLib).filter(n => stateKey(n) === 'stale');
      const missing = Object.keys(wfLib).filter(n => stateKey(n) === 'missing');
      const off = Object.keys(wfLib).filter(n => stateKey(n) === 'edited').length;
      const wait = Object.keys(wfLib).filter(n => stateKey(n) === 'adopted').length;
      const oldConvN = oldConvOnes().length;
      let msg = stale.length
        ? `检查完了：${stale.length} 份在 ComfyUI 里改过（${stale.slice(0, 3).join('、')}${stale.length > 3 ? ' 等' : ''}），点「更新」拉新版。`
        : (oldConvN ? '检查完了：ComfyUI 里那些文件本身没动。' : '检查完了：库里的模板都和 ComfyUI 里那份一致。');
      if (oldConvN) {
        msg += ` 另有 ${oldConvN} 份是按老口径转换的（种子的处理改过，全段同种子 → 只换主段），`
          + '建议点「更新」重拉一遍：只重跑转换，ComfyUI 里的工作流不用改。';
      }
      if (wait) msg += ` 有 ${wait} 份是按同名文件认回来源的（标「待确认」），没比对过内容，想要指纹就在行上点 ↻ 拉一次。`;
      if (missing.length) msg += ` 另有 ${missing.length} 份的来源文件已经找不到（改名或删了），要重新同步。`;
      if (off) msg += ` ${off} 份是本地改过的，不受批量更新影响。`;
      setWfNote(msg, missing.length || wait ? 'warn' : '');
      toast(stale.length || missing.length ? `有 ${stale.length + missing.length} 份需要处理` : '模板都是最新的', 'ok');
      return { stale, missing };
    } catch (e) {
      comfyAt = 0;
      setWfNote('清单读取失败：' + e.message + '。确认 ComfyUI 地址对不对、服务开着，再点一次「检查更新」。', 'err');
      toast(e.message, 'err');
      return null;
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = label; }
    }
  }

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
  // 备份目录（_backup 之类）里的同名文件不参与默认列表：免得手滑存进来顶掉正的
  const isBakPath = p => /(^|\/)_/.test(String(p || ''));

  // 同步工作流：弹框里按前缀分组列 ComfyUI 的工作流，每行右边一个动作：
  //   +  存进模板库    ↻ 拉新版覆盖    ✓ 已入库且一致    ! 上次失败，点一次重试
  // 状态全从 wfLib 现算，关掉再开还是这个样子（不是往 DOM 上挂个「已入库」就完事）
  function openSyncModal() {
    const box = openModal('从 ComfyUI 同步工作流', `
      <div class="note">这里是 ComfyUI 里保存的工作流（<code>user/default/workflows</code>），按名字前缀分组。点行尾 <b>+</b> 存进模板库、<b>点完即存盘</b>；已经入库的会显示 <b>✓</b>，ComfyUI 里改过的显示 <b>↻</b>，点它就是拉新版。<br>画布格式也行，后端当场转成 API 格式，并把工作流自带的模型 / 步数 / CFG / 采样器一起记下来。</div>
      <div class="wf-tools">
        <input class="wf-search" id="wfSearch" placeholder="按名字过滤…">
        <button class="btn sm ghost" id="wfAddAll" style="white-space:nowrap;">全部存入</button>
        <button class="btn sm ghost" id="wfReload" style="white-space:nowrap;">刷新列表</button>
      </div>
      <label class="wf-chk"><input type="checkbox" id="wfShowBak"> 显示备份目录（名字以 _ 开头）里的文件</label>
      <div class="wf-tree" id="wfTree"><div class="wf-empty">正在读取 ComfyUI 的工作流…</div></div>
      <div class="note hidden" id="wfSyncNote"></div>
    `, [{ text: '关闭', act: closeModal }], 'wide');
    const tree = box.querySelector('#wfTree');
    const searchBox = box.querySelector('#wfSearch');
    const noteBox = box.querySelector('#wfSyncNote');
    const bakChk = box.querySelector('#wfShowBak');
    const addAllBtn = box.querySelector('#wfAddAll');
    let batch = null;   // {i, total}：批量存入时按钮上显示进度
    const say = (txt, kind) => {
      noteBox.textContent = txt || '';
      noteBox.className = 'note' + (kind === 'err' ? ' err' : kind === 'warn' ? ' warn' : '') + (txt ? '' : ' hidden');
    };

    function paint() {
      // 弹框关了就把自己从刷新名单里摘掉，别让批量更新去刷一块已经不在的 DOM
      if (!box.isConnected) {
        const i = painters.indexOf(paint);
        if (i >= 0) painters.splice(i, 1);
        return;
      }
      const q = searchBox.value.trim().toLowerCase();
      const matched = comfyWfs.filter(x => wfMatch(q, x.name));
      const list = bakChk.checked ? matched : matched.filter(x => !isBakPath(x.path));
      const hiddenBak = matched.length - list.length;
      // 批量存入只做「完全没入库」的：同名不同文件的留给人自己决定
      const fresh = list.filter(x => !wfLib[x.name]);
      addAllBtn.disabled = !!batch || !fresh.length;
      addAllBtn.textContent = batch
        ? `转换中 ${Math.min(batch.i, batch.total)}/${batch.total}`
        : (fresh.length ? `存入未入库的 ${fresh.length} 份` : '都已入库');
      tree.innerHTML = treeHtml(groupByPrefix(list, x => x.name), rowHtml,
        q ? '没有匹配的工作流' : (comfyWfs.length ? '这一层没有工作流' : 'ComfyUI 里没有保存的工作流'));
      const tail = hiddenBak ? `（另有 ${hiddenBak} 份在备份目录里，勾上上面的框才会显示）` : '';
      if (!comfyWfs.length) {
        say('没读到工作流：先在 ComfyUI 里点保存，工作流会存到 user/default/workflows。', 'err');
      } else if (comfyAt) {
        const need = fresh.length;
        say(`共 ${comfyWfs.length} 个工作流 · 清单读取于 ${fmtWhen(comfyAt)}${need ? ` · ${need} 份还没入库` : ' · 都入库了'}${tail}`, '');
      }
    }
    function rowHtml(x) {
      const ent = wfLib[x.name];
      const src = ent && ent.source;
      const sameFile = !!src && src.path === x.path;
      const st = rowStat.get(x.name) || {};
      const tag = sameFile ? statTag(x.name) || stateTag(x.name)
        : (ent && !st.phase
          // 库里同名但不是同一个文件：说清「同名」，别让人以为已经入库了
          ? (src
            ? `<span class="wf-tag muted" title="模板库里已有同名的另一份（来自 ${esc(src.path)}）">同名</span>`
            : stateTag(x.name))   // 早前存的 / 手改的：没记来源，显示它自己的状态
          : statTag(x.name));
      let act;
      if (st.phase === 'busy') act = '<button class="wf-act" disabled>…</button>';
      else if (st.phase === 'err') act = `<button class="wf-act retry" data-add="${esc(x.path)}" data-name="${esc(x.name)}" data-mode="${sameFile ? 'update' : 'add'}" title="重试">↻</button>`;
      else if (sameFile && stateOf(x.name) === STATE.latest) act = '<button class="wf-act done" disabled title="已入库，和这份一致">✓</button>';
      else if (sameFile) {
        const ttl = stateOf(x.name) === STATE.oldConv
          ? '这份是按老口径转换的，点这里按新口径重拉'
          : 'ComfyUI 里改过了，点这里拉新版';
        act = `<button class="wf-act retry" data-add="${esc(x.path)}" data-name="${esc(x.name)}" data-mode="update" title="${ttl}">↻</button>`;
      }
      else act = `<button class="wf-act" data-add="${esc(x.path)}" data-name="${esc(x.name)}" data-mode="add" title="${ent ? '覆盖同名模板' : '存为模板'}">+</button>`;
      return `<div class="wf-row${sameFile ? ' on' : ''}">
        <i class="wf-ico">▸</i>
        <span class="wf-name" title="${esc(x.path)}">${esc(x.name)}</span>
        ${tag}${act}
      </div>`;
    }
    // 行尾动作：+ 存入 / ↻ 更新或重试；同名覆盖先问一句（站内确认框）
    async function addOne(btn) {
      const path = btn.dataset.add;
      const name = btn.dataset.name || '未命名模板';
      if (!path) return;
      const mode = btn.dataset.mode === 'update' ? 'update' : 'add';
      if (mode === 'add' && wfLib[name]) {
        const ok = await askConfirm('覆盖同名模板',
          `模板库里已经有「${name}」。这份来自 ${path}，同名会整份覆盖（含模板自带的模型 / 采样参数）。`, '覆盖');
        if (!ok) return;
      }
      rowStat.set(name, { phase: 'busy', msg: '拉取中…' });
      paint();
      try {
        const res = await pullInto(name, path);
        pickSel = { name, path };
        rowStat.delete(name);
        await saveWfLib();
        paint();
        const warns = res.warnings || [];
        say(`已${mode === 'update' ? '更新' : '存入'}「${name}」· ${pullSummary(res)}` + (warns.length ? `。${warns.join('；')}` : ''));
        toast(`已${mode === 'update' ? '更新' : '存入'}：${name}`, 'ok');
      } catch (err) {
        rowStat.set(name, { phase: 'err', msg: err.message });
        paint();
        say(`「${name}」失败：${err.message}。点行尾 ↻ 重试。`, 'err');
      }
    }
    // 批量存入：只放没入库的，逐份拉，失败标红继续
    addAllBtn.onclick = async () => {
      const target = comfyWfs.filter(x => !wfLib[x.name] && (bakChk.checked || !isBakPath(x.path)));
      if (!target.length) return;
      const ok = await askConfirm('全部存入',
        `把还没入库的 ${target.length} 个工作流逐个拉下来存进模板库？\n每份都要转换一次，份数多时会慢一些；中途失败的会标红，不会打断后面的。`, '开始存入');
      if (!ok) return;
      addAllBtn.disabled = true;
      let okN = 0;
      let failN = 0;
      batch = { i: 0, total: target.length };
      for (let i = 0; i < target.length; i++) {
        const x = target[i];
        batch.i = i + 1;
        rowStat.set(x.name, { phase: 'busy', msg: '拉取中…' });
        paint();
        try {
          await pullInto(x.name, x.path);
          pickSel = { name: x.name, path: x.path };
          rowStat.delete(x.name);
          okN++;
        } catch (e) {
          rowStat.set(x.name, { phase: 'err', msg: e.message });
          failN++;
        }
      }
      batch = null;
      await saveWfLib();
      paint();
      say(`批量存入完成：成功 ${okN} 份${failN ? `，失败 ${failN} 份（行尾标红，点 ↻ 重试）` : ''}。要哪份当全局默认，去「管理模板」点「载入」。`,
        failN ? 'warn' : '');
      toast(`已存入 ${okN} 份${failN ? ` · ${failN} 份失败` : ''}`, failN ? 'err' : 'ok');
    };
    tree.addEventListener('click', e => {
      const head = e.target.closest('.wf-grp-head');
      if (head) { head.parentElement.classList.toggle('off'); return; }
      const btn = e.target.closest('.wf-act');
      if (btn && !btn.disabled) addOne(btn);
    });
    searchBox.addEventListener('input', paint);
    bakChk.onchange = paint;
    box.querySelector('#wfReload').onclick = async () => {
      const btn = box.querySelector('#wfReload');
      btn.disabled = true;
      btn.textContent = '读取中…';
      try {
        await readComfyList();
        paint();
        paintTop();
        paintAll();
      } catch (err) {
        tree.innerHTML = `<div class="wf-empty err">读取失败：${esc(err.message)}</div>`;
        toast(err.message, 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = '刷新列表';
      }
    };
    painters.push(paint);
    // 打开时直接用上次读到的清单（省一次等），要最新就点「刷新列表」；
    // 但地址改过的缓存不能用——那是另一台 ComfyUI 的文件，拉下来就是错的
    if (comfyWfs.length && (!comfyAt || comfyUrlAt === m.querySelector('#setComfy').value.trim())) {
      paint();
    } else {
      box.querySelector('#wfReload').onclick();
    }
  }
  // 载入为当前：立刻把这份模板写成当前生效的工作流并落盘，不等底部「保存」。
  // 模板自带的模型 / 采样参数一起覆盖，否则占位符还按全局那套填，画风和模板对不上。
  async function loadAsCurrent(name) {
    if (!name || !wfLib[name]) { toast('先选一份模板', 'err'); return false; }
    const ent = wfLib[name];
    const wfText = wfTextOf(ent);
    try {
      JSON.parse(wfText);
    } catch (err) {
      toast(`模板「${name}」不是合法 JSON，没法载入`, 'err');
      return false;
    }
    // 载入会整片换掉参数，先留一份「载入前」的快照：误点能一键撤回
    const before = {
      workflow: s.image.workflow || '',
      active: activeName,
      ckpt: s.image.ckpt,
      steps: s.image.steps, cfg: s.image.cfg,
      sampler: s.image.sampler, scheduler: s.image.scheduler,
    };
    const d = ent.defaults || {};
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
    activeName = name;
    s.image.activeWorkflow = name;
    s.image.workflows = wfLib;
    try {
      await saveSettings();
    } catch (err) {
      toast('载入失败：' + err.message, 'err');
      return false;
    }
    updateComfyWarn();
    paintTop();
    paintAll();
    setWfNote(`已载入「${name}」并立即生效`
      + (applied.length ? `：${applied.join(' · ')}` : '（模板没带模型 / 采样参数，沿用当前设置）'));
    toast(`已载入：${name}`, 'ok', {
      text: '撤销',
      fn: async () => {
        s.image.workflow = before.workflow;
        s.image.activeWorkflow = before.active || '';
        activeName = before.active || '';
        ['ckpt', 'steps', 'cfg', 'sampler', 'scheduler'].forEach(k => { s.image[k] = before[k]; });
        m.querySelector('#setCkpt').value = before.ckpt || '';
        imgParams.steps = before.steps;
        imgParams.cfg = before.cfg;
        imgParams.sampler = before.sampler || '';
        imgParams.scheduler = before.scheduler || '';
        wfArea.value = before.workflow;
        refreshParamSum();
        updateComfyWarn();
        paintTop();
        paintAll();
        try { await saveSettings(); } catch (e) { toast('撤回没写进设置：' + e.message, 'err'); return; }
        toast('已撤回载入', 'ok');
      },
    });
    return true;
  }

  // 查看 / 编辑：把库里这份整份摊在弹窗里，改完直接写回模板库并落盘。
  // onChange 让调用方（模板库弹框）在存完 / 改完名之后重画一遍列表。
  function openTemplateEditor(name, onChange) {
    if (!name || !wfLib[name]) { toast('先选一份模板', 'err'); return; }
    const entry = wfEntry(wfLib[name]);
    const oldText = wfTextOf(wfLib[name]);
    const d = entry.defaults || {};
    const isCur = isActive(name);
    // 节点数只是给个直观量级，解析失败就按 0 显示，真正的校验留给「保存模板」
    let nodes = 0;
    try { nodes = Object.keys(JSON.parse(oldText)).length; } catch (e) { nodes = 0; }
    const box = openModal(`模板 · ${name}`, `
      <div class="note">这是模板库里存的 ComfyUI <b>API 格式</b> JSON，可以直接改。占位符 <code>{{prompt}}</code> <code>{{negative}}</code> <code>{{seed}}</code> <code>{{steps}}</code> <code>{{cfg}}</code> <code>{{width}}</code> <code>{{height}}</code> <code>{{ckpt}}</code> <code>{{prefix}}</code> <code>{{ref_image}}</code> 由出图时按值替换。<br>点「保存模板」只写模板库（<b>立刻落盘</b>），不会动「当前生效的模板」；要让它生效，回「管理模板」里点这份的「载入」。${isCur ? '这份正好是当前生效的：保存会直接同步。' : ''}</div>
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
      <div class="note hidden" id="wfEditNote"></div>
    `, [
      { text: '取消', act: closeModal },
      { text: '保存模板', primary: true, act: async (bx) => {
        const note = bx.querySelector('#wfEditNote');
        const say = (txt, kind) => {
          note.textContent = txt;
          note.className = 'note' + (kind === 'err' ? ' err' : kind === 'warn' ? ' warn' : '') + ' hidden';
          note.classList.remove('hidden');
        };
        const btn = bx.querySelector('.modal-foot .btn.primary');
        btn.disabled = true;
        try {
          let parsed;
          try {
            parsed = JSON.parse(bx.querySelector('#wfEditBody').value);
          } catch (err) {
            say('JSON 不合法，未保存：' + err.message, 'err');
            toast('模板 JSON 不合法，未保存', 'err');
            return;
          }
          // 没有提示词占位符的模板出图能跑通，但写进去的词根本不会进 ComfyUI，
          // 事后只能靠看图猜，所以存之前先把这话说清楚
          const flat = JSON.stringify(parsed);
          if (flat.indexOf('{{prompt}}') < 0 && flat.indexOf('{{positive}}') < 0) {
            const go = await askConfirm('模板里没有提示词占位符',
              '这份模板里没有 {{prompt}} 占位符，出图时写的提示词不会送进 ComfyUI。仍然保存吗？', '仍然保存');
            if (!go) { say('已取消保存（模板没改）'); return; }
          }
          const newName = bx.querySelector('#wfEditName').value.trim();
          if (!newName) { say('模板名不能为空', 'err'); toast('模板名不能为空', 'err'); return; }
          if (newName !== name && wfLib[newName]) {
            const go = await askConfirm('覆盖同名模板',
              `模板库里已经有「${newName}」，用这次的内容整份覆盖它？`, '覆盖');
            if (!go) { say(`模板名「${newName}」已被占用，未保存`, 'warn'); return; }
          }
          // 数字框留空就存空串，出图时那些占位符照旧按全局设置填
          const num = v => (v === '' || isNaN(+v)) ? '' : +v;
          const body = JSON.stringify(parsed, null, 2);
          const nextSource = entry.source
            ? Object.assign({}, entry.source, body !== oldText ? { localEdit: Date.now() } : {})
            : null;
          wfLib[newName] = {
            workflow: body,
            defaults: {
              ckpt: bx.querySelector('#wfEditCkpt').value.trim(),
              steps: num(bx.querySelector('#wfEditSteps').value.trim()),
              cfg: num(bx.querySelector('#wfEditCfg').value.trim()),
              sampler: bx.querySelector('#wfEditSampler').value.trim(),
              scheduler: bx.querySelector('#wfEditScheduler').value.trim(),
            },
            source: nextSource,
          };
          if (newName !== name) delete wfLib[name];
          // 改的正好是当前生效那份：顺手同步到下面的模板框，免得库和生效值是两份不同的内容
          if (isCur) {
            wfArea.value = body;
            s.image.workflow = body;
            activeName = newName;
            s.image.activeWorkflow = newName;
            updateComfyWarn();
          }
          await saveWfLib();
          closeModal(bx);   // 关模板编辑框自己，别把下面开着的模板库顺手收掉
          if (onChange) onChange();
          setWfNote(`模板「${newName}」已更新${isCur ? '，并已同步为当前生效的模板' : ''}；要让它生效，在「管理模板」里点「载入」。`,
            body !== oldText && entry.source ? 'warn' : '');
          toast(`已保存模板：${newName}`, 'ok');
        } finally {
          if (btn) btn.disabled = false;
        }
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
  }

  // 删除模板：走站内确认框（原生 confirm 会被浏览器拦、样式也断档）。
  // 点下去先留一份备份，删完的提示条上给「撤销」，几秒内反悔能原样放回去——连「当前生效」的标记一起。
  function delTemplate(name, onChange) {
    if (!name || !wfLib[name]) { toast('先选一份模板', 'err'); return; }
    const inUse = isActive(name);
    confirmModal('删除模板',
      `从模板库里删掉「${name}」？只删库里的这份。`
      + (inUse ? '它现在正是「当前生效的模板」：出图照旧（内容仍在下面那个框里），只是库里不再有这条记录，「当前生效」会变成「手填」。' : ''),
      '删除', async () => {
        const backup = wfLib[name];
        const wasActive = activeName;
        delete wfLib[name];
        if (inUse) activeName = '';
        await saveWfLib();
        if (onChange) onChange();
        toast(`已删除模板：${name}`, 'ok', {
          text: '撤销',
          fn: async () => {
            if (!backup || wfLib[name]) return;   // 已经又加回来了就别盖掉
            wfLib[name] = backup;
            if (wasActive === name && !activeName) {
              activeName = name;
              s.image.activeWorkflow = name;
            }
            await saveWfLib();
            if (onChange) onChange();
            toast(`已恢复模板：${name}`, 'ok');
          },
        });
      }, true);
  }

  // 模板库弹框：分组列已存的模板，行内直接「载入 / 编辑 / ↻ / −」，
  // 上面一排是「检查更新 / 更新 N 份」，批量失败也不会停，错误留在行上
  function openLibModal() {
    const box = openModal('模板库 · 已存的模板', `
      <div class="note">按名字前缀分组。<b>载入</b> 立刻覆盖当前生效的模板并写盘（不用再点底部「保存」，误点可在提示条上「撤销」）；<b>编辑</b> 改名字 / 模型参数 / JSON；行尾 <b>−</b> 只删库里这条记录，正在生效的内容不受影响，删完能撤销。<br><b>检查更新</b> 读 ComfyUI 的文件清单，按大小 / 修改时间比对：改过的标「可更新」，行尾 <b>↻</b> 拉新版；在设置里手改过的标「本地改过」，批量更新不会盖掉它。</div>
      <div class="wf-tools">
        <input class="wf-search" id="libSearch" placeholder="按名字过滤…">
        <button class="btn sm ghost" id="libCheck" style="white-space:nowrap;">检查更新</button>
        <button class="btn sm ghost" id="libUpdAll" style="white-space:nowrap;">更新</button>
        <span class="wf-tip" id="libCount"></span>
      </div>
      <div class="wf-tree" id="libTree"></div>
      <div class="note hidden" id="libNote"></div>
    `, [{ text: '关闭', act: closeModal }], 'wide');
    const tree = box.querySelector('#libTree');
    const searchBox = box.querySelector('#libSearch');
    const note = box.querySelector('#libNote');
    const updAllBtn = box.querySelector('#libUpdAll');
    const say = (txt, kind) => {
      note.textContent = txt || '';
      note.className = 'note' + (kind === 'err' ? ' err' : kind === 'warn' ? ' warn' : '') + (txt ? '' : ' hidden');
    };
    function paint() {
      if (!box.isConnected) {
        const i = painters.indexOf(paint);
        if (i >= 0) painters.splice(i, 1);
        return;
      }
      const names = Object.keys(wfLib);
      const q = searchBox.value.trim().toLowerCase();
      const list = names.filter(n => wfMatch(q, n));
      const stale = updatable();
      tree.innerHTML = treeHtml(groupByPrefix(list, n => n), n => {
        const on = isActive(n);
        const hasSrc = !!(wfLib[n].source && wfLib[n].source.path);
        const st = rowStat.get(n) || {};
        const canUpd = hasSrc && (stateKey(n) === 'stale' || stateKey(n) === 'oldConv'
          || stateKey(n) === 'missing'
          || stateKey(n) === 'edited' || stateKey(n) === 'adopted' || st.phase === 'err');
        return `<div class="wf-row${on ? ' on' : ''}">
          <i class="wf-ico">▸</i>
          <span class="wf-name" title="${esc(n)}">${esc(n)}</span>
          ${on ? '<span class="wf-tag">当前生效</span>' : ''}
          ${stateTag(n)}
          ${statTag(n)}
          ${canUpd ? `<button class="wf-act" data-upd="${esc(n)}" title="从 ComfyUI 重新拉这份">↻</button>` : ''}
          <button class="mini-btn wf-load" data-name="${esc(n)}" ${st.phase === 'busy' ? 'disabled' : ''}>载入</button>
          <button class="mini-btn" data-edit="${esc(n)}">编辑</button>
          <button class="mini-btn danger" data-del="${esc(n)}" title="从模板库删除">−</button>
        </div>`;
      }, names.length ? '没有匹配的模板' : '模板库还是空的：先点「同步工作流」，在列表里按 + 存进来。');
      box.querySelector('#libCount').textContent = names.length
        ? `${names.length} 份${q ? ` · 命中 ${list.length}` : ''}${stale.length ? ` · ${stale.length} 可更新` : ''}` : '';
      updAllBtn.classList.toggle('hidden', !stale.length);
      updAllBtn.textContent = `更新 ${stale.length} 份`;
    }
    // 单份更新：清单不新鲜就先读一次（拿指纹），本地改过 / 待确认的先问一句再覆盖
    async function updOne(name) {
      const k = stateKey(name);
      if (k === 'edited' || k === 'adopted') {
        const go = await askConfirm(k === 'edited' ? '覆盖本地改动' : '确认这份模板',
          k === 'edited'
            ? `「${name}」在设置里手动改过，从 ComfyUI 重新拉会把这份改动整份覆盖掉。继续？`
            : `「${name}」是按同名文件认回来源的，没比对过内容。拉一次会记下指纹，但会用 ComfyUI 里那份覆盖当前内容。继续？`,
          k === 'edited' ? '覆盖' : '拉取');
        if (!go) return;
      }
      rowStat.set(name, { phase: 'busy', msg: '更新中…' });
      paint();
      if (!listFresh()) {
        try { await readComfyList(); } catch (e) {
          say('文件清单没读到（' + e.message + '），更新照做，这次记不下文件指纹。', 'warn');
        }
      }
      try {
        const r = await updateOne(name);
        rowStat.delete(name);
        await saveWfLib();
        say(`已更新「${name}」· ${pullSummary(r)}`);
        toast(`已更新：${name}`, 'ok');
      } catch (e) {
        rowStat.set(name, { phase: 'err', msg: e.message });
        paint();
        say(`「${name}」更新失败：${e.message}（点行尾 ↻ 重试）`, 'err');
        toast(e.message, 'err');
      }
    }
    async function updAll() {
      const names = updatable();
      if (!names.length) return;
      const alsoEdited = Object.keys(wfLib).filter(n => stateKey(n) === 'edited').length;
      const ok = await askConfirm('批量更新',
        `更新 ${names.length} 份模板（从 ComfyUI 重新拉取并覆盖库里的内容）？\n一份失败不会打断其余，失败的行会标红，点 ↻ 可重试。`
        + (alsoEdited ? `\n本地改过的 ${alsoEdited} 份不在其中，不会被盖掉。` : ''), '更新');
      if (!ok) return;
      updAllBtn.disabled = true;
      const { done, failed } = await updateMany(names);
      updAllBtn.disabled = false;
      paint();
      say(`批量更新完成：成功 ${done.length} 份${failed.length ? `，失败 ${failed.length} 份（行尾标红，点 ↻ 重试）` : ''}。`,
        failed.length ? 'warn' : '');
      toast(`更新 ${done.length} 份${failed.length ? ` · ${failed.length} 份失败` : ''}`, failed.length ? 'err' : 'ok');
    }
    box.querySelector('#libCheck').onclick = (e) => checkUpdates(e.currentTarget).then(() => paint());
    updAllBtn.onclick = updAll;
    tree.addEventListener('click', async e => {
      const head = e.target.closest('.wf-grp-head');
      if (head) { head.parentElement.classList.toggle('off'); return; }
      const updBtn = e.target.closest('[data-upd]');
      if (updBtn) { updBtn.disabled = true; await updOne(updBtn.dataset.upd); paint(); return; }
      const loadBtn = e.target.closest('.wf-load');
      if (loadBtn) {
        loadBtn.disabled = true;
        await loadAsCurrent(loadBtn.dataset.name);
        paint();   // 画完会把「当前生效」的标签挪到新的那份上
        return;
      }
      const editBtn = e.target.closest('[data-edit]');
      if (editBtn) { openTemplateEditor(editBtn.dataset.edit, () => { paint(); paintTop(); }); return; }
      const delBtn = e.target.closest('[data-del]');
      if (delBtn) delTemplate(delBtn.dataset.del, () => { paint(); paintTop(); });
    });
    searchBox.addEventListener('input', paint);
    painters.push(paint);
    paint();
  }

  // 顶栏：状态条上的「检查更新 / 更新 N 份 / 管理模板」，以及选工作流那块（点开就是同步弹框）
  btnCheck.onclick = () => checkUpdates(btnCheck);
  btnUpdAll.onclick = async () => {
    const names = updatable();
    if (!names.length) return;
    const ok = await askConfirm('批量更新模板',
      `更新 ${names.length} 份模板（从 ComfyUI 重新拉取并覆盖库里的内容）？\n一份失败不会打断其余；本地改过的模板不在其中。`, '更新');
    if (!ok) return;
    const { done, failed } = await updateMany(names);
    setWfNote(`批量更新完成：成功 ${done.length} 份${failed.length ? `，失败 ${failed.length} 份（去「管理模板」点 ↻ 重试）` : ''}。`,
      failed.length ? 'warn' : '');
    toast(`更新 ${done.length} 份${failed.length ? ` · ${failed.length} 份失败` : ''}`, failed.length ? 'err' : 'ok');
  };
  m.querySelector('#btnWfSync').onclick = openSyncModal;
  m.querySelector('#btnWfLibOpen').onclick = openLibModal;
  m.querySelector('#wfPickBox').onclick = openSyncModal;
  // 手改当前生效的模板：状态条上的「已手改」跟着变，别等重开弹框
  wfArea.addEventListener('input', () => { paintTop(); paintAll(); });
  m.querySelector('#btnResetWf').onclick = async () => {
    try {
      const d = await API.defaultWorkflow();
      wfArea.value = d.workflow;
      paintTop();
      paintAll();
    } catch (e) { toast(e.message, 'err'); }
  };
  paintTop();
}
