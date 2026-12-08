/* 应用主逻辑 */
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
  mode: 'work',         // 一级视图：work=作品工作台 | studio=出图台（不挂作品）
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

/* toast：action 传 { text, fn } 时多一个可点的按钮（撤销这类操作要用），
   带按钮的 toast 活得久一点，并且要把 pointer-events 打开才点得到 */
function toast(msg, kind, action) {
  const t = el('div', 'toast' + (kind ? ' ' + kind : '') + (action ? ' has-act' : ''), esc(msg));
  $('#toastRoot').appendChild(t);
  if (action) {
    const btn = el('button', 'toast-act', esc(action.text || '撤销'));
    btn.onclick = () => {
      if (action.fn) action.fn();
      t.remove();
    };
    t.appendChild(btn);
  }
  const life = action ? 6000 : 2600;
  setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .25s'; }, life);
  setTimeout(() => t.remove(), life + 350);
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

/* ============ 启动 ============ */
async function boot() {
  APP.lang = localStorage.getItem('sceneatlas.lang') === 'en' ? 'en' : 'zh';   // 默认中文，选过 EN 的沿用
  syncLangSwitch();
  try {
    APP.settings = await API.getSettings();
  } catch (e) {
    APP.settings = DEFAULT_SETTINGS();
    showFatal(e.message);
  }
  APP.settings.llm = Object.assign(DEFAULT_SETTINGS().llm, APP.settings.llm || {});
  APP.settings.image = Object.assign(DEFAULT_SETTINGS().image, APP.settings.image || {});
  APP.settings.image.openai = Object.assign(DEFAULT_SETTINGS().image.openai, APP.settings.image.openai || {});

  APP.meta = await Store.getMeta('meta', { title: '' }) || { title: '' };
  try {
    await refreshBooks();
  } catch (e) {
    // 后端没升级时降级为单作品模式，不阻断启动
    APP.books = [];
    APP.book = null;
  }
  await loadBookData();

  render();
  renderBookSwitch();
  // 上次是自己关掉作品的（停在空白页），进来就别再把导入框弹到脸上
  if (!APP.chapters.length && !APP.closed) setTimeout(openImport, 300);
}

/* 读取当前作品的全部数据（切换作品后就靠它整体换血） */
async function loadBookData() {
  if (!APP.book) { clearBookData(); return; }   // 空白页：没有书可读，清干净就完事
  APP.characters = await Store.all('characters');
  // 只取章节元信息，正文等真正要看那一章时再拉，避免整本小说一次性灌进浏览器
  APP.chapters = (await Store.listChapters()).sort((a, b) => a.idx - b.idx);
  APP.chapterText.clear();
  APP.view = null;     // 换书 / 换内容后回到默认展示
  APP.boardChId = null;   // 下次渲染必定算换章，滚动位置跟着回顶
  APP.scenes = await Store.all('scenes');
  APP.chapterStats = new Map();   // 章节统计跟着书走：换书先清空，接口回来再重绘侧栏
  refreshChapterStats();          // 不 await：统计晚一点到，别拖慢首屏
  APP.curChapter = APP.chapters[0] || null;
  restoreChapter();
  APP.curScene = null;
  APP.urlCache.clear();
  APP.findTarget = null;   // 换了作品，上一本书的搜索落点作废
  // 角色相关的内存缓存也跟着书走：出场索引和扫描结果都清掉，扫过的结果在库里，打开角色库时再拉
  APP.charOcc = new Map();
  APP.charScan = [];
  APP.charScanSamples = [];
  APP.charScanAt = 0;
  APP.meta = { title: APP.book ? APP.book.title : (APP.meta.title || '') };
  $('#projTitle').value = APP.meta.title || '';
  $('#projTitle').disabled = false;
  warmChapterText();
}

/* 关闭作品 / 没打开作品时的清场：内存里所有跟着书走的东西都扔掉，界面回到空白页 */
function clearBookData() {
  APP.chapters = [];
  APP.scenes = [];
  APP.characters = [];
  APP.curChapter = null;
  APP.curScene = null;
  APP.chapterText.clear();
  APP.chapterStats = new Map();
  APP.snips = [];
  APP.view = null;
  APP.boardChId = null;
  APP.findTarget = null;
  APP.urlCache.clear();
  APP.charOcc = new Map();
  APP.charScan = [];
  APP.charScanSamples = [];
  APP.charScanAt = 0;
  APP.meta = { title: '' };
  const t = $('#projTitle');
  if (t) { t.value = ''; t.disabled = true; }
}

/* 先把当前章节的正文拉下来，右侧面板一打开就有内容；失败了也不影响用 */
function warmChapterText() {
  if (APP.curChapter) loadChapterContent(APP.curChapter).catch(() => { /* 用的时候会再试一次 */ });
}

/* 取某章正文：内存里没有就向后端要一次，之后挂在对象和缓存上复用 */
async function loadChapterContent(ch) {
  if (!ch) return '';
  if (APP.chapterText.has(ch.id)) return APP.chapterText.get(ch.id);
  const full = await Store.getChapter(ch.id);
  const text = (full && full.content) || '';
  APP.chapterText.set(ch.id, text);
  ch.content = text;   // 附回章节对象，导出/提示词台等地方直接用
  return text;
}

/* 记住每本作品上次读到的章节，切回来时接着看 */
function rememberChapter() {
  if (!APP.book || !APP.curChapter) return;
  try { localStorage.setItem('sceneatlas.ch.' + APP.book.id, APP.curChapter.id); } catch (e) { /* ignore */ }
}

function restoreChapter() {
  if (!APP.book) return;
  let id = null;
  try { id = localStorage.getItem('sceneatlas.ch.' + APP.book.id); } catch (e) { return; }
  const ch = id && APP.chapters.find(c => c.id === id);
  if (ch) APP.curChapter = ch;
}

/* 作品库状态：closed=true 就是「停在空白页」——后端记着这个状态，
   下次进来照旧是空白页，不会自己把上次那本书打开。
   空白页里 APP.book 为 null，但 APP.books 照样有值，用来列可选的作品。 */
async function refreshBooks() {
  const r = await Store.listBooks();
  APP.books = (r && r.books) || [];
  APP.closed = !!(r && r.closed);
  APP.book = APP.closed ? null
    : (APP.books.find(b => b.id === (r && r.current)) || APP.books[0] || null);
}

function renderBookSwitch() {
  const name = APP.book ? APP.book.title : '未打开作品';
  const elName = $('#sideBookName');
  if (elName) elName.textContent = name;
  const badge = $('#bookCount');
  if (badge) badge.textContent = APP.books.length > 1 ? String(APP.books.length) : '';
  const chip = $('#sideBook');
  if (chip) {
    chip.title = APP.book
      ? `当前作品：${name}（共 ${APP.books.length} 本，点击切换）`
      : `还没打开作品（共 ${APP.books.length} 本，点击选一本）`;
  }
  const more = $('.sb-more');
  if (more) more.textContent = APP.book ? '切换 ▾' : '选择 ▾';
  // 没打开作品时：关闭按钮收掉，作品相关的一排按钮除了「导入小说」全部置灰
  const close = $('#btnCloseBook');
  if (close) close.classList.toggle('hidden', !APP.book);
  $$('#workActions button').forEach(b => {
    if (b.id !== 'btnImport') b.disabled = !APP.book;
  });
  const filter = $('#sideFilter');
  if (filter) filter.classList.toggle('hidden', !APP.book);
  renderWelcome();   // 作品列表变了（改名 / 删除 / 新建），空白页上的卡片跟着换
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

function autoBookTitle() {
  const d = new Date();
  return `未命名作品 · ${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

async function saveSettings() {
  const saved = await API.saveSettings(APP.settings);
  APP.settings.llm = Object.assign(APP.settings.llm, saved.llm || {});
  APP.settings.image.openai = Object.assign(APP.settings.image.openai, (saved.image || {}).openai || {});
}

async function reloadChars() {
  APP.characters = await Store.all('characters');
  return APP.characters;
}

/* ============ 渲染 ============ */
function render() {
  renderSidebar();
  renderBoard();
  renderInspector();
  renderWelcome();
}

/* 按章节分组索引：章节多时每次都全量 filter + sort 会明显卡，这里建一次缓存复用 */
let sceneIdx = null, sceneIdxSrc = null, sceneIdxLen = -1;
function scenesOf(chapterId) {
  if (!sceneIdx || sceneIdxSrc !== APP.scenes || sceneIdxLen !== APP.scenes.length) {
    const map = new Map();
    APP.scenes.forEach(s => {
      const arr = map.get(s.chapterId);
      if (arr) arr.push(s); else map.set(s.chapterId, [s]);
    });
    map.forEach(arr => arr.sort((a, b) => a.order - b.order));
    sceneIdx = map; sceneIdxSrc = APP.scenes; sceneIdxLen = APP.scenes.length;
  }
  return sceneIdx.get(chapterId) || [];
}

/* ---- 章节侧栏：滚动分批渲染 ----
   两千多章一次性建满 li 会把主线程堵住（实测「卡一下」的主因），
   这里只渲染当前这一段窗口，滚到上/下边界再补一页；跳章、切书、刷新恢复章节时窗口跟着目标章走。 */
const SIDE_PAGE = 120;                                    // 一页渲染多少章
let sideWin = { start: 0, end: 0, src: null };            // 已渲染区间的 [start, end)
let sideFollowId = null;                                 // 上次窗口跟随的是哪一章
let sideScrollLock = false;                              // 重建 / 补页期间丢掉多余的 scroll 事件

/* 单个章节条目：重建和补页共用同一份模板 */
function chapterItem(ch) {
  const ss = scenesOf(ch.id);
  const st = APP.chapterStats.get(ch.id);
  // 统计走后端接口；接口还没回来（或后端没升级）时按本地场景兜个底
  const nScenes = st ? st.scenes : ss.length;
  const nImgs = st ? st.images : ss.filter(s => s.latestImageId).length;
  const nSnips = st ? st.snipImages || 0 : 0;
  const li = el('li', APP.curChapter && APP.curChapter.id === ch.id ? 'active' : '');
  li.innerHTML = `
    <span class="ci-title">${esc(ch.title)}</span>
    <span class="ci-meta">
      <span>${ch.words} 字</span>
      ${nScenes ? `<span>${nScenes} 场</span>` : ''}
      ${nImgs ? `<span class="done">${nImgs} 图</span>` : ''}
      ${nSnips ? `<span class="snip" title="原文选段配图 ${nSnips} 处 · 共 ${st.snipPics || 0} 张">${nSnips} 配图</span>` : ''}
    </span>`;
  li.onclick = () => gotoChapter(ch);
  return li;
}

/* ---- 章节统计（场 / 已出图分镜 / 配图）----
   走后端 /api/chapters/stats：一次 GROUP BY 拿全本按章汇总，前端不再为几个数字
   去拉整本选段（选段带正文）。出图、抽场景、配图变动后重新拉一次，量很小。
   带 filter 时服务端只返回命中的章，前端拿到的就是最终列表。 */
let statsSeq = 0;    // 连点切书 / 连点筛选时丢弃过期回包
let statsRev = 0;    // 统计每变一次加一，侧栏列表缓存靠它失效
async function refreshChapterStats() {
  const seq = ++statsSeq;
  try {
    const rows = await API.chapterStats(sideFilter);
    if (seq !== statsSeq) return true;
    const map = new Map();
    (rows || []).forEach(r => { if (r && r.chapterId) map.set(r.chapterId, r); });
    APP.chapterStats = map;
    statsRev++;
    renderSidebar();
    return true;
  } catch (e) {
    /* 后端没重启（还没这个接口）就先不更新，条目里的场/图走本地兜底 */
    return false;
  }
}

/* ---- 章节列表筛选：全部 / 有分镜 / 有配图 ----
   只影响侧栏这一列，不动当前章和右侧内容。判定在后端（服务端只回命中的章），
   这里只负责把命中的章按原书顺序铺出来，结果带缓存，重绘不做重复映射。 */
let sideFilter = 'all';
let sideCache = { filter: 'all', chapters: null, chLen: -1, rev: -1, list: null };

function sideChapters() {
  if (sideFilter === 'all') return APP.chapters;
  const c = sideCache;
  // 命中集合来自接口，接口回一次 statsRev 就变一次；换书 / 章节数变化同样要重算
  if (c.filter === sideFilter && c.rev === statsRev
    && c.chapters === APP.chapters && c.chLen === APP.chapters.length) return c.list;
  const list = APP.chapters.filter(ch => APP.chapterStats.has(ch.id));
  sideCache = { filter: sideFilter, chapters: APP.chapters, chLen: APP.chapters.length, rev: statsRev, list };
  return list;
}

function markFilterButtons() {
  $$('#sideFilter button').forEach(b => b.classList.toggle('on', b.dataset.f === sideFilter));
}

/* 切筛选 = 重新问一次后端要列表：请求在路上时旧列表先留着，不闪空 */
function setSideFilter(f) {
  if (sideFilter === f) return;
  const prev = sideFilter;
  sideFilter = f;
  markFilterButtons();
  refreshChapterStats().then(ok => {
    if (ok) return;
    sideFilter = prev;   // 后端没这个接口就别把按钮骗在那儿
    markFilterButtons();
    renderSidebar();
    toast('筛选没取到，后端需要重启一次', 'err');
  });
}

/* 把窗口挪到包含 idx 的那一页；目标已在窗口里就不动，
   免得用户往上翻了几页后再点其中一条，列表被收回成单页 */
function sideWindowTo(list, idx) {
  if (sideWin.src === list && idx >= sideWin.start && idx < sideWin.end) return;
  const len = list.length;
  const start = Math.max(0, Math.min(Math.floor(idx / SIDE_PAGE) * SIDE_PAGE, Math.max(0, len - SIDE_PAGE)));
  sideWin = { start, end: Math.min(len, start + SIDE_PAGE), src: list };
}

/* 滚到底：只在尾部追加，已有条目不动，滚动位置自然不受影响 */
function sideAppendMore() {
  const list = sideChapters();
  const len = list.length;
  if (sideWin.src !== list || sideWin.end >= len) return;
  const to = Math.min(len, sideWin.end + SIDE_PAGE);
  const frag = document.createDocumentFragment();
  for (let i = sideWin.end; i < to; i++) frag.appendChild(chapterItem(list[i]));
  $('#chapterList').appendChild(frag);
  sideWin.end = to;
}

/* 滚到顶：往头部补一页。用 scrollHeight 的增量把 scrollTop 顶回来，
   否则视口里的内容会整体往下跳一屏 */
function sidePrependMore() {
  const list = sideChapters();
  if (sideWin.src !== list || sideWin.start <= 0) return;
  const ul = $('#chapterList');
  const from = Math.max(0, sideWin.start - SIDE_PAGE);
  const before = ul.scrollHeight;
  const frag = document.createDocumentFragment();
  for (let i = from; i < sideWin.start; i++) frag.appendChild(chapterItem(list[i]));
  ul.insertBefore(frag, ul.firstChild);
  sideWin.start = from;
  ul.scrollTop += ul.scrollHeight - before;
}

/* 侧栏滚到边界才补页：一帧最多处理一次，别让 scroll 事件把补页刷成连发。
   顶部阈值取得很小，要求真的滚到最上面，避免跳章后刚定位就往上补一页。 */
function onSideScroll() {
  const list = sideChapters();
  if (sideScrollLock || sideWin.src !== list) return;
  const ul = $('#chapterList');
  const bottom = ul.scrollTop + ul.clientHeight >= ul.scrollHeight - 240;
  const top = ul.scrollTop <= 8 && sideWin.start > 0;
  if (!bottom && !top) return;
  if (bottom && sideWin.end >= list.length) return;
  sideScrollLock = true;
  requestAnimationFrame(() => {
    if (bottom) sideAppendMore(); else sidePrependMore();
    sideScrollLock = false;
  });
}

function renderSidebar() {
  const ul = $('#chapterList');
  const list = sideChapters();
  $('#chapterStats').textContent = APP.chapters.length
    ? `${APP.chapters.length} 章 · ${APP.scenes.length} 场`
    : '';
  // 筛过之后一条都没有：换成「没有符合条件的章节」，别让人以为书没导进来
  const empty = $('#sidebarEmpty');
  empty.classList.toggle('hidden', list.length > 0);
  if (!list.length) {
    empty.innerHTML = !APP.book
      ? '<p>还没有打开作品</p><p class="hint">在右边选一本，或导入新的小说</p>'
      : APP.chapters.length
        ? `<p>没有符合条件的章节</p><p class="hint">${sideFilter === 'scenes' ? '还没有哪一章抽过分镜' : '还没有哪一章出过配图'}</p>`
        : '<p>还没有内容</p><p class="hint">点右上角「导入小说」粘贴或拖入 txt</p>';
  }

  const cur = APP.curChapter;
  if (!list.length) {
    ul.innerHTML = '';
    sideWin = { start: 0, end: 0, src: list };
    sideFollowId = null;
    return;
  }
  const curIdx = cur ? list.findIndex(c => c.id === cur.id) : -1;
  // 只有换书、换筛选、或当前章在筛选结果里变了才让窗口跟着走；
  // 同一章内的重绘保持用户自己滚到的那一段，上/下一章跳到被筛掉的章时也不打断浏览位置
  const follow = sideWin.src !== list || (curIdx >= 0 && sideFollowId !== cur.id);
  if (follow) sideWindowTo(list, Math.max(0, curIdx));
  sideFollowId = cur ? cur.id : null;

  const keepTop = ul.scrollTop;   // 同段重绘（选场景等）别把列表位置弹回顶部
  const frag = document.createDocumentFragment();
  for (let i = sideWin.start; i < sideWin.end; i++) frag.appendChild(chapterItem(list[i]));
  sideScrollLock = true;          // 重建会让 scrollTop 归零，顺带产生的 scroll 事件要丢掉
  ul.innerHTML = '';
  ul.appendChild(frag);
  ul.scrollTop = keepTop;
  requestAnimationFrame(() => { sideScrollLock = false; });

  // 当前章刚变过：把选中条滚进视野。两千多章里不滚过去，左侧看起来就像「没选中」
  if (follow) {
    const li = ul.querySelector('li.active');
    if (li) requestAnimationFrame(() => li.scrollIntoView({ block: 'center' }));
  }
}

/* 切章：换当前章 + 清选中 + 记进度，侧栏跟着把当前章滚进可见区 */
function gotoChapter(ch) {
  if (!ch || (APP.curChapter && APP.curChapter.id === ch.id)) return;
  APP.curChapter = ch;
  APP.curScene = null;
  rememberChapter();
  render();        // 侧栏选中 / 滚进可见区都在 renderSidebar 里统一处理
  closeDrawer();   // 手机端点完章节就把抽屉收起来，好看到正文
}

/* 上一章 / 下一章：到边界就不动 */
function jumpChapter(delta) {
  const i = APP.chapters.findIndex(c => APP.curChapter && c.id === APP.curChapter.id);
  if (i < 0) return;
  const t = APP.chapters[i + delta];
  if (t) gotoChapter(t);
}

/* ============ 全书搜索（顶栏弹框：输入 + 结果列表 + 跳转正文标亮） ============ */
let searchSeq = 0;      // 打字快 / 关了弹框时用来丢弃过期的返回结果
let searchTimer = null;

function openSearch() {
  if (!APP.chapters.length) { toast('先导入小说', 'err'); return; }
  const box = openModal('全书搜索', `
    <div class="search-bar">
      <input id="searchInput" type="text" placeholder="全书搜人名、地点、句子…" autocomplete="off">
    </div>
    <div id="searchResults" class="search-results">
      <div class="sr-tip">输入关键词，在整本小说的正文里找。</div>
    </div>
  `, [{ text: '关闭', act: closeModal }], 'wide');
  const inp = box.querySelector('#searchInput');
  const host = box.querySelector('#searchResults');
  inp.oninput = () => onSearchInput(inp.value, host);
  inp.focus();
}

function onSearchInput(v, host) {
  const q = (v || '').trim();
  clearTimeout(searchTimer);
  const seq = ++searchSeq;   // 每次输入作废上一轮请求
  if (!q) {
    host.innerHTML = '<div class="sr-tip">输入关键词，在整本小说的正文里找。</div>';
    return;
  }
  host.innerHTML = `<div class="sr-tip">正在全书里找「${esc(q)}」…</div>`;
  // 输入停顿 260ms 再打后端，边打字边发请求会把本地服务刷满
  searchTimer = setTimeout(async () => {
    let data;
    try {
      data = await Store.search(q);
    } catch (e) {
      data = { results: [], total: 0, error: e.message };
    }
    if (seq !== searchSeq) return;
    renderSearchResults(host, q, data);
  }, 260);
}

/* 片段里把关键词包成 <b>：先按命中位置切开再逐段转义，避免转义后再匹配错位 */
function markSnippet(s, q) {
  const text = String(s == null ? '' : s);
  const needle = String(q || '').toLowerCase();
  if (!needle) return esc(text);
  const low = text.toLowerCase();
  let out = '', pos = 0, i = low.indexOf(needle);
  if (i < 0) return esc(text);
  while (i >= 0) {
    out += esc(text.slice(pos, i)) + '<b>' + esc(text.slice(i, i + needle.length)) + '</b>';
    pos = i + needle.length;
    i = low.indexOf(needle, pos);
  }
  return out + esc(text.slice(pos));
}

function renderSearchResults(host, q, d) {
  const results = d.results || [];
  if (d.error) {
    host.innerHTML = `<div class="sr-tip">${esc(d.error)}</div>`;
    return;
  }
  if (!results.length) {
    host.innerHTML = `<div class="sr-tip">全书里没找到「${esc(q)}」，换个词试试。</div>`;
    return;
  }
  const sum = `${results.length} 章命中 · ${d.total || 0} 处`
    + (d.truncated ? `（命中章节太多，只列前 ${results.length} 章）` : '');
  host.innerHTML = `<div class="sr-tip">${sum}</div>` + results.map((r, i) => {
    const hits = r.hits || [];
    const btns = hits.map(h => `
      <button class="sr-hit" data-i="${i}" data-off="${h.offset}">${markSnippet(h.snippet, q)}</button>`).join('');
    const more = r.count > hits.length
      ? `<div class="sr-tip">另有 ${r.count - hits.length} 处，点上面任意一条进去看原文</div>` : '';
    // 当前正在读的那章给个淡色标记，方便对照
    const on = APP.curChapter && APP.curChapter.id === r.chapterId ? ' on' : '';
    return `<div class="sr-ch${on}">
      <div class="sr-head"><span class="sr-title">${esc(r.title)}</span><span class="sr-count">${r.count} 处</span></div>
      ${btns}${more}</div>`;
  }).join('');

  host.querySelectorAll('.sr-hit').forEach(btn => {
    btn.onclick = () => {
      const r = results[+btn.dataset.i];
      closeModal();   // 先收弹框，正文才露得出来
      gotoSearchHit(r, +btn.dataset.off, q);
    };
  });
}

/* 点搜索结果：跳到那一章 → 切到原文视图 → 把命中的关键词标出来并滚到位 */
function gotoSearchHit(r, offset, q) {
  const ch = APP.chapters.find(c => c.id === r.chapterId);
  if (!ch) { toast('这一章已经不在了，重新搜索一次', 'err'); return; }
  APP.curChapter = ch;
  APP.curScene = null;
  APP.view = 'text';   // 命中处要看得见，强制切到原文视图
  APP.findTarget = { q, offset };
  rememberChapter();
  render();
  closeDrawer();
}

/* 出场片段里点章节名：和搜索跳转同一条路，落点用片段的段落起点，标亮的是这处称呼 */
function gotoOccurrence(h) {
  gotoSearchHit({ chapterId: h.chapterId }, h.start, h.name);
}

/* 右侧现在该显示什么：手动切过就听用户的，否则有分镜看分镜、没分镜铺原文 */
function boardViewOf(hasScenes) {
  if (APP.view === 'text') return 'text';
  if (APP.view === 'snips') return 'snips';
  return hasScenes ? 'scenes' : 'text';
}

function syncBoardView(view) {
  $$('#boardView button').forEach(b => b.classList.toggle('on', b.dataset.view === view));
}

function renderBoard() {
  const ch = APP.curChapter;
  const list = $('#sceneList');
  const seq = ++APP.boardSeq;   // 让上一次还没填完的原文视图作废
  const prevTop = list.scrollTop;   // 清空列表会把滚动位置抹掉，先记下来
  list.innerHTML = '';
  list.classList.remove('plain', 'reader-mode');

  // 换章才回顶：同一章内的重绘（选中场景等）不该把用户滚到的位置弹回去
  const sameCh = APP.boardChId === (ch && ch.id);
  if (!sameCh) {
    list.scrollTop = 0;
    APP.boardChId = ch ? ch.id : null;
    APP.snips = [];   // 选段配图也跟着章节走，避免串到上一章
  }
  // 等本轮卡片插入完成后还原滚动位置（重绘一次就回顶会很难受）
  // 手机上列表跟着页面滚，所以换章回的是页面顶部而不是列表内部
  const keepTop = sameCh ? prevTop : 0;
  requestAnimationFrame(() => {
    if (seq !== APP.boardSeq) return;
    if (PHONE_MQ.matches) {
      if (!sameCh) window.scrollTo(0, 0);
    } else {
      list.scrollTop = keepTop;
    }
  });

  const hasChapters = APP.chapters.length > 0;
  // 空白页：主区整块换成「选一本 / 导入一本」的欢迎页，章头控件全收掉
  const closed = !APP.book;
  const welcome = $('#welcomePanel');
  if (welcome) welcome.classList.toggle('hidden', !closed);
  $('.board-head').classList.toggle('hidden', closed);
  list.classList.toggle('hidden', closed);   // 空白页时把分镜区让出来给欢迎页
  $('#boardEmpty').classList.toggle('hidden', hasChapters || closed);
  $('#boardView').classList.toggle('hidden', !hasChapters);
  $('#chapterNav').classList.toggle('hidden', !hasChapters || !ch);
  if (closed) return;   // 欢迎页自己带按钮，下面按章渲染的逻辑都不用走
  if (!ch) {
    $('#boardTitle').textContent = '未选择章节';
    $('#boardMeta').innerHTML = '';
    syncBoardView('text');
    return;
  }

  const ss = scenesOf(ch.id);
  const withImg = ss.filter(s => s.latestImageId).length;
  $('#boardTitle').textContent = ch.title;
  $('#boardMeta').innerHTML = `<span>${ch.words} 字</span><span>${ss.length} 个场景</span><span>${withImg} 张图</span>`;
  $('#btnExtractChapter').disabled = APP.busy;

  // 上一章 / 下一章：到头了就置灰
  const ci = APP.chapters.indexOf(ch);
  $('#btnPrevCh').disabled = ci <= 0;
  $('#btnNextCh').disabled = ci < 0 || ci >= APP.chapters.length - 1;

  const view = boardViewOf(ss.length > 0);
  syncBoardView(view);
  // 还没抽场景的章节，切到「分镜」也没东西看，按钮直接置灰
  const btnScenes = $('#boardView button[data-view="scenes"]');
  if (btnScenes) btnScenes.disabled = ss.length === 0;

  if (view === 'text') {
    list.classList.toggle('plain', ss.length === 0);
    list.classList.toggle('reader-mode', ss.length > 0);
    renderBoardText(list, ch, ss, seq);
    return;
  }

  if (view === 'snips') {
    renderSnipGrid(list, ch, seq);
    return;
  }

  ss.forEach((s, i) => {
    const card = el('article', 'scene-card' + (APP.curScene && APP.curScene.id === s.id ? ' active' : ''));
    const badge = s.status === 'picked' ? '<span class="sc-badge picked">采用</span>'
      : s.status === 'rejected' ? '<span class="sc-badge rejected">弃用</span>' : '';
    card.innerHTML = `
      <div class="sc-thumb">${badge}<span class="ph">${String(i + 1).padStart(2, '0')}</span></div>
      <div class="sc-body">
        <h4 class="sc-title"><span class="no">${String(i + 1).padStart(2, '0')}</span>${esc(s.title)}</h4>
        <p class="sc-action">${esc(s.action || '（还没有画面描述）')}</p>
        <div class="sc-tags">
          ${s.place ? `<span class="tag">${esc(s.place)}</span>` : ''}
          ${s.time ? `<span class="tag">${esc(s.time)}</span>` : ''}
          ${s.shot ? `<span class="tag shot">${esc(s.shot)}</span>` : ''}
        </div>
      </div>`;
    card.onclick = () => selectScene(s.id);
    list.appendChild(card);
    if (s.latestImageId) hydrateThumb(s, card.querySelector('.sc-thumb'));
  });
}

/* 右侧原文视图：没抽场景就铺一份干净原文；抽过了就做逐镜对照（原来「看原文」弹框的内容搬到这里） */
async function renderBoardText(host, ch, ss, seq) {
  const alive = () => seq === APP.boardSeq;
  host.innerHTML = '<div class="note">读取原文…</div>';
  let text = '';
  try {
    text = await loadChapterContent(ch);
  } catch (e) {
    if (alive()) host.innerHTML = `<div class="note err">原文没取到：${esc(e.message)}</div>`;
    return;
  }
  if (!alive()) return;

  if (!ss.length) {
    const view = el('div', 'board-reader');
    view.innerHTML = `
      <div class="br-head">
        <span>${text ? '本章还没抽场景，先读原文' : '没有取到本章原文，重新导入一次这本书试试'}</span>
        ${text ? `<span class="br-meta">${ch.words || text.length} 字</span>` : ''}
      </div>
      <div class="br-body" data-s="0">${esc(text)}</div>`;
    host.innerHTML = '';
    host.appendChild(view);
    applyFindHighlight(host);
    return;
  }

  // 有场景：先确认锚点都齐了，缺的让后端对一次原文
  let data = { items: [] };
  if (ss.some(s => s.srcStart == null || s.srcEnd == null)) {
    host.innerHTML = '<div class="note">正在把场景对回原文…</div>';
    try {
      data = await API.alignChapter(ch.id);
    } catch (e) {
      // 对齐失败就只认抽取时记下的原文区间，不影响阅读
    }
    if (!alive()) return;
  }
  const wrap = el('div', 'board-reader-full');
  host.innerHTML = '';
  host.appendChild(wrap);
  renderReader(wrap, ch, ss, data);
  applyFindHighlight(host);
}

/* 搜索跳转后的落点：在已渲染的原文里把关键词包成 <mark class="find">，
   再滚到离点击那处最近的一处（同一章里同一个词可能命中很多次） */
function applyFindHighlight(host) {
  const t = APP.findTarget;
  if (!t || !t.q) return;
  APP.findTarget = null;   // 只生效一次，后续重绘不再跳
  const root = host.querySelector('.br-body') || host.querySelector('.reader-orig');
  if (!root) return;

  const needle = t.q.toLowerCase();
  const nodes = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) nodes.push(walker.currentNode);

  const found = [];
  let base = 0;   // 累计字符数，把命中位置换算成整章偏移
  nodes.forEach(node => {
    const text = node.nodeValue || '';
    const low = text.toLowerCase();
    let i = low.indexOf(needle);
    if (i < 0) { base += text.length; return; }
    const frag = document.createDocumentFragment();
    let last = 0;
    while (i >= 0) {
      if (i > last) frag.appendChild(document.createTextNode(text.slice(last, i)));
      const mk = el('mark', 'find', esc(text.slice(i, i + needle.length)));
      frag.appendChild(mk);
      found.push({ el: mk, offset: base + i });
      last = i + needle.length;
      i = low.indexOf(needle, last);
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    if (node.parentNode) node.parentNode.replaceChild(frag, node);
    base += text.length;
  });
  if (!found.length) return;

  let pick = found[0];
  if (t.offset != null) {
    let best = Infinity;
    found.forEach(f => {
      const d = Math.abs(f.offset - t.offset);
      if (d < best) { best = d; pick = f; }
    });
  }
  pick.el.classList.add('on');
  // 等一帧再滚：原文对照视图自己也会把第一个锚点滚进视野，这里后发制人
  requestAnimationFrame(() => pick.el.scrollIntoView({ block: 'center' }));
}

async function hydrateThumb(scene, holder) {
  try {
    let url = APP.urlCache.get(scene.latestImageId);
    if (!url) {
      const rec = await Store.get('images', scene.latestImageId);
      if (!rec || !rec.thumbUrl) return;
      url = rec.thumbUrl;
      APP.urlCache.set(scene.latestImageId, url);
    }
    const img = el('img');
    img.src = url;
    img.loading = 'lazy';
    const ph = holder.querySelector('.ph');
    if (ph) ph.remove();
    holder.appendChild(img);
  } catch (e) { /* 忽略缩略图失败 */ }
}

function selectScene(id) {
  APP.curScene = APP.scenes.find(s => s.id === id) || null;
  render();
}

function resolveChars(names) {
  return (names || []).map(n => APP.characters.find(c => c.name === n)
    || APP.characters.find(c => n.includes(c.name) || c.name.includes(n)))
    .filter(Boolean);
}

function isZh() { return APP.lang === 'zh'; }

/* 场景 / 角色都存了中英两份出图串，按当前语言取用 */
function scenePrompt(s) { return isZh() ? (s.promptZh || '') : (s.promptEn || ''); }
function charPrompt(c) { return isZh() ? (c.promptZh || '') : (c.promptEn || ''); }

/* 作品类型（古装 / 现代 / 民国…）只给一句粗标签，出图时接在风格词后面 */
function worldWords(zh) {
  const w = (APP.book && APP.book.world) || {};
  const v = zh ? w.era : (w.eraEn || w.era);
  return String(v || '').trim();
}

/* 最终提示词：按字段分行写，别把风格、地点、人物、画面混成一句逗号串。
   带标签能让模型分清哪句是场景、哪句是外观，属性不容易互相串味；
   地点/时段/情绪这些字段以前根本没进提示词，这里补上。
   镜头没有单独一行：景别本来就写在出图串结尾，避免重复和「改了镜头却不生效」的矛盾。 */
function composePrompt(scene) {
  if (!scene) return '';
  if (scene.promptOverride && scene.promptOverride.trim()) return scene.promptOverride.trim();
  const zh = isZh();
  const trimTail = t => String(t || '').trim().replace(/[,，\s]+$/, '');

  const style = trimTail(zh ? (APP.settings.styleZh || APP.settings.style) : APP.settings.style);
  const era = trimTail(worldWords(zh));
  // 人物带上名字：角色卡出图串只写外观，光拼串看不出是谁，多角色时容易串人
  const chars = (scene.characters || []).map(n => {
    const c = resolveChars([n])[0];
    const t = c ? trimTail(charPrompt(c)) : '';
    return t ? `${n}（${t}）` : n;
  }).filter(Boolean).join(zh ? '；' : '; ');

  let pic = trimTail(scenePrompt(scene));
  if (!pic) {
    // 兜底：出图串缺失时，把动作 / 道具 / 镜头拼成一句，别只剩空行
    const objs = (scene.keyObjects || []).filter(Boolean);
    pic = [
      trimTail(scene.action),
      objs.length ? (zh ? '道具：' : 'props: ') + objs.join(zh ? '、' : ', ') : '',
      trimTail(scene.shot),
    ].filter(Boolean).join(zh ? '，' : ', ');
  }

  const rows = zh ? [
    ['整体风格', style],
    ['作品类型', era],
    ['地点', trimTail(scene.place)],
    ['时段 / 环境', trimTail(scene.time)],
    ['情绪', trimTail(scene.mood)],
    ['人物', chars],
    ['画面', pic],
  ] : [
    ['Style', style],
    ['Genre', era],
    ['Location', trimTail(scene.place)],
    ['Time / Setting', trimTail(scene.time)],
    ['Mood', trimTail(scene.mood)],
    ['Characters', chars],
    ['Scene', pic],
  ];
  return rows.filter(([, v]) => v)
    .map(([k, v]) => `${k}${zh ? '：' : ': '}${v}`)
    .join('\n');
}

/* 语言开关现在在「设置 → 提示词 / 风格词」页里，弹窗没开时这里只是空跑 */
function syncLangSwitch() {
  $$('#setLang button').forEach(b => b.classList.toggle('on', b.dataset.lang === APP.lang));
  const tag = $('#finalPromptLang');
  if (tag) tag.textContent = isZh() ? '中文' : 'EN';
}

function setLang(lang) {
  APP.lang = lang === 'zh' ? 'zh' : 'en';
  localStorage.setItem('sceneatlas.lang', APP.lang);
  syncLangSwitch();
  if (APP.curScene) {
    $('#finalPrompt').value = composePrompt(APP.curScene);
    renderInspector();
  }
  const m = $('#charList') && $('#charList').closest('.modal');
  if (m) renderCharList(m);
}

function renderInspector() {
  const s = APP.curScene;
  const insp = $('#inspector');
  const layout = $('.layout');
  if (!s) {
    insp.classList.add('hidden');
    layout.classList.remove('inspecting');
    return;
  }
  insp.classList.remove('hidden');
  layout.classList.add('inspecting');

  const idx = scenesOf(s.chapterId).findIndex(x => x.id === s.id) + 1;
  $('#inspIndex').textContent = String(idx).padStart(2, '0');
  $('#inspTitle').value = s.title || '';
  $('#inspPlace').value = s.place || '';
  $('#inspTime').value = s.time || '';
  $('#inspAction').value = s.action || '';
  $('#inspSource').textContent = s.source || '（这一镜没有记录原文片段，重新抽一次就会带上）';
  $('#inspMood').value = s.mood || '';
  $('#inspShot').value = s.shot || '';
  $('#inspPromptEn').value = s.promptEn || '';
  $('#inspPromptZh').value = s.promptZh || '';

  const chips = $('#inspChars');
  chips.innerHTML = '';
  if (!APP.characters.length) {
    chips.innerHTML = '<span class="chip none">还没有角色卡，先到「角色库」抽取</span>';
  } else {
    APP.characters.forEach(c => {
      const b = el('button', 'chip' + ((s.characters || []).includes(c.name) ? ' on' : ''), esc(c.name));
      b.onclick = async () => {
        const arr = s.characters || (s.characters = []);
        const i = arr.indexOf(c.name);
        if (i >= 0) arr.splice(i, 1); else arr.push(c.name);
        await Store.put('scenes', s);
        render();
      };
      chips.appendChild(b);
    });
  }

  const fp = $('#finalPrompt');
  if (document.activeElement !== fp) fp.value = composePrompt(s);
  const zh = isZh();
  $('#promptSource').textContent = (s.promptOverride && s.promptOverride.trim())
    ? '手动覆盖'
    : (scenePrompt(s)
      ? (zh ? '中文 · 结构化提示词' : '英文 · 结构化提示词')
      : (zh ? '缺少中文出图串 · 已用动作/道具/镜头兜底，点「补出图串」'
        : '缺少英文出图串 · 已用动作/道具/镜头兜底，点「补出图串」'));

  $('#btnGenerate').disabled = APP.busy;
  $('#btnGenerateAll').disabled = APP.busy;
  $('#btnFillPrompts').disabled = APP.busy;
  renderImages(s);
}

async function renderImages(scene) {
  const slot = $('#imageSlot');
  slot.innerHTML = '';
  const imgs = await Store.imagesForScene(scene.id);
  if (!imgs.length) { slot.innerHTML = '<div class="note">还没有出图。先确认设置里的出图后端连得上。</div>'; return; }
  imgs.slice(0, 4).forEach(rec => {
    const wrap = el('div');
    const img = el('img');
    img.src = rec.url;
    img.title = '点击查看大图';
    img.onclick = () => previewImage(rec.url, scene.title);   // 点图弹大图预览
    wrap.appendChild(img);
    const bar = el('div', 'img-actions');
    const dl = el('button', 'mini-btn', '下载');
    dl.onclick = () => {
      const a = document.createElement('a');
      a.href = rec.url;
      a.download = (scene.title || 'scene') + '_' + rec.seed + '.png';
      a.click();
    };
    const ref = el('button', 'mini-btn', '设为角色参考图');
    ref.onclick = () => setAsReference(scene, rec);
    const del = el('button', 'mini-btn', '删除');
    del.onclick = async () => {
      await Store.del('images', rec.id);
      const fresh = await Store.get('scenes', scene.id);
      if (fresh) Object.assign(scene, fresh);
      APP.urlCache.clear();
      refreshChapterStats();   // 删掉一张图，侧栏这章的「图」数要减
      render();
    };
    bar.append(dl, ref, del);
    wrap.appendChild(bar);
    slot.appendChild(wrap);
  });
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

  const MIN = 1, MAX = 8;
  let scale = 1, tx = 0, ty = 0;

  // 把位移收进有效范围，避免放大后图片被拖出可视区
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
    if (next <= MIN) { scale = 1; tx = 0; ty = 0; }   // 回到 1 倍时直接归位
    else {
      tx = px - (px - tx) * next / scale;
      ty = py - (py - ty) * next / scale;
      scale = next;
      clamp();
    }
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

  // 双击：未放大就放大 2 倍，已放大则复位
  stage.addEventListener('dblclick', e => {
    if (scale > 1) { zoomTo(1); return; }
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

function setAsReference(scene, rec) {
  const chars = resolveChars(scene.characters);
  if (!chars.length) { toast('这个场景没有关联在场人物', 'err'); return; }
  const modal = openModal('把这张图设为角色参考图', `
    <div class="note">选中的图会作为该角色的固定参考图，之后出图时（前提是 workflow 里有 <code>{{ref_image}}</code>）会自动带上，用来锁住长相。</div>
    <div id="refPick" class="chip-picker"></div>
  `, [{ text: '取消', act: closeModal }]);
  const box = modal.querySelector('#refPick');
  chars.forEach(c => {
    const b = el('button', 'chip', esc(c.name) + (c.hasRef ? ' · 已设置' : ''));
    b.onclick = async () => {
      try {
        await API.asRef(rec.id, c.id);
        await reloadChars();
        closeModal();
        render();
        toast('已设为 ' + c.name + ' 的参考图', 'ok');
      } catch (e) { toast(e.message, 'err'); }
    };
    box.appendChild(b);
  });
}

/* ============ 作品库（多本小说互相独立，可随时切回） ============ */

/* 作品级类型标签：中英各一列。点「分析正文」按全书抽样判断，之后可手工改 */
const WORLD_ROWS = [
  ['era', 'eraEn', '作品类型', '古代仙侠 / 现代都市'],
];

function worldEditorHtml(book) {
  const w = (book && book.world) || {};
  return WORLD_ROWS.map(([zh, en, label, ph]) => `
    <div class="mrow">
      <div class="mfield"><label>${label} · 中文</label>
        <input id="w_${zh}" value="${esc(w[zh] || '')}" placeholder="${esc(ph)}"></div>
      <div class="mfield"><label>${label} · EN</label>
        <input id="w_${en}" value="${esc(w[en] || '')}" placeholder="english prompt words"></div>
    </div>`).join('');
}

function renderWorldEditor(m) {
  const box = m && m.querySelector('#worldBox');
  if (box) box.innerHTML = worldEditorHtml(APP.book);
}

async function openBooks() {
  const m = openModal('作品库', `
    <div class="note">每本小说各自保存章节、场景、图片和角色库。切换作品不会丢内容，随时可以切回来。</div>

    <div class="sect-title">当前作品 · 类型</div>
    <div class="note">「分析正文」只判断作品类型（古装仙侠 / 现代都市这类粗标签），不写具体建筑、道具和服装，写细了反而会限制出图。抽样：开头几章取大段（设定最密），中段与结尾各抽一小段确认没换世界；分析完直接存到这本书上，出图时接在风格词后面。中英各一份，切 EN 出图用英文那列。</div>
    <div id="worldBox"></div>
    <div style="display:flex; gap:8px;">
      <button class="mini-btn" id="btnWorldAnalyze">分析正文</button>
      <button class="mini-btn" id="btnWorldSave">保存类型</button>
    </div>

    <div id="bookGrid" class="book-grid"><div class="note">读取中…</div></div>
  `, [
    { text: '关闭', act: closeModal },
    { text: '新建空作品', act: () => { closeModal(); createBlankBook(); } },
    { text: '导入新小说', primary: true, act: () => { closeModal(); openImport(); } },
  ], 'wide');
  try {
    await refreshBooks();
  } catch (e) {
    toast(e.message, 'err');
  }
  renderWorldEditor(m);
  renderBookGrid(m);

  // 分析正文：后端按全书抽样判断类型，直接落库；分析完回填到输入框，不满意还能改
  m.querySelector('#btnWorldAnalyze').onclick = async e => {
    if (!APP.book) { toast('先导入一本小说', 'err'); return; }
    if (!APP.settings.llm.hasKey) { toast('还没配置 AI 接口，先去设置', 'err'); return; }
    const cur = APP.book.world || {};
    if (WORLD_ROWS.some(([zh]) => (cur[zh] || '').trim()) &&
        !confirm('会用分析结果覆盖当前类型标签，继续？')) return;
    const btn = e.target;
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '分析中…';
    try {
      const r = await API.analyzeWorld();
      await refreshBooks();
      renderWorldEditor(m);
      render();   // 最终提示词跟着换
      toast(`已按 ${r.samples} 段样本分析完成：${r.world.era || '—'}`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  };

  m.querySelector('#btnWorldSave').onclick = async () => {
    if (!APP.book) { toast('先选一本作品', 'err'); return; }
    const world = {};
    WORLD_ROWS.forEach(([zh, en]) => {
      world[zh] = m.querySelector('#w_' + zh).value.trim();
      world[en] = m.querySelector('#w_' + en).value.trim();
    });
    try {
      await Store.updateBook(APP.book.id, { world });
      await refreshBooks();
      renderWorldEditor(m);   // refreshBooks 换过 APP.book，重新回填
      renderBookGrid(m);
      render();               // 最终提示词跟着换
      toast('已保存类型，之后出图会带上', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  };
}

function renderBookGrid(m) {
  const grid = m && m.querySelector('#bookGrid');
  if (!grid) return;
  grid.innerHTML = '';
  if (!APP.books.length) {
    grid.innerHTML = '<div class="note">还没有作品，先导入一本小说。</div>';
    return;
  }
  APP.books.forEach(b => {
    const cur = APP.book && APP.book.id === b.id;
    const card = el('div', 'book-card' + (cur ? ' on' : ''));
    card.innerHTML = `
      <div class="bk-cover">${b.coverId ? `<img src="/api/images/${b.coverId}/thumb" alt="">` : '<span>暂无成图</span>'}</div>
      <div class="bk-main">
        <div class="bk-title">${esc(b.title)}${cur ? '<span class="bk-tag">当前</span>' : ''}</div>
        <div class="bk-meta">${b.chapters} 章 · ${b.words} 字 · ${b.scenes} 场 · ${b.images} 图</div>
        <div class="bk-time">最近编辑 ${fmtWhen(b.updatedAt)}${b.source ? ` · 来源 ${esc(b.source)}` : ''}</div>
      </div>
      <div class="bk-acts">
        ${cur ? '' : '<button class="mini-btn" data-open>打开</button>'}
        <button class="mini-btn" data-rename>重命名</button>
        <button class="mini-btn danger" data-del>删除</button>
      </div>`;
    card.onclick = () => { if (!cur) switchBook(b.id, m); };
    card.querySelector('[data-rename]').onclick = ev => { ev.stopPropagation(); renameBook(b, m); };
    card.querySelector('[data-del]').onclick = ev => { ev.stopPropagation(); deleteBook(b, m); };
    const openBtn = card.querySelector('[data-open]');
    if (openBtn) openBtn.onclick = ev => { ev.stopPropagation(); switchBook(b.id, m); };
    grid.appendChild(card);
  });
}

/* 关闭当前作品：只把界面切回空白页（后端记着这个状态，下次进来照旧是空白页）。
   章节 / 场景 / 图片 / 角色库都留在库里，随时能从空白页点回来。 */
async function closeBook() {
  if (!APP.book) return;
  const name = APP.book.title;
  try {
    const r = await Store.closeBook();
    APP.books = (r && r.books) || APP.books;
    APP.closed = true;
    APP.book = null;
    clearBookData();
    render();
    renderBookSwitch();
    toast(`已关闭《${name}》，内容都还在作品库里`, 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

/* 空白页上的可选作品列表：点一下就当于在作品库里「打开」 */
function renderWelcome() {
  const host = $('#welcomeBooks');
  if (!host) return;
  if (APP.book) return;   // 正在看某本书时这块是隐藏的，不用建 DOM
  host.innerHTML = '';
  if (!APP.books.length) {
    host.innerHTML = '<div class="note">作品库还是空的，导入一本小说就能开始。</div>';
    return;
  }
  APP.books.forEach(b => {
    const card = el('div', 'book-card');
    card.innerHTML = `
      <div class="bk-cover">${b.coverId ? `<img src="/api/images/${b.coverId}/thumb" alt="">` : '<span>暂无成图</span>'}</div>
      <div class="bk-main">
        <div class="bk-title">${esc(b.title)}</div>
        <div class="bk-meta">${b.chapters} 章 · ${b.words} 字 · ${b.scenes} 场 · ${b.images} 图</div>
        <div class="bk-time">最近编辑 ${fmtWhen(b.updatedAt)}</div>
      </div>`;
    card.onclick = () => switchBook(b.id, null);
    host.appendChild(card);
  });
}

async function switchBook(bid, m) {
  if (APP.book && APP.book.id === bid) return;
  try {
    const r = await Store.openBook(bid);
    APP.books = (r && r.books) || APP.books;
    APP.closed = false;
    APP.book = (r && r.book) || APP.books.find(b => b.id === bid) || APP.book;
    await loadBookData();
    render();
    renderBookSwitch();
    renderBookGrid(m);
    renderWorldEditor(m);   // 类型是每本书一份，切换后要跟着换
    toast('已切换到《' + APP.book.title + '》', 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

async function renameBook(b, m) {
  const t = prompt('作品名', b.title || '');
  if (t == null) return;
  try {
    const r = await Store.updateBook(b.id, { title: t.trim() || '未命名作品' });
    await refreshBooks();
    if (APP.book && APP.book.id === b.id && r && r.book) {
      APP.meta.title = APP.book.title;
      $('#projTitle').value = APP.book.title;
    }
    renderBookSwitch();
    renderBookGrid(m);
    toast('已重命名', 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

async function deleteBook(b, m) {
  const tip = `删除《${b.title}》会一并删除它的 ${b.chapters} 章、${b.scenes} 个场景和 ${b.images} 张图片，无法恢复。` +
    '\n\n确定删除？';
  if (!confirm(tip)) return;
  const wasCurrent = APP.book && APP.book.id === b.id;
  const wasBlank = !APP.book;   // 空白页里删书：删光了后端会补一本空作品，得重新载入
  try {
    await Store.delBook(b.id);
    await refreshBooks();
    if (wasCurrent || wasBlank) {
      await loadBookData();
      render();
    }
    renderBookSwitch();
    renderBookGrid(m);
    renderWorldEditor(m);   // 删掉当前作品后，类型编辑区要换成新的当前作品
    toast('已删除《' + b.title + '》', 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

async function createBlankBook() {
  const t = prompt('新作品名（可留空）', '');
  if (t == null) return;
  try {
    const r = await Store.createBook(t.trim() || autoBookTitle(), '');
    APP.books = (r && r.books) || [];
    APP.closed = false;
    APP.book = r.book;
    await loadBookData();
    render();
    renderBookSwitch();
    toast('已新建《' + APP.book.title + '》，开始导入或粘贴正文吧', 'ok');
    setTimeout(openImport, 200);
  } catch (e) { toast(e.message, 'err'); }
}

/* ============ 导入 ============ */
function openImport() {
  let pending = null;      // 文件经后端解析好的章节，优先于文本框内容
  let pendingName = '';    // 文件名（去扩展名），用来给新作品起名
  let pendingFile = '';    // 完整文件名，记到作品上当作来源
  let pendingHash = '';    // 文件内容哈希：用来判断是不是同一本小说
  let pendingSize = 0;
  const hasContent = APP.chapters.length > 0;
  // 空白页（没打开作品）时没有「当前作品」可覆盖，只能当新作品导入
  const canReplace = !!(APP.book && hasContent);
  const curTitle = APP.book ? APP.book.title : '';
  const m = openModal('导入小说', `
    <div class="note">支持直接粘贴正文，或拖入 <b>.txt / .md / .epub</b>。每本书各自保存章节、场景、图片与角色库。</div>
    <div class="import-mode" id="importMode">
      <label class="im-opt">
        <input type="radio" name="imode" value="new" ${canReplace ? '' : 'checked'}>
        <span><b>作为新作品导入</b><em>原来的 ${APP.books.length} 本作品完整保留，随时能切回去</em></span>
      </label>
      ${APP.book ? `<label class="im-opt">
        <input type="radio" name="imode" value="replace" ${canReplace ? 'checked' : ''}>
        <span><b>覆盖当前作品</b><em>清空《${esc(curTitle)}》的章节、场景与图片，角色库保留</em></span>
      </label>` : ''}
    </div>
    <div class="mfield">
      <label>作品名<span class="lab-hint">留空则用文件名 / 自动命名</span></label>
      <input id="importBookTitle" value="${APP.book && !hasContent ? esc(curTitle) : ''}" placeholder="例如：长夜将尽">
    </div>
    <div class="drop-zone" id="dropZone">把 txt / md / epub 拖到这里，或点击选择文件</div>
    <input type="file" id="fileInput" accept=".txt,.md,.epub,text/plain,application/epub+zip" class="hidden">
    <div class="mfield">
      <label>正文</label>
      <textarea id="importText" rows="10" placeholder="第一章 ..."></textarea>
    </div>
  `, [
    { text: '取消', act: closeModal },
    { text: '切章并导入', primary: true, act: async () => {
      let chs = pending;
      let hash = pendingHash;
      let size = pendingSize;
      if (!chs) {
        const text = m.querySelector('#importText').value.trim();
        if (!text) { toast('正文是空的', 'err'); return; }
        try {
          const r = await API.importText(text);
          chs = (r && r.chapters) || [];
          hash = (r && r.sourceHash) || '';
          size = (r && r.sourceSize) || 0;
        } catch (e) { toast(e.message, 'err'); return; }
      }
      if (!chs || !chs.length) { toast('没有切出章节', 'err'); return; }
      const checked = m.querySelector('input[name="imode"]:checked');
      const mode = checked ? checked.value : 'new';
      const typed = m.querySelector('#importBookTitle').value.trim();
      const recs = chs.map(c => ({ id: uid('ch'), idx: c.idx, title: c.title, content: c.content, words: c.words }));
      try {
        if (mode === 'new') {
          // 同一篇小说（文件哈希一致）不重复建书，直接复用已有作品
          let target = null;
          if (hash) {
            const found = await Store.lookupBook(hash);
            target = (found && found.book) || null;
            if (target && target.chapters > 0 &&
              !confirm(`作品库里已经有《${target.title}》（${target.chapters} 章），是同一篇小说。\n\n继续会重切它的章节，并清空这本书的场景与图片。确定覆盖吗？`)) return;
          }
          if (target) {
            const opened = await Store.openBook(target.id);
            APP.books = (opened && opened.books) || APP.books;
            const up = await Store.updateBook(target.id, {
              source: pendingFile || target.source,
              sourceHash: hash,
              sourceSize: size,
            });
            APP.book = (up && up.book) || target;
          } else {
            const r = await Store.createBook(typed || pendingName || autoBookTitle(), {
              source: pendingFile, sourceHash: hash, sourceSize: size,
            });
            APP.books = (r && r.books) || [];
            APP.book = r.book;
          }
          APP.scenes = [];
        } else if (APP.book) {
          // 覆盖当前作品：顺手记下来源与哈希，下次能认出来
          const patch = {};
          if (typed && typed !== APP.book.title) patch.title = typed;
          if (pendingFile) patch.source = pendingFile;
          if (hash) { patch.sourceHash = hash; patch.sourceSize = size; }
          if (Object.keys(patch).length) {
            const r = await Store.updateBook(APP.book.id, patch);
            if (r && r.book) APP.book = r.book;
          }
        }
        await Store.putMany('chapters', recs);
        await refreshBooks();
        await loadBookData();
        closeModal();
        render();
        renderBookSwitch();
        toast(`切出 ${recs.length} 章，已存入《${APP.book.title}》`, 'ok');
      } catch (e) { toast(e.message, 'err'); }
    } },
  ]);

  const zone = m.querySelector('#dropZone');
  const input = m.querySelector('#fileInput');
  const ta = m.querySelector('#importText');
  const titleInput = m.querySelector('#importBookTitle');
  zone.onclick = () => input.click();
  input.onchange = () => readFile(input.files[0]);
  zone.ondragover = e => { e.preventDefault(); zone.classList.add('over'); };
  zone.ondragleave = () => zone.classList.remove('over');
  zone.ondrop = e => {
    e.preventDefault(); zone.classList.remove('over');
    if (e.dataTransfer.files[0]) readFile(e.dataTransfer.files[0]);
  };
  // 手改文本框即放弃上一次的文件解析结果
  ta.oninput = () => {
    pending = null; pendingName = ''; pendingFile = ''; pendingHash = ''; pendingSize = 0;
  };

  // 文件不再当文本读进浏览器（epub 是 zip，硬读成文本会直接把页面卡死），一律交给后端解析
  const IMPORTABLE = /\.(txt|md|epub)$/i;
  async function readFile(f) {
    if (!f) return;
    if (!IMPORTABLE.test(f.name)) { toast('只支持 .txt / .md / .epub', 'err'); return; }
    if (f.size > 40 * 1024 * 1024) { toast('文件太大（上限 40MB）', 'err'); return; }
    pending = null;
    pendingHash = '';
    pendingSize = 0;
    pendingName = f.name.replace(/\.[^.]+$/, '');
    pendingFile = f.name;
    ta.value = '';
    // 作品名还是默认值（空 / 自动命名）时，用文件名顶上
    if (titleInput && (!titleInput.value.trim() || (!hasContent && titleInput.value === curTitle))) {
      titleInput.value = pendingName;
    }
    zone.textContent = f.name + ' · 解析中 ...';
    try {
      const r = await API.importFile(f);
      pending = (r && r.chapters) || [];
      pendingFile = (r && r.sourceName) || f.name;
      pendingHash = (r && r.sourceHash) || '';
      pendingSize = (r && r.sourceSize) || 0;
      zone.textContent = `${f.name} · 已解析 ${pending.length} 章，点「切章并导入」完成`;
    } catch (e) {
      zone.textContent = '解析失败，重新选择文件';
      toast(e.message, 'err');
    }
  }
}

/* ============ 抽场景 ============ */
function setProgress(on, cur, total, text) {
  const p = $('#progress');
  p.classList.toggle('hidden', !on);
  if (!on) return;
  const pct = total ? Math.round((cur / total) * 100) : 0;
  p.querySelector('.bar i').style.width = pct + '%';
  p.querySelector('.ptext').textContent = text || (cur + '/' + total);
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
    const p = $('#progress');
    if (!p.classList.contains('hidden')) {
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

async function extractChapter(ch, silent) {
  if (!ch) return;
  if (!APP.settings.llm.hasKey && !silent) {
    toast('还没配置 AI 接口，先去设置', 'err');
    openSettings();
    return;
  }
  APP.busy = true;
  $('#btnExtractChapter').disabled = true;
  setProgress(true, 0, 0, '抽取中…');
  const log = watchExtractLog(ch.id, `抽取 · ${ch.title}`);
  try {
    const scenes = await API.extractScenes(ch.id);
    APP.scenes = APP.scenes.filter(s => s.chapterId !== ch.id).concat(scenes);
    refreshChapterStats();   // 侧栏「场」数跟着更新
    APP.view = null;   // 抽完回到默认展示：有分镜就看分镜
    toast(`${ch.title} · 抽出 ${scenes.length} 个场景`, 'ok');
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    await log.stop();
    APP.busy = false;
    setProgress(false);
    render();
  }
}

async function extractAll() {
  if (!APP.chapters.length) { toast('先导入小说', 'err'); return; }
  if (!APP.settings.llm.hasKey) { toast('还没配置 AI 接口', 'err'); openSettings(); return; }
  const todo = APP.chapters.filter(c => scenesOf(c.id).length === 0);
  if (!todo.length) { toast('所有章节都已经有场景了'); return; }
  if (!confirm(`将对 ${todo.length} 个还没有场景的章节逐一抽取，可能要几分钟。继续？`)) return;

  APP.busy = true;
  let ok = 0, fail = 0;
  for (let i = 0; i < todo.length; i++) {
    const ch = todo[i];
    setProgress(true, i, todo.length, `${i + 1}/${todo.length} · ${ch.title}`);
    const log = watchExtractLog(ch.id, `抽取 ${i + 1}/${todo.length} · ${ch.title}`);
    try {
      const scenes = await API.extractScenes(ch.id);
      APP.scenes = APP.scenes.filter(s => s.chapterId !== ch.id).concat(scenes);
      ok++;
    } catch (e) {
      fail++;
      console.error(e);
      toast(`${ch.title} 失败：${e.message}`, 'err');
      if (fail >= 3) { toast('连续失败，已停止', 'err'); break; }
    } finally {
      await log.stop();
    }
    render();
  }
  APP.busy = false;
  setProgress(false);
  refreshChapterStats();   // 批量抽完统一刷一次侧栏统计
  render();
  toast(`完成：${ok} 章成功${fail ? '，' + fail + ' 章失败' : ''}`, 'ok');
}

/* ============ 补写出图串 ============ */
async function fillScenePrompts() {
  const ch = APP.curChapter;
  if (!ch) { toast('先选一个章节', 'err'); return; }
  if (APP.busy) return;
  if (!APP.settings.llm.hasKey) { toast('还没配置 AI 接口，先去设置', 'err'); openSettings(); return; }
  const btn = $('#btnFillPrompts');
  const label = btn.textContent;
  const apply = res => {
    APP.scenes = APP.scenes.filter(x => x.chapterId !== ch.id).concat(res.scenes || []);
    const cur = APP.curScene;
    APP.curScene = cur ? (APP.scenes.find(x => x.id === cur.id) || null) : null;
    render();
  };
  APP.busy = true;
  btn.disabled = true;
  btn.textContent = '补写中…';
  const log = watchExtractLog(ch.id, `补写出图串 · ${ch.title}`);
  try {
    const res = await API.fillPrompts(ch.id, false);
    apply(res);
    if (res.filled) {
      toast(`按原文补写了 ${res.filled} 个场景的出图串`, 'ok');
    } else if (confirm('本章没有缺失的出图串。要按原文细节把中英出图串全部重写一遍吗？')) {
      btn.textContent = '重写中…';
      const again = await API.fillPrompts(ch.id, true);
      apply(again);
      toast(`重写了 ${again.filled} 个场景的出图串`, 'ok');
    }
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    await log.stop();
    APP.busy = false;
    btn.textContent = label;
    render();
  }
}

/* ============ 出图 ============ */
async function generateScene(scene, opts = {}) {
  const prompt = composePrompt(scene);
  if (!prompt.trim()) { toast('提示词是空的', 'err'); return; }
  const refIds = resolveChars(scene.characters).filter(c => c.hasRef).map(c => c.id);
  const status = $('#genStatus');
  if (status) status.textContent = '排队中…';
  try {
    const job = await API.generate({
      sceneId: scene.id,
      prompt,
      refCharacterIds: refIds,
      seed: opts.seed || null,
    });
    // 出图调用过程（ComfyUI / OpenAI 请求）贴到右下角日志面板
    const log = watchExtractLog(job.id, `出图 · ${scene.title || '场景'}`);
    try {
      await API.waitJob(job.id, j => {
        if (status) status.textContent = j.stage || j.status;
      });
    } finally {
      await log.stop();
    }
    const fresh = await Store.get('scenes', scene.id);
    if (fresh) Object.assign(scene, fresh);
    if (status) status.textContent = '完成';
    if (!opts.batch) refreshChapterStats();   // 侧栏「图」数跟着更新；本章全出时最后统一刷一次
    render();
    return true;
  } catch (e) {
    if (status) status.textContent = '失败';
    toast(e.message, 'err');
    return false;
  }
}

async function generateChapter() {
  const ch = APP.curChapter;
  if (!ch) return;
  const ss = scenesOf(ch.id).filter(s => s.status !== 'rejected');
  if (!ss.length) { toast('本章还没有场景', 'err'); return; }
  if (!confirm(`将依次生成 ${ss.length} 张图，中途可以停。继续？`)) return;
  APP.busy = true;
  renderInspector();
  for (let i = 0; i < ss.length; i++) {
    setProgress(true, i, ss.length, `${i + 1}/${ss.length} 出图中`);
    const ok = await generateScene(ss[i], { batch: true });
    if (!ok && i === 0) { toast('第一张就失败了，已停止', 'err'); break; }
  }
  APP.busy = false;
  setProgress(false);
  refreshChapterStats();
  render();
}

/* ============ 角色库 ============ */
function openCharacters() {
  const m = openModal('角色库', '', [
    { text: '关闭', act: closeModal },
    { text: '扫描全书人物', act: () => scanChars(m) },
    { text: '从正文自动抽取', primary: true, act: () => autoChars(m) },
  ], 'wide');

  const body = m.querySelector('.modal-body');
  body.innerHTML = `
    <div class="note">角色卡是跨图一致性的核心。<b>外观串会原样拼进每一条提示词</b>：顶栏切到 EN 用英文串，切到「中文」用中文串，两份都留着互不覆盖。所以定稿后就别再改。参考图用于 ComfyUI 的图生图 / IPAdapter，前提是 workflow 里有 <code>{{ref_image}}</code> 占位符。<br>外观串不知道怎么写就点「补齐外观」：按全书检索这个人的出场段落，挑几段最像的，让 AI 照着写——<b>已经填好的格子不会被覆盖</b>。</div>
    <div id="charList"></div>
  `;
  renderCharList(m);
  loadOccurrences(m);   // 出场次数来自全书本地检索，跟着角色库一起刷新
  loadCharScan(m);      // 上一次的扫描结果在库里，拉回来补上（没有就什么都不做）
}

function renderCharList(m) {
  const list = m.querySelector('#charList');
  list.innerHTML = '';

  // 全书扫描到的人物（抽样发现 + 全书计数）：覆盖面比场景那批广，放最上面
  renderScanBlock(m, list);
  // 场景里出现过、角色卡还没建的人物：点一下就建卡并直接进补外观
  renderUnknownChars(m, list);

  if (APP.characters.length) {
    const bar = el('div', 'char-bar');
    bar.innerHTML = `<span>角色卡 ${APP.characters.length} 张</span>
      <label>排序
        <select id="charSort">
          <option value="ord"${APP.charSort === 'occ' ? '' : ' selected'}>默认</option>
          <option value="occ"${APP.charSort === 'occ' ? ' selected' : ''}>按出场次数</option>
        </select>
      </label>`;
    bar.querySelector('#charSort').onchange = e => {
      APP.charSort = e.target.value;
      renderCharList(m);
      // 刚打开还没统计完就切过来，顺序算不出来，等结果回来再重排一次
      if (APP.charSort === 'occ' && !APP.charOcc.size) {
        loadOccurrences(m).then(() => { if (APP.charSort === 'occ') renderCharList(m); });
      }
    };
    list.appendChild(bar);
  } else {
    list.appendChild(el('div', 'note', APP.scenes.length
      ? '还没有角色卡。上面列出来的是场景里出现过的人物，点一下就能建卡；也可以点「从正文自动抽取」，或手动新增。'
      : '还没有角色卡。先抽场景，场景里的人物会自动按出场次数列出来；也可以点「从正文自动抽取」，或手动新增。'));
    const add = el('button', 'btn sm', '手动新增角色');
    add.onclick = addChar;
    list.appendChild(add);
    return;
  }

  let aliasTimer = null;   // 别名改完再重算出场，别每敲一个字就扫一遍全书
  const rows = APP.characters.slice();
  if (APP.charSort === 'occ') rows.sort((a, b) => occCount(b) - occCount(a));
  rows.forEach(c => {
    const row = el('div', 'char-row');
    row.innerHTML = `
      <div class="cr-left">
        <div class="char-ref" data-ref>${c.hasRef ? '<img>' : '点击选<br>参考图'}</div>
        <button class="mini-btn cr-clear" data-clear>清除</button>
      </div>
      <div class="cr-main">
        <div class="cr-top">
          <input class="cr-name" data-f="name" value="${esc(c.name)}" placeholder="角色名">
          <select class="cr-role" data-f="role">
            ${['主角', '配角', '次要'].map(r => `<option ${c.role === r ? 'selected' : ''}>${r}</option>`).join('')}
          </select>
          <button class="mini-btn cr-del" data-del>删除</button>
        </div>
        <div class="cr-meta">
          <button class="mini-btn cr-occ" data-occ="${c.id}" title="点开挑原文片段，让 AI 照着写外观">统计中…</button>
          <button class="mini-btn" data-fill>补齐外观</button>
        </div>
        <input class="cr-alias" data-f="aliases" value="${esc((c.aliases || []).join('、'))}"
          placeholder="别名：其它叫法，顿号或逗号隔开（一起参与出场统计）">
        <textarea data-f="description" rows="2" placeholder="中文外观描述（给人看）">${esc(c.description)}</textarea>
        <textarea class="cr-en" data-f="promptEn" rows="2" placeholder="英文外观串（EN 模式拼进提示词）">${esc(c.promptEn)}</textarea>
        <textarea class="cr-zh" data-f="promptZh" rows="2" placeholder="中文外观串（中文模式拼进提示词）">${esc(c.promptZh)}</textarea>
      </div>`;
    list.appendChild(row);

    row.querySelectorAll('input,textarea,select').forEach(inp => {
      inp.oninput = inp.onchange = async () => {
        // 别名存数组，其它字段存字符串
        if (inp.dataset.f === 'aliases') {
          c.aliases = splitAliases(inp.value);
          await Store.put('characters', c);
          if (aliasTimer) clearTimeout(aliasTimer);
          aliasTimer = setTimeout(() => loadOccurrences(m), 700);
          return;
        }
        c[inp.dataset.f] = inp.value;
        await Store.put('characters', c);
        // 改了名字，出场统计也得跟着重算，否则次数对不上
        if (inp.dataset.f === 'name') {
          if (aliasTimer) clearTimeout(aliasTimer);
          aliasTimer = setTimeout(() => loadOccurrences(m), 700);
        }
      };
    });

    // 出场统计和「补齐外观」是同一个入口：都先让人挑原文片段
    row.querySelector('[data-occ]').onclick = () => openCharOccurrences(c);
    row.querySelector('[data-fill]').onclick = () => openCharOccurrences(c);

    const refBox = row.querySelector('[data-ref]');
    if (c.hasRef && c.refUrl) {
      const im = refBox.querySelector('img');
      im.src = c.refUrl;
      im.style.cssText = 'width:100%;height:100%;object-fit:cover;';
    }
    refBox.onclick = () => openRefSource(c, m);
    row.querySelector('[data-clear]').onclick = async () => {
      try {
        await API.clearCharRef(c.id);
        await reloadChars();
        renderCharList(m);
        render();
      } catch (e) { toast(e.message, 'err'); }
    };
    row.querySelector('[data-del]').onclick = async () => {
      if (!confirm('删除角色「' + c.name + '」？')) return;
      try {
        await Store.del('characters', c.id);
        APP.charOcc.delete(c.id);   // 统计里也一起摘掉，省得再扫一遍全书
        await reloadChars();
        renderCharList(m);
        render();
      } catch (e) { toast(e.message, 'err'); }
    };
  });

  const add = el('button', 'btn sm', '手动新增角色');
  add.onclick = addChar;
  list.appendChild(add);
  list.appendChild(el('div', '', '<div style="height:1px"></div>'));
  paintOcc(m);   // 已经有统计结果就直接刷上，不用等下一次请求
}

async function addChar() {
  const c = { id: uid('c'), name: '新角色', aliases: [], role: '配角', appearance: '', wardrobe: '', props: [], description: '', promptEn: '', promptZh: '' };
  try {
    const saved = await Store.put('characters', c);
    await reloadChars();
    const m = $('.modal');
    if (m) { renderCharList(m); loadOccurrences(m); }   // 新角色还没统计过，补一次
    render();
  } catch (e) { toast(e.message, 'err'); }
}

async function autoChars(m) {
  if (!APP.chapters.length) { toast('先导入正文', 'err'); return; }
  if (!APP.settings.llm.hasKey) { toast('还没配置 AI 接口', 'err'); openSettings(); return; }
  const btn = m.querySelector('.modal-foot .btn.primary');
  const old = btn.textContent;
  btn.textContent = '抽取中…'; btn.disabled = true;
  try {
    const list = await API.extractCharacters();
    APP.characters = list;
    renderCharList(m);
    loadOccurrences(m);   // 角色名单变了，出场统计要重算
    render();
    toast(`抽到 ${list.length} 个角色`, 'ok');
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    btn.textContent = old; btn.disabled = false;
  }
}

/* ============ 角色出场索引 / 补齐外观 ============ */
// 全程本地检索：后端扫一遍全书正文，回每个名字的出现次数、章节和若干原文片段。
// 前端只刷新徽标、不重绘列表，否则用户正在敲的输入框会丢焦点。

let occSeq = 0;
let scanSeq = 0;   // 扫描结果读取/重扫的序号，用来丢弃过期响应

/* ---- 未建卡的人物：直接数场景里的 characters，不调模型 ---- */
// 抽场景时模型已经消解过代词、统一了称呼，比按字面搜正文准。
// 泛称和代词偶尔也会被写进 characters，统计前先剔掉。
const NOT_A_NAME = new Set([
  '众人', '所有人', '大家', '旁白', '人群', '路人', '对方', '有人', '其他人', '两人', '三人',
  '他', '她', '它', '我', '你', '他们', '她们', '我们', '你们', '那人', '这人',
  '男人', '女人', '少年', '少女', '老人', '孩子', '小孩', '病人', '医生', '护士', '警察',
  '士兵', '服务员', '店员', '老板', '司机', '保镖', '保姆', '同事', '下属', '客人',
  '学生', '老师', '管家', '仆人', '群众', '观众', '行人',
]);

// 描述性指代的典型结尾：「看门汉子」「中年妇人」「外乡人」
const DESC_TAIL = /(汉子|妇人|老头|老者|老人|男孩|女孩|男子|女子|年轻人|中年人|少年|少女|姑娘|大汉|外乡人|黑衣人|白衣人)$/;

function isCharName(n) {
  if (!n || n.length < 2 || n.length > 5) return false;   // 人名一般 2-4 字，超过 5 字基本是描述
  if (NOT_A_NAME.has(n) || n.includes('的')) return false;
  if (DESC_TAIL.test(n)) return false;
  return /[\u4e00-\u9fa5A-Za-z]/.test(n);   // 至少得有个字，纯数字/标点不算
}

/* 所有场景里出现过的名字，按次数降序：[[名字, 次数], ...] */
function sceneCharCounts() {
  const map = new Map();
  APP.scenes.forEach(s => (s.characters || []).forEach(raw => {
    const n = String(raw || '').trim();
    if (!isCharName(n)) return;
    map.set(n, (map.get(n) || 0) + 1);
  }));
  return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
}

/* 用出场频次推档位：以最常出现的那个人为基准，比模型瞎猜稳 */
function suggestRole(count, max) {
  if (!max || !count) return '次要';
  const r = count / max;
  if (r >= 0.4) return '主角';
  if (r >= 0.12) return '配角';
  return '次要';
}

function occCount(c) {
  const st = APP.charOcc.get(c.id);
  return st ? st.count : 0;
}

function renderUnknownChars(m, list) {
  const cands = sceneCharCounts();
  if (!cands.length) return;
  // 名字或别名已经在卡片里的人不算
  const known = n => APP.characters.some(c => c.name === n || (c.aliases || []).includes(n));
  const todo = cands.filter(([n]) => !known(n));
  if (!todo.length) return;

  const SHOW = 8;
  const max = cands[0][1];
  const shown = todo.slice(0, APP.charUnknownAll ? todo.length : SHOW);
  const box = el('div', 'char-suggest');
  box.innerHTML = `
    <div class="cs-head">场景里还有 <b>${todo.length}</b> 个人物没建卡<span class="cs-tip">按出场次数排，点一下先看出场片段，再决定建不建卡</span></div>
    <div class="cs-list">${shown.map(([n, k]) => `
      <button class="cs-item" data-name="${esc(n)}" data-num="${k}">
        <span class="cs-name">${esc(n)}</span>
        <span class="cs-num">${k} 次 · 建议${suggestRole(k, max)}</span>
      </button>`).join('')}</div>
    ${todo.length > SHOW ? `<button class="mini-btn cs-more" data-more>${APP.charUnknownAll ? '收起' : '展开全部 ' + todo.length + ' 个'}</button>` : ''}`;
  list.appendChild(box);

  box.querySelectorAll('.cs-item').forEach(btn => {
    btn.onclick = () => pickCandidate(btn, +btn.dataset.num || 0, m, max);
  });
  const more = box.querySelector('[data-more]');
  if (more) more.onclick = () => { APP.charUnknownAll = !APP.charUnknownAll; renderCharList(m); };
}

/* ---- 全书人物扫描 ---- */
// 名字发现是抽样的（几段正文，一次小请求），出现次数是后端在全书正文里数的。
// 所以后段才登场的角色可能第一轮漏掉，但次数一旦出现就是全书的真实值。

/* 上一次的扫描结果存在库里（按作品），刷新、切书回来都不用再花钱扫一遍。
   重扫是覆盖式的：POST 完直接把新的这份填进内存。 */
async function loadCharScan(m) {
  const seq = ++scanSeq;
  try {
    const res = await API.charScanSaved();
    if (seq !== scanSeq) return;   // 期间又扫了一次，这次结果作废
    APP.charScan = res.items || [];
    APP.charScanSamples = res.samples || [];
    APP.charScanAt = res.scannedAt || 0;
    renderCharList(m);
  } catch (e) { /* 老版本后端没有这个接口，就当没扫过 */ }
}

async function scanChars(m) {
  if (!APP.chapters.length) { toast('先导入正文', 'err'); return; }
  if (!APP.settings.llm.hasKey) { toast('还没配置 AI 接口', 'err'); openSettings(); return; }
  if (APP.charScan.length && !confirm(`已有 ${APP.charScan.length} 个人物的扫描结果，重扫会覆盖它（保存的角色卡不受影响）。继续？`)) return;
  const btn = Array.from(m.querySelectorAll('.modal-foot .btn'))
    .find(b => b.textContent === '扫描全书人物');
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '扫描中…'; }
  const log = watchExtractLog('__scan__', '扫描全书人物');
  try {
    const res = await API.scanCharacters();   // 后端已经把结果存进当前作品了
    APP.charScan = res.items || [];
    APP.charScanSamples = res.samples || [];
    APP.charScanAt = res.scannedAt || 0;
    scanSeq++;   // 让还在飞的旧结果失效，免得覆盖刚扫的这份
    renderCharList(m);
    toast(`扫到 ${APP.charScan.length} 个人物`, 'ok');
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    await log.stop();
    if (btn) { btn.disabled = false; btn.textContent = old; }
  }
}

/* 扫描时间：只给个「几号扫的」，一眼看出这份结果新不新 */
function scanTimeText(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* 扫描结果：按全书出现次数排，默认只显示 >= 2 次的 */
function renderScanBlock(m, list) {
  const items = APP.charScan || [];
  if (!items.length) return;
  const known = n => APP.characters.some(c => c.name === n || (c.aliases || []).includes(n));
  const todo = items.filter(it => !known(it.name));
  if (!todo.length) return;

  const max = items[0].count || 1;
  const min = APP.charScanMin;
  const shown = todo.filter(it => it.count >= min);
  const hidden = todo.length - shown.length;
  const box = el('div', 'char-suggest scan');
  box.innerHTML = `
    <div class="cs-head">全书扫描到 <b>${todo.length}</b> 个人物没建卡
      <span class="cs-tip">抽样 ${APP.charScanSamples.length} 章 + 台词召回 · 次数按全书统计${APP.charScanAt ? ' · ' + scanTimeText(APP.charScanAt) + ' 扫的' : ''}</span>
      <label class="cs-min">只看
        <select id="scanMin">
          ${[1, 2, 5, 10].map(v => `<option value="${v}"${v === min ? ' selected' : ''}>≥${v} 次</option>`).join('')}
        </select>
      </label>
    </div>
    <div class="cs-list">${shown.map(it => `
      <button class="cs-item" data-name="${esc(it.name)}" data-num="${it.count}">
        <span class="cs-name">${esc(it.name)}</span>
        <span class="cs-num">${it.count} 次 · 建议${suggestRole(it.count, max)}</span>
      </button>`).join('') || '<span class="cs-num">没有满足次数的人物，把阈值调低试试</span>'}</div>
    ${hidden > 0 ? `<div class="cs-num" style="margin-top:6px">还有 ${hidden} 个低于 ${min} 次，没显示</div>` : ''}`;
  list.appendChild(box);

  box.querySelectorAll('.cs-item').forEach(btn => {
    btn.onclick = () => pickCandidate(btn, +btn.dataset.num || 0, m, max);
  });
  box.querySelector('#scanMin').onchange = e => {
    APP.charScanMin = +e.target.value || 1;
    renderCharList(m);
  };
}

/* 一键建卡：只填名字和建议档位，外观留空，之后在角色列表里挑原文补 */
async function addCharFromScene(name, count, m, max) {
  const top = max || (sceneCharCounts()[0] || [null, 0])[1];   // 档位按来源里的最高频算
  const c = {
    id: uid('c'), name, aliases: [], role: suggestRole(count, top),
    appearance: '', wardrobe: '', props: [], description: '', promptEn: '', promptZh: '',
  };
  try {
    await Store.put('characters', c);
    await reloadChars();
    renderCharList(m);
    await loadOccurrences(m);   // 建完立刻能看次数，不用等下一次刷新
    toast(`「${name}」已加入角色库`, 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

/* 点候选名：先按名字查全书出场片段，弹窗里确认后再建卡。
   查的时候把按钮按死，免得连点重复请求。 */
async function pickCandidate(btn, count, m, max) {
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    await openCharCandidate(btn.dataset.name, count, m, max);
  } finally {
    btn.disabled = false;
  }
}

/* 还没建卡的候选：弹窗只给人看出场列表，点「加入角色库」才真的落库 */
function openCharCandidate(name, count, m, max) {
  openOccModal({
    title: `出场 · ${name}`,
    name,
    selectable: false,
    loadPage: offset => API.charOccPreview(name, offset, OCC_PAGE_SIZE),
    note: st => st.count
      ? `全书共 <b>${st.count}</b> 次，涉及 ${st.chapters.length} 章。确认没问题就加入角色库，外观之后在列表里挑原文补。点任意一条可以跳过去看上下文。`
      : '正文里没直接搜到这个称呼，可能是别名或叙述里换过叫法，可以加进库再手动补别名。',
    buttons: (picked, getData) => [
      { text: '取消', act: closeModal },
      { text: '加入角色库', primary: true, act: () => {
        const d = getData() || {};
        closeModal();
        addCharFromScene(name, count || d.count, m, max);
      } },
    ],
  });
}

async function loadOccurrences(m) {
  const seq = ++occSeq;
  try {
    const res = await API.charOccurrences();
    if (seq !== occSeq) return;   // 又有更新的一次在跑，这次结果作废
    APP.charOcc = new Map((res.items || []).map(it => [it.id, it]));
    paintOcc(m);
  } catch (e) {
    if (seq !== occSeq) return;
    m.querySelectorAll('[data-occ]').forEach(n => { n.textContent = '出场统计失败'; });
  }
}

function paintOcc(m) {
  m.querySelectorAll('[data-occ]').forEach(node => {
    const st = APP.charOcc.get(node.dataset.occ);
    if (!st) { node.textContent = '统计中…'; return; }
    node.textContent = st.count ? `出现 ${st.count} 次 · ${st.chapters.length} 章` : '正文里没找到';
    node.classList.toggle('off', !st.count);
  });
}

/* 别名用逗号、顿号、分号、空格隔开都认 */
function splitAliases(v) {
  return (v || '').split(/[,，、;；\s]+/).map(s => s.trim()).filter(Boolean);
}

const OCC_PAGE_SIZE = 20;   // 出场片段弹窗一页给几段
/* 勾选先按角色记在内存里：点章节名跳去看上下文会把弹窗收掉，回来看时不用重勾 */
const occPickCache = new Map();

/* 出场片段弹窗：片段按页从后端取，勾选状态按「章节+位置」记，翻页不丢。
   cfg: { title, name, selectable, cacheKey, loadPage(offset), note(st)|string, buttons(picked, getData) } */
function openOccModal(cfg) {
  const picked = (cfg.cacheKey && occPickCache.get(cfg.cacheKey)) || new Map();   // key -> 片段，跨页保留
  if (cfg.cacheKey) occPickCache.set(cfg.cacheKey, picked);
  let items = [];
  let last = null;            // 最近一页的返回，含 count / total
  const box = openModal(cfg.title, `
    <div class="note" data-note>正在统计出场…</div>
    <div class="occ-list" data-list></div>
    <div class="occ-pager" data-pager></div>`, cfg.buttons(picked, () => last), 'wide');
  const noteEl = box.querySelector('[data-note]');
  const listEl = box.querySelector('[data-list]');
  const pagerEl = box.querySelector('[data-pager]');
  const keyOf = h => h.chapterId + ':' + h.start;
  let loading = false;   // 翻页请求还在路上：挡住连点，也让列表先保持原样

  function paintList() {
    if (!items.length) {
      listEl.innerHTML = '<div class="note">正文里没取到片段，换个别名再试</div>';
      return;
    }
    const tag = cfg.selectable ? 'label' : 'div';
    listEl.innerHTML = items.map((h, i) => `
      <${tag} class="occ-item${cfg.selectable ? '' : ' static'}"${cfg.selectable ? '' : ` data-jump="${i}"`}>
        ${cfg.selectable ? `<input type="checkbox" value="${i}" ${picked.has(keyOf(h)) ? 'checked' : ''}>` : ''}
        <div class="occ-body">
          <div class="occ-ch"><button type="button" class="occ-ch-btn" data-jump="${i}" title="跳到这一章的原文">${esc(h.title)}</button>${h.name !== cfg.name ? ' · 以「' + esc(h.name) + '」出现' : ''}</div>
          <div class="occ-txt">${esc(h.snippet)}</div>
        </div>
      </${tag}>`).join('');
    // 点章节名（或只读列表的整行）：收起弹窗，跳到那一章原文并把这处称呼标亮
    listEl.querySelectorAll('[data-jump]').forEach(node => {
      node.onclick = e => {
        e.preventDefault();   // 别让 label 顺手把勾选切了
        e.stopPropagation();
        const h = items[+node.dataset.jump];
        if (!h) return;
        closeAllModals();     // 角色库那层也一起收掉，免得挡住原文
        gotoOccurrence(h);
      };
    });
    if (!cfg.selectable) return;
    listEl.querySelectorAll('input[type=checkbox]').forEach(inp => {
      inp.onchange = () => {
        const h = items[+inp.value];
        if (!h) return;
        if (inp.checked) picked.set(keyOf(h), h); else picked.delete(keyOf(h));
        inp.parentElement.classList.toggle('on', inp.checked);
        paintPager();   // 顺带刷新「已勾 N」
      };
      inp.parentElement.classList.toggle('on', inp.checked);
    });
  }

  function paintPager() {
    const total = last ? last.total || 0 : 0;
    if (!total) { pagerEl.innerHTML = ''; return; }
    const pages = Math.max(1, Math.ceil(total / OCC_PAGE_SIZE));
    const cur = Math.floor((last.offset || 0) / OCC_PAGE_SIZE) + 1;
    const nav = pages > 1 ? `
      <button class="btn ghost" data-prev ${cur <= 1 ? 'disabled' : ''}>上一页</button>` : '';
    const nav2 = pages > 1 ? `
      <button class="btn ghost" data-next ${cur >= pages ? 'disabled' : ''}>下一页</button>` : '';
    const jump = pages > 1 ? `
      <span class="occ-jump">跳至 <input type="number" min="1" max="${pages}" value="${cur}" data-page> 页
        <button class="btn ghost" data-go>跳转</button></span>` : '';
    pagerEl.innerHTML = `${nav}
      <span class="occ-page-info">第 ${cur} / ${pages} 页 · 共 ${total} 段${picked.size ? ` · 已勾 ${picked.size}` : ''}</span>${nav2}${jump}`;
    const prevBtn = pagerEl.querySelector('[data-prev]');
    const nextBtn = pagerEl.querySelector('[data-next]');
    if (prevBtn) prevBtn.onclick = () => load(Math.max(0, (last.offset || 0) - OCC_PAGE_SIZE));
    if (nextBtn) nextBtn.onclick = () => load((last.offset || 0) + OCC_PAGE_SIZE);
    const pageInp = pagerEl.querySelector('[data-page]');
    const goBtn = pagerEl.querySelector('[data-go]');
    if (!pageInp || !goBtn) return;
    const go = () => {
      const v = Math.min(pages, Math.max(1, parseInt(pageInp.value, 10) || 1));
      if (v === cur) { pageInp.value = v; return; }
      load((v - 1) * OCC_PAGE_SIZE);
    };
    goBtn.onclick = go;
    pageInp.onkeydown = e => { if (e.key === 'Enter') go(); };
  }

  async function load(offset) {
    if (loading) return;   // 上一页还没回来，别连点叠请求
    loading = true;
    if (!items.length) {
      // 首次进来才放检索提示；翻页保持上一页内容，直接换成新结果，列表不闪
      listEl.innerHTML = '<div class="note">正在检索原文…</div>';
      pagerEl.innerHTML = '';
    } else {
      listEl.classList.add('loading');
    }
    try {
      last = await cfg.loadPage(Math.max(0, offset));
    } catch (e) {
      loading = false;
      listEl.classList.remove('loading');
      listEl.innerHTML = `<div class="note">${esc(e.message)}</div>`;
      return;
    }
    loading = false;
    listEl.classList.remove('loading');
    items = last.hits || [];
    noteEl.innerHTML = typeof cfg.note === 'function' ? cfg.note(last) : cfg.note;
    // 第一页默认勾第一次出场那段：正面描写通常最全
    if (cfg.selectable && !picked.size && !(last.offset || 0) && items.length) {
      picked.set(keyOf(items[0]), items[0]);
    }
    paintList();
    paintPager();
    listEl.scrollTop = 0;   // 换了一整页内容，滚动位置跟着回顶
  }

  load(0);
}

/* 挑原文片段：默认勾第一次出场那段，通常正面描写最全 */
function openCharOccurrences(c) {
  const st = APP.charOcc.get(c.id);
  if (!st) { toast('还在统计出场，稍等一下再点', 'err'); return; }
  if (!st.count) { toast('正文里没搜到这个名字，先把别名补上再试', 'err'); return; }
  openOccModal({
    title: `出场 · ${st.name}`,
    name: st.name,
    selectable: true,
    cacheKey: c.id,     // 跳去看上下文再回来，勾选还在
    loadPage: offset => API.charOccPage(c.id, offset, OCC_PAGE_SIZE),
    note: `全书共 <b>${st.count}</b> 次，涉及 ${st.chapters.length} 章。挑 1~3 段最能说明长相的原文（第一次出场通常最全），AI 只按选中的段落写外观。点章节名可以跳过去看上下文（弹窗会一起收掉，勾选留着）。`,
    buttons: picked => [
      { text: '取消', act: closeModal },
      { text: '让 AI 写外观', primary: true, act: () => {
        const chosen = Array.from(picked.values());
        if (!chosen.length) { toast('先勾选至少一段原文', 'err'); return; }
        if (chosen.length > 4) { toast('最多选 4 段，段落太多容易揉成四不像', 'err'); return; }
        occPickCache.delete(c.id);   // 已经拿去写外观了，下次重新挑
        closeModal();
        openCharDescribe(c, chosen);
      } },
    ],
  });
}

// 外观六项：顺序就是弹窗里的顺序
const CHAR_FILL_FIELDS = [
  ['appearance', '外观特征', 2],
  ['wardrobe', '常穿服装', 2],
  ['props', '随身道具', 1],
  ['description', '中文描述', 3],
  ['promptZh', '中文出图串', 3],
  ['promptEn', '英文出图串', 3],
];

function fieldVal(res, k) {
  return k === 'props' ? (res.props || []).join('、') : (res[k] || '');
}

async function openCharDescribe(c, picked) {
  const texts = picked.map(p => p.snippet);
  const m = openModal(`AI 写的外观 · ${c.name}`,
    `<div class="note">正在读选中的 ${picked.length} 段原文，归纳外观…</div>`, [
      { text: '取消', act: closeModal },
      { text: '写入空字段', primary: true, act: box => applyCharDescribe(c, box) },
    ], 'wide');
  const btn = m.querySelector('.modal-foot .btn.primary');
  btn.disabled = true;
  try {
    const res = await API.describeCharacter(c.id, texts);
    m.querySelector('.modal-body').innerHTML = `
      <div class="note">原文没写到的项会留空。<b>只填空着的格子，已经定稿的字段不动</b>；写入之前可以随便改。</div>
      <div class="occ-picked">${picked.map(p => `<div class="occ-txt">${esc(p.snippet)}</div>`).join('')}</div>
      ${CHAR_FILL_FIELDS.map(([k, label, rows]) => {
        const has = k === 'props' ? (c.props || []).length > 0 : !!String(c[k] || '').trim();
        return `<div class="mfield"><label>${label}${has ? '<span class="lab-hint">已有内容，不会覆盖</span>' : ''}</label>
          <textarea data-k="${k}" rows="${rows}">${esc(fieldVal(res, k))}</textarea></div>`;
      }).join('')}`;
    btn.disabled = false;
  } catch (e) {
    m.querySelector('.modal-body').innerHTML = `<div class="note err">${esc(e.message)}</div>`;
    btn.remove();   // 没内容可写，主按钮撤掉，免得点了没反应
    toast(e.message, 'err');
  }
}

/* 只补空字段：已有内容的格子一律跳过，宁可少写也不覆盖定稿 */
async function applyCharDescribe(c, box) {
  const filled = [];
  CHAR_FILL_FIELDS.forEach(([k]) => {
    const ta = box.querySelector('[data-k="' + k + '"]');
    const v = ta ? ta.value.trim() : '';
    if (!v) return;
    if (k === 'props') {
      if ((c.props || []).length) return;
      c.props = splitAliases(v);
    } else {
      if (String(c[k] || '').trim()) return;
      c[k] = v;
    }
    filled.push(k);
  });
  if (!filled.length) { closeModal(); toast('这几格都已经有内容了，没有覆盖', 'ok'); return; }
  try {
    await Store.put('characters', c);
    await reloadChars();
    // 底下那个角色库弹窗要跟着刷新（本弹窗还在栈顶）
    const listModal = document.querySelector('#modalRoot .modal');
    if (listModal) renderCharList(listModal);
    render();
    closeModal();
    toast(`写入了 ${filled.length} 项`, 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

/* 参考图：本地文件 / 从出过的图里挑，最后都走同一个写库接口 */
function openRefSource(c, listModal) {
  const m = openModal('参考图 · ' + c.name, `
    <div class="note">参考图会喂给 ComfyUI 的图生图 / IPAdapter。挑一张<b>能看清长相</b>的图，别用大特写或者糊的。</div>
    <div class="ref-src">
      <button class="mini-btn" data-up>上传本地图片</button>
      <button class="mini-btn" data-pick>从已有图里挑</button>
    </div>`, [{ text: '取消', act: closeModal }]);
  m.querySelector('[data-up]').onclick = () => { closeModal(); pickRefFile(c, listModal); };
  m.querySelector('[data-pick]').onclick = () => { closeModal(); openRefPicker(c, listModal); };
}

function pickRefFile(c, listModal) {
  const fi = document.createElement('input');
  fi.type = 'file'; fi.accept = 'image/*';
  fi.onchange = () => {
    const f = fi.files[0];
    if (!f) return;
    const r = new FileReader();
    r.onload = async () => {
      try {
        await API.uploadCharRef(c.id, new Blob([r.result], { type: f.type }));
        await reloadChars();
        if (listModal) renderCharList(listModal);
        render();
        toast('参考图已更新', 'ok');
      } catch (e) { toast(e.message, 'err'); }
    };
    r.readAsArrayBuffer(f);
  };
  fi.click();
}

const REF_PICK_PAGE = 48;   // 一次铺多少张，整本书的图可能好几百，别一次全渲染

async function openRefPicker(c, listModal) {
  const m = openModal('从已有图里挑 · ' + c.name, '<div class="note">读取图片…</div>', [
    { text: '取消', act: closeModal },
  ], 'wide');
  const body = m.querySelector('.modal-body');
  let imgs = [];
  try {
    imgs = (await API.images()) || [];
  } catch (e) {
    body.innerHTML = `<div class="note err">${esc(e.message)}</div>`;
    return;
  }
  let onlyScene = false;   // 分镜图通常比选段图更适合当参考
  let shown = REF_PICK_PAGE;

  const paint = () => {
    const pool = onlyScene ? imgs.filter(x => x.kind === 'scene') : imgs;
    body.innerHTML = `
      <div class="ref-bar">
        <span>共 ${pool.length} 张</span>
        <label><input type="checkbox" id="refOnlyScene" ${onlyScene ? 'checked' : ''}> 只显示分镜图</label>
      </div>
      <div class="ref-grid">${pool.slice(0, shown).map(im => `
        <div class="ref-cell" data-iid="${im.id}" title="${esc(im.prompt || '')}">
          <img src="${im.thumbUrl}" loading="lazy" alt="">
        </div>`).join('') || '<div class="note">这本书还没有出过图</div>'}
      </div>
      ${pool.length > shown ? `<button class="mini-btn" id="refMore">加载更多（还有 ${pool.length - shown} 张）</button>` : ''}`;
    body.querySelector('#refOnlyScene').onchange = e => {
      onlyScene = e.target.checked;
      shown = REF_PICK_PAGE;
      paint();
    };
    const more = body.querySelector('#refMore');
    if (more) more.onclick = () => { shown += REF_PICK_PAGE; paint(); };
    body.querySelectorAll('.ref-cell').forEach(cell => {
      cell.onclick = () => setCharRefFromImage(cell.dataset.iid, c, listModal);
    });
  };
  paint();
}

async function setCharRefFromImage(iid, c, listModal) {
  try {
    await API.asRef(iid, c.id);   // 后端把图复制成参考图，删原图不影响
    await reloadChars();
    if (listModal) renderCharList(listModal);
    render();
    closeModal();
    toast('参考图已更新', 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

/* ============ 原文对照（右侧面板，和分镜列表共用同一个展示位） ============ */
function renderReader(body, ch, scenes, data) {
  const content = ch.content || '';
  if (!content) {
    body.innerHTML = '<div class="note">没有取到本章原文，重新导入一次这本书试试。</div>';
    return;
  }
  if (!scenes.length) {
    // 还没抽场景：直接给一份干净的原文，抽完之后这里会变成逐镜对照
    body.innerHTML = `
      <div class="reader-sum">
        <span>原文 ${content.length} 字</span>
        <span>场景 0 个</span>
        <span class="tip">抽完场景后，这段原文里会标出每个镜头对应的区间</span>
      </div>
      <div class="reader"><div class="reader-orig">${esc(content)}</div></div>`;
    return;
  }
  const found = new Map();
  (data.items || []).forEach(it => { if (it.start != null) found.set(it.sceneId, it); });
  // 抽取时记下的原文区间最准，优先用它（覆盖模糊对齐的结果）
  scenes.forEach(s => {
    if (s.srcStart != null && s.srcEnd != null && s.srcEnd > s.srcStart) {
      found.set(s.id, { start: s.srcStart, end: s.srcEnd, source: 'exact', ratio: 1 });
    }
  });

  const hits = scenes.map((s, i) => ({ s, no: i + 1, a: found.get(s.id) }))
    .filter(x => x.a)
    .sort((p, q) => p.a.start - q.a.start);
  const misses = scenes.map((s, i) => ({ s, no: i + 1 })).filter(x => !found.has(x.s.id));

  const lineStart = pos => {
    const i = content.lastIndexOf('\n', Math.max(0, pos - 1));
    return i < 0 ? 0 : i + 1;
  };

  // 场景归属区：从本场景锚点所在行开头，到下一个锚点所在行开头
  const bandStart = [];
  hits.forEach((x, k) => {
    if (k === 0) { bandStart.push(0); return; }
    const prev = bandStart[k - 1];
    const line = lineStart(x.a.start);
    bandStart.push(Math.min(Math.max(line, prev), x.a.start));
  });
  const bandEnd = hits.map((x, k) => {
    const next = k + 1 < hits.length ? bandStart[k + 1] : content.length;
    return Math.max(next, Math.min(x.a.end, content.length));
  });

  let html = '';
  let pos = 0;
  hits.forEach((x, k) => {
    const bStart = Math.max(pos, bandStart[k]);
    const bEnd = Math.max(bStart, bandEnd[k]);
    // data-s 记的是这段文字在整章里的起点，选中生图靠它换算字符偏移
    if (bStart > pos) html += `<span class="seg" data-s="${pos}">${esc(content.slice(pos, bStart))}</span>`;
    const mid = content.slice(bStart, bEnd);
    const ms = Math.max(0, Math.min(x.a.start - bStart, mid.length));
    const me = Math.max(ms, Math.min(x.a.end - bStart, mid.length));
    // 行号走 CSS ::before（data-no），DOM 里只剩原文，选区偏移才不会算错
    html += `<span class="band" data-s="${bStart}" data-sid="${x.s.id}">`
      + esc(mid.slice(0, ms))
      + `<mark class="hl" data-sid="${x.s.id}" data-no="${x.no}">${esc(mid.slice(ms, me))}</mark>`
      + esc(mid.slice(me))
      + '</span>';
    pos = bEnd;
  });
  if (pos < content.length) html += `<span class="seg" data-s="${pos}">${esc(content.slice(pos))}</span>`;

  const rows = hits.map(x => `
    <div class="reader-row" data-sid="${x.s.id}">
      <span class="no">${String(x.no).padStart(2, '0')}</span>
      <span class="tx"><b>${esc(x.s.title)}</b>${esc(x.s.place || '')}${x.s.time ? ' · ' + esc(x.s.time) : ''}</span>
    </div>`).join('') + misses.map(x => `
    <div class="reader-row miss" data-sid="${x.s.id}">
      <span class="no">${String(x.no).padStart(2, '0')}</span>
      <span class="tx"><b>${esc(x.s.title)}</b>原文里没定位到（可能被改写）</span>
    </div>`).join('');

  body.innerHTML = `
    <div class="reader-sum">
      <span>原文 ${content.length} 字</span>
      <span>场景 ${scenes.length} 个</span>
      <span>已定位 ${hits.length} 个</span>
      ${misses.length ? `<span class="warn">未定位 ${misses.length} 个</span>` : ''}
      <span class="tip">浅色底纹＝该场景对应的原文范围，深色＋编号＝定位到的原句</span>
    </div>
    <div class="reader">
      <div class="reader-orig">${html}</div>
      <div class="reader-side">${rows}</div>
    </div>`;

  const rowEls = [...body.querySelectorAll('.reader-row')];
  const markEls = [...body.querySelectorAll('mark.hl')];
  const activate = (sid, from) => {
    body.querySelectorAll('.on').forEach(e => e.classList.remove('on'));
    const mark = markEls.find(m => m.dataset.sid === sid);
    const row = rowEls.find(r => r.dataset.sid === sid);
    if (row) row.classList.add('on');
    if (mark) {
      mark.classList.add('on');
      if (from !== mark) mark.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  };
  rowEls.forEach(r => {
    r.onclick = () => {
      if (!found.has(r.dataset.sid)) { toast('这一镜没有在原文里定位到'); return; }
      activate(r.dataset.sid, r);
    };
  });
  markEls.forEach(mk => { mk.onclick = () => activate(mk.dataset.sid, mk); });
  // 从搜索结果跳进来时别抢先滚到第一个锚点，位置交给 applyFindHighlight
  if (markEls.length && !APP.findTarget) activate(markEls[0].dataset.sid, markEls[0]);
}

/* ============ 原文选段配图（和分镜分开存、分开看） ============ */

async function refreshSnips(chapterId) {
  const cid = chapterId || (APP.curChapter && APP.curChapter.id);
  if (!cid) { APP.snips = []; return []; }
  try {
    APP.snips = (await API.listSnips(cid)) || [];
  } catch (e) {
    APP.snips = [];
    return APP.snips;
  }
  refreshChapterStats();   // 出图 / 删选段后，侧栏这一章的配图数跟着变
  return APP.snips;
}

// 把 DOM 选区换算成整章字符位置：靠渲染时打的 data-s
function offsetIn(root, node, offset) {
  const holder = node.nodeType === 1 ? node : node.parentElement;
  const seg = holder && holder.closest('[data-s]');
  if (!seg || !root.contains(seg)) return null;
  const pre = document.createRange();
  pre.selectNodeContents(seg);
  try {
    pre.setEnd(node, offset);
  } catch (e) {
    return null;
  }
  return (+seg.dataset.s || 0) + pre.toString().length;
}

function readSelection() {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const holder = range.startContainer.nodeType === 1
    ? range.startContainer : range.startContainer.parentElement;
  const root = holder && holder.closest('.reader-orig, .br-body');
  if (!root) return null;
  const a = offsetIn(root, range.startContainer, range.startOffset);
  const b = offsetIn(root, range.endContainer, range.endOffset);
  const text = String(range.toString() || '').replace(/\s+/g, ' ').trim();
  if (a == null || b == null || b <= a || !text) return null;
  return { start: Math.min(a, b), end: Math.max(a, b), text: text, rect: range.getBoundingClientRect() };
}

function hideSnipFab() {
  const fab = $('#snipFab');
  if (fab) fab.classList.add('hidden');
}

function showSnipFab(info, at) {
  let fab = $('#snipFab');
  if (!fab) {
    fab = el('button', 'snip-fab', '生图');
    fab.id = 'snipFab';
    fab.title = '用选中的这段原文单独出图（与分镜分开保存）';
    document.body.appendChild(fab);
  }
  fab.onmousedown = e => e.preventDefault();   // 按下按钮别把选区弄丢
  fab.onclick = () => {
    hideSnipFab();
    openSnipPanel(info);
  };
  // 贴着鼠标右下方出现；靠近视口边缘就翻到另一侧，别跑出屏幕
  const x = (at && at.x) || info.rect.right || 0;
  const y = (at && at.y) || info.rect.bottom || 0;
  const w = 62, h = 30, gap = 10;
  const left = x + gap + w > window.innerWidth ? Math.max(8, x - gap - w) : x + gap;
  const top = y + gap + h > window.innerHeight ? Math.max(8, y - gap - h) : y + gap;
  fab.style.left = left + 'px';
  fab.style.top = top + 'px';
  fab.classList.remove('hidden');
}

// 选中后先让模型写一版中英出图串，用户确认或改完再下单
function openSnipPanel(info) {
  const m = openModal('选中这段生图', `
    <div class="note">选段 ${info.text.length} 字 · 这张图单独保存，不会进分镜列表。</div>
    <div class="snip-quote">${esc(info.text)}</div>
    <div class="mfield">
      <label>出图提示词<span class="lab-hint">不会自动调模型，点按钮才写；也可以自己填</span></label>
      <div style="display:flex;gap:10px;">
        <button class="mini-btn" id="snipAi">AI 写提示词</button>
        <button class="mini-btn" id="snipFill" title="把上面选中的原文填进中文出图串">用原文填入</button>
      </div>
    </div>
    <div class="mfield"><label>中文出图串</label><textarea id="snipZh" rows="4" placeholder="留空就只用另一种语言的串"></textarea></div>
    <div class="mfield"><label>英文出图串</label><textarea id="snipEn" rows="4" placeholder="留空就只用另一种语言的串"></textarea></div>
  `, [
    { text: '取消', act: closeModal },
    { text: '出图', primary: true, act: async (box) => {
      const zh = box.querySelector('#snipZh').value.trim();
      const en = box.querySelector('#snipEn').value.trim();
      const use = isZh() ? (zh || en) : (en || zh);
      if (!use) { toast('提示词是空的，点「AI 写提示词」或自己填一条', 'err'); return; }
      const btn = box.querySelector('.modal-foot .btn.primary');
      btn.disabled = true;
      btn.textContent = '出图中…';
      try {
        const res = await API.createSnip({
          chapterId: APP.curChapter.id,
          srcStart: info.start, srcEnd: info.end, text: info.text,
          prompt: withStyle(use), promptZh: zh, promptEn: en,
        });
        const log = watchExtractLog(res.job.id, '出图 · 选中这段');
        try {
          await API.waitJob(res.job.id, j => { btn.textContent = j.stage || '出图中…'; });
        } finally {
          await log.stop();
        }
        await refreshSnips();
        closeModal();
        // 出图成功后直接切到「配图」，否则用户看不到刚出的这张
        APP.view = 'snips';
        renderBoard();
        toast('已生成，已切到「配图」', 'ok');
      } catch (e) {
        btn.disabled = false;
        btn.textContent = '出图';
        toast(e.message, 'err');
      }
    } },
  ]);

  // 直接把选中的原文塞进中文出图串；已有内容就续在后面，别把用户敲的冲掉
  m.querySelector('#snipFill').onclick = () => {
    const ta = m.querySelector('#snipZh');
    const src = String(info.text || '').replace(/\s+/g, ' ').trim();
    ta.value = ta.value.trim() ? ta.value.trimEnd() + '，' + src : src;
    ta.focus();
    ta.selectionStart = ta.selectionEnd = ta.value.length;
  };

  // 只有点了「AI 写提示词」才请求模型；不点就纯手工填，直接出图
  const aiBtn = m.querySelector('#snipAi');
  aiBtn.onclick = async () => {
    aiBtn.disabled = true;
    aiBtn.textContent = '写提示词中…';
    try {
      const res = await API.previewPrompts(info.text, 1);
      const it = (res && res.items && res.items[0]) || {};   // 接口返回的是 {items:[...]}
      m.querySelector('#snipZh').value = it.promptZh || '';
      m.querySelector('#snipEn').value = it.promptEn || '';
      if (!it.promptZh && !it.promptEn) toast('模型没写出提示词，自己填一条吧', 'err');
    } catch (e) {
      toast('提示词没写出来：' + e.message, 'err');
    } finally {
      aiBtn.disabled = false;
      aiBtn.textContent = 'AI 写提示词';
    }
  };
}

// 配图视图：本章所有选段 + 出的图
async function renderSnipGrid(host, ch, seq) {
  const alive = () => seq === APP.boardSeq;
  host.innerHTML = '<div class="note">读取配图…</div>';
  let items = [];
  try {
    items = (await API.listSnips(ch.id)) || [];
  } catch (e) {
    if (alive()) host.innerHTML = `<div class="note err">配图没取到：${esc(e.message)}</div>`;
    return;
  }
  APP.snips = items;
  if (!alive()) return;
  if (!items.length) {
    host.innerHTML = '<div class="note">这一章还没有选段配图。切到「原文」，用鼠标选中一段文字，点浮出的「生图」。</div>';
    return;
  }
  host.innerHTML = '';
  items.forEach((sp, i) => {
    const card = el('article', 'scene-card snip-card');
    card.innerHTML = `
      <div class="sc-thumb">${sp.latestImageId ? '' : '<span class="ph">选段</span>'}</div>
      <div class="sc-body">
        <h4 class="sc-title"><span class="no">${String(i + 1).padStart(2, '0')}</span>${esc(sp.text.slice(0, 12))}</h4>
        <p class="sc-action">${esc(sp.text.slice(0, 120))}${sp.text.length > 120 ? '…' : ''}</p>
        <div class="sc-tags">
          <span class="tag">${sp.imageCount || 0} 张图</span>
          <span class="tag shot">第 ${sp.srcStart == null ? '?' : sp.srcStart} 字起</span>
        </div>
      </div>`;
    if (sp.latestImageId) {
      const img = el('img');
      img.src = '/api/images/' + sp.latestImageId + '/thumb';
      img.loading = 'lazy';
      img.title = '点击查看大图';
      // 点缩略图先弹大图，点卡片其他地方才是进选段详情
      img.onclick = e => {
        e.stopPropagation();
        previewImage('/api/images/' + sp.latestImageId + '/file', sp.prompt || sp.text);
      };
      const ph = card.querySelector('.ph');
      if (ph) ph.remove();
      card.querySelector('.sc-thumb').appendChild(img);
    }
    card.onclick = () => openSnipDetail(sp);
    host.appendChild(card);
  });
}

async function openSnipDetail(sp) {
  let imgs = [];
  try { imgs = (await API.snipImages(sp.id)) || []; } catch (e) { /* 忽略 */ }
  const box = openModal('选段配图', `
    <div class="note">选段 ${sp.text.length} 字 · 共 ${imgs.length} 张图</div>
    <div class="snip-quote">${esc(sp.text)}</div>
    <div class="mfield"><label>提示词 · 改完点「再出一张」</label><textarea id="snipEdit" rows="4">${esc(sp.prompt)}</textarea></div>
    <div class="snip-shots">${imgs.map(im => `
      <div class="snip-shot">
        <img src="${im.thumbUrl}" alt="" data-shot="${im.id}" title="点击查看大图">
        <button class="mini-btn" data-pick="${im.id}" ${sp.latestImageId === im.id ? 'disabled' : ''}>
          ${sp.latestImageId === im.id ? '当前使用' : '用这张'}
        </button>
      </div>`).join('') || '<div class="note">还没出图</div>'}</div>
  `, [
    { text: '删除选段', act: async () => {
      try {
        await API.deleteSnip(sp.id);
        await refreshSnips();
        closeModal();
        renderBoard();
        toast('已删除', 'ok');
      } catch (e) { toast(e.message, 'err'); }
    } },
    { text: '再出一张', primary: true, act: async (box2) => {
      const prompt = box2.querySelector('#snipEdit').value.trim();
      if (!prompt) { toast('提示词是空的', 'err'); return; }
      const btn = box2.querySelector('.modal-foot .btn.primary');
      btn.disabled = true;
      btn.textContent = '出图中…';
      try {
        const res = await API.generateSnip(sp.id, { prompt: prompt });
        const log = watchExtractLog(res.job.id, '出图 · 再出一张');
        try {
          await API.waitJob(res.job.id, j => { btn.textContent = j.stage || '出图中…'; });
        } finally {
          await log.stop();
        }
        await refreshSnips();
        closeModal();
        APP.view = 'snips';   // 再出一张后同样跳到「配图」
        renderBoard();
        toast('已生成', 'ok');
      } catch (e) {
        btn.disabled = false;
        btn.textContent = '再出一张';
        toast(e.message, 'err');
      }
    } },
  ]);

  // 点图弹大图：和分镜图共用同一套预览
  box.querySelectorAll('[data-shot]').forEach(im => {
    im.onclick = () => {
      const rec = imgs.find(x => x.id === im.dataset.shot);
      if (rec) previewImage(rec.url, sp.prompt || sp.text);
    };
  });

  // 「用这张」：只改展示用的那张，历史图都留着
  box.querySelectorAll('[data-pick]').forEach(b => {
    b.onclick = async () => {
      try {
        await API.pickSnipImage(sp.id, b.dataset.pick);
        await refreshSnips();
        closeModal();
        renderBoard();
      } catch (e) { toast(e.message, 'err'); }
    };
  });
}

/* ============ 自定义出图（单纯的出图客户端：一条提示词直接出图，只留历史） ============ */
function withStyle(prompt) {
  const zh = isZh();
  const style = (zh ? (APP.settings.styleZh || APP.settings.style) : APP.settings.style) || '';
  const head = style.trim().replace(/[,，\s]+$/, '');
  // 和分镜出图一样，风格词后面接作品类型
  const body = String(prompt || '').trim();
  return [head, worldWords(zh), body].filter(Boolean).join(', ');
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

const CUSTOM_PAGE = 20;   // 出图历史一页多少条：后端分页给，滚到底再要下一页

/* 出图台：一级视图，不是弹窗。只建一次，之后靠 setMode 切显示；
   离开时停轮询，回来时重取历史（历史是全局的，不跟作品走）。 */
let studioReady = false;
let studioResume = null;   // 进入视图：刷新历史 + 接回进行中任务
let studioPause = null;    // 离开视图：停掉 1s 的轮询
let plWfSync = null;       // 设置里存 / 删模板后回调一次，让出图台的工作流下拉跟着变

function openPromptLab() {
  if (studioReady) return;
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
        <span class="pl-kbd">Ctrl / ⌘ + Enter</span>
        <button id="plGen" class="btn primary pl-gen">出图</button>
      </div>
    </div>
    <div class="pl-params">
      <div class="chip-picker pl-ratio" id="plRatio">${SIZE_RATIOS.map(k => {
        const [a, b] = k.split(':').map(Number);
        const r = a / b;
        const iw = r >= 1 ? 20 : 20 * r;
        const ih = r >= 1 ? 20 / r : 20;
        return `<button class="chip ratio-chip" data-ratio="${k}" title="${k} 构图">
          <i style="width:${iw.toFixed(1)}px;height:${ih.toFixed(1)}px"></i><span>${k}</span></button>`;
      }).join('')}</div>

      <button id="plSummary" class="pl-summary" aria-expanded="false" aria-controls="plMore" title="展开分辨率 / 数量 / 工作流">
        <span id="plSummaryText"></span>
        <span class="pl-sum-toggle"><span class="pl-sum-label">展开参数</span><span class="pl-sum-caret" aria-hidden="true">▾</span></span>
      </button>

      <div id="plMore" class="pl-more hidden">
        <div class="mrow">
          <div class="mfield"><label>分辨率 · 按总像素算</label>
            <div class="chip-picker" id="plTier"><button class="chip" data-edge="1024">1K</button><button class="chip" data-edge="2048">2K</button><button class="chip" data-edge="4096">4K</button></div>
          </div>
          <div class="mfield pl-f-count"><label>一次出几张</label>
            <div class="chip-picker" id="plCount"><button class="chip" data-count="1">1</button><button class="chip" data-count="2">2</button><button class="chip" data-count="4">4</button></div>
          </div>
        </div>
        <div class="mrow">
          <div class="mfield pl-f-wh"><label>宽</label><input id="plW" type="number" step="64"></div>
          <div class="mfield pl-f-wh"><label>高</label><input id="plH" type="number" step="64"></div>
          <div class="mfield pl-f-wf"><label>工作流模板</label><select id="plWf"></select></div>
        </div>
        <p class="pl-size-note">宽高按 64 对齐，范围 256–2048；改完自动重算档位。</p>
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
  $('#studioBody').appendChild(m);
  studioReady = true;   // 建完才算建好：中途出错下次进来还能重建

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
  const sumBtn = m.querySelector('#plSummary');        // 参数摘要：点开才露出档位 / 数量 / 模板
  const sumText = m.querySelector('#plSummaryText');
  const moreBox = m.querySelector('#plMore');
  let histImgs = [];        // 已取到的出图历史：最新出的在前
  let histTotal = 0;        // 后端报的总数，用来判断还有没有下一页
  let histLoading = false;  // 正在取页，挡住滚动 / 按钮的重复请求

  // 尺寸 / 工作流只在这里生效：存在浏览器里，下次打开还是上次那套，不动 settings.json
  const PL_KEY = 'sa.customImgOpts';
  let plOpts;
  try { plOpts = JSON.parse(localStorage.getItem(PL_KEY) || '{}') || {}; } catch (e) { plOpts = {}; }
  const wIn = m.querySelector('#plW');
  const hIn = m.querySelector('#plH');
  const wfSel = m.querySelector('#plWf');
  // 模板库现取：设置里存 / 删模板时会把 image.workflows 整份换掉，
  // 抱住旧引用就永远是打开出图台那一刻的快照（新模板不出现、删掉的还留在下拉里）
  const wfLibNow = () => (APP.settings.image && APP.settings.image.workflows) || {};
  // 模板库条目：新格式 {workflow, defaults}，早期只存了一段 JSON 字符串
  const wfEntry = name => {
    const e = wfLibNow()[name];
    return typeof e === 'string' ? { workflow: e, defaults: {} } : (e || {});
  };
  // 下拉选项跟着模板库走：点开下拉 / 键盘切进来时比对一次名称表，变了才重建，
  // 没变就不动 DOM（正展开的原生下拉被重写会被关掉）
  let wfSig = null;
  function syncWfOptions() {
    const names = Object.keys(wfLibNow());
    const sig = names.join('\u0001');
    if (sig === wfSig) return false;
    wfSig = sig;
    const keep = wfSel.value || plOpts.wf || '';
    wfSel.innerHTML = '<option value="">跟随设置</option>' +
      names.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
    // 选中的那份被删了：退回「跟随设置」，别停在一个已经不存在的项上
    wfSel.value = names.indexOf(keep) >= 0 ? keep : '';
    return true;
  }
  syncWfOptions();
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
  function rememberOpts() {
    plOpts.width = +wIn.value || 0;
    plOpts.height = +hIn.value || 0;
    plOpts.wf = wfSel.value;
    plOpts.count = plCount;
    try {
      localStorage.setItem(PL_KEY, JSON.stringify({
        width: plOpts.width, height: plOpts.height, wf: plOpts.wf, count: plOpts.count,
      }));
    } catch (e) { /* 隐私模式下写不进去，忽略 */ }
  }
  markCount();
  [wfSel, wIn, hIn].forEach(el => el.addEventListener('change', rememberOpts));

  /* ---------- 参数摘要 / 宽高对齐 / 示例词 / 提示词历史 ---------- */

  // 摘要条：不展开也能看清「多少像素、几张、哪套模板」
  function paintSummary() {
    const w = +wIn.value || 0;
    const h = +hIn.value || 0;
    const bits = [];
    if (w > 0 && h > 0) bits.push(`${w} × ${h}`);
    const r = litRatio();
    if (r) bits.push(r);
    bits.push(`${plCount} 张`);
    bits.push(wfSel.value || '跟随设置');
    sumText.textContent = bits.join(' · ');
  }
  const sumLabel = sumBtn.querySelector('.pl-sum-label');
  sumBtn.onclick = () => {
    const open = moreBox.classList.contains('hidden');
    moreBox.classList.toggle('hidden', !open);
    sumBtn.classList.toggle('open', open);
    sumBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    sumLabel.textContent = open ? '收起参数' : '展开参数';
    sumBtn.title = open ? '收起分辨率 / 数量 / 工作流' : '展开分辨率 / 数量 / 工作流';
    if (open) revealGrown(moreBox, 0);   // 展开出来的参数就在按钮下面，别让人再往下找
  };

  // 宽高失焦就对齐到 64 并钳进范围：别等点「出图」才悄悄把 5000 改成 2048
  [wIn, hIn].forEach(el => el.addEventListener('blur', () => {
    const v = clampSize(el.value, el === wIn ? 1024 : 576);
    if (String(v) !== el.value) el.value = v;
    sizePicker.mark();
    rememberOpts();
    paintSummary();
  }));
  [wIn, hIn].forEach(el => el.addEventListener('input', paintSummary));
  wfSel.addEventListener('change', paintSummary);
  // chip 的 onclick 挂在按钮上，冒泡到容器时值已经改好了
  ['#plTier', '#plRatio', '#plCount'].forEach(sel =>
    m.querySelector(sel).addEventListener('click', paintSummary));
  paintSummary();

  // 设置里刚增删的模板：点开下拉时刷一次，键盘 Tab 进来也刷；
  // 设置保存后还会通过 plWfSync 直接回刷，出图台开着也能立刻看到变化
  const refreshWf = () => { if (syncWfOptions()) paintSummary(); };
  wfSel.addEventListener('pointerdown', refreshWf);
  wfSel.addEventListener('focus', refreshWf);
  plWfSync = refreshWf;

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
  // no 从 1 起：只有一批多张时才传，单张保持「模板_年月日_时分秒.png」
  function downloadImg(im, no, stamp) {
    const a = document.createElement('a');
    a.href = im.url;
    a.download = `${wfNameOf(im)}_${stamp || fileStamp()}${no ? '_' + no : ''}.png`;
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
  let studioActive = false;     // 视图是否在前台：轮询只认它，不认 APP.mode（以后抽独立页只改这一处）
  let logWatch = null;          // 日志面板只有一个，同一时刻只挂一个任务
  let logWatchJob = '';         // 当前日志面板在看哪个任务
  const optsOf = new Map();     // job id / image id -> 本次的尺寸与工作流参数（「再来一张」原样重发）
  const pendOpen = new Set();   // 用户展开过的提示词，重画时接回去
  const serverSeen = new Set(); // 后端确认过的任务 id：只有它们「消失」才算结束

  const elapsedText = t => {
    const s = Math.max(0, Math.round((Date.now() - (+t || Date.now())) / 1000));
    return s < 60 ? `已 ${s}s` : `已 ${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  };
  const pendStageText = it => it.status === 'queued'
    ? ('排队中' + (it.waiting > 0 ? ` · 前面还有 ${it.waiting} 个` : ''))
    : (it.stage || '出图中');

  /* ---------- 结果位：出图中放骨架，失败放重试卡 ----------
     CSS 里的 .pl-skel 本来就是干这个的（按 --pl-ratio 占位 + 扫光 + 转圈），之前一直没接线。
     提交后立刻按本次宽高比占住位置，出完由 paintLast 在原位换成真图，列表不会跳。 */
  let skelRatio = '';   // 当前骨架对应的比例：只有比例变了才重建 DOM，扫光动画不会每秒从头来

  function paintStage() {
    if (!pendings.length && !pendFails.length) {
      if (!skelBox.classList.contains('hidden')) {   // 每秒都会被调到，没变化就别碰 DOM
        skelBox.classList.add('hidden');
        skelBox.innerHTML = '';
        skelRatio = '';
        skelBox.dataset.fid = '';
      }
      return;
    }
    if (!pendings.length) { paintStageFail(pendFails[0]); return; }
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
    skelBox.querySelector('.pl-skel-time').textContent = elapsedText(it.createdAt);
    // 一次出多张时把「已出几张」写在这一行：图会一张张落到历史里，这里给个进度
    const hint = skelBox.querySelector('.pl-skel-hint');
    if (hint) {
      const n = +it.count || 1;
      const done = Math.min(n, (it.imageIds || []).length);
      hint.textContent = `${w} × ${h}` + (n > 1 ? ` · ${done}/${n} 张` : '');
    }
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
            <span class="pl-pend-time">${elapsedText(it.createdAt)}</span>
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

  // 只有任务集合变了才整段重画；纯进度变化走 refreshPendRows，保住展开态和选中文本
  function paintPending() {
    const rows = pendFails.map(failRowHtml).join('') + pendings.map(pendRowHtml).join('');
    pendBox.innerHTML = rows;
    pendBox.classList.toggle('hidden', !rows);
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
      if (time) time.textContent = elapsedText(it.createdAt);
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
    paintStage();   // 骨架上的阶段 / 用时跟着一起走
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
    pendings = fresh.concat(rows);
    if (before !== pendings.map(x => x.id).join(',')) paintPending();
    else { refreshPendRows(); paintQueueBar(); }
    for (const g of gone) settleJob(g.id).catch(() => {});
    if (!pendings.length) stopPendTimer();   // 没在跑的了就别空转
  }

  // 一个任务从「进行中」消失之后：取最终状态，成功就把它变成历史里的第一行
  async function settleJob(jobId, opts0) {
    const opts = opts0 || optsOf.get(jobId) || {};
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

  // 「最近出图」卡：最近完成的一张（或一批多张），看大图 / 再来一张 / 复制 / 下载
  function paintLast(im, opts, images) {
    const list = (images && images.length) ? images : (im ? [im] : []);
    lastIds = new Set(list.map(x => x.id));
    if (!list.length) {
      lastBox.classList.add('hidden');
      lastBox.innerHTML = '';
      return;
    }
    const main = list[0];
    lastBox.classList.remove('hidden');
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
        () => removeImages(g), true);
    };
  }

  /* 删除先只从列表摘掉，3 秒后才真删——这段时间点「撤销」还能捡回来。
     后端删的是记录和文件，发出去就找不回，所以把「后悔」放在前面。
     代价：3 秒内关掉页面这次删除不会生效（图还在），宁可当成「没删成」也别删错。 */
  function removeImages(g) {
    const n = g.images.length;
    const ids = new Set(g.images.map(x => x.id));
    const removed = histImgs.filter(x => ids.has(x.id));
    const keepTop = histPane.scrollTop;
    histImgs = histImgs.filter(x => !ids.has(x.id));
    histTotal = Math.max(0, histTotal - n);
    g.images.forEach(im => optsOf.delete(im.id));
    paintHistory(histImgs, false);
    histPane.scrollTop = keepTop;             // 只删一条时别把人弹回顶部
    if (g.images.some(im => lastIds.has(im.id))) paintLast(null);   // 下面那张被删了，结果卡也收
    fillHistPane();                           // 少了一条，后面还有就顺手补上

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
    if (p.workflowName && wfLibNow()[p.workflowName]) wfSel.value = p.workflowName;
    plCount = 1;
    markCount();
    rememberOpts();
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
    const picked = wfEntry(wfSel.value);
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
      wfName: wfSel.value || '',
      ratio: litRatio(),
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

  // 进入视图时重取一页历史（别处删过图、上次离开后又出的图都对得上），并接回还在跑的任务：
  // 这样切出去再切回来，「出图中」那几条不会凭空消失
  studioResume = () => {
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
  studioPause = () => { studioActive = false; stopPendTimer(); };
}

/* ============ 设置 ============ */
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

/* ---- 尺寸档位 / 画面比例：设置页与「自定义出图」共用 ----
   按「总像素面积」换算，不按长边算——比例越极端，长边折算掉的像素越多，画质越差。
   1K≈1MP、2K≈2MP、4K≈4MP；基准用 SDXL 常用桶（Flux / Krea 同为 1MP 训练桶），
   换档时按面积等比缩放边长，再一律对齐到 64 的倍数（非 64 倍数易出构图异常、边缘重复、人物被裁）。
   只是帮用户算数，宽高仍是那两个输入框说了算；手改宽高后 chip 会按实际值重新点亮。 */
const SIZE_BASE = {
  '1:1': [1024, 1024],
  '4:3': [1152, 896], '3:4': [896, 1152],
  '16:9': [1344, 768], '9:16': [768, 1344],
  '3:2': [1216, 832], '2:3': [832, 1216],
  '21:9': [1536, 640],
};
const SIZE_RATIOS = Object.keys(SIZE_BASE);   // 比例 chip 的顺序就按这个来
const snap64 = v => Math.max(64, Math.round(v / 64) * 64);
// 宽高统一钳在 256-2048 并补齐 64 的倍数，和后端 _custom_opts 的口径一致
const clampSize = (v, dflt) => Math.min(2048, Math.max(256, snap64(+v || dflt)));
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

function openSettings() {
  const s = APP.settings;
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
    <div class="note">换画风会把上面两段词整份换掉，并连带「ComfyUI 出图」页的负向提示词（写实压卡通、动漫压照片质感）；两种画风各存一份，来回切不丢改动，选完点「保存」生效。<br>作品类型（古装 / 现代 / 民国…）是每本书自己的设定，不在这里：「作品库 → 当前作品 · 类型」点「分析正文」自动判断，也能手填。</div>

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
    <div class="mfield">
      <label>自定义请求头 · ComfyUI 前面挂了认证（Basic Auth 等）时填，所有出图请求都会带上</label>
      <div class="hdr-list" id="setComfyHdrs">${hdrRowsHtml(s.image.comfyHeaders)}</div>
      <button class="mini-btn" id="btnAddComfyHdr" style="align-self:flex-start;">+ 添加请求头</button>
    </div>
    <div class="note">出图请求由后端代发，不再需要给 ComfyUI 加 CORS 参数，正常启动即可。点「测试连接」会把 ComfyUI 里所有模型（checkpoints / diffusion_models / text_encoders / vae）拉成下拉，按目录分组标注。</div>
    <div class="mrow">
      <div class="mfield"><label>Checkpoint / UNET</label><input id="setCkpt" value="${esc(s.image.ckpt)}" list="ckptList" placeholder="sd_xl_base_1.0.safetensors"><datalist id="ckptList"></datalist></div>
      <div class="mfield" style="flex:0 0 118px;"><label>&nbsp;</label><button class="btn sm" id="btnPingComfy" style="white-space:nowrap;">测试连接</button></div>
    </div>
    <div class="note" id="ckptNote"></div>
    <div class="note warn" id="comfyWarn" style="display:none;"></div>
    <div class="mrow">
      <div class="mfield" style="flex:0 0 178px;"><label>尺寸档位 · 按总像素算</label>
        <div class="chip-picker" id="setTier"><button class="chip" data-edge="1024">1K</button><button class="chip" data-edge="2048">2K</button><button class="chip" data-edge="4096">4K</button></div>
      </div>
      <div class="mfield"><label>画面比例 · 点一下按档位换算宽高</label>
        <div class="chip-picker" id="setRatio"><button class="chip" data-ratio="1:1">1:1</button><button class="chip" data-ratio="4:3">4:3</button><button class="chip" data-ratio="3:4">3:4</button><button class="chip" data-ratio="16:9">16:9</button><button class="chip" data-ratio="9:16">9:16</button><button class="chip" data-ratio="3:2">3:2</button><button class="chip" data-ratio="2:3">2:3</button><button class="chip" data-ratio="21:9">21:9</button></div>
      </div>
    </div>
    <div class="note">档位按总像素算：1K≈1MP、2K≈2MP、4K≈4MP；基准用 SDXL 常用桶（Flux / Krea 同为 1MP 训练桶，可直接用）。边长一律对齐 64 的倍数，否则 SD / SDXL / Flux 易出构图异常、边缘重复。4K 本地直出显存和耗时都吃紧，更适合当「放大目标」，实际生成建议 1K / 2K；9:16、21:9 这类极端比例构图不稳，先出一张试再批量。</div>
    <div class="mrow">
      <div class="mfield"><label>宽</label><input id="setW" type="number" value="${s.image.width}"></div>
      <div class="mfield"><label>高</label><input id="setH" type="number" value="${s.image.height}"></div>
      <div class="mfield"><label>步数</label><input id="setSteps" type="number" value="${s.image.steps}"></div>
      <div class="mfield"><label>CFG</label><input id="setCfg" type="number" step="0.5" value="${s.image.cfg}"></div>
    </div>
    <div class="mrow">
      <div class="mfield"><label>采样器</label><input id="setSampler" value="${esc(s.image.sampler)}"></div>
      <div class="mfield"><label>调度器</label><input id="setScheduler" value="${esc(s.image.scheduler)}"></div>
    </div>
    <div class="mfield"><label>负向提示词</label><textarea id="setNeg" rows="2">${esc(s.image.negative)}</textarea></div>

    <div class="sect-title">模板库 · 从 ComfyUI 选一份存进来</div>
    <div class="note">「刷新列表」读 ComfyUI 里保存的工作流（画布格式也行，后端会当场转成 API 格式）；选中一份点「存为模板」就进库，名字用工作流文件名，<b>点完即存盘</b>。每份模板会把工作流自带的 checkpoint / 步数 / CFG / 采样器一起存下来，「自定义出图」选它出图时按这些来，只有宽高仍用那边的档位 / 比例。<br>想让一份模板当全局默认，就在下面「已存的模板」里选它点「载入为当前」——<b>立刻覆盖当前生效的模板并写盘，不用再点底部的「保存」</b>。</div>
    <div class="mrow">
      <div class="mfield"><label>ComfyUI 里保存的工作流</label><select id="wfPick"><option value="">先点「刷新列表」</option></select></div>
      <div class="mfield" style="flex:0 0 104px;"><label>&nbsp;</label><button class="btn sm ghost" id="btnWfList" style="white-space:nowrap;">刷新列表</button></div>
      <div class="mfield" style="flex:0 0 104px;"><label>&nbsp;</label><button class="btn sm" id="btnWfSave" style="white-space:nowrap;">存为模板</button></div>
    </div>
    <div class="mrow">
      <div class="mfield"><label>已存的模板 · 可「查看 / 编辑」内容，选中后点「载入为当前」即生效</label><select id="setWfLib"><option value="">（还没有模板）</option></select></div>
      <div class="mfield" style="flex:0 0 100px;"><label>&nbsp;</label><button class="btn sm ghost" id="btnWfLibView" style="white-space:nowrap;">查看 / 编辑</button></div>
      <div class="mfield" style="flex:0 0 100px;"><label>&nbsp;</label><button class="btn sm primary" id="btnWfLibLoad" style="white-space:nowrap;">载入为当前</button></div>
      <div class="mfield" style="flex:0 0 92px;"><label>&nbsp;</label><button class="btn sm ghost" id="btnWfLibDel" style="white-space:nowrap;">删除</button></div>
    </div>
    <div class="note" id="wfNote"></div>

    <div class="sect-title">当前生效的模板 · 出图真正用的就是这份</div>
    <div class="note">ComfyUI 的 API 格式 JSON，用占位符标记要替换的位置：<code>{{prompt}}</code> <code>{{negative}}</code> <code>{{seed}}</code> <code>{{steps}}</code> <code>{{cfg}}</code> <code>{{width}}</code> <code>{{height}}</code> <code>{{ckpt}}</code> <code>{{prefix}}</code> <code>{{ref_image}}</code>。<br>要融合参考图，就把模板换成带 LoadImage / IPAdapter 的版本，并在 LoadImage 节点的 image 字段写 <code>{{ref_image}}</code>。<br>这里手改完要点底部「保存」才写盘；点上面「载入为当前」则是整份换掉并立刻生效。</div>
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
      s.image.comfyHeaders = readHdrRows(m.querySelector('#setComfyHdrs'));
      s.image.ckpt = m.querySelector('#setCkpt').value.trim();
      s.image.width = +m.querySelector('#setW').value || 1024;
      s.image.height = +m.querySelector('#setH').value || 576;
      s.image.steps = +m.querySelector('#setSteps').value || 28;
      s.image.cfg = +m.querySelector('#setCfg').value || 7;
      s.image.sampler = m.querySelector('#setSampler').value.trim();
      s.image.scheduler = m.querySelector('#setScheduler').value.trim();
      s.image.negative = m.querySelector('#setNeg').value;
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
      if (plWfSync) plWfSync();   // 模板库整份覆盖后同步出图台的「工作流模板」下拉
      const provState = measureProviders();   // 关弹窗前读输入框，关掉后就读不到了
      closeModal();
      render();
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
    negative: m.querySelector('#setNeg'),
  };
  let curPreset = presetSel.value;
  const fillStylePreset = p => {
    styleBoxes.style.value = p.style || '';
    styleBoxes.styleZh.value = p.styleZh || '';
    styleBoxes.negative.value = p.negative || '';
  };
  presetSel.onchange = () => {
    // 先把手上的编辑存回旧画风，避免切过去再切回来时被默认值盖掉
    stylePresets[curPreset] = {
      style: styleBoxes.style.value,
      styleZh: styleBoxes.styleZh.value,
      negative: styleBoxes.negative.value,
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

  // 尺寸档位 / 画面比例：算法见 bindSizePicker（设置页和「自定义出图」共用一套）
  bindSizePicker({
    tierBox: m.querySelector('#setTier'),
    ratioBox: m.querySelector('#setRatio'),
    wIn: m.querySelector('#setW'),
    hIn: m.querySelector('#setH'),
  });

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

  // 自定义请求头：新增 / 删除只动 DOM，保存或测试时再统一读取
  const hdrBox = m.querySelector('#setComfyHdrs');
  bindHdrRows(hdrBox);
  m.querySelector('#btnAddComfyHdr').onclick = () => {
    hdrBox.insertAdjacentHTML('beforeend', hdrRowHtml('', ''));
    bindHdrRows(hdrBox);
    const row = hdrBox.lastElementChild;
    if (row) row.querySelector('.hdr-k').focus();
  };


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
      const res = await API.comfyPing(url, readHdrRows(hdrBox));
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
  const wfLibSel = m.querySelector('#setWfLib');
  const wfPick = m.querySelector('#wfPick');
  const wfNote = m.querySelector('#wfNote');
  const wfArea = m.querySelector('#setWf');
  const btnLibLoad = m.querySelector('#btnWfLibLoad');
  const btnLibDel = m.querySelector('#btnWfLibDel');
  const btnLibView = m.querySelector('#btnWfLibView');
  // 一条模板 = {workflow, defaults}；早期只存了 JSON 字符串，这里统一成新结构再取
  function wfOf(entry) {
    return typeof entry === 'string' ? { workflow: entry, defaults: {} } : (entry || {});
  }
  // 打开时别停在占位项上：优先选和「当前生效」一致的那份，否则选第一份
  function pickDefaultLib() {
    const names = Object.keys(wfLib);
    if (!names.length) return '';
    const cur = (wfArea.value || '').trim();
    return names.find(n => (wfOf(wfLib[n]).workflow || '').trim() === cur) || names[0];
  }
  // 状态提示统一走这里：空内容时整块藏起来，免得留一张空卡片
  function setWfNote(txt) {
    wfNote.textContent = txt || '';
    wfNote.classList.toggle('hidden', !txt);
  }
  // 选中就把这份模板带的参数写出来，点不点「载入为当前」都有交代
  function wfLibHint() {
    const name = wfLibSel.value;
    if (!name || !wfLib[name]) {
      setWfNote(Object.keys(wfLib).length ? '选一份模板，点「载入为当前」立刻覆盖并写盘。' : '');
      return;
    }
    const d = wfOf(wfLib[name]).defaults || {};
    const bits = [];
    if (d.ckpt) bits.push('模型 ' + d.ckpt);
    if (+d.steps) bits.push('步数 ' + d.steps);
    if (+d.cfg) bits.push('CFG ' + d.cfg);
    if (d.sampler) bits.push('采样 ' + d.sampler + (d.scheduler ? '/' + d.scheduler : ''));
    setWfNote(`选中「${name}」：`
      + (bits.length ? bits.join(' · ') : '模板没带模型 / 采样参数，载入后沿用当前设置')
      + '。点「载入为当前」立刻生效，不用再点「保存」。');
  }
  function paintWfLib(pick) {
    const names = Object.keys(wfLib);
    wfLibSel.innerHTML = `<option value="">${names.length ? '（选一份模板）' : '（还没有模板）'}</option>` +
      names.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
    const want = (pick && wfLib[pick]) ? pick : pickDefaultLib();
    if (want) wfLibSel.value = want;
    btnLibView.disabled = !names.length;
    btnLibLoad.disabled = !names.length;
    btnLibDel.disabled = !names.length;
    wfLibHint();
  }
  wfLibSel.onchange = wfLibHint;
  paintWfLib();
  // 模板库自己立刻落盘：存 / 删马上写进 settings.json，不等底部「保存」（其余表单项仍走「保存」）
  async function saveWfLib(pick) {
    s.image.workflows = wfLib;
    paintWfLib(pick);
    try {
      await saveSettings();
      if (plWfSync) plWfSync();   // 出图台的下拉跟着变，不用重开
    } catch (e) {
      toast('模板库没存进设置：' + e.message, 'err');
    }
  }

  // 列 ComfyUI 里保存的工作流
  m.querySelector('#btnWfList').onclick = async (e) => {
    const btn = e.target;
    btn.disabled = true;
    btn.textContent = '读取中…';
    try {
      const url = m.querySelector('#setComfy').value.trim();
      const res = await API.comfyWorkflows(url, readHdrRows(hdrBox));
      if (!res.ok) throw new Error(res.error || '读取失败');
      const items = res.items || [];
      wfPick.innerHTML = items.length
        ? items.map(x => `<option value="${esc(x.path)}">${esc(x.name)}</option>`).join('')
        : '<option value="">ComfyUI 里没有保存的工作流</option>';
      setWfNote(items.length
        ? `共 ${items.length} 个工作流，选一份点「存为模板」`
        : '没读到工作流：先在 ComfyUI 里点保存，工作流会存到 user/default/workflows。');
      toast(items.length ? `读到 ${items.length} 个工作流` : '没有找到工作流', items.length ? 'ok' : 'err');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '刷新列表';
    }
  };

  // 存为模板：拉这份（画布格式当场转 API 格式）→ 进模板库，存完立刻落盘，不用再点「保存」
  m.querySelector('#btnWfSave').onclick = async (e) => {
    const btn = e.target;
    const path = wfPick.value;
    if (!path) { toast('先点「刷新列表」，再选一份工作流', 'err'); return; }
    const name = (wfPick.options[wfPick.selectedIndex].textContent || '').trim() || '未命名模板';
    if (wfLib[name] && !confirm(`模板库里已经有「${name}」，用这份覆盖它？`)) return;
    btn.disabled = true;
    btn.textContent = '保存中…';
    try {
      const url = m.querySelector('#setComfy').value.trim();
      const res = await API.comfyPullWorkflow({ url, path, headers: readHdrRows(hdrBox) });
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
      await saveWfLib(name);
      const bound = (res.bound || []).join(' / ');
      setWfNote(`已存入模板库「${name}」：${res.nodes} 个节点`
        + (bound ? `，占位符：${bound}` : '，没有自动绑定占位符')
        + (d.ckpt ? `；自带模型 ${d.ckpt}` : '')
        + ((d.width && d.height) ? `；工作流自带 ${d.width}×${d.height}，出图时按所选尺寸填占位符` : '')
        + ((res.warnings || []).length ? '。' + res.warnings.join('；') : '')
        + '。要它当全局默认，点下面「载入为当前」即生效。');
      toast(`已存入模板库：${name}`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '存为模板';
    }
  };
  m.querySelector('#btnResetWf').onclick = async () => {
    try {
      const d = await API.defaultWorkflow();
      m.querySelector('#setWf').value = d.workflow;
    } catch (e) { toast(e.message, 'err'); }
  };

  // 载入为当前：立刻把这份模板写成当前生效的工作流并落盘，不等底部「保存」。
  // 模板自带的模型 / 采样参数一起覆盖，否则占位符还按全局那套填，画风和模板对不上。
  btnLibLoad.onclick = async (e) => {
    const btn = e.currentTarget;
    const name = wfLibSel.value;
    if (!name || !wfLib[name]) { toast('先选一份模板', 'err'); return; }
    const entry = wfOf(wfLib[name]);
    const wfText = typeof entry.workflow === 'string'
      ? entry.workflow : JSON.stringify(entry.workflow || {}, null, 2);
    try {
      JSON.parse(wfText);
    } catch (err) {
      toast(`模板「${name}」不是合法 JSON，没法载入`, 'err');
      return;
    }
    btn.disabled = true;
    btn.textContent = '载入中…';
    try {
      const d = entry.defaults || {};
      const applied = [];
      [
        ['#setCkpt', 'ckpt', '模型', String],
        ['#setSteps', 'steps', '步数', Number],
        ['#setCfg', 'cfg', 'CFG', Number],
        ['#setSampler', 'sampler', '采样器', String],
        ['#setScheduler', 'scheduler', '调度器', String],
      ].forEach(([sel, key, label, cast]) => {
        const v = d[key];
        if (v === undefined || v === null || v === '') return;
        const box = m.querySelector(sel);
        if (box) box.value = v;
        s.image[key] = cast(v);
        applied.push(`${label} ${v}`);
      });
      wfArea.value = wfText;
      s.image.workflow = wfText;
      s.image.workflows = wfLib;
      await saveSettings();
      updateComfyWarn();
      wfLibSel.value = name;
      setWfNote(`已载入「${name}」并立即生效`
        + (applied.length ? `：${applied.join(' · ')}` : '（模板没带模型 / 采样参数，沿用当前设置）'));
      toast(`已载入为当前：${name}`, 'ok');
    } catch (err) {
      toast('载入失败：' + err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '载入为当前';
    }
  };
  // 查看 / 编辑：把模板库里这份内容整份摊在弹窗里，改完直接写回模板库并落盘
  btnLibView.onclick = () => {
    const name = wfLibSel.value;
    if (!name || !wfLib[name]) { toast('先选一份模板', 'err'); return; }
    const entry = wfOf(wfLib[name]);
    const oldText = typeof entry.workflow === 'string'
      ? entry.workflow : JSON.stringify(entry.workflow || {}, null, 2);
    const d = entry.defaults || {};
    const isCur = (oldText || '').trim() === (wfArea.value || '').trim();
    // 节点数只是给个直观量级，解析失败就按 0 显示，真正的校验留给「保存模板」
    let nodes = 0;
    try { nodes = Object.keys(JSON.parse(oldText)).length; } catch (e) { nodes = 0; }
    const box = openModal(`模板 · ${name}`, `
      <div class="note">这是模板库里存的 ComfyUI <b>API 格式</b> JSON，可以直接改。占位符 <code>{{prompt}}</code> <code>{{negative}}</code> <code>{{seed}}</code> <code>{{steps}}</code> <code>{{cfg}}</code> <code>{{width}}</code> <code>{{height}}</code> <code>{{ckpt}}</code> <code>{{prefix}}</code> <code>{{ref_image}}</code> 由出图时按值替换。<br>点「保存模板」只写模板库（<b>立刻落盘</b>），不会动「当前生效的模板」；要让它生效还得回上一层点「载入为当前」。</div>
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
      <div class="note${isCur ? ' warn' : ''}" id="wfEditNote">${isCur ? '这份正是「当前生效的模板」；保存后点「载入为当前」可把改动同步生效。' : ''}</div>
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
        await saveWfLib(newName);
        closeModal();
        setWfNote(`模板「${newName}」已更新${isCur ? '，并已同步为当前生效的模板' : ''}；点「载入为当前」可让它生效。`);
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
  btnLibDel.onclick = () => {
    const name = wfLibSel.value;
    if (!name || !wfLib[name]) { toast('先选一份模板', 'err'); return; }
    const cur = (wfOf(wfLib[name]).workflow || '').trim();
    const inUse = cur && cur === (wfArea.value || '').trim();
    confirmModal('删除模板',
      `删除模板「${name}」？只删库里的这份。`
      + (inUse ? '它现在正是「当前生效的模板」：出图照旧，只是库里不再有这条记录。' : ''),
      '删除', async () => {
        const backup = wfLib[name];
        delete wfLib[name];
        await saveWfLib();   // paintWfLib 会选下一份，并重新写提示
        toast(`已删除模板：${name}`, 'ok', {
          text: '撤销',
          fn: async () => {
            if (!backup || wfLib[name]) return;   // 已经又加回来了就别盖掉
            wfLib[name] = backup;
            await saveWfLib(name);
            toast(`已恢复模板：${name}`, 'ok');
          },
        });
      }, true);
  };
}

/* ============ 导出 ============ */
async function exportProject() {
  const data = await Store.exportAll();
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  const url = URL.createObjectURL(blob);
  a.href = url;
  a.download = ((APP.book && APP.book.title) || APP.meta.title || 'scene-atlas') + '.json';
  a.click();
  // 延后释放：立刻 revoke 会让部分浏览器拿不到下载内容，整份 JSON 的 blob 就永久留在内存里
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('已导出 JSON（不含图片）', 'ok');
}

/* ============ 弹窗 ============ */
let modalStack = [];
function openModal(title, html, buttons = [], size) {
  const mask = el('div', 'modal-mask');
  const box = el('div', 'modal' + (size ? ' ' + size : ''));
  box.innerHTML = `
    <div class="modal-head"><h3>${esc(title)}</h3><button class="icon-btn" data-x aria-label="关闭">×</button></div>
    <div class="modal-body">${html}</div>
    <div class="modal-foot"></div>`;
  const foot = box.querySelector('.modal-foot');
  buttons.forEach(b => {
    const btn = el('button', 'btn' + (b.danger ? ' danger' : b.primary ? ' primary' : ' ghost'), esc(b.text));
    btn.onclick = () => b.act(box);
    foot.appendChild(btn);
  });
  box.querySelector('[data-x]').onclick = () => closeModal();
  mask.appendChild(box);
  mask.onclick = e => { if (e.target === mask) closeModal(); };
  $('#modalRoot').appendChild(mask);
  modalStack.push(mask);
  document.addEventListener('keydown', escClose);
  return box;
}
function escClose(e) {
  if (e.key !== 'Escape') return;
  // 大图预览盖在弹窗上时，Esc 只关预览，别顺手把底下的弹窗也关掉
  if (document.querySelector('.img-preview')) return;
  closeModal();
}
function closeModal() {
  const m = modalStack.pop();
  if (m) m.remove();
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

/* ============ 一级视图：作品 / 出图台 ============ */
/* 两个视图共用一条顶栏：作品相关的按钮挂在 #workActions 上，出图台模式下整组收掉，
   书名输入框同理；全局的「设置」留在原地。出图台第一次进入才建 DOM。 */
function setMode(mode) {
  mode = mode === 'studio' ? 'studio' : 'work';
  if (APP.mode === mode) return;
  APP.mode = mode;
  document.body.classList.toggle('mode-studio', mode === 'studio');
  const nav = $('#modeNav');
  if (nav) nav.querySelectorAll('button[data-mode]').forEach(b => b.classList.toggle('on', b.dataset.mode === mode));
  const layout = $('.layout');
  if (layout) layout.classList.toggle('hidden', mode === 'studio');
  const studio = $('#studioView');
  if (studio) studio.classList.toggle('hidden', mode !== 'studio');
  closeMoreMenu();
  closeDrawer();
  if (mode === 'studio') {
    openPromptLab();   // 已建过就直接返回，只切显示
    if (studioResume) studioResume();   // 首次进入在这里取历史 / 接回任务
  } else if (studioPause) {
    studioPause();     // 回到作品就把 1s 的轮询停掉，别在后台空转
  }
}

/* ---- 手机端浮层：章节抽屉 / 顶栏「更多」菜单（桌面这俩按钮是隐藏的，调了也没副作用） ---- */
const PHONE_MQ = window.matchMedia('(max-width: 720px)');

function closeDrawer() {
  document.body.classList.remove('drawer-open');
  const mask = $('#drawerMask');
  if (mask) mask.classList.add('hidden');
}

function openDrawer() {
  closeMoreMenu();   // 两个浮层不同时开，免得互相遮挡
  document.body.classList.add('drawer-open');
  const mask = $('#drawerMask');
  if (mask) mask.classList.remove('hidden');
}

function closeMoreMenu() {
  $('.topbar').classList.remove('menu-open');
}

/* ============ 事件绑定 ============ */
function bind() {
  // 手机端：抽屉开合、「更多」菜单开合、遮罩点击关闭
  $('#btnDrawer').onclick = e => {
    e.stopPropagation();
    if (document.body.classList.contains('drawer-open')) closeDrawer();
    else openDrawer();
  };
  $('#btnMore').onclick = e => {
    e.stopPropagation();
    closeDrawer();
    $('.topbar').classList.toggle('menu-open');
  };
  $('#drawerMask').onclick = closeDrawer;
  // 章节侧栏：滚到上/下边界再补一页，几千章也不会一次性建满 DOM
  $('#chapterList').addEventListener('scroll', onSideScroll, { passive: true });
  // 章节筛选：全部 / 有分镜 / 有配图，只换侧栏列表，不动当前章
  $('#sideFilter').onclick = e => {
    const btn = e.target.closest('button[data-f]');
    if (btn) setSideFilter(btn.dataset.f);
  };
  // 点顶栏以外的地方，或点了面板里的按钮，都把「更多」收起来
  document.addEventListener('click', e => {
    if (!e.target.closest || !e.target.closest('.topbar') || e.target.closest('.topbar-actions button')) closeMoreMenu();
  });
  // 转回桌面宽度时清掉手机端的浮层状态
  window.addEventListener('resize', () => {
    if (!PHONE_MQ.matches) { closeDrawer(); closeMoreMenu(); }
  });


  // 一级视图切换：作品 / 出图台
  $('#modeNav').onclick = e => {
    const btn = e.target.closest('button[data-mode]');
    if (btn) setMode(btn.dataset.mode);
  };

  $('#btnImport').onclick = openImport;
  $('#sideBook').onclick = openBooks;
  // 关闭当前作品：回到空白页（下次进来也还在空白页）
  $('#btnCloseBook').onclick = e => { e.stopPropagation(); closeBook(); };
  // 空白页上的三个入口
  $('#welcomeImport').onclick = openImport;
  $('#welcomeLibrary').onclick = openBooks;
  $('#welcomeBlank').onclick = createBlankBook;
  $('#btnChars').onclick = openCharacters;
  $('#btnSettings').onclick = openSettings;
  $('#btnExport').onclick = exportProject;
  $('#btnExtractAll').onclick = extractAll;
  $('#btnPrevCh').onclick = () => jumpChapter(-1);
  $('#btnNextCh').onclick = () => jumpChapter(1);
  $('#btnSearch').onclick = openSearch;
  // 右侧「分镜 / 原文」切换：只是换个展示位，不动数据
  $$('#boardView button').forEach(b => {
    b.onclick = () => {
      if (!APP.curChapter) return;
      if (b.dataset.view === 'scenes' && !scenesOf(APP.curChapter.id).length) {
        toast('本章还没抽场景，先点「抽取本章场景」');
        return;
      }
      APP.view = b.dataset.view;
      renderBoard();
      if (PHONE_MQ.matches) window.scrollTo(0, 0);   // 手机上换视图回顶，别停在上一个视图的中部
    };
  });

  // 原文里用鼠标选中一段文字 → 在鼠标旁浮出「生图」按钮（只在原文区域里生效）
  document.addEventListener('mouseup', e => {
    if (e.target.closest && e.target.closest('#snipFab')) return;
    const at = { x: e.clientX, y: e.clientY };   // 事件对象留到 rAF 之后用，先存下来
    requestAnimationFrame(() => {
      const info = readSelection();
      if (info) showSnipFab(info, at);
      else hideSnipFab();
    });
  });
  document.addEventListener('mousedown', e => {
    if (e.target.closest && e.target.closest('#snipFab')) return;
    hideSnipFab();
  });
  $('#btnExtractChapter').onclick = () => {
    if (!APP.curChapter) return;
    if (scenesOf(APP.curChapter.id).length && !confirm('本章已有场景，重新抽取会覆盖。继续？')) return;
    extractChapter(APP.curChapter);
  };
  $('#opLog [data-oplog-x]').onclick = () => OpLog.close();

  let titleTimer = null;
  $('#projTitle').oninput = e => {
    const v = e.target.value;
    const bookId = APP.book ? APP.book.id : null;
    APP.meta.title = v;
    if (APP.book) APP.book.title = v;
    clearTimeout(titleTimer);
    titleTimer = setTimeout(async () => {
      try {
        await Store.setMeta('meta', { title: v });
        if (bookId) await Store.updateBook(bookId, { title: v.trim() || '未命名作品' });
        await refreshBooks();
        renderBookSwitch();
      } catch (err) { toast(err.message, 'err'); }
    }, 450);
  };

  $('#inspClose').onclick = () => { APP.curScene = null; render(); };
  $('#inspTitle').oninput = async e => {
    if (!APP.curScene) return;
    APP.curScene.title = e.target.value;
    await Store.put('scenes', APP.curScene);
    renderSidebar();
  };

  let saveTimer = null;
  $$('#inspector [data-field]').forEach(inp => {
    inp.oninput = () => {
      if (!APP.curScene) return;
      APP.curScene[inp.dataset.field] = inp.value;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(async () => {
        await Store.put('scenes', APP.curScene);
        const fp = $('#finalPrompt');
        if (document.activeElement !== fp) fp.value = composePrompt(APP.curScene);
      }, 350);
    };
  });

  $('#finalPrompt').oninput = async e => {
    if (!APP.curScene) return;
    APP.curScene.promptOverride = e.target.value;
    $('#promptSource').textContent = '手动覆盖';
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => Store.put('scenes', APP.curScene), 350);
  };
  $('#btnFillPrompts').onclick = () => fillScenePrompts();
  $('#btnResetPrompt').onclick = async () => {
    if (!APP.curScene) return;
    APP.curScene.promptOverride = '';
    await Store.put('scenes', APP.curScene);
    $('#finalPrompt').value = composePrompt(APP.curScene);
    renderInspector();
  };

  $('#btnGenerate').onclick = () => APP.curScene && generateScene(APP.curScene);
  $('#btnGenerateAll').onclick = generateChapter;
  $('#btnOpenChar').onclick = openCharacters;
}

function showFatal(msg) {
  let b = document.getElementById('fatalBanner');
  if (!b) {
    b = el('div', 'fatal');
    b.id = 'fatalBanner';
    document.querySelector('.board').prepend(b);
  }
  b.innerHTML = `<b>启动失败</b><span>${esc(msg)}</span><button class="btn sm">重新加载</button>`;
  b.querySelector('button').onclick = () => location.reload();
  console.error('[场景绘卷]', msg);
}

document.addEventListener('DOMContentLoaded', () => {
  bind();
  boot().catch(e => showFatal(e.message || String(e)));
});

window.addEventListener('error', e => {
  if (!APP.chapters.length) showFatal((e.message || '脚本错误') + '（' + (e.filename || '').split('/').pop() + ':' + e.lineno + '）');
});
