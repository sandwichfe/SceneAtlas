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
  urlCache: new Map(),
  latestImg: new Map(),
  busy: false,
  lang: 'en',   // 最终提示词用英文还是中文（中英出图串都存着，只影响拼装与展示）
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

function toast(msg, kind) {
  const t = el('div', 'toast' + (kind ? ' ' + kind : ''), esc(msg));
  $('#toastRoot').appendChild(t);
  setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .25s'; }, 2600);
  setTimeout(() => t.remove(), 2950);
}

/* 设置以后端为准（密钥不出服务端），这里只保留一份结构兜底 */
const DEFAULT_SETTINGS = () => ({
  llm: { baseUrl: '', apiKey: '', model: '', hasKey: false, concurrency: 2, prompts: {} },
  style: '',
  styleZh: '',
  image: {
    provider: 'comfyui',
    comfyUrl: 'http://127.0.0.1:8188',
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
  APP.lang = localStorage.getItem('sceneatlas.lang') === 'zh' ? 'zh' : 'en';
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
  if (!APP.chapters.length) setTimeout(openImport, 300);
}

/* 读取当前作品的全部数据（切换作品后就靠它整体换血） */
async function loadBookData() {
  APP.characters = await Store.all('characters');
  // 只取章节元信息，正文等真正要看那一章时再拉，避免整本小说一次性灌进浏览器
  APP.chapters = (await Store.listChapters()).sort((a, b) => a.idx - b.idx);
  APP.chapterText.clear();
  APP.view = null;     // 换书 / 换内容后回到默认展示
  APP.boardChId = null;   // 下次渲染必定算换章，滚动位置跟着回顶
  APP.scenes = await Store.all('scenes');
  APP.curChapter = APP.chapters[0] || null;
  restoreChapter();
  APP.curScene = null;
  APP.urlCache.clear();
  APP.meta = { title: APP.book ? APP.book.title : (APP.meta.title || '') };
  $('#projTitle').value = APP.meta.title || '';
  warmChapterText();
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

async function refreshBooks() {
  const r = await Store.listBooks();
  APP.books = (r && r.books) || [];
  APP.book = APP.books.find(b => b.id === (r && r.current)) || APP.books[0] || null;
}

function renderBookSwitch() {
  const name = APP.book ? APP.book.title : '未命名作品';
  const elName = $('#sideBookName');
  if (elName) elName.textContent = name;
  const badge = $('#bookCount');
  if (badge) badge.textContent = APP.books.length > 1 ? String(APP.books.length) : '';
  const chip = $('#sideBook');
  if (chip) chip.title = `当前作品：${name}（共 ${APP.books.length} 本，点击切换）`;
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

function renderSidebar() {
  const ul = $('#chapterList');
  ul.innerHTML = '';
  const totalScenes = APP.scenes.length;
  $('#chapterStats').textContent = APP.chapters.length
    ? `${APP.chapters.length} 章 · ${totalScenes} 场`
    : '';
  $('#sidebarEmpty').classList.toggle('hidden', APP.chapters.length > 0);

  APP.chapters.forEach(ch => {
    const ss = scenesOf(ch.id);
    const withImg = ss.filter(s => s.latestImageId).length;
    const li = el('li', APP.curChapter && APP.curChapter.id === ch.id ? 'active' : '');
    li.innerHTML = `
      <span class="ci-title">${esc(ch.title)}</span>
      <span class="ci-meta">
        <span>${ch.words} 字</span>
        ${ss.length ? `<span>${ss.length} 场</span>` : ''}
        ${withImg ? `<span class="done">${withImg} 图</span>` : ''}
      </span>`;
    li.onclick = () => gotoChapter(ch);
    ul.appendChild(li);
  });
}

/* 切章：换当前章 + 清选中 + 记进度，侧栏跟着把当前章滚进可见区 */
function gotoChapter(ch) {
  if (!ch || (APP.curChapter && APP.curChapter.id === ch.id)) return;
  APP.curChapter = ch;
  APP.curScene = null;
  rememberChapter();
  render();
  const li = $('#chapterList li.active');
  if (li) li.scrollIntoView({ block: 'nearest' });
  closeDrawer();   // 手机端点完章节就把抽屉收起来，好看到正文
}

/* 上一章 / 下一章：到边界就不动 */
function jumpChapter(delta) {
  const i = APP.chapters.findIndex(c => APP.curChapter && c.id === APP.curChapter.id);
  if (i < 0) return;
  const t = APP.chapters[i + delta];
  if (t) gotoChapter(t);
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
  $('#boardEmpty').classList.toggle('hidden', hasChapters);
  $('#boardView').classList.toggle('hidden', !hasChapters);
  $('#chapterNav').classList.toggle('hidden', !hasChapters || !ch);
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

function composePrompt(scene) {
  if (!scene) return '';
  if (scene.promptOverride && scene.promptOverride.trim()) return scene.promptOverride.trim();
  const zh = isZh();
  const trimTail = t => t.trim().replace(/[,，\s]+$/, '');
  const parts = [];
  const style = zh ? (APP.settings.styleZh || APP.settings.style) : APP.settings.style;
  if (style) parts.push(trimTail(style));
  resolveChars(scene.characters).forEach(c => {
    const t = charPrompt(c);
    if (t) parts.push(trimTail(t));
  });
  const own = scenePrompt(scene);
  if (own) parts.push(trimTail(own));
  else {
    // 兜底：手上有的画面信息全拼上，别只剩一句概括
    const objs = (scene.keyObjects || []).filter(Boolean);
    if (scene.action) parts.push(trimTail(scene.action));
    if (objs.length) parts.push((zh ? '道具：' : 'props: ') + objs.join(zh ? '、' : ', '));
    if (scene.shot) parts.push(trimTail(scene.shot));
    if (scene.place) parts.push((zh ? '地点：' : 'location: ') + scene.place);
    if (scene.time) parts.push((zh ? '时间：' : 'time: ') + scene.time);
  }
  return parts.filter(Boolean).join(zh ? '，' : ', ');
}

function syncLangSwitch() {
  $$('#langSwitch button').forEach(b => b.classList.toggle('on', b.dataset.lang === APP.lang));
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
      ? (zh ? '中文 · 风格 + 角色卡 + 场景' : '英文 · 风格 + 角色卡 + 场景')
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
      render();
    };
    bar.append(dl, ref, del);
    wrap.appendChild(bar);
    slot.appendChild(wrap);
  });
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
async function openBooks() {
  const m = openModal('作品库', `
    <div class="note">每本小说各自保存章节、场景、图片和角色库。切换作品不会丢内容，随时可以切回来。</div>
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
  renderBookGrid(m);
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

async function switchBook(bid, m) {
  if (APP.book && APP.book.id === bid) return;
  try {
    const r = await Store.openBook(bid);
    APP.books = (r && r.books) || APP.books;
    APP.book = (r && r.book) || APP.books.find(b => b.id === bid) || APP.book;
    await loadBookData();
    render();
    renderBookSwitch();
    renderBookGrid(m);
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
  try {
    await Store.delBook(b.id);
    await refreshBooks();
    if (wasCurrent) {
      await loadBookData();
      render();
    }
    renderBookSwitch();
    renderBookGrid(m);
    toast('已删除《' + b.title + '》', 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

async function createBlankBook() {
  const t = prompt('新作品名（可留空）', '');
  if (t == null) return;
  try {
    const r = await Store.createBook(t.trim() || autoBookTitle(), '');
    APP.books = (r && r.books) || [];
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
  const curTitle = APP.book ? APP.book.title : '当前作品';
  const m = openModal('导入小说', `
    <div class="note">支持直接粘贴正文，或拖入 <b>.txt / .md / .epub</b>。每本书各自保存章节、场景、图片与角色库。</div>
    <div class="import-mode" id="importMode">
      <label class="im-opt">
        <input type="radio" name="imode" value="new" ${hasContent ? 'checked' : ''}>
        <span><b>作为新作品导入</b><em>原来的 ${APP.books.length} 本作品完整保留，随时能切回去</em></span>
      </label>
      <label class="im-opt">
        <input type="radio" name="imode" value="replace" ${hasContent ? '' : 'checked'}>
        <span><b>覆盖当前作品</b><em>清空《${esc(curTitle)}》的章节、场景与图片，角色库保留</em></span>
      </label>
    </div>
    <div class="mfield">
      <label>作品名<span class="lab-hint">留空则用文件名 / 自动命名</span></label>
      <input id="importBookTitle" value="${hasContent ? '' : esc(curTitle)}" placeholder="例如：长夜将尽">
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
  function open(title) {
    const b = box();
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
    const ok = await generateScene(ss[i]);
    if (!ok && i === 0) { toast('第一张就失败了，已停止', 'err'); break; }
  }
  APP.busy = false;
  setProgress(false);
  render();
}

/* ============ 角色库 ============ */
function openCharacters() {
  const m = openModal('角色库', '', [
    { text: '关闭', act: closeModal },
    { text: '从正文自动抽取', primary: true, act: () => autoChars(m) },
  ], 'wide');

  const body = m.querySelector('.modal-body');
  body.innerHTML = `
    <div class="note">角色卡是跨图一致性的核心。<b>外观串会原样拼进每一条提示词</b>：顶栏切到 EN 用英文串，切到「中文」用中文串，两份都留着互不覆盖。所以定稿后就别再改。参考图用于 ComfyUI 的图生图 / IPAdapter，前提是 workflow 里有 <code>{{ref_image}}</code> 占位符。</div>
    <div id="charList"></div>
  `;
  renderCharList(m);
}

function renderCharList(m) {
  const list = m.querySelector('#charList');
  list.innerHTML = '';
  if (!APP.characters.length) {
    list.innerHTML = '<div class="note">还没有角色。点右下角「从正文自动抽取」，或手动新增。</div>';
    const add = el('button', 'btn sm', '手动新增角色');
    add.onclick = addChar;
    list.appendChild(add);
    return;
  }
  APP.characters.forEach(c => {
    const row = el('div', 'char-row');
    row.innerHTML = `
      <div class="cr-left">
        <div class="char-ref" data-ref>${c.hasRef ? '<img>' : '点击上传<br>参考图'}</div>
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
        <textarea data-f="description" rows="2" placeholder="中文外观描述（给人看）">${esc(c.description)}</textarea>
        <textarea class="cr-en" data-f="promptEn" rows="2" placeholder="英文外观串（EN 模式拼进提示词）">${esc(c.promptEn)}</textarea>
        <textarea class="cr-zh" data-f="promptZh" rows="2" placeholder="中文外观串（中文模式拼进提示词）">${esc(c.promptZh)}</textarea>
      </div>`;
    list.appendChild(row);

    row.querySelectorAll('input,textarea,select').forEach(inp => {
      inp.oninput = inp.onchange = async () => {
        c[inp.dataset.f] = inp.value;
        await Store.put('characters', c);
      };
    });

    const refBox = row.querySelector('[data-ref]');
    if (c.hasRef && c.refUrl) {
      const im = refBox.querySelector('img');
      im.src = c.refUrl;
      im.style.cssText = 'width:100%;height:100%;object-fit:cover;';
    }
    refBox.onclick = () => {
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
            renderCharList(m);
            render();
          } catch (e) { toast(e.message, 'err'); }
        };
        r.readAsArrayBuffer(f);
      };
      fi.click();
    };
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
}

async function addChar() {
  const c = { id: uid('c'), name: '新角色', role: '配角', appearance: '', wardrobe: '', props: [], description: '', promptEn: '', promptZh: '' };
  try {
    const saved = await Store.put('characters', c);
    await reloadChars();
    const m = $('.modal');
    if (m) renderCharList(m);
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
    render();
    toast(`抽到 ${list.length} 个角色`, 'ok');
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    btn.textContent = old; btn.disabled = false;
  }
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
  if (markEls.length) activate(markEls[0].dataset.sid, markEls[0]);
}

/* ============ 原文选段配图（和分镜分开存、分开看） ============ */

async function refreshSnips(chapterId) {
  const cid = chapterId || (APP.curChapter && APP.curChapter.id);
  if (!cid) { APP.snips = []; return []; }
  try {
    APP.snips = (await API.listSnips(cid)) || [];
  } catch (e) {
    APP.snips = [];
  }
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
      <button class="mini-btn" id="snipAi" style="align-self:flex-start;">AI 写提示词</button>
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
        <img src="${im.thumbUrl}" alt="">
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

/* ============ 提示词台（粘正文直接生成提示词，不落库） ============ */
function withStyle(prompt) {
  const style = (isZh() ? (APP.settings.styleZh || APP.settings.style) : APP.settings.style) || '';
  const head = style.trim().replace(/[,，\s]+$/, '');
  const body = String(prompt || '').trim();
  return [head, body].filter(Boolean).join(', ');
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

function openPromptLab() {
  const m = openModal('生成提示词', `
    <div class="note">粘一段小说正文，直接调模型拆镜头并写出中英出图串。这里只试写：不导入、不落库。复制出去的内容会自动拼上「设置」里的风格词，需要先填好 Base URL / 模型 / API Key。</div>
    <div class="mfield"><label>小说原文</label>
      <textarea id="plText" rows="7" spellcheck="false" placeholder="粘一段 500-3000 字的正文，太短模型切不出镜头"></textarea></div>
    <div class="mrow">
      <div class="mfield" style="flex:0 0 120px;"><label>镜头数</label>
        <input id="plLimit" type="number" min="1" max="8" value="4"></div>
      <div class="mfield" style="flex:0 0 auto;"><label>&nbsp;</label>
        <button id="plFill" class="btn sm ghost" style="white-space:nowrap;">用当前章节原文</button></div>
    </div>
    <div id="plResult"></div>
  `, [
    { text: '关闭', act: closeModal },
    { text: '生成', primary: true, act: () => run() },
  ], 'wide');

  const ta = m.querySelector('#plText');
  const res = m.querySelector('#plResult');

  m.querySelector('#plFill').onclick = async () => {
    const ch = APP.curChapter;
    if (!ch) { toast('先选一章，或者直接粘贴正文', 'err'); return; }
    try {
      const text = await loadChapterContent(ch);   // 正文是懒加载的，这里现取一次
      if (!text) { toast('这一章没有取到原文', 'err'); return; }
      ta.value = text.slice(0, 3000);
      toast(`已填入「${ch.title}」的原文`, 'ok');
    } catch (e) {
      toast(e.message, 'err');
    }
  };

  async function run() {
    const text = ta.value.trim();
    if (!text) { toast('先粘一段正文', 'err'); return; }
    if (!APP.settings.llm.hasKey) { toast('还没配置 AI 接口，先去设置', 'err'); openSettings(); return; }
    const btn = m.querySelector('.modal-foot .btn.primary');
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '生成中…';
    res.innerHTML = '<div class="note">调用中，右下角可以看到这次请求的过程 …</div>';
    const log = watchExtractLog('__lab__', '生成提示词 · 调用过程');
    try {
      const out = await API.previewPrompts(text, +m.querySelector('#plLimit').value || 4);
      renderPromptLab(res, out.items || []);
      toast(`生成 ${out.items.length} 个镜头`, 'ok');
    } catch (e) {
      res.innerHTML = `<div class="note err">${esc(e.message)}</div>`;
      toast(e.message, 'err');
    } finally {
      await log.stop();
      btn.disabled = false;
      btn.textContent = old;
    }
  }
}

function renderPromptLab(host, items) {
  if (!items.length) { host.innerHTML = '<div class="note">模型没有返回可用镜头，换个模型再试</div>'; return; }
  host.innerHTML = items.map((it, i) => {
    const tags = [it.place, it.time, it.shot, ...(it.keyObjects || [])]
      .filter(Boolean).map(t => `<span class="tag">${esc(t)}</span>`).join('');
    const chars = (it.characters || []).join(' · ');
    return `
      <article class="lab-card">
        <h4><span class="no">${String(i + 1).padStart(2, '0')}</span>${esc(it.title)}
          ${chars ? `<span class="lab-chars">${esc(chars)}</span>` : ''}</h4>
        <p class="lab-action">${esc(it.action)}</p>
        <div class="sc-tags">${tags}</div>
        <div class="lab-line">
          <span class="lab-tag">中文</span>
          <span class="lab-text">${esc(withStyle(it.promptZh) || '（模型没写这条）')}</span>
          <button class="mini-btn" data-di="${i}" data-dk="promptZh">复制</button>
        </div>
        <div class="lab-line">
          <span class="lab-tag">EN</span>
          <span class="lab-text">${esc(withStyle(it.promptEn) || '（模型没写这条）')}</span>
          <button class="mini-btn" data-di="${i}" data-dk="promptEn">复制</button>
        </div>
      </article>`;
  }).join('');
  host.querySelectorAll('.lab-line .mini-btn').forEach(b => {
    b.onclick = () => copyText(withStyle(items[+b.dataset.di][b.dataset.dk]));
  });
}

/* ============ 设置 ============ */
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
    <div class="sect-title">抽取提示词</div>
    <div class="note">以下都是发给模型的原话，可以直接改。占位符必须保留：人物抽取用 <code>{{body}}</code>；场景抽取用 <code>{{title}}</code> <code>{{part_note}}</code> <code>{{body}}</code> <code>{{names}}</code>（角色名单）；出图串补写用 <code>{{items}}</code>；提示词台用 <code>{{limit}}</code> <code>{{body}}</code>。JSON 示例照正常写法即可，不用双写花括号。和默认完全一样的段落不会存盘，改坏了点「恢复默认」。</div>
    <div class="mfield"><label>人物抽取 · 系统提示</label>
      <textarea id="setPCharSys" rows="4">${esc((s.llm.prompts || {}).charSys || '')}</textarea></div>
    <div class="mfield"><label>人物抽取 · 用户提示</label>
      <textarea id="setPCharUser" rows="12">${esc((s.llm.prompts || {}).charUser || '')}</textarea></div>
    <div class="mfield"><label>场景抽取 · 系统提示</label>
      <textarea id="setPSceneSys" rows="7">${esc((s.llm.prompts || {}).sceneSys || '')}</textarea></div>
    <div class="mfield"><label>场景抽取 · 用户提示</label>
      <textarea id="setPSceneUser" rows="20">${esc((s.llm.prompts || {}).sceneUser || '')}</textarea></div>
    <div class="mfield"><label>出图串补写 · 系统提示</label>
      <textarea id="setPFillSys" rows="5">${esc((s.llm.prompts || {}).fillSys || '')}</textarea></div>
    <div class="mfield"><label>出图串补写 · 用户提示</label>
      <textarea id="setPFillUser" rows="14">${esc((s.llm.prompts || {}).fillUser || '')}</textarea></div>
    <div class="mfield"><label>提示词台 · 系统提示</label>
      <textarea id="setPLabSys" rows="5">${esc((s.llm.prompts || {}).labSys || '')}</textarea></div>
    <div class="mfield"><label>提示词台 · 用户提示</label>
      <textarea id="setPLabUser" rows="14">${esc((s.llm.prompts || {}).labUser || '')}</textarea></div>
    <button class="mini-btn" id="btnPromptReset" style="align-self:flex-start;">恢复默认提示词</button>

    <div class="sect-title">全局风格词</div>
    <div class="mfield"><label>英文风格词 · 会拼在每条英文提示词最前面，一本书只改一次</label>
      <textarea id="setStyle" rows="2">${esc(s.style)}</textarea></div>
    <div class="mfield"><label>中文风格词 · 切到中文模式时用；留空则沿用上面那份英文风格词</label>
      <textarea id="setStyleZh" rows="2">${esc(s.styleZh || '')}</textarea></div>
    </div>

    <div class="set-pane" data-pane="comfy">
    <div class="sect-title">ComfyUI · 本地出图</div>
    <div class="mrow">
      <div class="mfield"><label>ComfyUI 地址</label><input id="setComfy" value="${esc(s.image.comfyUrl)}"></div>
    </div>
    <div class="note">出图请求由后端代发，不再需要给 ComfyUI 加 CORS 参数，正常启动即可。点「测试连接」会把 ComfyUI 里所有模型（checkpoints / diffusion_models / text_encoders / vae）拉成下拉，按目录分组标注。</div>
    <div class="mrow">
      <div class="mfield"><label>Checkpoint / UNET</label><input id="setCkpt" value="${esc(s.image.ckpt)}" list="ckptList" placeholder="sd_xl_base_1.0.safetensors"><datalist id="ckptList"></datalist></div>
      <div class="mfield" style="flex:0 0 118px;"><label>&nbsp;</label><button class="btn sm" id="btnPingComfy" style="white-space:nowrap;">测试连接</button></div>
    </div>
    <div class="note" id="ckptNote"></div>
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

    <div class="sect-title">从 ComfyUI 拉取工作流</div>
    <div class="note">读 ComfyUI 里「工作流」保存的 JSON（画布格式也行），后端会当场转成 API 格式，并把模型 / 种子 / 正负提示词 / 分辨率换成占位符，出图时用这里的设置填值。</div>
    <div class="mrow">
      <div class="mfield"><label>工作流</label><select id="wfPick"><option value="">先点「刷新列表」</option></select></div>
      <div class="mfield" style="flex:0 0 104px;"><label>&nbsp;</label><button class="btn sm" id="btnWfList" style="white-space:nowrap;">刷新列表</button></div>
      <div class="mfield" style="flex:0 0 104px;"><label>&nbsp;</label><button class="btn sm primary" id="btnWfLoad" style="white-space:nowrap;">载入模板</button></div>
    </div>
    <div class="note" id="wfNote"></div>

    <div class="sect-title">Workflow 模板</div>
    <div class="note">ComfyUI 的 API 格式 JSON，用占位符标记要替换的位置：<code>{{prompt}}</code> <code>{{negative}}</code> <code>{{seed}}</code> <code>{{steps}}</code> <code>{{cfg}}</code> <code>{{width}}</code> <code>{{height}}</code> <code>{{ckpt}}</code> <code>{{prefix}}</code> <code>{{ref_image}}</code>。<br>要融合参考图，就把模板换成带 LoadImage / IPAdapter 的版本，并在 LoadImage 节点的 image 字段写 <code>{{ref_image}}</code>。</div>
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
      s.image.ckpt = m.querySelector('#setCkpt').value.trim();
      s.image.width = +m.querySelector('#setW').value || 1024;
      s.image.height = +m.querySelector('#setH').value || 576;
      s.image.steps = +m.querySelector('#setSteps').value || 28;
      s.image.cfg = +m.querySelector('#setCfg').value || 7;
      s.image.sampler = m.querySelector('#setSampler').value.trim();
      s.image.scheduler = m.querySelector('#setScheduler').value.trim();
      s.image.negative = m.querySelector('#setNeg').value;
      try { JSON.parse(m.querySelector('#setWf').value); s.image.workflow = m.querySelector('#setWf').value; }
      catch (e) { toast('workflow 模板不是合法 JSON，未保存该字段', 'err'); }
      s.image.openai.baseUrl = m.querySelector('#setImgBase').value.trim();
      s.image.openai.model = m.querySelector('#setImgModel').value.trim();
      s.image.openai.apiKey = m.querySelector('#setImgKey').value.trim();
      s.image.openai.size = m.querySelector('#setImgSize').value.trim();
      await saveSettings();
      closeModal();
      render();
      toast('已保存', 'ok');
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
  // 换出图方式时跳到对应页，免得改了方式还翻不到要填的配置
  const provBox = m.querySelector('#setProv');
  provBox.onchange = () => {
    const tab = setTabs.querySelector(`button[data-tab="${provBox.value === 'openai' ? 'openai' : 'comfy'}"]`);
    if (tab) tab.click();
  };


  // 提示词恢复默认：只回填输入框，仍需点「保存」才生效
  m.querySelector('#btnPromptReset').onclick = async () => {
    try {
      const res = await API.promptDefaults();
      const p = res.prompts || {};
      Object.keys(PROMPT_FIELDS).forEach(k => {
        m.querySelector(PROMPT_FIELDS[k]).value = p[k] || '';
      });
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
      const res = await API.comfyPing(url);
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
  // 拉 ComfyUI 里保存的工作流，转成 API 格式塞进模板
  const wfPick = m.querySelector('#wfPick');
  const wfNote = m.querySelector('#wfNote');
  m.querySelector('#btnWfList').onclick = async (e) => {
    const btn = e.target;
    btn.disabled = true;
    btn.textContent = '读取中…';
    try {
      const url = m.querySelector('#setComfy').value.trim();
      const res = await API.comfyWorkflows(url);
      if (!res.ok) throw new Error(res.error || '读取失败');
      const items = res.items || [];
      wfPick.innerHTML = items.length
        ? items.map(x => `<option value="${esc(x.path)}">${esc(x.name)}</option>`).join('')
        : '<option value="">ComfyUI 里没有保存的工作流</option>';
      wfNote.textContent = items.length
        ? `共 ${items.length} 个工作流，选中后点「载入模板」`
        : '没读到工作流：先在 ComfyUI 里点保存，工作流会存到 user/default/workflows。';
      toast(items.length ? `读到 ${items.length} 个工作流` : '没有找到工作流', items.length ? 'ok' : 'err');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '刷新列表';
    }
  };
  m.querySelector('#btnWfLoad').onclick = async (e) => {
    const btn = e.target;
    const path = wfPick.value;
    if (!path) { toast('先选一个工作流', 'err'); return; }
    btn.disabled = true;
    btn.textContent = '转换中…';
    try {
      const url = m.querySelector('#setComfy').value.trim();
      const res = await API.comfyPullWorkflow({ url, path });
      m.querySelector('#setWf').value = res.workflow;
      // 把工作流里的实际参数回填到表单，否则表单还是旧值，看起来像没生效
      const d = res.defaults || {};
      const put = (sel, v) => {
        if (v === undefined || v === null || v === '') return;
        const box = m.querySelector(sel);
        if (box) box.value = v;
      };
      put('#setCkpt', d.ckpt);
      put('#setSteps', d.steps);
      put('#setCfg', d.cfg);
      put('#setSampler', d.sampler);
      put('#setScheduler', d.scheduler);
      put('#setW', d.width);
      put('#setH', d.height);
      const filled = [d.ckpt && '模型', d.steps !== undefined && '步数', d.cfg !== undefined && 'CFG',
        d.sampler && '采样器', d.scheduler && '调度器',
        (d.width && d.height) && '宽高'].filter(Boolean).join(' / ');
      const bound = (res.bound || []).join(' / ');
      wfNote.textContent = `已载入 ${res.nodes} 个节点` + (bound ? `，占位符：${bound}` : '，没有自动绑定占位符')
        + (filled ? `；表单已按工作流填好：${filled}` : '')
        + ((res.warnings || []).length ? '。' + res.warnings.join('；') : '');
      toast('模板已载入，点「保存」生效', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '载入模板';
    }
  };
  m.querySelector('#btnResetWf').onclick = async () => {
    try {
      const d = await API.defaultWorkflow();
      m.querySelector('#setWf').value = d.workflow;
    } catch (e) { toast(e.message, 'err'); }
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
    <div class="modal-head"><h3>${esc(title)}</h3><button class="icon-btn" data-x>×</button></div>
    <div class="modal-body">${html}</div>
    <div class="modal-foot"></div>`;
  const foot = box.querySelector('.modal-foot');
  buttons.forEach(b => {
    const btn = el('button', 'btn' + (b.primary ? ' primary' : ' ghost'), esc(b.text));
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
function escClose(e) { if (e.key === 'Escape') closeModal(); }
function closeModal() {
  const m = modalStack.pop();
  if (m) m.remove();
  if (!modalStack.length) document.removeEventListener('keydown', escClose);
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
  // 点顶栏以外的地方，或点了面板里的按钮，都把「更多」收起来
  document.addEventListener('click', e => {
    if (!e.target.closest || !e.target.closest('.topbar') || e.target.closest('.topbar-actions button')) closeMoreMenu();
  });
  // 转回桌面宽度时清掉手机端的浮层状态
  window.addEventListener('resize', () => {
    if (!PHONE_MQ.matches) { closeDrawer(); closeMoreMenu(); }
  });


  $$('#langSwitch button').forEach(b => { b.onclick = () => setLang(b.dataset.lang); });
  $('#btnImport').onclick = openImport;
  $('#btnBooks').onclick = openBooks;
  $('#sideBook').onclick = openBooks;
  $('#btnChars').onclick = openCharacters;
  $('#btnSettings').onclick = openSettings;
  $('#btnExport').onclick = exportProject;
  $('#btnExtractAll').onclick = extractAll;
  $('#btnPromptLab').onclick = openPromptLab;
  $('#btnPrevCh').onclick = () => jumpChapter(-1);
  $('#btnNextCh').onclick = () => jumpChapter(1);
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
