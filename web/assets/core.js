/* 场景绘卷 · 通用件
   DOM 小工具 / toast / 弹窗 / 大图预览 / 调用日志 / 尺寸换算 / 全局设置。
   两个页面都引：index.html（作品工作台）与 studio.html（出图台）。
   必须在 app.js / studio.js 之前加载；这里只放与具体业务无关的东西。 */

/* 全局状态：两个页面共用同一份结构，出图台只用 settings / lang */
const APP = {
  settings: null,
  meta: { title: '' },
  book: null,     // 当前打开的作品
  books: [],      // 作品库列表
  chapters: [],
  scenes: [],
  characters: [],
  curChapter: null,
  chapterText: new Map(),   // 章节正文缓存：列表只拿元信息，点开哪章才拉正文
  view: null,      // 右侧面板显示什么：null=默认（有分镜看分镜，没分镜看原文）| 'scenes' | 'text'
  boardSeq: 0,     // 右侧渲染序号：异步填内容时用来丢弃过期结果
  boardChId: null, // 右侧上一次渲染的是哪一章：换章时把滚动条拉回顶部
  curScene: null,
  snips: [],       // 当前章节的「原文选段配图」，和分镜 scenes 是两套
  chapterStats: new Map(), // chapterId -> {scenes, images, snips, snipImages, snipPics}：后端按章汇总
  findTarget: null, // 从搜索结果跳转后，正文里要标亮并滚到的关键词与位置
  urlCache: new Map(),
  latestImg: new Map(),
  busy: false,
  lang: 'en',   // 最终提示词用英文还是中文（中英出图串都存着，只影响拼装与展示）
  charOcc: new Map(),   // 角色出场索引：id -> {count, chapters, hits}
  charSort: 'ord',      // 角色卡排序：ord=按库里顺序，occ=按出场次数
  charUnknownAll: false, // 「未建卡的人物」是否展开全部
  charScan: [],         // 全书扫描到的人物：[{name, count, chapters}]
  charScanSamples: [],  // 扫描用了哪几章，显示给用户看样本范围
  charScanAt: 0,        // 上次扫描的时间戳（库里那条记录的时间）
  charScanMin: 2,       // 扫描结果默认只显示出现 >= N 次的
  closed: false,        // 是否停在空白页（没打开任何作品）：book=null 时侧栏 / 主区换成选书页
};

const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const el = (tag, cls, html) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html != null) n.innerHTML = html;
  return n;
};
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const uid = p => p + '_' + Math.random().toString(36).slice(2, 10);

/* toast：从顶部居中下来，新的压在上面，旧的往下排队。
   action 传 { text, fn } 时多一个可点的按钮（撤销这类操作要用），
   带按钮的活得久一点，并且要把 pointer-events 打开才点得到 */
function toast(msg, kind, action) {
  const root = $('#toastRoot');
  const t = el('div', 'toast' + (kind ? ' ' + kind : '') + (action ? ' has-act' : ''));
  // 图标用字符，不引外部图标库；没指定类型时给一个中性的小圆点
  const ico = kind === 'ok' ? '✓' : kind === 'err' ? '!' : 'i';
  t.innerHTML = `<i class="toast-ico" aria-hidden="true">${ico}</i><span class="toast-msg">${esc(msg)}</span>`;
  t.setAttribute('role', kind === 'err' ? 'alert' : 'status');   // 读屏软件也能听得到
  // 新的插到最上面时，老的那几条会整体下移一格。先量下原来的位置，
  // 插完再按差值补一段位移，看起来是「被挤下去」，而不是突然跳一下
  const shift = new Map();
  Array.from(root.children).forEach(n => shift.set(n, n.getBoundingClientRect().top));
  root.prepend(t);
  // 最多留 4 条：连着点几下别把界面占满（这会儿最后一条就是最早的那条）
  while (root.children.length > 4) root.lastElementChild.remove();
  Array.from(root.children).forEach(n => {
    if (!shift.has(n) || !n.animate) return;
    // 自己还在进场 / 退场的别去动，动画中量出来的位置本来就不准
    if (n.getAnimations && n.getAnimations().some(a => a.playState === 'running')) return;
    const dy = shift.get(n) - n.getBoundingClientRect().top;
    if (!dy) return;
    n.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }],
      { duration: 180, easing: 'cubic-bezier(.16,.84,.44,1)' });
  });
  let gone = false;
  function dismiss() {
    if (gone) return;
    gone = true;
    t.style.pointerEvents = 'none';
    t.classList.add('leaving');
    setTimeout(() => t.remove(), 200);
  }
  if (action) {
    const btn = el('button', 'toast-act', esc(action.text || '撤销'));
    btn.onclick = () => {
      if (action.fn) action.fn();
      dismiss();
    };
    t.appendChild(btn);
  }
  setTimeout(dismiss, action ? 6000 : 2800);
  return t;   // 需要提前收掉的调用方自己 remove
}

/* 设置以后端为准（密钥不出服务端），这里只保留一份结构兜底 */
const DEFAULT_SETTINGS = () => ({
  llm: { baseUrl: '', apiKey: '', model: '', hasKey: false, concurrency: 2, prompts: {} },
  // 画风：每种画风各存一份 { style, styleZh, negative }，默认值由后端 config.STYLE_PRESETS 下发
  stylePreset: 'film',
  stylePresets: {},
  style: '',
  styleZh: '',
  image: {
    provider: 'comfyui',
    comfyUrl: 'http://127.0.0.1:8188',
    comfyHeaders: {},   // 自定义请求头：{ 名: 值 }，给挂了认证的反代用
    ckpt: '',
    width: 1024,
    height: 576,
    steps: 28,
    cfg: 7,
    sampler: 'dpmpp_2m',
    scheduler: 'karras',
    negative: '',
    workflow: '',
    openai: { baseUrl: '', apiKey: '', model: '', size: '1024x1024', hasKey: false },
  },
});

/* 全局设置以后端 data/settings.json 为准（密钥不出服务端）：
   作品页和出图台读的是同一份，任何页面都靠它拿工作流模板 / 出图后端。 */
async function loadSettings() {
  try {
    APP.settings = await API.getSettings();
  } catch (e) {
    APP.settings = DEFAULT_SETTINGS();   // 结构兜底，界面不至于整片空白
    throw e;
  }
  APP.settings.llm = Object.assign(DEFAULT_SETTINGS().llm, APP.settings.llm || {});
  APP.settings.image = Object.assign(DEFAULT_SETTINGS().image, APP.settings.image || {});
  APP.settings.image.openai = Object.assign(DEFAULT_SETTINGS().image.openai, APP.settings.image.openai || {});
  return APP.settings;
}

function fmtWhen(ts) {
  if (!ts) return '—';
  const diff = (Date.now() - ts) / 1000;
  if (diff < 60) return '刚刚';
  if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
  if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前';
  const d = new Date(ts);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

// 出图耗时：毫秒进，人话出。10 秒内留一位小数（3.2s 和 3.8s 看得出差别），
// 再长就取整，超过一分钟换成「X 分 Y 秒」——历史里一行放得下，扫一眼也有量级感
function fmtDur(ms) {
  const n = +ms;
  if (!(n > 0)) return '';
  if (n < 1000) return Math.max(1, Math.round(n)) + 'ms';
  const s = n / 1000;
  if (s < 10) return s.toFixed(1) + 's';
  if (s < 60) return Math.round(s) + 's';
  return `${Math.floor(s / 60)} 分 ${Math.round(s % 60)} 秒`;
}

/* 出图预览：滚轮以鼠标位置为锚点缩放，放大后按住拖动平移，双击切换，Esc/×/点空白关闭。
   多张时（一批出图 / 历史里的一次提交）可以左右翻看：两侧箭头、← → 键、左右滑动都行 */
function previewImage(url, caption) {
  openPreview([{ url, caption }], 0);
}

function previewImages(items, index) {
  const shots = (items || [])
    .map(x => (typeof x === 'string' ? { url: x, caption: '' } : x))
    .filter(x => x && x.url);
  if (!shots.length) return;
  openPreview(shots, Math.min(shots.length - 1, Math.max(0, Number(index) || 0)));
}

function openPreview(shots, startIdx) {
  const many = shots.length > 1;
  const mask = el('div', 'img-preview');
  const stage = el('div', 'img-preview-stage');
  const img = el('img', 'img-preview-img');
  img.draggable = false;
  stage.appendChild(img);

  const close = el('button', 'img-preview-x', '×');
  close.title = '关闭（Esc）';
  const tools = el('div', 'img-preview-tools');
  const smaller = el('button', '', '−');
  const pct = el('button', 'pct', '100%');
  const bigger = el('button', '', '+');
  smaller.title = '缩小';
  bigger.title = '放大';
  pct.title = '点击复位';
  tools.append(smaller, pct, bigger);
  mask.append(stage, tools, close);

  // 多张才给翻看控件：两侧箭头 + 左上角「第几张 / 共几张」
  const prev = el('button', 'img-preview-step prev', '‹');
  const next = el('button', 'img-preview-step next', '›');
  const counter = el('div', 'img-preview-count');
  prev.title = '上一张（←）';
  next.title = '下一张（→）';
  prev.onclick = () => go(-1);
  next.onclick = () => go(1);
  if (many) mask.append(prev, next, counter);

  // 箭头默认贴屏幕边缘，竖图/宽屏下离图太远；按图片实际显示宽度往里挪，
  // 始终挨着图片两侧（14px 是贴边兜底，图片铺满宽度时就是这个值）
  const STEP_W = 44, STEP_GAP = 12;
  function placeSteps() {
    if (!many) return;
    const sw = stage.clientWidth;
    const w = img.offsetWidth || sw;   // offsetWidth 不受 transform 缩放影响
    const inset = Math.max(14, Math.round((sw - w) / 2 - STEP_W - STEP_GAP));
    prev.style.left = inset + 'px';
    next.style.right = inset + 'px';
  }
  img.addEventListener('load', placeSteps);

  const MIN = 0.1, MAX = 8;   // 100% 是「铺满可视区」的原始尺寸，往下还能缩到 10%
  let scale = 1, tx = 0, ty = 0;

  // 把位移收进有效范围，避免放大后图片被拖出可视区；
  // 缩到 1 倍以下时图片比舞台小，maxX/maxY 归零，等于自动居中
  function clamp() {
    const maxX = Math.max(0, (img.clientWidth * scale - stage.clientWidth) / 2);
    const maxY = Math.max(0, (img.clientHeight * scale - stage.clientHeight) / 2);
    tx = Math.min(maxX, Math.max(-maxX, tx));
    ty = Math.min(maxY, Math.max(-maxY, ty));
  }
  function apply() {
    img.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    pct.textContent = Math.round(scale * 100) + '%';
    stage.style.cursor = scale > 1 ? 'grab' : 'zoom-in';
  }
  // 以舞台内某点为中心缩放：px/py 是该点相对舞台中心的偏移
  function zoomTo(next, px = 0, py = 0) {
    next = Math.min(MAX, Math.max(MIN, next));
    if (Math.abs(next - scale) < 1e-4) return;
    tx = px - (px - tx) * next / scale;
    ty = py - (py - ty) * next / scale;
    scale = next;
    clamp();
    apply();
  }
  function anchorAt(e) {
    const r = stage.getBoundingClientRect();
    return [e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2];
  }

  // 滚轮缩放：以鼠标所在位置为锚点（触控板捏合会带 ctrlKey，步长放大些）
  stage.addEventListener('wheel', e => {
    e.preventDefault();
    const k = e.ctrlKey ? 0.01 : 0.0022;
    const [px, py] = anchorAt(e);
    zoomTo(scale * Math.exp(-e.deltaY * k), px, py);
  }, { passive: false });

  // 指针集合：单指拖动平移，双指捏合缩放（捏合时两指中点同时负责平移）
  const pointers = new Map();          // pointerId -> 最新坐标
  let drag = null, pinch = null, moved = false;
  let swipe = null;                    // 原尺寸下横向滑动换图用的起点

  // 当前两指的距离，以及中点相对舞台中心的偏移
  function pinchInfo() {
    const [a, b] = [...pointers.values()];
    const r = stage.getBoundingClientRect();
    return {
      dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      px: (a.x + b.x) / 2 - (r.left + r.width / 2),
      py: (a.y + b.y) / 2 - (r.top + r.height / 2),
    };
  }

  stage.addEventListener('pointerdown', e => {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    stage.setPointerCapture(e.pointerId);
    moved = false;                       // 每次按下先清掉上次拖拽标记
    if (pointers.size === 2) {
      // 双指捏合开始：记下起始距离，以及中点指尖下的那个像素点（缩放/平移时让它跟住中点）
      drag = null; swipe = null;
      moved = true;                      // 捏合不当作「点空白关闭」
      const { dist, px, py } = pinchInfo();
      pinch = { dist, scale, ux: (px - tx) / scale, uy: (py - ty) / scale };
    } else if (pointers.size === 1 && scale > 1) {
      drag = { x: e.clientX, y: e.clientY, tx, ty };
      stage.classList.add('dragging');
    } else if (pointers.size === 1 && many) {
      swipe = { x: e.clientX, y: e.clientY };   // 没放大：允许左右滑动换图
    }
  });

  stage.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pinch && pointers.size >= 2) {
      const { dist, px, py } = pinchInfo();
      scale = Math.min(MAX, Math.max(MIN, pinch.scale * dist / pinch.dist));
      tx = px - pinch.ux * scale;
      ty = py - pinch.uy * scale;
      clamp(); apply();
      return;
    }
    if (swipe) {
      const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
      // 横向拉出足够距离且明显压过纵向，才当作「翻一张」，免得轻微滑动就跳图
      if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        moved = true;
        swipe = null;
        go(dx < 0 ? 1 : -1);
      }
      return;
    }
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) moved = true;
    tx = drag.tx + dx;
    ty = drag.ty + dy;
    clamp(); apply();
  });

  const endPointer = e => {
    pointers.delete(e.pointerId);
    swipe = null;
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 1) {
      // 捏合后剩一根手指：以它当前位置作为新起点，避免画面跳一下
      const p = [...pointers.values()][0];
      drag = scale > 1 ? { x: p.x, y: p.y, tx, ty } : null;
    } else if (!pointers.size) {
      drag = null;
      stage.classList.remove('dragging');
    }
  };
  stage.addEventListener('pointerup', endPointer);
  stage.addEventListener('pointercancel', endPointer);

  // 双击：已放大则复位到 100%，缩小时先回到 100%，原尺寸时放大 2 倍
  stage.addEventListener('dblclick', e => {
    if (scale !== 1) { zoomTo(1); return; }
    const [px, py] = anchorAt(e);
    zoomTo(2, px, py);
  });

  smaller.onclick = () => zoomTo(scale / 1.5);
  bigger.onclick = () => zoomTo(scale * 1.5);
  pct.onclick = () => zoomTo(1);

  // 换图：缩放归位，顺手预载前后两张，翻的时候不用等它转圈
  let idx = startIdx;
  function show(i) {
    idx = (i + shots.length) % shots.length;
    img.src = shots[idx].url;
    img.alt = shots[idx].caption || '';
    scale = 1; tx = 0; ty = 0;
    apply();
    if (many) {
      counter.textContent = `${idx + 1} / ${shots.length}`;
      [1, -1].forEach(d => {
        const n = shots[(idx + d + shots.length) % shots.length];
        if (n && n.url) new Image().src = n.url;
      });
    }
  }
  function go(d) { if (many) show(idx + d); }

  const onKey = e => {
    if (e.key === 'Escape') { done(); return; }
    if (e.key === 'ArrowLeft') { go(-1); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { go(1); e.preventDefault(); }
  };
  // 老版 iOS Safari 会抢双指手势去缩放整页，预览期间挡掉（配合 CSS 的 touch-action: none）
  const noPagePinch = e => e.preventDefault();
  document.addEventListener('gesturestart', noPagePinch);
  window.addEventListener('resize', placeSteps);
  function done() {
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('gesturestart', noPagePinch);
    window.removeEventListener('resize', placeSteps);
    mask.remove();
  }
  // 点空白处关闭；拖拽松手后浏览器会补一次 click，用 moved 忽略掉
  mask.onclick = e => {
    if (moved) return;
    if (e.target === mask || e.target === stage) done();
  };
  close.onclick = done;
  document.addEventListener('keydown', onKey);
  document.body.appendChild(mask);
  show(startIdx);
}

/* 调用过程面板：后端把每一段 / 每一批模型请求写进日志，这里轮询贴出来 */
const OpLog = (() => {
  function box() { return $('#opLog'); }

  // 限制在视口内：左右上下都留 4px 的边，窗口比面板还小时贴左上角
  function clamp(b, l, t) {
    const r = b.getBoundingClientRect();
    const maxL = Math.max(4, window.innerWidth - r.width - 4);
    const maxT = Math.max(4, window.innerHeight - r.height - 4);
    return [Math.min(Math.max(4, l), maxL), Math.min(Math.max(4, t), maxT)];
  }

  /* 按住标题栏拖动面板：首次拖动时把 right/bottom 定位换算成 left/top */
  function initDrag() {
    const b = box();
    const head = b.querySelector('.op-log-head');
    if (!head || head.dataset.dragReady) return;   // 只绑一次
    head.dataset.dragReady = '1';
    let dx = 0, dy = 0, dragging = false;

    head.addEventListener('pointerdown', e => {
      if (e.button !== 0 || e.target.closest('button')) return;   // 关闭按钮不参与拖动
      const r = b.getBoundingClientRect();
      b.style.left = r.left + 'px';
      b.style.top = r.top + 'px';
      b.style.right = 'auto';
      b.style.bottom = 'auto';
      dx = e.clientX - r.left;
      dy = e.clientY - r.top;
      dragging = true;
      head.setPointerCapture(e.pointerId);
      b.classList.add('dragging');
      e.preventDefault();
    });

    head.addEventListener('pointermove', e => {
      if (!dragging) return;
      const [l, t] = clamp(b, e.clientX - dx, e.clientY - dy);
      b.style.left = l + 'px';
      b.style.top = t + 'px';
    });

    const end = e => {
      if (!dragging) return;
      dragging = false;
      b.classList.remove('dragging');
      if (head.hasPointerCapture(e.pointerId)) head.releasePointerCapture(e.pointerId);
    };
    head.addEventListener('pointerup', end);
    head.addEventListener('pointercancel', end);

    // 拖动过之后再缩窗口，把面板拉回可视区域，别飘到屏幕外
    window.addEventListener('resize', () => {
      if (!b.style.left) return;
      const [l, t] = clamp(b, parseFloat(b.style.left), parseFloat(b.style.top));
      b.style.left = l + 'px';
      b.style.top = t + 'px';
    });
  }

  function open(title) {
    const b = box();
    initDrag();
    b.querySelector('.op-log-title').textContent = title || '调用过程';
    b.querySelector('.op-log-body').innerHTML = '';
    b.classList.remove('hidden');
  }
  function add(line) {
    const b = box();
    if (b.classList.contains('hidden')) return;
    const body = b.querySelector('.op-log-body');
    body.appendChild(el('div', 'op-log-line', esc(line)));
    body.scrollTop = body.scrollHeight;
    const p = $('#progress');   // 作品页才有这条进度条，出图台没有
    if (p && !p.classList.contains('hidden')) {
      p.querySelector('.ptext').textContent = String(line).replace(/^\d\d:\d\d:\d\d · /, '').slice(0, 56);
    }
  }
  function clear() { box().querySelector('.op-log-body').innerHTML = ''; }
  function close() { box().classList.add('hidden'); }
  return { open, add, clear, close };
})();

function watchExtractLog(key, title) {
  OpLog.open(title);
  let alive = true;
  let seen = 0;
  const drain = async () => {
    try {
      const r = await API.extractLog(key);
      if (r.lines.length < seen) { seen = 0; OpLog.clear(); }  // 后端换了一轮请求
      for (; seen < r.lines.length; seen++) OpLog.add(r.lines[seen]);
    } catch (e) { /* 服务重启 / 首次还没建日志，忽略 */ }
  };
  (async () => {
    while (alive) {
      await drain();
      await new Promise(res => setTimeout(res, 500));
    }
  })();
  return { stop: async () => { alive = false; await drain(); } };
}

async function copyText(text) {
  const t = String(text || '').trim();
  if (!t) { toast('这条是空的，没东西可复制', 'err'); return; }
  try {
    await navigator.clipboard.writeText(t);
    toast('已复制', 'ok');
    return;
  } catch (e) { /* 非安全上下文走下面的兜底 */ }
  const ta = el('textarea');
  ta.value = t;
  ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    toast('已复制', 'ok');
  } catch (e2) {
    toast('复制失败，手动选中吧', 'err');
  }
  ta.remove();
}

/* ---- 尺寸档位 / 画面比例：设置页与「自定义出图」共用 ----
   按「总像素面积」换算，不按长边算——比例越极端，长边折算掉的像素越多，画质越差。
   1K≈1MP、2K≈2MP、4K≈4MP；基准用 SDXL 常用桶（Flux / Krea 同为 1MP 训练桶），
   换档时按面积等比缩放边长，档位算出来的值对齐到 64（这些桶本来就按 64 排的）。
   手填 / 模板带过来的宽高只对齐 8：潜在空间按 8 分块就够跑，按 64 钳会把
   模板里的 1088×1928 偷偷改成 1088×1920。
   只是帮用户算数，宽高仍是那两个输入框说了算；手改宽高后 chip 会按实际值重新点亮。 */
const SIZE_BASE = {
  '1:1': [1024, 1024],
  '4:3': [1152, 896], '3:4': [896, 1152],
  '16:9': [1344, 768], '9:16': [768, 1344],
  '3:2': [1216, 832], '2:3': [832, 1216],
  '21:9': [1536, 640],
};
const SIZE_RATIOS = Object.keys(SIZE_BASE);   // 比例 chip 的顺序就按这个来
// 档位换算用的对齐：按 64 取整，出来的正好是 SDXL / Flux 常用的那些桶
const snap64 = v => Math.max(64, Math.round(v / 64) * 64);
// 用户填 / 模板带过来的宽高只对齐 8：GPU 侧的潜在空间按 8 分块，8 的倍数都能跑。
// 以前按 64 对齐会把模板默认的 1088×1928 改成 1088×1920——尺寸、比例都不是作者定的那个了
const snap8 = v => Math.max(8, Math.round(v / 8) * 8);
// 宽高统一钳在 256-2048 并补齐 8 的倍数，和后端 _custom_opts 的口径一致
const clampSize = (v, dflt) => Math.min(2048, Math.max(256, snap8(+v || dflt)));
const ratioVal = key => {
  const p = key.split(':');
  return (+p[0] || 1) / (+p[1] || 1);
};
// edge 传 1024 / 2048 / 4096：面积预算分别是 1K 的 1 / 2 / 4 倍，边长按 √倍数 缩放后再对齐 64
function sizeByPreset(edge, key) {
  const base = SIZE_BASE[key] || SIZE_BASE['1:1'];
  const s = Math.sqrt(edge / 1024) || 1;
  return { w: snap64(base[0] * s), h: snap64(base[1] * s) };
}
// 给「档位 chips + 比例 chips + 宽高输入框」挂上联动；返回 mark，改完宽高想重算 chip 时用
function bindSizePicker({ tierBox, ratioBox, wIn, hIn }) {
  const tierChips = [...tierBox.querySelectorAll('.chip')];
  const ratioChips = [...ratioBox.querySelectorAll('.chip')];
  // chip 点亮：尺寸正好等于某个「档位 × 比例」时两边都亮；档位始终按当前总像素离哪档预算最近来亮，
  // 比例要误差 2% 内才算命中，手填的自定义尺寸就不会被误标成某个比例
  function markSizePreset() {
    const w = +wIn.value || 0;
    const h = +hIn.value || 0;
    const area = w * h;
    const r = h > 0 ? w / h : 0;
    let hitTier = null;
    let hitRatio = null;
    tierChips.forEach(tb => ratioChips.forEach(rb => {
      const size = sizeByPreset(+tb.dataset.edge, rb.dataset.ratio);
      if (size.w === w && size.h === h) { hitTier = tb; hitRatio = rb; }
    }));
    // 档位预算 = edge × 1024，即 1K 1.05MP / 2K 2.1MP / 4K 4.2MP
    const nearTier = area > 0
      ? tierChips.reduce((a, b) =>
          Math.abs(Math.log(+b.dataset.edge * 1024 / area)) < Math.abs(Math.log(+a.dataset.edge * 1024 / area)) ? b : a)
      : tierChips[0];
    let bestRatio = null;
    let bestDiff = Infinity;
    ratioChips.forEach(rb => {
      const diff = r > 0 ? Math.abs(ratioVal(rb.dataset.ratio) - r) / r : Infinity;
      if (diff < bestDiff) { bestDiff = diff; bestRatio = rb; }
    });
    const ratioOn = hitRatio || (bestDiff <= 0.02 ? bestRatio : null);
    tierChips.forEach(b => b.classList.toggle('on', b === (hitTier || nearTier)));
    ratioChips.forEach(b => b.classList.toggle('on', b === ratioOn));
  }
  // 点比例时档位取点亮的那个（档位总会亮）；点档位时比例取点亮的，没亮就按当前宽高取最接近的
  function litRatioKey() {
    const on = ratioBox.querySelector('.chip.on');
    if (on) return on.dataset.ratio;
    const r = (+wIn.value || 1) / (+hIn.value || 1);
    return ratioChips.reduce((a, b) =>
      Math.abs(ratioVal(b.dataset.ratio) - r) < Math.abs(ratioVal(a.dataset.ratio) - r) ? b : a).dataset.ratio;
  }
  const applySizePreset = (edge, key) => {
    const size = sizeByPreset(edge, key);
    wIn.value = size.w;
    hIn.value = size.h;
    markSizePreset();
  };
  tierChips.forEach(b => {
    b.onclick = () => applySizePreset(+b.dataset.edge, litRatioKey());
  });
  ratioChips.forEach(b => {
    b.onclick = () => {
      const onTier = tierBox.querySelector('.chip.on');
      applySizePreset(onTier ? +onTier.dataset.edge : 1024, b.dataset.ratio);
    };
  });
  [wIn, hIn].forEach(el => el.addEventListener('input', markSizePreset));
  markSizePreset();
  return { mark: markSizePreset };
}

/* ============ 弹窗 ============ */
/* opts.locked = true：强制弹窗。点遮罩、按 Esc、右上角 × 都关不掉，只能点底部的按钮。
   设置框用它——里面一堆输入框是「改了还没保存」的状态，误点空白就整屏改动全丢，
   所以只留「取消 / 保存」两条出口（取消自己会丢，那是明说的）。 */
let modalStack = [];
function openModal(title, html, buttons = [], size, opts = {}) {
  const locked = !!opts.locked;
  const mask = el('div', 'modal-mask' + (locked ? ' locked' : ''));
  const box = el('div', 'modal' + (size ? ' ' + size : ''));
  box.innerHTML = `
    <div class="modal-head"><h3>${esc(title)}</h3>${locked ? '' : '<button class="icon-btn" data-x aria-label="关闭">×</button>'}</div>
    <div class="modal-body">${html}</div>
    <div class="modal-foot"></div>`;
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', locked ? 'true' : 'false');
  const foot = box.querySelector('.modal-foot');
  buttons.forEach(b => {
    const btn = el('button', 'btn' + (b.danger ? ' danger' : b.primary ? ' primary' : ' ghost'), esc(b.text));
    btn.onclick = () => b.act(box);
    foot.appendChild(btn);
  });
  const xBtn = box.querySelector('[data-x]');
  if (xBtn) xBtn.onclick = () => closeModal();
  mask.appendChild(box);
  // 强制弹窗不给「点空白关闭」这条路：遮罩上什么都不绑
  if (!locked) mask.onclick = e => { if (e.target === mask) closeModal(); };
  $('#modalRoot').appendChild(mask);
  modalStack.push(mask);
  document.addEventListener('keydown', escClose);
  return box;
}
function escClose(e) {
  if (e.key !== 'Escape') return;
  // 大图预览盖在弹窗上时，Esc 只关预览，别顺手把底下的弹窗也关掉
  if (document.querySelector('.img-preview')) return;
  // 栈顶是强制弹窗时 Esc 不生效；底下的普通弹窗更不能顺带关掉
  const top = modalStack[modalStack.length - 1];
  if (top && top.classList.contains('locked')) return;
  closeModal();
}
/* 关弹窗：不传参就关最上面那层（Esc / × 用）；传了元素就只关它自己那层——
   按钮的 act 一律收到自己的 box，这样即使下面还叠着一层（设置 → 模板库），
   点「保存」关掉的也是设置自己，不会把别人的弹窗顺手收掉。 */
function closeModal(node) {
  let mask = null;
  if (node && node.nodeType === 1) {
    mask = node.classList.contains('modal-mask') ? node : (node.closest ? node.closest('.modal-mask') : null);
  }
  if (mask && modalStack.indexOf(mask) >= 0) {
    modalStack.splice(modalStack.indexOf(mask), 1);
    mask.remove();
  } else {
    mask = modalStack.pop();
    if (mask) mask.remove();
  }
  if (!modalStack.length) document.removeEventListener('keydown', escClose);
}
/* 一次收掉整摞弹窗：从角色库点进出场片段后跳原文，那层也别留着挡视线 */
function closeAllModals() {
  while (modalStack.length) closeModal();
}
/* 统一确认框：替换原生 confirm，和全站一个样式；Esc / 点遮罩 / 「取消」都能退 */
function confirmModal(title, text, okText, onOk, danger) {
  openModal(title, `<p class="confirm-text">${esc(text)}</p>`, [
    { text: '取消', act: closeModal },
    { text: okText || '确定', danger: !!danger, act: () => { closeModal(); if (onOk) onOk(); } },
  ]);
}

/* ============ 一级切换 ============ */
/* 作品 / 出图台是两个独立页面：顶栏那条下拉选哪项就跳到哪一页。
   两个页面共用这一处绑定，各自的 HTML 里把当前页设成 selected 即可。 */
(function bindModeSelect() {
  const bind = () => {
    const sel = $('#modeNav');
    if (!sel) return;
    sel.onchange = () => { location.href = sel.value; };
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();

/* ============ 设置：保存 / 语言 ============ */
/* 设置本体在 settings.js 的弹窗里改，这里只放两页都要用的读写与语言判断 */
async function saveSettings() {
  const saved = await API.saveSettings(APP.settings);
  APP.settings.llm = Object.assign(APP.settings.llm, saved.llm || {});
  APP.settings.image.openai = Object.assign(APP.settings.image.openai, (saved.image || {}).openai || {});
  // 出图台开着时让「工作流模板」下拉跟上新存的模板（作品页没有 SaStudio，跳过）
  if (typeof SaStudio !== 'undefined') SaStudio.refreshSettings();
}

function isZh() { return APP.lang === 'zh'; }

/* 语言开关现在在「设置 → 提示词 / 风格词」页里，弹窗没开时这里只是空跑 */
function syncLangSwitch() {
  $$('#setLang button').forEach(b => b.classList.toggle('on', b.dataset.lang === APP.lang));
  const tag = $('#finalPromptLang');
  if (tag) tag.textContent = isZh() ? '中文' : 'EN';
}
