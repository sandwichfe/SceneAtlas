/* 出图台（studio.html）：独立页面，不挂作品、不挂原文，写提示词直接出图。
   通用件（toast / 弹窗 / 大图预览 / 调用日志 / 尺寸换算 / 全局设置）在 core.js；
   这里只管出图台自己：提示词、参数、任务轮询、历史列表。 */
const SaStudio = (() => {
const CUSTOM_PAGE = 20;   // 出图历史一页多少条：后端分页给，滚到底再要下一页

/* 只建一次：mount() 之后靠显示 / 隐藏切换，重复调用直接返回。
   历史与任务都是全局的（/api/custom/*），不跟作品走。 */
let ready = false;
let resumeFn = null;   // 进入页面：刷新历史 + 接回进行中任务
let pauseFn = null;    // 离开页面：停掉轮询
let syncWfFn = null;   // 设置改过：让工作流下拉跟上

function mount(root) {
  if (ready) return;
  const m = el('div', 'pl-shell');
  m.innerHTML = `
    <div class="set-tabs" id="plTabs">
      <button data-tab="make" class="on">出图</button>
      <button data-tab="hist">出图历史</button>
    </div>

    <div class="set-pane on" data-pane="make">
    <div id="plQueue" class="pl-queue hidden"></div>
    <div id="plSkel" class="pl-skel-wrap hidden"></div>
    <div id="plLast" class="pl-last hidden"></div>
    <div class="pl-direct">
      <textarea id="plPrompt" rows="7" spellcheck="false" placeholder="例：cinematic still, a lone woman on a rainy rooftop at night, neon reflections, 35mm"></textarea>
      <div class="pl-prompt-foot">
        <!-- 参数条：左边比例胶囊，中间一行摘要（宽高 / 张数，纯展示），右边模板胶囊 + 参数胶囊。
             三颗胶囊各开一层往上弹的浮层，就地改、不改页面布局。
             原来这块是「Ctrl / ⌘ + Enter」的提示，用不上，正好把参数条挪上来 -->
        <div class="pl-bar">
          <!-- 画面比例：原来占一整排八个方块，现在收成一颗胶囊，点开是 4×2 的比例格子 -->
          <button id="plRatioBtn" class="pl-bar-btn pl-ratio-btn" aria-haspopup="dialog" aria-expanded="false" aria-controls="plRatioMenu" title="画面比例">
            <i id="plRatioIco" class="pl-ratio-ico" aria-hidden="true"></i>
            <span id="plRatioName">16:9</span>
            <span class="pl-bar-caret" aria-hidden="true">▾</span>
          </button>
          <span id="plSummaryText" class="pl-bar-sum"></span>
          <button id="plWfBtn" class="pl-bar-btn pl-wf-btn" aria-haspopup="listbox" aria-expanded="false" title="切换工作流模板">
            <span id="plWfName" class="pl-wf-name">跟随设置</span>
            <span class="pl-bar-caret" aria-hidden="true">▾</span>
          </button>
          <button id="plTune" class="pl-bar-btn pl-tune-btn" aria-expanded="false" aria-controls="plMore" title="调整分辨率 / 数量 / 宽高">
            <span class="pl-tune-ico" aria-hidden="true">⚙</span><span>参数</span>
          </button>
        </div>
        <button id="plGen" class="btn primary pl-gen">出图</button>
      </div>

      <!-- 画面比例格子：点一格就地换尺寸，选完自己收 -->
      <div id="plRatioMenu" class="pl-pop pl-ratio-pop hidden" data-align="start" role="dialog" aria-label="画面比例">
        <div class="pl-pop-head"><b>画面比例</b>
          <button class="pl-pop-x" data-pop-close aria-label="关闭">×</button></div>
        <div class="chip-picker pl-ratio-grid" id="plRatio">${SIZE_RATIOS.map(k => {
          const [a, b] = k.split(':').map(Number);
          const r = a / b;
          const iw = r >= 1 ? 20 : 20 * r;
          const ih = r >= 1 ? 20 / r : 20;
          return `<button class="chip ratio-chip" data-ratio="${k}" title="${k} 构图">
            <i style="width:${iw.toFixed(1)}px;height:${ih.toFixed(1)}px"></i><span>${k}</span></button>`;
        }).join('')}</div>
      </div>

      <!-- 模板菜单：锚在按钮上方弹出，宽度跟着参数条走（data-fit），点哪项就地换哪套 -->
      <div id="plWfMenu" class="pl-pop pl-wf-pop hidden" data-fit="bar" role="listbox" aria-label="工作流模板"></div>

      <!-- 参数浮层：往上弹，不进文档流，改完点外面 / 完成就收 -->
      <div id="plMore" class="pl-pop pl-tune-pop hidden" role="dialog" aria-label="出图参数">
        <div class="pl-pop-head"><b>出图参数</b>
          <button class="pl-pop-x" data-pop-close aria-label="关闭">×</button></div>
        <div class="pl-pop-row">
          <div class="mfield"><label>分辨率 · 按总像素算</label>
            <div class="chip-picker" id="plTier"><button class="chip" data-edge="1024">1K</button><button class="chip" data-edge="2048">2K</button><button class="chip" data-edge="4096">4K</button></div>
          </div>
          <div class="mfield"><label>一次出几张</label>
            <div class="chip-picker" id="plCount"><button class="chip" data-count="1">1</button><button class="chip" data-count="2">2</button><button class="chip" data-count="4">4</button></div>
          </div>
        </div>
        <div class="pl-pop-row">
          <div class="mfield"><label>宽</label><input id="plW" type="number" step="8"></div>
          <div class="mfield"><label>高</label><input id="plH" type="number" step="8"></div>
        </div>
        <div class="pl-pop-row">
          <div class="mfield"><label>种子 · 多段工作流</label>
            <div class="chip-picker" id="plSeedMode"><button class="chip" data-seed="first">只换主段</button><button class="chip" data-seed="same">全段同种子</button></div>
          </div>
        </div>
        <p class="pl-size-note">宽高按 8 对齐，范围 256–2048；改完自动重算档位。种子「只换主段」= 后面细化 / 放大段沿用模板里的种子，和 ComfyUI 里一致。</p>
      </div>
    </div>
    </div>

    <div class="set-pane" data-pane="hist">
      <div id="plStageSlot" class="pl-stage-slot"></div>
      <div id="plPending" class="pl-pending hidden"></div>
      <div class="pl-hist-head">
        <span id="plHistCount" class="pl-hist-count"></span>
        <button id="plHistView" class="mini-btn" title="在列表和网格之间切换">网格</button>
        <button id="plHistMore" class="mini-btn hidden">加载更多</button>
      </div>
      <div id="plHistory" class="pl-hist"><div class="note">读取中…</div></div>
      <button id="plHistTop" class="pl-hist-top hidden" title="回到顶部" aria-label="回到顶部">↑ 顶部</button>
    </div>
  `;
  root.appendChild(m);
  ready = true;   // 建完才算建好：中途出错下次进来还能重建

  const promptBox = m.querySelector('#plPrompt');
  const genBtn = m.querySelector('#plGen');
  const hist = m.querySelector('#plHistory');
  const histMore = m.querySelector('#plHistMore');
  const histCount = m.querySelector('#plHistCount');
  const histPane = m.querySelector('.set-pane[data-pane="hist"]');
  const makePane = m.querySelector('.set-pane[data-pane="make"]');
  const lastBox = m.querySelector('#plLast');
  const skelBox = m.querySelector('#plSkel');          // 结果位：出图中放骨架，失败放重试卡
  const stageSlot = m.querySelector('#plStageSlot');   // 宽屏时结果位的落点（右栏顶部）
  const pendBox = m.querySelector('#plPending');       // 历史页顶部：进行中 / 失败的任务行
  const queueBar = m.querySelector('#plQueue');        // 出图页顶部：出图中 / 排队中的一条提示
  const histViewBtn = m.querySelector('#plHistView');  // 历史：列表 / 网格切换
  const histTop = m.querySelector('#plHistTop');      // 历史：滚下去以后回到顶部
  const ratioBtn = m.querySelector('#plRatioBtn');     // 参数条左头：画面比例胶囊
  const ratioNameEl = m.querySelector('#plRatioName');
  const ratioIcoEl = m.querySelector('#plRatioIco');
  const ratioMenu = m.querySelector('#plRatioMenu');   // 比例格子（浮层）
  const sumText = m.querySelector('#plSummaryText');   // 参数条中间：宽高 / 张数，纯展示
  const wfBtn = m.querySelector('#plWfBtn');           // 参数条右侧：就地切模板
  const wfNameEl = m.querySelector('#plWfName');
  const wfMenu = m.querySelector('#plWfMenu');         // 模板菜单（浮层）
  const tuneBtn = m.querySelector('#plTune');          // 「参数」按钮：开参数浮层
  const moreBox = m.querySelector('#plMore');          // 参数浮层：分辨率 / 数量 / 宽高
  const paramBar = m.querySelector('.pl-bar');         // 参数条：浮层右边齐着它收边
  let histImgs = [];        // 已取到的出图历史：最新出的在前
  let histTotal = 0;        // 后端报的总数，用来判断还有没有下一页
  let histLoading = false;  // 正在取页，挡住滚动 / 按钮的重复请求

  // 尺寸 / 工作流只在这里生效：存在浏览器里，下次打开还是上次那套，不动 settings.json
  const PL_KEY = 'sa.customImgOpts';
  let plOpts;
  try { plOpts = JSON.parse(localStorage.getItem(PL_KEY) || '{}') || {}; } catch (e) { plOpts = {}; }
  const wIn = m.querySelector('#plW');
  const hIn = m.querySelector('#plH');
  let plWf = typeof plOpts.wf === 'string' ? plOpts.wf : '';   // '' = 跟随设置里的模板
  // 模板库现取：设置里存 / 删模板时会把 image.workflows 整份换掉，
  // 抱住旧引用就永远是打开出图台那一刻的快照（新模板不出现、删掉的还留着）
  const wfLibNow = () => (APP.settings.image && APP.settings.image.workflows) || {};
  // 模板库条目：新格式 {workflow, defaults}，早期只存了一段 JSON 字符串
  const wfEntry = name => {
    const e = wfLibNow()[name];
    return typeof e === 'string' ? { workflow: e, defaults: {} } : (e || {});
  };
  // 参数条上的模板胶囊：只显示名字，点了才弹菜单，别把切换藏进设置页
  function paintWf() {
    wfNameEl.textContent = plWf || '跟随设置';
    wfBtn.classList.toggle('is-set', !plWf);   // 跟随设置不是具名模板，样式弱一档
    wfBtn.title = plWf ? `工作流模板：${plWf} · 点击切换` : '跟随设置里的模板 · 点击切换';
    paintWfMenu();
  }
  // 菜单：一项一行，勾在左边。第一项恒为「跟随设置」，所以永远至少有一个可选项
  function paintWfMenu() {
    const names = Object.keys(wfLibNow());
    const item = (val, label, note, on) =>
      `<button class="pl-wf-item${on ? ' on' : ''}" data-wf="${esc(val)}" role="option"
               aria-selected="${on ? 'true' : 'false'}" title="${esc(label)}">
         <span class="pl-wf-check" aria-hidden="true">✓</span>
         <span class="pl-wf-txt">${esc(label)}</span>
         ${note ? `<span class="pl-wf-note">${esc(note)}</span>` : ''}
       </button>`;
    wfMenu.innerHTML =
      item('', '跟随设置', '用设置里的模板', !plWf) +
      names.map(n => item(n, n, '', n === plWf)).join('');
    wfMenu.querySelectorAll('[data-wf]').forEach(b => {
      b.onclick = () => {
        const next = b.dataset.wf || '';
        closePop();   // 先收：焦点还给按钮（下面重画菜单会把这一项销毁）
        if (next === plWf) return;
        plWf = next;
        rememberOpts();
        paintWf();
        paintSummary();
        toast(plWf ? `已切到「${plWf}」` : '已切回「设置」里的模板', 'ok');
      };
    });
  }
  // 模板库变了（设置里增删模板）：名称表比对一次，变了才重画菜单
  let wfSig = null;
  function syncWf() {
    const names = Object.keys(wfLibNow());
    const sig = names.join('\u0001');
    const dropped = !!plWf && names.indexOf(plWf) < 0;
    if (dropped) plWf = '';   // 选中的那份被删了：退回「跟随设置」，别停在一个不存在的项上
    if (sig === wfSig && !dropped) return false;
    wfSig = sig;
    paintWf();
    return true;
  }
  syncWf();
  wIn.value = clampSize(plOpts.width, APP.settings.image.width || 1024);
  hIn.value = clampSize(plOpts.height, APP.settings.image.height || 576);
  const sizePicker = bindSizePicker({
    tierBox: m.querySelector('#plTier'), ratioBox: m.querySelector('#plRatio'), wIn, hIn,
  });
  // 当前点亮的比例：手填宽高时可能一个都不亮，那就记空，历史里显示「自定义」
  const litRatio = () => {
    const on = m.querySelector('#plRatio .chip.on');
    return on ? on.dataset.ratio : '';
  };
  // 从图片 meta 里的参数快照还原一份出图 opts：模板内容按名字回查模板库，
  // 模板已经被删了就退回「跟随设置」，不至于把旧参数带错
  function optsFromImage(im) {
    const p = (im && im.meta && im.meta.params) || {};
    const ent = p.workflowName ? wfEntry(p.workflowName) : { workflow: '', defaults: {} };
    const d = ent.defaults || {};
    return {
      width: +p.width || undefined,
      height: +p.height || undefined,
      count: 1,
      workflow: ent.workflow || '',
      ckpt: d.ckpt || p.ckpt || '',
      steps: d.steps || p.steps,
      cfg: d.cfg || p.cfg,
      sampler: d.sampler || p.sampler || '',
      scheduler: d.scheduler || p.scheduler || '',
      ratio: p.ratio || '',
      wfName: wfLibNow()[p.workflowName] ? p.workflowName : '',
      // 重跑同一张时种子模式也跟着原样还原，不然「全段同种子」出的图再跑就变了一张
      seedMode: p.seedMode === 'same' ? 'same' : 'first',
    };
  }
  // 出图数量：一次提交连着出几张，同一份提示词、逐张换种子；和尺寸一样记在浏览器里
  const countBox = m.querySelector('#plCount');
  const COUNT_CHOICES = [1, 2, 4];
  let plCount = COUNT_CHOICES.includes(+plOpts.count) ? +plOpts.count : 1;
  function markCount() {
    countBox.querySelectorAll('[data-count]').forEach(b => b.classList.toggle('on', +b.dataset.count === plCount));
  }
  countBox.querySelectorAll('[data-count]').forEach(b => {
    b.onclick = () => { plCount = +b.dataset.count; markCount(); rememberOpts(); };
  });
  // 种子模式：多段工作流只换主段（默认，和 ComfyUI 里各段独立种子一致）还是全段同种子。
  // 从前端一路带到 opts.seedMode，worker 组装完图再按它落种子
  const seedModeBox = m.querySelector('#plSeedMode');
  let plSeedMode = (plOpts.seedMode || (APP.settings.image || {}).seedMode) === 'same' ? 'same' : 'first';
  function markSeedMode() {
    seedModeBox.querySelectorAll('[data-seed]').forEach(b => b.classList.toggle('on', b.dataset.seed === plSeedMode));
  }
  seedModeBox.querySelectorAll('[data-seed]').forEach(b => {
    b.onclick = () => {
      if (plSeedMode === b.dataset.seed) return;
      plSeedMode = b.dataset.seed;
      markSeedMode();
      rememberOpts();
      toast(plSeedMode === 'same' ? '种子：全段同种子（换种子整张重来）' : '种子：只换主段（后续段用模板原值）', 'ok');
    };
  });
  function rememberOpts() {
    plOpts.width = +wIn.value || 0;
    plOpts.height = +hIn.value || 0;
    plOpts.wf = plWf;
    plOpts.count = plCount;
    plOpts.seedMode = plSeedMode;
    try {
      localStorage.setItem(PL_KEY, JSON.stringify({
        width: plOpts.width, height: plOpts.height, wf: plOpts.wf, count: plOpts.count,
        seedMode: plOpts.seedMode,
      }));
    } catch (e) { /* 隐私模式下写不进去，忽略 */ }
  }
  markCount();
  markSeedMode();
  [wIn, hIn].forEach(el => el.addEventListener('change', rememberOpts));

  /* ---------- 参数条 / 浮层 / 宽高对齐 / 提示词历史 ---------- */

  // 摘要只做展示：多少像素、几张。比例在自己的胶囊上，模板名在模板胶囊上，同一条里不说两遍
  function paintSummary() {
    const w = +wIn.value || 0;
    const h = +hIn.value || 0;
    const bits = [];
    if (w > 0 && h > 0) bits.push(`${w} × ${h}`);
    bits.push(`${plCount} 张`);
    sumText.textContent = bits.join(' · ');
    sumText.title = `当前参数：${bits.join(' · ')}`;
    paintRatioBtn();
  }
  // 比例胶囊：图标按当前比例画（宽高比映射成 13px 内的小方框），文字写比例本身；
  // 手填宽高填出了非预设比例时，chip 一个都不亮，这里就写「自定义」
  function paintRatioBtn() {
    const key = litRatio();
    ratioNameEl.textContent = key || '自定义';
    const [a, b] = (key || '1:1').split(':').map(Number);
    const r = (a || 1) / (b || 1);
    ratioIcoEl.style.width = `${(r >= 1 ? 14 : 14 * r).toFixed(1)}px`;
    ratioIcoEl.style.height = `${(r >= 1 ? 14 / r : 14).toFixed(1)}px`;
    ratioIcoEl.classList.toggle('dashed', !key);
    ratioBtn.title = key ? `画面比例：${key} · 点击换一个` : '自定义尺寸 · 点击换个比例';
  }

  /* 浮层（模板菜单 / 参数）都贴着自己的按钮：默认往上弹——下面就是「出图」和结果，
     往上才不挡正在写的提示词；上方空间不够就自动翻到按钮下方，左右夹进视口。
     浮层本身 position:fixed，不进文档流，开合不会把下面的东西顶来顶去。 */
  let pop = null;   // 当前开着的浮层 { node, anchor, ref }
  let popRaf = 0;   // 跟随按钮的帧循环句柄
  let popKey = '';  // 上次摆放时锚点 / 高度：只有变了才重摆，别每帧都碰 DOM
  // 锚点（按钮，定上下的位置）+ 参照（参数条，定右边对齐）+ 自身高度
  function popSig(node, anchor, ref) {
    const r = anchor.getBoundingClientRect();
    const f = ref ? ref.getBoundingClientRect() : r;
    return [Math.round(r.left), Math.round(r.top), Math.round(r.width),
      Math.round(f.left), Math.round(f.right), Math.round(node.getBoundingClientRect().height)].join(',');
  }
  function placePop(node, anchor, ref) {
    // 显示 → 立刻量 → 立刻摆：同一轮任务里做完，浏览器还没机会画，不会闪
    node.classList.remove('hidden');
    const r = anchor.getBoundingClientRect();
    const f = ref ? ref.getBoundingClientRect() : r;
    // 菜单这类「能多宽就多宽」的浮层：跟参数条一样宽，上限 520（再长就看不清了）
    if (node.dataset.fit === 'bar') {
      node.style.width = `${Math.round(Math.max(240, Math.min(520, f.width)))}px`;
    }
    const box = node.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const gap = 10;
    let down = false;
    let top = r.top - box.height - gap;
    if (top < 8) {
      if (r.bottom + gap + box.height <= vh - 8) { top = r.bottom + gap; down = true; }
      else top = 8;                                  // 两头都放不下：贴顶，先保住内容
    }
    top = Math.max(8, Math.min(top, vh - box.height - 8));
    // 默认右边齐着参数条的右缘（不是按钮）：胶囊不在条尾也能和整条对齐；
    // 靠条头的浮层（比例）反过来齐左缘，否则离自己的按钮隔了整条
    let left = node.dataset.align === 'start' ? f.left : f.right - box.width;
    left = Math.max(10, Math.min(left, vw - box.width - 10));
    node.style.top = `${Math.round(top)}px`;
    node.style.left = `${Math.round(left)}px`;
    node.classList.toggle('down', down);
    // 小箭头跟着指回按钮中心：左右被夹过也不会指歪
    const ax = Math.max(20, Math.min(box.width - 20, r.left + r.width / 2 - left));
    node.style.setProperty('--arrow-x', `${Math.round(ax)}px`);
    popKey = popSig(node, anchor, ref);
  }
  // 按钮可能被别的东西挤动（队列条出现、窗口缩放、容器滚动）：
  // 开着的时候每帧比一次位置，变了就重摆，浮层不会和按钮脱开
  function followPop() {
    if (!pop) { popRaf = 0; return; }
    if (popSig(pop.node, pop.anchor, pop.ref) !== popKey) placePop(pop.node, pop.anchor, pop.ref);
    popRaf = requestAnimationFrame(followPop);
  }
  function closePop() {
    if (!pop) return;
    const p = pop;
    pop = null;
    if (popRaf) { cancelAnimationFrame(popRaf); popRaf = 0; }
    // 焦点还在浮层里就先还给按钮：别让 Tab 从一个已经被藏起来的元素继续往下走
    if (p.node.contains(document.activeElement)) p.anchor.focus();
    p.node.classList.add('hidden');
    p.anchor.setAttribute('aria-expanded', 'false');
    p.anchor.classList.remove('open');
  }
  function openPop(node, anchor, ref) {
    if (pop && pop.node === node) { closePop(); return; }   // 同一个按钮再点 = 收起
    closePop();
    pop = { node, anchor, ref };
    anchor.setAttribute('aria-expanded', 'true');
    anchor.classList.add('open');
    placePop(node, anchor, ref);
    if (!popRaf) popRaf = requestAnimationFrame(followPop);
    // 模板 / 比例这两份清单：焦点落到当前那项，键盘用户 Tab 进来就在正确的位置
    if (node === wfMenu || node === ratioMenu) {
      const cur = node.querySelector('.on') || node.querySelector('.pl-wf-item, .ratio-chip');
      if (cur) cur.focus({ preventScroll: true });
    }
  }
  // 点外面 / Esc 就收
  document.addEventListener('pointerdown', e => {
    if (!pop) return;
    if (pop.node.contains(e.target) || pop.anchor.contains(e.target)) return;
    const p = pop;
    // 晚一拍再收：先让浮层里的输入框走完 blur / change（宽高对齐、写回本地都在那一步），
    // 但期间如果又开了别的浮层（两颗按钮互切），这条就作废，别把它顺手关掉
    setTimeout(() => { if (pop === p) closePop(); }, 0);
  }, true);
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && pop) closePop(); });

  m.querySelectorAll('[data-pop-close]').forEach(b => { b.onclick = closePop; });
  ratioBtn.onclick = () => openPop(ratioMenu, ratioBtn, paramBar);
  // 点一格就换尺寸（chip 自己的 onclick 由 bindSizePicker 挂），换完把格子收掉
  ratioMenu.addEventListener('click', e => {
    if (e.target.closest('.ratio-chip')) closePop();
  });
  tuneBtn.onclick = () => {
    // 打开前按当前宽高重算档位 / 比例 chip：手填过 5000 之类的值也要亮对
    if (!pop || pop.node !== moreBox) sizePicker.mark();
    openPop(moreBox, tuneBtn, paramBar);
  };
  wfBtn.onclick = () => {
    if (pop && pop.node === wfMenu) { closePop(); return; }
    syncWf();   // 设置里可能刚增删过模板，开菜单前对齐一次
    openPop(wfMenu, wfBtn, paramBar);
  };

  // 宽高失焦就对齐到 8 并钳进范围：别等点「出图」才悄悄把 5000 改成 2048
  [wIn, hIn].forEach(el => el.addEventListener('blur', () => {
    const v = clampSize(el.value, el === wIn ? 1024 : 576);
    if (String(v) !== el.value) el.value = v;
    sizePicker.mark();
    rememberOpts();
    paintSummary();
  }));
  [wIn, hIn].forEach(el => el.addEventListener('input', paintSummary));
  // chip 的 onclick 挂在按钮上，冒泡到容器时值已经改好了
  ['#plTier', '#plRatio', '#plCount'].forEach(sel =>
    m.querySelector(sel).addEventListener('click', paintSummary));
  paintSummary();

  // 设置里刚增删的模板：开菜单前刷一次；独立页切回来时由 SaStudio.refreshSettings() 再刷，
  // 改完模板回到这里，胶囊上的名字立刻跟着对
  const refreshWf = () => { if (syncWf()) paintSummary(); };
  syncWfFn = refreshWf;

  // 提示词历史：↑ 调出上一条，再按继续往前翻，↓ 往回收；只存最近 20 条
  const PH_KEY = 'sa.promptHist';
  let promptHist = [];
  try {
    promptHist = (JSON.parse(localStorage.getItem(PH_KEY) || '[]') || []).filter(x => typeof x === 'string');
  } catch (e) { promptHist = []; }
  let phIdx = -1;
  function rememberPrompt(p) {
    const t = String(p || '').trim();
    if (!t) return;
    promptHist = [t].concat(promptHist.filter(x => x !== t)).slice(0, 20);
    phIdx = -1;
    try { localStorage.setItem(PH_KEY, JSON.stringify(promptHist)); } catch (e) { /* 隐私模式 */ }
  }
  // 用户自己动手改了框里的字，就把「翻历史」的游标收掉
  promptBox.addEventListener('input', () => { phIdx = -1; });

  // 历史列表 / 网格：只切 class，行还是同一份 DOM，绑定不用重写
  let histView = 'list';
  try { histView = localStorage.getItem('sa.histView') === 'grid' ? 'grid' : 'list'; } catch (e) { /* 忽略 */ }
  function applyHistView() {
    hist.classList.toggle('grid', histView === 'grid');
    histViewBtn.textContent = histView === 'grid' ? '列表' : '网格';
    histViewBtn.title = histView === 'grid' ? '切回列表' : '切成网格看图';
  }
  histViewBtn.onclick = () => {
    histView = histView === 'grid' ? 'list' : 'grid';
    try { localStorage.setItem('sa.histView', histView); } catch (e) { /* 忽略 */ }
    applyHistView();
    if (histImgs.length) paintHistory(histImgs, false);
  };
  applyHistView();

  // 分页切换：只切显示，两页的元素一直都在
  const plTabs = m.querySelector('#plTabs');
  function switchTab(name) {
    closePop();   // 换页了，浮层还悬在那儿只会挡住新内容
    plTabs.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.tab === name));
    m.querySelectorAll('.set-pane').forEach(p => p.classList.toggle('on', p.dataset.pane === name));
    // 历史页藏起来时量不到行高，切回来再补一次「展开」按钮；顺带把首屏铺满
    if (name === 'hist') {
      markPromptOverflow(hist);
      markPromptOverflow(pendBox);
      fillHistPane();
      syncHistTop();   // 从别的 tab 切回来时按当前滚动位置补一次显隐
    }
  }
  plTabs.querySelectorAll('button').forEach(b => {
    b.onclick = () => switchTab(b.dataset.tab);
  });

  /* 宽屏改成「左控制 / 右结果 + 历史」双栏，窄屏仍用两个 tab 切。
     「最近出图」和骨架卡在两种布局里是同一份 DOM：断点变化时整体搬位置，
     图片、展开态、按钮绑定都不会丢，不用维护两套。 */
  const wideMQ = window.matchMedia('(min-width: 1024px)');
  const studioBody = m.closest('.studio-body');
  const studioView = m.closest('.studio');
  const studioHead = studioView ? studioView.querySelector('.studio-head') : null;
  function applyWide() {
    const wide = wideMQ.matches;
    m.classList.toggle('wide', wide);
    if (studioBody) studioBody.classList.toggle('wide', wide);
    if (studioHead) studioHead.style.maxWidth = wide ? '1160px' : '';   // 标题行跟着画布一起变宽
    if (wide) {
      stageSlot.append(skelBox, lastBox);
    } else {
      const direct = m.querySelector('.pl-direct');
      makePane.insertBefore(skelBox, direct);
      makePane.insertBefore(lastBox, direct);
      stageSlot.replaceChildren();
    }
  }
  applyWide();
  if (wideMQ.addEventListener) wideMQ.addEventListener('change', applyWide);

  /* 下载原图：文件名 = 工作流名_年-月-日_时-分-秒[_序号].png
     例：SDXL写实_2026-12-08_14-30-25_2.png
     落到同一个文件夹里不会互相覆盖，一眼看出哪套模板、哪天哪时出的。
     时间取「下载这一刻」而不是出图时刻：连着下好几批时，文件名不会撞在一起。 */
  const pad2 = n => String(n).padStart(2, '0');
  function fileStamp() {
    const d = new Date();
    // 年在前 → 按名字排序就是时间顺序；年月日连字符、日与时间之间下划线，
    // 读起来就是「2026-12-08 14:30:25」（冒号不许进文件名）
    const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const time = `${pad2(d.getHours())}-${pad2(d.getMinutes())}-${pad2(d.getSeconds())}`;
    return `${date}_${time}`;
  }
  // 模板名可能是「SDXL / 写实」这种带斜杠、空格的名字：Windows 不许出现 \ / : * ? " < > |，
  // 一律换成下划线，顺手截断，免得个别浏览器把超长文件名截掉后缀
  function safeFilePart(s) {
    return String(s || '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60);
  }
  // 有模板名就用模板名；没选模板 = 跟随设置，而设置里的那份模板没有名字，叫「默认模板」
  function wfNameOf(im) {
    const p = (im && im.meta && im.meta.params) || {};
    return safeFilePart(p.workflowName) || '默认模板';
  }
  // no 从 1 起：只有一批多张时才传，单张保持「模板_年月日_时分秒.png」。
  // 扩展名按图片真实格式来（模板末端存图节点可能是 JPG），别一律 .png
  function downloadImg(im, no, stamp) {
    const a = document.createElement('a');
    a.href = im.url;
    a.download = `${wfNameOf(im)}_${stamp || fileStamp()}${no ? '_' + no : ''}.${(im.ext || 'png')}`;
    a.click();
  }

  /* ---------- 任务式出图 ----------
     点「出图」只做提交：任务立刻出现在「出图历史」顶部（排队中 / 出图中），
     输入框清空后可以接着写下一条；结果由 1 秒一次的轮询收尾。
     后端 worker 是串行的，所以这里能看到「1 个出图中 · N 个排队中」。 */
  let lastIds = new Set();      // 「最近出图」卡上的图片 id（一批多张时不止一个）
  let pendings = [];            // 后端还没跑完的任务，最新在前
  let pendFails = [];           // 失败留痕：等用户重试或收起，别只弹一个会自己消失的 toast
  let pendTimer = null;         // 下一次轮询的句柄（前台 2s / 后台 10s）
  let pollBusy = false;         // 上一轮还没回来就别叠着发（后端慢的时候）
  let studioActive = false;     // 页面是否在前台：轮询只认它
  let logWatch = null;          // 日志面板只有一个，同一时刻只挂一个任务
  let logWatchJob = '';         // 当前日志面板在看哪个任务
  const optsOf = new Map();     // job id / image id -> 本次的尺寸与工作流参数（「再来一张」原样重发）
  const pendOpen = new Set();   // 用户展开过的提示词，重画时接回去
  const serverSeen = new Set(); // 后端确认过的任务 id：只有它们「消失」才算结束

  /* 耗时只算「正在生成」的那段：排队中还没轮到它，显示「已等 3 分钟」只会让人以为卡住了。
     起点取第一次看见它变成 running 的那一刻，而不是提交时间——排队等的那几分钟不算出图耗时。
     刚打开页面时就已在跑的任务没有这个起点，从「看到它」开始算，宁可少算也不虚报。 */
  const runSince = new Map();   // job id -> 第一次看到它出图的时刻（毫秒）
  const elapsedText = it => {
    if (!it || it.status === 'queued') return '';
    const since = runSince.get(it.id);
    if (!since) return '';
    const s = Math.max(0, Math.round((Date.now() - since) / 1000));
    return s < 60 ? `已 ${s}s` : `已 ${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  };
  const pendStageText = it => it.status === 'queued'
    ? ('排队中' + (it.waiting > 0 ? ` · 前面还有 ${it.waiting} 个` : ''))
    : (it.stage || '出图中');

  /* ---------- 结果位：出图中放骨架，失败放重试卡 ----------
     CSS 里的 .pl-skel 本来就是干这个的（按 --pl-ratio 占位 + 扫光 + 转圈），之前一直没接线。
     提交后立刻按本次宽高比占住位置，出完由 paintLast 在原位换成真图，列表不会跳。
     这个位置一次只放一张卡：出图中 / 失败卡在场时，「最近出图」先让开，
     出完（或把失败卡收起来）再回来——两块都是整块大卡片，摞在一起纯占地方。 */
  let skelRatio = '';   // 当前骨架对应的比例：只有比例变了才重建 DOM，扫光动画不会每秒从头来
  let lastReady = false;   // 「最近出图」里有没有内容（还没出过图、或图被删光了就是空）

  function hideBox(node, hide) {
    if (node.classList.contains('hidden') !== hide) node.classList.toggle('hidden', hide);
  }
  /* 结果位归谁：有任务在跑 / 有失败卡 → 骨架 / 重试卡；都没有 → 「最近出图」。
     轮询每秒都会调到，值没变就一个 DOM 属性都不碰。 */
  function syncResultSlot() {
    const busy = pendings.length > 0 || pendFails.length > 0;
    hideBox(skelBox, !busy);
    hideBox(lastBox, busy || !lastReady);
  }

  function paintStage() {
    if (!pendings.length && !pendFails.length) {
      // 收尾：清掉骨架 / 重试卡留下的内容，位置还给「最近出图」
      if (skelBox.innerHTML) {
        skelBox.innerHTML = '';
        skelRatio = '';
        skelBox.dataset.fid = '';
      }
      syncResultSlot();
      return;
    }
    if (!pendings.length) { paintStageFail(pendFails[0]); syncResultSlot(); return; }
    const it = pendings.find(x => x.status === 'running') || pendings[0];
    const w = +it.width > 0 ? +it.width : 1024;
    const h = +it.height > 0 ? +it.height : 576;
    const ratio = (w / h).toFixed(4);
    skelBox.classList.remove('hidden');
    if (skelRatio !== ratio) {
      skelRatio = ratio;
      skelBox.dataset.fid = '';
      skelBox.innerHTML = `
        <div class="pl-skel" style="--pl-ratio:${ratio}">
          <div class="pl-skel-sweep"></div>
          <div class="pl-skel-core">
            <span class="pl-ring"></span>
            <div class="pl-skel-stage"></div>
            <div class="pl-skel-hint"></div>
            <div class="pl-skel-time"></div>
          </div>
        </div>`;
    }
    skelBox.querySelector('.pl-skel-stage').textContent = pendStageText(it);
    const skelTime = skelBox.querySelector('.pl-skel-time');
    skelTime.textContent = elapsedText(it);
    skelTime.hidden = !skelTime.textContent;   // 排队中不算耗时，空着也别占一行
    // 一次出多张时把「已出几张」写在这一行：图会一张张落到历史里，这里给个进度
    const hint = skelBox.querySelector('.pl-skel-hint');
    if (hint) {
      const n = +it.count || 1;
      const done = Math.min(n, (it.imageIds || []).length);
      hint.textContent = `${w} × ${h}` + (n > 1 ? ` · ${done}/${n} 张` : '');
    }
    syncResultSlot();   // 骨架已经就位，把「最近出图」收起来
  }

  // 失败不只在历史里留一行：结果位放一张能直接重试的卡，用户不用翻列表
  function paintStageFail(f) {
    if (skelRatio === 'fail' && skelBox.dataset.fid === f.id) return;   // 同一条失败别每秒重画
    skelBox.classList.remove('hidden');
    skelRatio = 'fail';
    skelBox.dataset.fid = f.id;
    skelBox.innerHTML = `
      <div class="pl-fail">
        <b>这次没出成</b>
        <span>${esc(f.error || '出图失败')}</span>
        <span class="pl-fail-acts">
          <button class="mini-btn" data-retry>重试</button>
          <button class="mini-btn" data-drop>收起</button>
        </span>
      </div>`;
    const retry = skelBox.querySelector('[data-retry]');
    if (retry) retry.onclick = () => retryJob(f.id);
    const drop = skelBox.querySelector('[data-drop]');
    if (drop) drop.onclick = () => {
      pendFails = pendFails.filter(x => x.id !== f.id);   // 收起后回到「最近出图」或空位
      paintPending();
    };
  }

  // 「再来一张」用哪套参数：优先本次会话提交时的原样 opts；
  // 刷新过 / 换了设备就没有那份了，退回图片 meta 里的参数快照
  function replayOpts(im, opts) {
    const ok = o => !!(o && (o.width || o.workflow || o.wfName || o.ckpt));
    if (ok(opts)) return opts;
    const cached = optsOf.get(im.id);
    return ok(cached) ? cached : optsFromImage(im);
  }

  // 参数小标签：比例 / 宽×高 / 模板名。任务行和历史行共用同一套口径，
  // 缺哪项就不画哪项——老图没有参数快照，不该显示一堆「—」
  function paramTags(p) {
    const bits = [];
    if (p.ratio) bits.push(`<span class="pl-tag ratio">${esc(p.ratio)}</span>`);
    const w = +p.width, h = +p.height;
    if (w > 0 && h > 0) bits.push(`<span class="pl-tag size">${w} × ${h}</span>`);
    if (p.workflowName) {
      bits.push(`<span class="pl-tag wf" title="工作流模板：${esc(p.workflowName)}">${esc(p.workflowName)}</span>`);
    } else if (p.showDefaultWf || p.backend) {
      // 有参数快照却没模板名 = 当时选的是「跟随设置」
      bits.push('<span class="pl-tag wf off" title="出图时用的是「设置」里的当前模板">设置里的模板</span>');
    }
    return bits.join('');
  }

  // 「展开 / 收起」：提示词折行时才露出来，胶囊样式比一行小字更好认
  const moreBtnHtml = `<button class="pl-hist-more hidden" data-more aria-expanded="false" title="展开整段出图词"><span class="pl-more-txt">展开全文</span><span class="pl-more-caret" aria-hidden="true">▾</span></button>`;

  // 进行中行的缩略图位：已经出的几张先铺出来，没出的留一个转圈位。
  // 后端每出一张就把 id 写回 job.imageIds，轮询到新 id 就补一张进来。
  function pendShotsInner(it) {
    const ids = it.imageIds || [];
    const total = Math.max(1, +it.count || 1);
    const shots = ids.map(id =>
      `<img class="pl-hist-thumb" data-iid="${esc(id)}" src="/api/images/${esc(id)}/thumb"
            loading="lazy" alt="" title="点击看大图">`).join('');
    const wait = ids.length < total
      ? '<div class="pl-hist-thumb pl-pend-slot"><span class="pl-ring"></span></div>' : '';
    return shots + wait;
  }
  const pendShotsHtml = it => `<div class="pl-hist-thumbs pl-pend-shots">${pendShotsInner(it)}</div>`;

  function bindShotPreview(box, it) {
    box.querySelectorAll('img[data-iid]').forEach(img => {
      img.onclick = e => {
        e.stopPropagation();
        previewImage('/api/images/' + img.dataset.iid + '/file', it.prompt || '');
      };
    });
  }

  function pendRowHtml(it) {
    const w = +it.width > 0 ? +it.width : 1024;
    const h = +it.height > 0 ? +it.height : 576;
    const queued = it.status === 'queued';
    const n = +it.count > 1 ? +it.count : 1;
    const time = elapsedText(it);   // 没开跑就没有耗时
    return `
      <div class="pl-hist-row pl-pend" data-pid="${it.id}">
        ${pendShotsHtml(it)}
        <div class="pl-hist-body">
          <p class="pl-hist-prompt">${esc(it.prompt || '')}</p>
          <div class="pl-hist-tags">
            ${paramTags({ ratio: it.ratio, width: w, height: h,
                          workflowName: it.workflowName, showDefaultWf: true })}
            ${n > 1 ? `<span class="pl-tag count">${n} 张</span>` : ''}
          </div>
          <div class="pl-hist-meta">
            <b class="pl-pend-badge${queued ? ' queued' : ''}">${queued ? '排队中' : '出图中'}</b>
            <span class="pl-pend-stage">${esc(pendStageText(it))}</span>
            <span class="pl-pend-time"${time ? '' : ' hidden'}>${time}</span>
            ${moreBtnHtml}
          </div>
        </div>
        <div class="pl-hist-acts">
          <button class="mini-btn" data-copy title="复制提示词">复制</button>
          <button class="mini-btn" data-log title="看这个任务的调用日志">日志</button>
          <button class="mini-btn pl-hist-del" data-cancel title="取消这个任务" aria-label="取消这个任务">✕</button>
        </div>
      </div>`;
  }

  function failRowHtml(it) {
    return `
      <div class="pl-hist-row pl-pend pl-pend-failed" data-fid="${it.id}">
        <div class="pl-hist-thumb pl-pend-thumb fail">!</div>
        <div class="pl-hist-body">
          <p class="pl-hist-prompt">${esc(it.prompt || '')}</p>
          <div class="pl-hist-meta"><b class="pl-pend-badge fail">失败</b>
            <span class="pl-pend-stage">${esc(it.error || '出图失败')}</span>
            ${moreBtnHtml}</div>
        </div>
        <div class="pl-hist-acts">
          <button class="mini-btn" data-retry>重试</button>
          <button class="mini-btn pl-hist-del" data-drop title="收起这条" aria-label="收起这条失败记录">✕</button>
        </div>
      </div>`;
  }

  /* 进行中区 = 一条汇总条 + 可折叠的明细。
     以前所有任务行都钉在历史页顶部，任务一多就把下面的历史列表挡掉一大片；
     现在汇总条恒为一行（几个在出、当前在出什么、用时多少都在这一行里），
     明细默认收起，展开也限高、内部自己滚，历史列表始终露得出来。
     pendListOpen 记住用户手动开合的结果；null = 还没动过，按任务数自动定（少就展开）。 */
  let pendListOpen = null;
  const pendCount = () => pendings.length + pendFails.length;
  const pendHasToggle = () => pendCount() > 2;   // 一两条时没必要折，直接铺开
  const pendIsOpen = () => (pendListOpen === null ? !pendHasToggle() : pendListOpen);

  // 汇总条的骨架：数量 / 当前任务 / 用时都由 paintPendHead 填，只留一个数据来源
  function pendHeadHtml() {
    const open = pendIsOpen();
    // 只有失败记录时不该有个「在跑」的呼吸点
    const dot = pendings.length ? '<span class="pl-queue-dot" aria-hidden="true"></span>' : '';
    // 整条就是开关：不用瞄准一个小按钮，点行内任意位置都能开合；末尾箭头是收/放的提示
    return `<div class="pl-pend-head" role="button" tabindex="0" aria-expanded="${open}"
        aria-label="${open ? '收起任务明细' : '展开任务明细'}"
        title="${open ? '收起任务明细' : '展开任务明细'}">
        ${dot}
        <span class="pl-pend-total"></span>
        <b class="pl-pend-sum"></b>
        <span class="pl-pend-now"></span>
        <span class="pl-pend-meta"></span>
        <span class="pl-pend-caret" aria-hidden="true">▾</span>
      </div>`;
  }

  // 汇总条上的实时内容：状态在排队 / 出图间切换时跟着刷新（每轮轮询都会调）
  function paintPendHead() {
    const total = pendBox.querySelector('.pl-pend-total');
    const sum = pendBox.querySelector('.pl-pend-sum');
    if (!total || !sum) return;
    // 最左的胶囊给总量，后面才是拆开的状态：先知道「一共几个」，再看「几个在出 / 几个在等」
    const totalTxt = `共 ${pendCount()} 个任务`;
    if (total.textContent !== totalTxt) total.textContent = totalTxt;
    const run = pendings.filter(x => x.status === 'running').length;
    const queued = pendings.length - run;
    const bits = [];
    if (run) bits.push(`${run} 个出图中`);
    if (queued) bits.push(`${queued} 个排队中`);
    if (pendFails.length) bits.push(`${pendFails.length} 个失败`);
    const sumTxt = bits.join(' · ');
    if (sum.textContent !== sumTxt) sum.textContent = sumTxt;
    // 收起时也知道在出什么：提示词压成一行，后面跟阶段 / 用时
    const it = pendings.find(x => x.status === 'running') || pendings[0];
    const nowTxt = it ? String(it.prompt || '').replace(/\s+/g, ' ').trim() : '';
    // 一次出多张时顺带报个进度，收起状态下也知道出了几张
    const n = it ? Math.max(1, +it.count || 1) : 1;
    const progress = n > 1 ? `${Math.min(n, (it.imageIds || []).length)}/${n} 张` : '';
    const metaTxt = it ? [pendStageText(it), progress, elapsedText(it)].filter(Boolean).join(' · ') : '';
    const now = pendBox.querySelector('.pl-pend-now');
    if (now && now.textContent !== nowTxt) { now.textContent = nowTxt; now.title = nowTxt; }
    const meta = pendBox.querySelector('.pl-pend-meta');
    if (meta && meta.textContent !== metaTxt) meta.textContent = metaTxt;
  }

  // 只有任务集合变了才整段重画；纯进度变化走 refreshPendRows，保住展开态和选中文本
  function paintPending() {
    const rows = pendFails.map(failRowHtml).join('') + pendings.map(pendRowHtml).join('');
    if (!rows) pendListOpen = null;   // 全部收尾后回到「按数量自动」的默认态
    pendBox.classList.toggle('hidden', !rows);
    if (!rows) {
      pendBox.innerHTML = '';
      paintQueueBar();
      paintStage();
      return;
    }
    // 明细 DOM 一直在，开合只切 hidden：不用重画，缩略图不会重新请求、闪一下
    pendBox.innerHTML = pendHeadHtml() +
      `<div class="pl-pend-body${pendIsOpen() ? '' : ' hidden'}">${rows}</div>`;
    paintPendHead();
    // 整条汇总条都能点：点哪都开合，键盘 Enter / 空格同样生效
    const head = pendBox.querySelector('.pl-pend-head');
    if (head) {
      const flip = () => {
        pendListOpen = !pendIsOpen();
        const body = pendBox.querySelector('.pl-pend-body');
        if (body) body.classList.toggle('hidden', !pendListOpen);
        head.setAttribute('aria-expanded', pendListOpen ? 'true' : 'false');
        const label = pendListOpen ? '收起任务明细' : '展开任务明细';
        head.setAttribute('aria-label', label);
        head.title = label;
        // 藏起来时量不到行高，展开后补一次「展开全文」的判定
        if (pendListOpen) markPromptOverflow(pendBox);
      };
      head.onclick = flip;
      head.onkeydown = e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(); }
      };
    }
    pendBox.querySelectorAll('.pl-hist-row').forEach(row => {
      const key = row.dataset.pid || row.dataset.fid;
      if (!pendOpen.has(key)) return;
      const p = row.querySelector('.pl-hist-prompt');
      const more = row.querySelector('[data-more]');
      // 展开着的行重画后也要留着「收起」，不然点不回折行态
      if (p && more) { p.classList.add('open'); p.classList.remove('clamped'); more.classList.remove('hidden'); paintMoreBtn(more, true); }
    });
    bindPendingRows();
    markPromptOverflow(pendBox);
    paintQueueBar();
    paintStage();
  }

  function refreshPendRows() {
    pendBox.querySelectorAll('.pl-pend[data-pid]').forEach(row => {
      const it = pendings.find(x => x.id === row.dataset.pid);
      if (!it) return;
      const stage = row.querySelector('.pl-pend-stage');
      if (stage) stage.textContent = pendStageText(it);
      const time = row.querySelector('.pl-pend-time');
      if (time) {
        time.textContent = elapsedText(it);
        time.hidden = !time.textContent;   // 排队中不算耗时
      }
      // 已出的张数变了才重铺缩略图：每轮都重画会让图片闪一下、还可能打断放大
      const shots = row.querySelector('.pl-pend-shots');
      if (shots && shots.querySelectorAll('img[data-iid]').length !== (it.imageIds || []).length) {
        shots.innerHTML = pendShotsInner(it);
        bindShotPreview(shots, it);
      }
      const badge = row.querySelector('.pl-pend-badge');
      if (badge) {
        const queued = it.status === 'queued';
        badge.textContent = queued ? '排队中' : '出图中';
        badge.classList.toggle('queued', queued);
      }
      // 「4 张」→「2/4 张」：不用数缩略图也知道还剩几张
      const countTag = row.querySelector('.pl-tag.count');
      if (countTag && +it.count > 1) {
        const done = Math.min(+it.count, (it.imageIds || []).length);
        countTag.textContent = done ? `${done}/${it.count} 张` : `${it.count} 张`;
      }
    });
    paintPendHead();   // 汇总条上的阶段 / 用时 / 排队数跟着一起走
    paintStage();      // 骨架上的阶段 / 用时跟着一起走
  }


  function bindPendingRows() {
    pendBox.querySelectorAll('.pl-hist-row').forEach(row => {
      const pid = row.dataset.pid;
      const fid = row.dataset.fid;
      const it = pid ? pendings.find(x => x.id === pid) : pendFails.find(x => x.id === fid);
      if (!it) return;
      const more = row.querySelector('[data-more]');
      if (more) more.onclick = () => {
        const open = !row.querySelector('.pl-hist-prompt').classList.contains('open');
        setPromptOpen(row, open);
        const key = pid || fid;
        if (open) pendOpen.add(key); else pendOpen.delete(key);
      };
      const copy = row.querySelector('[data-copy]');
      if (copy) copy.onclick = () => copyText(it.prompt);
      const log = row.querySelector('[data-log]');
      if (log) log.onclick = () => openJobLog(pid);
      const cancel = row.querySelector('[data-cancel]');
      if (cancel) cancel.onclick = () => cancelJob(pid);
      const retry = row.querySelector('[data-retry]');
      if (retry) retry.onclick = () => retryJob(fid);
      const drop = row.querySelector('[data-drop]');
      if (drop) drop.onclick = () => {
        pendFails = pendFails.filter(x => x.id !== fid);
        paintPending();
      };
      const shots = row.querySelector('.pl-pend-shots');
      if (shots) bindShotPreview(shots, it);
    });
  }

  // 出图页顶部那条：几个在出、几个在等 + 停止 / 看历史。
  // 停止放在这里而不是只藏在历史行里：正在出图时用户停在「出图」页，不该为了取消去翻列表。
  function paintQueueBar() {
    const run = pendings.filter(x => x.status === 'running').length;
    const queued = pendings.length - run;
    const bits = [];
    if (run) bits.push(`${run} 个出图中`);
    if (queued) bits.push(`${queued} 个排队中`);
    const text = bits.join(' · ');
    queueBar.classList.toggle('hidden', !text);
    if (queueBar.dataset.text !== text) {
      queueBar.dataset.text = text;
      queueBar.innerHTML = text
        ? `<span class="pl-queue-dot"></span><span>${text}</span>
           <span class="pl-queue-note">串行出图，一张一张来</span>
           <span class="pl-queue-acts">
             <button class="mini-btn" data-stop title="取消正在出的那一个">停止</button>
             <button class="mini-btn" data-goto-hist>看历史</button>
           </span>`
        : '';
      const go = queueBar.querySelector('[data-goto-hist]');
      if (go) go.onclick = () => switchTab('hist');
      const stop = queueBar.querySelector('[data-stop]');
      if (stop) stop.onclick = () => {
        const runOne = pendings.find(x => x.status === 'running') || pendings[0];
        if (runOne) cancelJob(runOne.id);
      };
    }
    paintHistCount();
  }

  // 数量只在两处说：队列条（在跑几个）和这里（一共存了多少张）。
  // 不再往 tab 上挂角标、也不在标题里重复「N 个进行中」——同一件事说三遍只会让人多扫两眼。
  function paintHistCount() {
    histCount.textContent = histTotal ? `共 ${histTotal} 张` : '';
  }

  /* 轮询节奏：前台 2s、后台 10s。任务在后端照跑，切到别的标签页没必要每秒问一次。
     用递归 setTimeout 而不是 setInterval：每次 tick 结束再排下一次，间隔才能跟着可见性变。 */
  const POLL_FG = 2000;
  const POLL_BG = 10000;
  function startPendTimer() {
    if (pendTimer) return;
    pendTickOnce();   // 提交完先立刻问一次，别干等 2 秒
  }
  function stopPendTimer() {
    if (pendTimer) { clearTimeout(pendTimer); pendTimer = null; }
  }
  function pendTickOnce() {
    stopPendTimer();
    if (!studioActive) return;   // 视图不在前台就别问后端
    refreshPendRows();
    pollPending();
    pendTimer = setTimeout(pendTickOnce, document.hidden ? POLL_BG : POLL_FG);
  }
  // 从别的标签页切回来时别等下一个 10 秒：立刻补一次
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !pendTimer) return;
    pendTickOnce();
  });

  // 轮询进行中任务：后端确认过的任务不见了 = 结束了，逐个取最终状态收尾
  async function pollPending() {
    if (pollBusy) return;
    pollBusy = true;
    let items;
    try {
      items = ((await API.customPending()) || {}).items || [];
    } catch (e) {
      pollBusy = false;
      return;   // 服务重启 / 正好在出图，下一轮再要
    }
    pollBusy = false;
    const alive = new Set(items.map(x => x.id));
    const gone = pendings.filter(x => serverSeen.has(x.id) && !alive.has(x.id));
    // 刚提交、后端还没确认过的任务：这轮响应可能是提交前发出的，先留着别让它闪没
    const fresh = pendings.filter(x => !serverSeen.has(x.id) && !alive.has(x.id));
    const before = pendings.map(x => x.id).join(',');
    const rows = items.map(it => ({
      id: it.id, prompt: it.prompt || '', status: it.status,
      stage: it.stage || (it.status === 'queued' ? '排队中' : '出图中'),
      createdAt: it.createdAt || Date.now(),
      width: it.width, height: it.height, count: it.count || 1,
      // 比例 / 模板名：以前漏在这里，第一轮轮询一回来行上就丢了模板名，
      // 退化成「设置里的模板」——明明选的是具名模板，看着却像在跟随设置
      ratio: it.ratio || '', workflowName: it.workflowName || '',
      // 已经出好的那几张：每轮轮询都可能变多，进行中行据此一张一张补缩略图
      imageIds: Array.isArray(it.imageIds) ? it.imageIds : [],
      waiting: it.waiting || 0,
    }));
    items.forEach(x => serverSeen.add(x.id));
    // 计时起点：第一次看到它从 queued 变成 running 就记下，排队那段时间不进出图耗时
    rows.forEach(x => {
      if (x.status === 'running' && !runSince.has(x.id)) runSince.set(x.id, Date.now());
    });
    pendings = fresh.concat(rows);
    if (before !== pendings.map(x => x.id).join(',')) paintPending();
    else { refreshPendRows(); paintQueueBar(); }
    for (const g of gone) settleJob(g.id).catch(() => {});
    if (!pendings.length) stopPendTimer();   // 没在跑的了就别空转
  }

  // 一个任务从「进行中」消失之后：取最终状态，成功就把它变成历史里的第一行
  async function settleJob(jobId, opts0) {
    const opts = opts0 || optsOf.get(jobId) || {};
    runSince.delete(jobId);
    let j;
    try { j = await API.getJob(jobId); } catch (e) { return; }
    optsOf.delete(jobId);
    pendOpen.delete(jobId);
    serverSeen.delete(jobId);
    if (logWatch && logWatchJob === jobId) { logWatch.stop(); logWatch = null; logWatchJob = ''; }
    // 一次出多张时 imageIds 有全部 id；老任务只有 imageId。
    // 逐张入库后，失败 / 取消的任务也可能已经出了几张，一起收进历史，别白出
    const ids = (j.imageIds && j.imageIds.length) ? j.imageIds : (j.imageId ? [j.imageId] : []);
    let imgs = [];
    if (ids.length) {
      try {
        imgs = (await Promise.all(ids.map(id => API.image(id).catch(() => null)))).filter(Boolean);
      } catch (e) { /* 下面退回重取首页 */ }
      if (!imgs.length && j.status === 'done') {
        await loadHistory(true);
        imgs = histImgs.slice(0, ids.length);
      }
      if (imgs.length) {
        imgs.forEach(im => optsOf.set(im.id, opts));   // 「再来一张」用这批自己的参数
        prependHistoryGroup(imgs);
        if (j.status === 'done') paintLast(imgs[0], opts, imgs);
      }
    }
    if (j.status === 'done') {
      toast(imgs.length > 1
        ? `出图完成，${imgs.length} 张已存入出图历史`
        : '出图完成，已存入出图历史', 'ok');
    } else if (j.status === 'failed') {
      pendFails.unshift({ id: jobId, prompt: j.prompt || '', error: j.error || '出图失败', opts });
      paintPending();
      toast(imgs.length
        ? `出图中断，已出的 ${imgs.length} 张已存入出图历史`
        : '出图失败：' + (j.error || '未知原因'), 'err');
    } else if (imgs.length) {
      // canceled：用户自己取消的，任务行静默收掉；已经出的那几张留下来并说一声
      toast(`已取消，已出的 ${imgs.length} 张已存入出图历史`, 'ok');
    } else {
      toast('已取消', 'ok');
    }
  }

  // 新出的一批插到已完成列表最上面：不整表重画，滚动位置和展开态都不动。
  // 中途刷新过页面时，同一批的前几张可能已经在历史里了：合并成完整的一行，
  // 而不是再插一条同样 batch 的行（那样会看到两条「半批」）
  function prependHistoryGroup(images) {
    const g = groupImages(images)[0];
    if (!g) return;
    const have = new Set(histImgs.map(x => x.id));
    const fresh = g.images.filter(im => !have.has(im.id));
    histImgs = fresh.concat(histImgs);
    histTotal = Math.max(histTotal + fresh.length, histImgs.length);
    const wrap = hist.querySelector('.pl-hist-list');
    if (!wrap) { paintHistory(histImgs, false); return; }   // 之前是空列表，整段重画
    const oldRow = g.batch
      ? wrap.querySelector(`.pl-hist-row[data-key="${g.key}"]`) : null;
    if (!fresh.length && !oldRow) return;
    const tmp = document.createElement('div');
    tmp.innerHTML = histRowHtml(g);
    const row = tmp.firstElementChild;
    if (oldRow) {
      oldRow.replaceWith(row);                 // 原地换成完整的一批
      const gi = histGroups.findIndex(x => x.key === g.key);
      if (gi >= 0) histGroups[gi] = g; else histGroups.unshift(g);
      bindHistRow(row);
      syncHistMore();
      paintHistCount();
      return;
    }
    row.classList.add('flash');
    const atTop = histPane.scrollTop < 8;
    wrap.prepend(row);
    histGroups.unshift(g);            // 先登记再绑，绑定是按 key 找分组的
    bindHistRow(row);
    if (!atTop) histPane.scrollTop += row.offsetHeight + 6;   // 正在看的那行别被顶走
    syncHistMore();
    paintHistCount();
  }

  function openJobLog(jobId) {
    const it = pendings.find(x => x.id === jobId);
    const title = '出图 · ' + ((it && it.prompt) || '自定义').slice(0, 24);
    if (logWatch) logWatch.stop();
    logWatch = watchExtractLog(jobId, title);
    logWatchJob = jobId;
  }

  // 取消前先确认：排队中的只是从队列里拿走，正在出的会打断 ComfyUI，话要说清楚
  function cancelJob(jobId) {
    const it = pendings.find(x => x.id === jobId);
    const ask = it && it.status === 'running'
      ? '取消这个出图任务？正在出的那张会被打断'
      : '把这条排队中的任务取消掉？';
    confirmModal('取消出图', ask, '取消任务', () => doCancelJob(jobId), true);
  }

  async function doCancelJob(jobId) {
    try {
      const r = await API.cancelJob(jobId);
      if (r && r.ok) {
        const opts = optsOf.get(jobId) || {};   // settleJob 收尾时还要用（部分已出的图要挂参数）
        pendings = pendings.filter(x => x.id !== jobId);   // 本地先摘掉，下一轮轮询也对得上
        optsOf.delete(jobId);
        pendOpen.delete(jobId);
        serverSeen.delete(jobId);
        if (logWatch && logWatchJob === jobId) { logWatch.stop(); logWatch = null; logWatchJob = ''; }
        paintPending();
        // 取消前已经出的那几张不丢：收进历史；一张都没出就只提示「已取消」
        settleJob(jobId, opts).catch(() => {});
      }
    } catch (e) { toast(e.message, 'err'); }
  }

  function retryJob(fid) {
    const f = pendFails.find(x => x.id === fid);
    if (!f) return;
    pendFails = pendFails.filter(x => x.id !== fid);
    paintPending();
    submitTask(f.prompt, f.opts || {}, genBtn);
  }

  // 提交任务：拿到 job id 就返回，不等出图
  async function submitTask(prompt, opts, btn) {
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '提交中…';
    try {
      const job = await API.customGenerate({ prompt, opts });
      const o = job.opts || {};
      optsOf.set(job.id, opts || {});
      rememberPrompt(prompt);
      pendings.unshift({
        id: job.id, prompt: job.prompt || prompt,
        status: job.status || 'queued', stage: job.stage || '排队中',
        createdAt: job.createdAt || Date.now(),
        width: o.width, height: o.height, count: o.count || 1,
        imageIds: Array.isArray(job.imageIds) ? job.imageIds : [],
        ratio: o.ratio || '', workflowName: o.wfName || '',
        waiting: pendings.length,
      });
      paintPending();
      startPendTimer();
      return true;
    } catch (e) {
      toast(e.message, 'err');
      return false;
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  // 一批多张：像手里握着一把牌那样叠成扇形，悬停散开，点哪张就从哪张开始翻看
  function fanHtml(list) {
    const n = list.length;
    const mid = (n - 1) / 2;
    // 张数越多，牌间距和张开角度越小，整叠宽度控制在卡片宽度附近
    const gap = Math.min(64, Math.max(24, Math.round(300 / Math.max(1, n - 1))));
    const ang = Math.min(12, 44 / n);
    const cards = list.map((x, i) =>
      `<img class="pl-fan-card" data-iid="${x.id}" src="${x.url}" alt="这一批的一张" title="点击看大图"
        style="--d:${(i - mid).toFixed(2)};--z:${i + 1}">`).join('');
    return `<div class="pl-fan" style="--gap:${gap}px;--ang:${ang.toFixed(1)}deg">
        ${cards}<span class="pl-fan-tip">点任意一张看大图 · 左右可翻看</span>
      </div>`;
  }

  // 详情弹窗里比较一批图：摆成网格比扇形叠着更能看清每一张；扇形只留在「最近出图」当装饰
  function batchGridHtml(list) {
    const cols = list.length > 4 ? 3 : 2;
    const cells = list.map((x, i) =>
      `<img data-iid="${x.id}" src="${x.url}" alt="这一批的第 ${i + 1} 张" title="点击看大图">`).join('');
    return `<div class="pl-batch-grid" style="--cols:${cols}">${cells}</div>`;
  }

  // 「最近出图」卡：最近完成的一张（或一批多张），看大图 / 再来一张 / 复制 / 下载。
  // 显不显示由 syncResultSlot 统一决定：有任务在跑就先让位给骨架，别跟「出图中」抢地方
  function paintLast(im, opts, images) {
    const list = (images && images.length) ? images : (im ? [im] : []);
    lastIds = new Set(list.map(x => x.id));
    lastReady = list.length > 0;
    if (!lastReady) {
      lastBox.innerHTML = '';
      syncResultSlot();
      return;
    }
    const main = list[0];
    const body = list.length > 1
      ? fanHtml(list)
      : `<img class="pl-last-img" src="${main.url}" alt="最近出图" title="点击看大图">`;
    const lastParams = (main.meta && main.meta.params) || {};
    const lastTags = paramTags(lastParams);
    // 这一批的总耗时：各张相加；只有一张就是这张自己的耗时
    const lastMs = list.reduce((a, x) => a + (+((x.meta && x.meta.elapsed) || 0)), 0);
    lastBox.innerHTML = `
      <div class="pl-last-head"><span>最近出图${list.length > 1 ? ` · ${list.length} 张` : ''}</span>
        <span class="pl-hist-meta">${fmtWhen(main.createdAt)}${main.seed ? ` · seed ${main.seed}` : ''}${lastMs ? ` · 耗时 ${fmtDur(lastMs)}` : ''}</span></div>
      ${lastTags ? `<div class="pl-hist-tags">${lastTags}</div>` : ''}
      ${body}
      <div class="pl-last-acts">
        <button class="mini-btn" data-last="again">再来一张</button>
        <button class="mini-btn" data-last="copy">复制出图词</button>
        <button class="mini-btn" data-last="dl">${list.length > 1 ? '全部下载' : '下载'}</button>
        <button class="mini-btn" data-last="hist">到出图历史</button>
      </div>`;
    // 一批多张的扇形：点哪张就从哪张开始，预览里能左右翻完这一批
    const shots = list.map(x => ({ url: x.url, caption: main.prompt || '自定义出图' }));
    lastBox.querySelectorAll('.pl-fan-card').forEach(card => {
      card.onclick = () => previewImages(shots, list.findIndex(x => x.id === card.dataset.iid));
    });
    lastBox.querySelectorAll('.pl-last-img').forEach(img => {
      const it = img.dataset.iid ? list.find(x => x.id === img.dataset.iid) : main;
      img.onclick = () => previewImages(shots, Math.max(0, list.indexOf(it || main)));
    });
    lastBox.querySelectorAll('[data-last]').forEach(b => {
      b.onclick = () => {
        const act = b.dataset.last;
        if (act === 'copy') copyText(main.prompt);
        else if (act === 'dl') {
          // 一批多张共用同一个时间戳，只靠 _1 / _2 区分，文件名才成组
          const stamp = fileStamp();
          const multi = list.length > 1;
          list.forEach((x, i) => setTimeout(() => downloadImg(x, multi ? i + 1 : 0, stamp), i * 160));
        }
        else if (act === 'again') submitTask(main.prompt, replayOpts(main, opts), genBtn);
        else if (act === 'hist') switchTab('hist');
      };
    });
    syncResultSlot();   // 内容建好了再决定露不露脸（正在出图时它仍然让位给骨架）
  }

  // 出图词默认铺三行，超出才给「展开全文」；页面藏起来时量不到高度，切到该页会再补一次
  function markPromptOverflow(root) {
    (root || hist).querySelectorAll('.pl-hist-prompt').forEach(p => {
      const more = p.parentElement.querySelector('[data-more]');
      if (!more || p.classList.contains('open')) return;
      const over = p.scrollHeight - p.clientHeight >= 2;
      more.classList.toggle('hidden', !over);
      p.classList.toggle('clamped', over);   // 末尾渐隐，提示底下还有字
    });
  }

  // 展开 / 收起：文案、箭头、aria 一起翻，别只换字
  function paintMoreBtn(more, open) {
    more.classList.toggle('open', open);
    more.setAttribute('aria-expanded', open ? 'true' : 'false');
    more.title = open ? '收起这段出图词' : '展开整段出图词';
    const txt = more.querySelector('.pl-more-txt');
    if (txt) txt.textContent = open ? '收起' : '展开全文';
  }

  // 历史页是固定高度的滚动区，展开后内容只往下长：得自己找滚动容器，把新露出的那段滚进视野
  function scrollParentOf(node) {
    for (let n = node.parentElement; n; n = n.parentElement) {
      const oy = getComputedStyle(n).overflowY;
      if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight + 1) return n;
    }
    return null;
  }

  // 系统开了「减少动态效果」就别再滑，直接定位
  const scrollOpt = () =>
    window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';

  // 刚展开的块被容器下沿切掉了多少就滚多少——且不超过它自己长出来的高度，
  // 免得一按展开把上面的内容整片甩出视野
  function revealGrown(node, beforeHeight) {
    const sc = scrollParentOf(node);
    if (!sc) return;
    const pane = sc.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    const grown = Math.max(0, box.height - (beforeHeight || 0));
    const cut = box.bottom - (pane.bottom - 10);
    const delta = Math.min(cut, grown);
    if (delta > 1) sc.scrollBy({ top: delta, behavior: scrollOpt() });
  }

  function setPromptOpen(row, open) {
    const p = row.querySelector('.pl-hist-prompt');
    const more = row.querySelector('[data-more]');
    if (!p || p.classList.contains('open') === open) return;
    const sc = scrollParentOf(row);
    const before = row.getBoundingClientRect();
    const pane = sc ? sc.getBoundingClientRect() : null;
    p.classList.toggle('open', open);
    // 折回去后重新量一次：内容没变，通常还得继续渐隐
    p.classList.toggle('clamped', !open && p.scrollHeight - p.clientHeight >= 2);
    if (more) paintMoreBtn(more, open);
    if (!pane) return;
    if (open) {
      // 进行中 / 失败那几行是 sticky 钉在顶上的，滚容器也不会把它顶上来，别白滚一趟
      if (!row.classList.contains('pl-pend')) revealGrown(row, before.height);
    } else {
      // 收起后行变矮，按钮可能被顶到可视区上方，跟着往回拉
      const top = row.getBoundingClientRect().top;
      if (top < pane.top + 8) sc.scrollBy({ top: top - (pane.top + 8), behavior: scrollOpt() });
    }
  }

  // 历史按「批」显示：一次出多张的同一批合成一行（缩略图小网格），
  // 单张的（含以前没有 batch 标记的老图）就是一行一张
  let histGroups = [];   // 当前铺出来的分组，绑定操作时按 key 找回来

  function groupImages(list) {
    const out = [];
    const byKey = new Map();
    list.forEach(im => {
      const batch = (im.meta && im.meta.batch) || '';
      const key = batch || im.id;
      if (batch && byKey.has(key)) {
        byKey.get(key).images.push(im);
        return;
      }
      const g = {
        key, batch, images: [im],
        prompt: im.prompt || '', createdAt: im.createdAt || 0, seed: im.seed,
        count: (im.meta && im.meta.count) || 1,
        params: (im.meta && im.meta.params) || {},   // 出图参数快照；老图没有就是空对象
      };
      byKey.set(key, g);
      out.push(g);
    });
    // 一批里按出图顺序排：后端按时间倒序给，index 才是真的先后
    out.forEach(g => {
      g.images.sort((a, b) =>
        ((a.meta && a.meta.index) || 0) - ((b.meta && b.meta.index) || 0));
      // 每张的出图耗时（毫秒）：worker 从提交到取回图片记在 meta.elapsed。
      // 老图没有这项，只收有值的——平均按「有记录的张数」算，不会被老图摊薄
      g.elapsed = g.images.map(im => +((im.meta && im.meta.elapsed) || 0)).filter(ms => ms > 0);
    });
    return out;
  }

  // 耗时标签：总耗时，多张时再给一个平均每张。老图没记过耗时，整段不出现
  function durTags(g) {
    const list = g.elapsed || [];
    if (!list.length) return '';
    const total = list.reduce((a, b) => a + b, 0);
    const avg = list.length > 1
      ? `<span class="pl-tag time avg" title="总耗时 ÷ 张数">均 ${fmtDur(total / list.length)}/张</span>`
      : '';
    return `<span class="pl-tag time" title="从提交到取回图片的净耗时">耗时 ${fmtDur(total)}</span>${avg}`;
  }

  // 正在出的那一批：进行中区已经把它露出来了，历史里先不占一行，
  // 出完再由 settleJob 换成完整的一行（中途刷新页面也不会看到两条半批）
  function visibleGroups(list) {
    const active = new Set(pendings.map(x => x.id));
    return groupImages(list).filter(g => !(g.batch && active.has(g.batch)));
  }

  // 一行：缩略图（一张就是原来那张；多张就是小网格）+ 出图词 + 参数标签 + 时间
  function histRowHtml(g) {
    const n = g.images.length;
    const p = g.params || {};
    const thumbs = g.images.map(im =>
      `<img class="pl-hist-thumb" data-iid="${im.id}" src="${im.thumbUrl}" loading="lazy" alt="" title="点击看大图">`).join('');
    const tags = paramTags(p);
    const dur = durTags(g);   // 总耗时 / 平均耗时：和尺寸、模板一样摆成标签，扫一眼就有量级
    return `
      <div class="pl-hist-row" data-key="${esc(g.key)}">
        ${n > 1 ? `<span class="pl-grid-badge">${n} 张</span>` : ''}
        <div class="pl-hist-thumbs" data-count="${n}">${thumbs}</div>
        <div class="pl-hist-body">
          <p class="pl-hist-prompt">${esc(g.prompt || '（这张图没有记录出图词）')}</p>
          ${tags || dur || n > 1 ? `<div class="pl-hist-tags">${tags}${dur}${n > 1 ? `<span class="pl-tag count">${n} 张</span>` : ''}</div>` : ''}
          <div class="pl-hist-meta">${fmtWhen(g.createdAt)}${g.seed ? ` · seed ${g.seed}` : ''}${n > 1 ? ` · ${n} 张` : ''}${moreBtnHtml}</div>
        </div>
        <div class="pl-hist-acts">
          <button class="mini-btn" data-info title="看这张（批）的完整出图参数与图片">详情</button>
          <button class="mini-btn" data-copy title="复制出图词">复制</button>
          <button class="mini-btn" data-dl title="${n > 1 ? '下载这一批' : '下载原图'}">${n > 1 ? '全部下载' : '下载'}</button>
          <button class="mini-btn pl-hist-del" data-del title="${n > 1 ? '删除这一批' : '删除这张'}" aria-label="${n > 1 ? '删除这一批' : '删除这张'}">✕</button>
        </div>
      </div>`;
  }

  // 铺历史：append=true 只把新一页接在列表后面，否则整段重画（首屏 / 删除后）
  function paintHistory(rows, append) {
    paintHistCount();
    const groups = visibleGroups(rows);
    if (!groups.length) {
      // 这一页都是还在出的批：列表保持原样，等出完再补；「加载更多」的状态得刷新
      if (append) { syncHistMore(); return; }
      hist.innerHTML = '<div class="note">' + (pendings.length
        ? '上面那几个还在出，出来就会落到这里。'
        : '还没有出图记录。到「出图」页写一条提示词出图，就会留在这里。') + '</div>';
      histGroups = [];
      syncHistMore();
      syncHistTop();
      return;
    }
    const html = groups.map(histRowHtml).join('');
    const wrap = append ? hist.querySelector('.pl-hist-list') : null;
    if (wrap) {
      wrap.insertAdjacentHTML('beforeend', html);
      histGroups = histGroups.concat(groups);
    } else {
      histGroups = groups;
      hist.innerHTML = `<div class="pl-hist-list">${groups.map(histRowHtml).join('')}</div>`;
    }
    bindHistRows(wrap || hist);
    syncHistMore();
    markPromptOverflow(hist);
    syncHistTop();   // 重画后滚动位置可能已经归零，按钮跟着收/放
  }

  // 缩略图点开大图；出图词那栏留给人选中复制，点它不跳预览
  function bindHistRows(box) {
    box.querySelectorAll('.pl-hist-row').forEach(row => bindHistRow(row));
  }

  // 单行绑定：任务刚出完时要单独把一行插到列表顶部，不能整表重画
  function bindHistRow(row) {
    const g = histGroups.find(x => x.key === row.dataset.key);
    if (!g) return;
    // 缩略图逐张点开大图；一批多张时从点的那张起，预览里可左右翻完这一批
    const shots = g.images.map(im => ({ url: im.url, caption: g.prompt || '自定义出图' }));
    row.querySelectorAll('.pl-hist-thumb[data-iid]').forEach(th => {
      th.onclick = () => previewImages(shots, g.images.findIndex(x => x.id === th.dataset.iid));
    });
    const more = row.querySelector('[data-more]');
    if (more) more.onclick = () => {
      const p = row.querySelector('.pl-hist-prompt');
      setPromptOpen(row, !p.classList.contains('open'));
    };
    const info = row.querySelector('[data-info]');
    if (info) info.onclick = e => {
      e.stopPropagation();
      openImageDetail(g);
    };
    const copy = row.querySelector('[data-copy]');
    if (copy) copy.onclick = e => {
      e.stopPropagation();
      copyText(g.prompt);
    };
    const dl = row.querySelector('[data-dl]');
    if (dl) dl.onclick = e => {
      e.stopPropagation();
      // 一批多张就逐张下载，隔一点时间，不然浏览器会把连发的那几个吞掉；
      // 时间戳只取一次，同批的几张靠 _1 / _2 排序
      const stamp = fileStamp();
      const multi = g.images.length > 1;
      g.images.forEach((im, i) => setTimeout(() => downloadImg(im, multi ? i + 1 : 0, stamp), i * 160));
    };
    const del = row.querySelector('[data-del]');
    if (del) del.onclick = e => {
      e.stopPropagation();
      const n = g.images.length;
      confirmModal('删除出图',
        n > 1 ? `删除这一批 ${n} 张？` : '删除这张图？',
        n > 1 ? `删除这 ${n} 张` : '删除',
        () => removeImages(g, row), true);   // 把行一起带过去，删的时候只摘这一行
    };
  }

  /* 删除先只从列表摘掉，3 秒后才真删——这段时间点「撤销」还能捡回来。
     后端删的是记录和文件，发出去就找不回，所以把「后悔」放在前面。
     代价：3 秒内关掉页面这次删除不会生效（图还在），宁可当成「没删成」也别删错。
     只摘对应那一行，不整表重画：重画会让所有缩略图重新请求 / 解码（后端缩略图是 no-store），
     看着就是点完删卡一下。撤销仍然整表重排一次，撤销是低频操作，不用为它记原位置。 */
  function removeImages(g, row) {
    const n = g.images.length;
    const ids = new Set(g.images.map(x => x.id));
    const removed = histImgs.filter(x => ids.has(x.id));
    histImgs = histImgs.filter(x => !ids.has(x.id));
    histTotal = Math.max(0, histTotal - n);
    g.images.forEach(im => optsOf.delete(im.id));
    // 按 key 重新找行：确认框开着的这几秒里如果刚好出完了新的一批，列表可能已经重画过，
    // 手里这个 row 就不在文档里了。
    const old = row && row.isConnected
      ? row : hist.querySelector(`.pl-hist-row[data-key="${g.key}"]`);
    if (old) old.remove();
    histGroups = histGroups.filter(x => x.key !== g.key);
    paintHistCount();
    syncHistMore();
    if (g.images.some(im => lastIds.has(im.id))) paintLast(null);   // 下面那张被删了，结果卡也收
    if (!histImgs.length) paintHistory(histImgs, false);            // 删空了：换成空态文案
    else fillHistPane();                                            // 少了一条，后面还有就顺手补上

    let undone = false;
    const tip = toast(n > 1 ? `已删除 ${n} 张` : '已删除', 'ok', {
      text: '撤销',
      fn: () => {
        undone = true;
        histTotal += n;
        // 按出图时间插回去：历史本身就是倒序的，重新排一遍比记原位置简单且不会错位
        histImgs = histImgs.concat(removed)
          .sort((a, b) => (+b.createdAt || 0) - (+a.createdAt || 0));
        paintHistory(histImgs, false);
      },
    });

    setTimeout(async () => {
      if (undone) return;
      if (tip) tip.remove();   // 真删了就把「撤销」收掉，别留一个点了没用的按钮
      try {
        for (const im of g.images) await Store.del('images', im.id);
      } catch (err) {
        toast('删除失败：' + err.message, 'err');
      }
    }, 3200);
  }

  /* 参数详情：列表一行只放三个关键标签（比例 / 尺寸 / 模板），
     模型、步数、CFG、采样器、seed 这些收进详情弹窗——一屏看全，
     还能把整套参数带回「出图」页重出，不用照着抄。 */
  function openImageDetail(g) {
    const p = g.params || {};
    const n = g.images.length;
    const first = g.images[0];
    const seeds = g.images.map(x => x.seed).filter(Boolean);
    const seedText = !seeds.length ? '—'
      : n > 1 ? `${seeds[0]} … ${seeds[seeds.length - 1]}（逐张 +1）` : String(seeds[0]);
    // 旧版本出的图没有参数快照：只列还能确定的几项，别摆一屏「—」
    const hasParams = !!(p && Object.keys(p).length);
    const rows = [];
    if (hasParams) {
      rows.push(['出图方式', p.backend === 'openai' ? 'OpenAI 兼容图像接口'
        : p.backend === 'comfyui' ? '本地 ComfyUI' : '—']);
      rows.push(p.backend === 'openai'
        ? ['模型', p.model || '—']
        : ['Checkpoint', p.ckpt || '（模板自带 / 不需要）']);
      rows.push(['工作流模板', p.workflowName || '设置里的当前模板']);
      rows.push(['画面比例', p.ratio || '按宽高自定义']);
      rows.push(['宽 × 高', `${p.width || '?'} × ${p.height || '?'}`]);
      rows.push(['步数 / CFG', `${p.steps != null ? p.steps + ' 步' : '—'} · CFG ${p.cfg != null ? p.cfg : '—'}`]);
      rows.push(['采样器 / 调度器', [p.sampler, p.scheduler].filter(Boolean).join(' · ') || '—']);
    }
    rows.push(['Seed', seedText]);
    rows.push(['出图时间', fmtWhen(g.createdAt)]);
    // 耗时：总耗时 = 各张相加；平均 = 总耗时 ÷ 有记录的张数；一批多张再把每张列出来。
    // 老图没记过耗时，这几行整段跳过，不留一屏「—」
    const msList = g.elapsed || [];
    if (msList.length) {
      const total = msList.reduce((a, b) => a + b, 0);
      rows.push(['总耗时', fmtDur(total)]);
      if (msList.length > 1) rows.push(['平均耗时', `${fmtDur(total / msList.length)} / 张`]);
      if (n > 1) {
        const per = g.images.map((im, i) => {
          const ms = +((im.meta && im.meta.elapsed) || 0);
          return ms > 0 ? `${i + 1}. ${fmtDur(ms)}` : '';
        }).filter(Boolean).join(' · ');
        if (per) rows.push(['每张耗时', per]);
      }
    }
    rows.push(['图片', n > 1 ? `${n} 张（同一批）` : '1 张']);
    // 一批多张摆网格（缩略图省流量，点开才是原图），一张就是单张大图
    const thumbs = g.images.map(im => ({ id: im.id, url: im.thumbUrl || im.url }));
    const body = n > 1
      ? batchGridHtml(thumbs)
      : `<img class="pl-detail-img" src="${first.url}" alt="这张图" title="点击看大图">`;
    const html = `
      <div class="pl-detail">
        ${body}
        <p class="pl-detail-prompt">${esc(g.prompt || '（没有记录出图词）')}</p>
        ${hasParams ? '' : '<p class="note">这张是旧版本出的图，当时没有记录比例 / 模板 / 步数这些参数。</p>'}
        <dl class="pl-detail-rows">
          ${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(String(v))}</dd></div>`).join('')}
        </dl>
      </div>`;
    const btns = [
      { text: '关闭', act: closeModal },
      { text: '复制提示词', act: () => { copyText(g.prompt); } },
    ];
    // 把提示词（有快照就连尺寸 / 模板一起）填回出图页并跳过去，由用户自己决定怎么改
    btns.push({ text: '填回出图页', primary: true, act: () => useImageParams(g) });
    const box = openModal('出图参数', html, btns);

    // 详情里的图也能点开预览：单张直接看大图，一批的网格从点的那张起翻
    const shots = g.images.map(im => ({ url: im.url, caption: g.prompt || '自定义出图' }));
    box.querySelectorAll('.pl-batch-grid img').forEach(img => {
      const i = g.images.findIndex(x => x.id === img.dataset.iid);
      img.onclick = () => previewImages(shots, Math.max(0, i));
    });
    box.querySelectorAll('.pl-detail-img').forEach(img => {
      img.onclick = () => previewImages(shots, 0);
    });
  }

  // 把某一条的提示词 + 尺寸 + 模板带回到「出图」页，剩下的参数由模板自带的默认值补上
  function useImageParams(g) {
    const p = g.params || {};
    promptBox.value = g.prompt || '';
    if (p.width) wIn.value = clampSize(p.width, 1024);
    if (p.height) hIn.value = clampSize(p.height, 576);
    sizePicker.mark();
    // 没有模板名就沿用当前选中的，不要因为点一下就跳回默认模板
    if (p.workflowName && wfLibNow()[p.workflowName]) plWf = p.workflowName;
    plCount = 1;
    markCount();
    rememberOpts();
    paintWf();
    paintSummary();
    closeModal();
    switchTab('make');
    promptBox.focus();
    toast(Object.keys(p).length ? '参数已带回出图页，点「出图」重出' : '提示词已带到出图页', 'ok');
  }

  // 「加载更多」按钮：还有下一张才露面，读取中改成文案
  function syncHistMore() {
    const left = Math.max(0, histTotal - histImgs.length);
    histMore.classList.toggle('hidden', left <= 0);
    histMore.disabled = histLoading;
    histMore.textContent = histLoading ? '读取中…' : `加载更多（还有 ${left} 张）`;
  }

  const hasMoreHist = () => histImgs.length < histTotal;

  // 取一页历史：reset 从第一页重来，否则接着已取到的条数往后要
  async function loadHistory(reset) {
    if (histLoading) return;
    histLoading = true;
    const offset = reset ? 0 : histImgs.length;
    if (reset) hist.innerHTML = '<div class="note">读取中…</div>';
    syncHistMore();
    let items = [];
    let fresh = [];
    let total = 0;
    try {
      let page = (await API.customImages(offset, CUSTOM_PAGE)) || {};
      items = page.items || [];
      total = typeof page.total === 'number' ? page.total : offset + items.length;
      // 一页的末尾正好把一批多张切成两半时，再取一页把这批凑齐：
      // 历史里一批始终合成一行，不会出现「半批」
      for (let i = 0; i < 3 && items.length; i++) {
        const tail = groupImages(items).pop();
        if (!tail || !tail.batch || tail.images.length >= tail.count) break;
        if (offset + items.length >= total) break;
        page = (await API.customImages(offset + items.length, CUSTOM_PAGE)) || {};
        const more = page.items || [];
        if (!more.length) { total = offset + items.length; break; }
        items = items.concat(more);
      }
      // 翻页期间新出的图会把后面的整体往后挤，按 id 去重，免得同一张出现两回
      const seen = new Set(histImgs.map(x => x.id));
      fresh = items.filter(im => !seen.has(im.id));
      histImgs = reset ? items : histImgs.concat(fresh);
      histTotal = total;
      if (!items.length) histTotal = histImgs.length;   // 后端说没了就收口，别一直往后要
    } catch (e) {
      histLoading = false;
      syncHistMore();
      if (reset) hist.innerHTML = `<div class="note err">历史没取到：${esc(e.message)}</div>`;
      else toast('下一页没取到：' + e.message, 'err');
      return;
    }
    histLoading = false;
    paintHistory(reset ? histImgs : fresh, !reset);
  }

  function loadMore() {
    if (histLoading || !hasMoreHist()) return Promise.resolve();
    return loadHistory(false);
  }

  // 一页没铺满容器（窗口高、条数少）时主动往后取，直到能滚起来或取完
  async function fillHistPane() {
    for (let i = 0; i < 20; i++) {
      if (histLoading || !hasMoreHist()) return;
      if (histPane.scrollHeight > histPane.clientHeight + 8) return;
      const before = histImgs.length;
      await loadMore();
      if (histImgs.length === before) return;   // 没拿到新条就别空转
    }
  }

  // 历史页滚到离底不远就自动要下一页；「加载更多」按钮留着给键盘 / 触控兜底。
  // 「回到顶部」也跟着滚动出现：翻过一屏才给，别在顶部白占一块地方。
  function syncHistTop() {
    histTop.classList.toggle('hidden', histPane.scrollTop < 320);
  }
  histPane.addEventListener('scroll', () => {
    syncHistTop();
    if (!hasMoreHist()) return;
    if (histPane.scrollTop + histPane.clientHeight >= histPane.scrollHeight - 160) loadMore();
  });
  histTop.onclick = () => histPane.scrollTo({ top: 0, behavior: 'smooth' });
  histMore.onclick = () => loadMore();

  // 框里写什么就送什么：不拼风格词、不过模型；宽高按后端口径对齐后一起送出去。
  // 选了模板就把它的模型 / 采样参数一起带上，不然出图仍是全局那套参数
  genBtn.onclick = async () => {
    const p = promptBox.value.trim();
    if (!p) { toast('先写一条提示词', 'err'); promptBox.focus(); return; }
    wIn.value = clampSize(wIn.value, 1024);
    hIn.value = clampSize(hIn.value, 576);
    sizePicker.mark();
    rememberOpts();
    paintSummary();
    const picked = wfEntry(plWf);
    const dft = picked.defaults || {};
    const opts = {
      width: +wIn.value,
      height: +hIn.value,
      count: plCount,
      workflow: picked.workflow || '',
      ckpt: dft.ckpt || '',
      steps: dft.steps,
      cfg: dft.cfg,
      sampler: dft.sampler || '',
      scheduler: dft.scheduler || '',
      // 只用于历史回看：当时选的模板名与画面比例（出图本身不读这两项）
      wfName: plWf,
      ratio: litRatio(),
      // 种子模式：只换主段 / 全段同种子（worker 组装完图后按它落种子）
      seedMode: plSeedMode,
    };
    if (!await submitTask(p, opts, genBtn)) return;   // 提交失败：提示词留着，别清
    promptBox.value = '';                             // 提交完就清空，接着写下一条
    promptBox.focus();
    toast('已提交，出图中 · 可以接着写下一条', 'ok');
  };
  // 手机上键盘一弹，可视高度会少一截：把「出图」按钮滚进可视区，别让它埋在键盘后面
  promptBox.addEventListener('focus', () => {
    if (window.innerWidth > 720) return;
    setTimeout(() => {
      const vv = window.visualViewport;
      const visibleBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
      const over = genBtn.getBoundingClientRect().bottom + 12 - visibleBottom;
      if (over > 0) makePane.scrollBy({ top: over, behavior: 'smooth' });
    }, 300);
  });
  // Ctrl / ⌘ + Enter 直接出图，回车仍然正常换行；↑ / ↓ 翻提示词历史
  promptBox.onkeydown = e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); genBtn.click(); return; }
    if (e.key === 'ArrowUp' && promptHist.length && (phIdx >= 0 || !promptBox.value.trim())) {
      e.preventDefault();                             // 空框按 ↑ 调出上一条，再按往前翻
      phIdx = Math.min(promptHist.length - 1, phIdx + 1);
      promptBox.value = promptHist[phIdx];
      promptBox.setSelectionRange(promptBox.value.length, promptBox.value.length);
    } else if (e.key === 'ArrowDown' && phIdx >= 0) {
      e.preventDefault();
      phIdx -= 1;
      promptBox.value = phIdx >= 0 ? promptHist[phIdx] : '';
    }
  };

  // 进入页面时重取一页历史（别处删过图、上次离开后又出的图都对得上），并接回还在跑的任务：
  // 这样切出去再切回来，「出图中」那几条不会凭空消失
  resumeFn = () => {
    studioActive = true;
    // 先问一次进行中的任务再拉历史：历史里要把「正在出的那一批」过滤掉，
    // 不然同一批会在任务行和历史里各出现一次
    pollPending()
      .then(() => {
        if (pendings.length) startPendTimer();
        return loadHistory(true)
          // 宽屏时右栏比 tab 页高得多，一页铺不满就先补几页，别留着半屏空白
          .then(() => { if (m.classList.contains('wide')) fillHistPane(); });
      })
      .catch(() => { /* 取不到就留上一批，下次进来再试 */ });
    promptBox.focus();   // 进来就能直接写提示词
  };
  pauseFn = () => { studioActive = false; stopPendTimer(); closePop(); };
}

  return {
    mount,
    resume() { if (resumeFn) resumeFn(); },
    pause() { if (pauseFn) pauseFn(); },
    // 设置里改了模板 / 出图方式：让「工作流模板」下拉立刻跟上
    refreshSettings() { if (syncWfFn) syncWfFn(); },
  };
})();
/* ---------- 独立页启动 ---------- */
/* 设置是全局的（后端 data/settings.json）：进来取一次；切回本页再取一次，
   在作品页改完模板 / 出图方式，回到这里立刻生效。 */
async function reloadSettings() {
  try {
    await loadSettings();
    SaStudio.refreshSettings();
  } catch (e) { /* 服务重启时留上一份，别把界面清空 */ }
}

document.addEventListener('DOMContentLoaded', () => {
  APP.lang = localStorage.getItem('sceneatlas.lang') === 'en' ? 'en' : 'zh';
  const opX = $('#opLog [data-oplog-x]');
  if (opX) opX.onclick = () => OpLog.close();
  // 设置就在本页弹：和作品页是同一份 settings.json，改完不用跳页
  const setBtn = $('#btnSettings');
  if (setBtn) setBtn.onclick = openSettings;
  (async () => {
    try { await loadSettings(); } catch (e) { toast('设置没取到：' + e.message, 'err'); }
    SaStudio.mount($('#studioBody'));
    SaStudio.resume();   // 独立页没有「切视图」，进来就开始拉历史 / 接回任务
  })();
  window.addEventListener('focus', reloadSettings);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) reloadSettings(); });
  window.addEventListener('pagehide', () => SaStudio.pause());
});
