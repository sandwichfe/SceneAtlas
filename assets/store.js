/* 数据层：全部走本地后端（FastAPI + SQLite），接口形状与 v1 的 IndexedDB 版保持一致 */
const Store = (() => {
  async function call(path, opts) {
    let r;
    try {
      r = await fetch(path, opts);
    } catch (e) {
      throw new Error('连不上本地服务，确认 run.py 那个窗口还开着');
    }
    if (!r.ok) {
      let msg = 'HTTP ' + r.status;
      try {
        const t = await r.text();
        try { const j = JSON.parse(t); msg = j.detail || j.error || t; } catch (e2) { msg = t || msg; }
      } catch (e3) { /* ignore */ }
      throw new Error(msg);
    }
    const ct = r.headers.get('content-type') || '';
    return ct.includes('json') ? r.json() : r.text();
  }

  const JSON_OPTS = (method, body) => ({
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const MAP = { chapters: 'chapters', scenes: 'scenes', characters: 'characters', images: 'images' };

  return {
    all(s) {
      if (!MAP[s]) return Promise.resolve([]);
      return call('/api/' + MAP[s]);
    },

    // 章节列表只要元信息（标题/字数），正文按需单章拉，几千章也不会卡
    listChapters() {
      return call('/api/chapters?withContent=0');
    },

    getChapter(id) {
      return call('/api/chapters/' + id);
    },

    // 全书正文搜索：后端切片，回「命中哪一章 + 哪几段」，正文不必整本拉到前端
    search(q, perChapter) {
      return call('/api/search?q=' + encodeURIComponent(q || '')
        + (perChapter ? '&perChapter=' + perChapter : ''));
    },

    get(s, id) {
      if (s === 'images') return call('/api/images/' + id);
      if (s === 'scenes') return call('/api/scenes/' + id);
      return Promise.resolve(null);
    },

    put(s, obj) {
      if (s === 'scenes') return call('/api/scenes/' + obj.id, JSON_OPTS('PUT', obj));
      if (s === 'characters') return call('/api/characters/' + obj.id, JSON_OPTS('PUT', obj));
      return Promise.resolve(obj);
    },

    putMany(s, arr) {
      if (s === 'chapters') return call('/api/chapters/bulk', JSON_OPTS('POST', arr));
      if (s === 'scenes') return call('/api/scenes/bulk', JSON_OPTS('POST', arr));
      if (s === 'characters') return call('/api/characters/bulk', JSON_OPTS('POST', arr));
      return Promise.resolve(0);
    },

    del(s, id) {
      if (s === 'images') return call('/api/images/' + id, { method: 'DELETE' });
      if (s === 'characters') return call('/api/characters/' + id, { method: 'DELETE' });
      return Promise.resolve();
    },

    clear(s) {
      if (s === 'chapters') return call('/api/chapters', { method: 'DELETE' });
      if (s === 'scenes') return call('/api/scenes', { method: 'DELETE' });
      if (s === 'characters') return call('/api/characters/bulk', JSON_OPTS('POST', []));
      return Promise.resolve();
    },

    wipeScenes() {
      return call('/api/scenes', { method: 'DELETE' });
    },

    setMeta(k, v) {
      return call('/api/meta/' + k, JSON_OPTS('PUT', { v }));
    },

    async getMeta(k, dflt) {
      const r = await call('/api/meta/' + k);
      return (r && r.v !== null && r.v !== undefined) ? r.v : dflt;
    },

    imagesForScene(sceneId) {
      return call('/api/scenes/' + sceneId + '/images');
    },

    allImages() {
      return call('/api/images');
    },

    /* 作品库：每本小说一份独立数据，后端用「当前作品」状态做作用域 */
    listBooks() {
      return call('/api/books');
    },

    // 按小说文件内容哈希查重：同一个文件视为同一本作品
    lookupBook(sourceHash) {
      return call('/api/books/lookup?sourceHash=' + encodeURIComponent(sourceHash || ''));
    },

    createBook(title, meta) {
      const m = meta || {};
      return call('/api/books', JSON_OPTS('POST', {
        title: title || '',
        source: m.source || '',
        sourceHash: m.sourceHash || '',
        sourceSize: m.sourceSize || 0,
      }));
    },

    updateBook(id, fields) {
      return call('/api/books/' + id, JSON_OPTS('PUT', fields || {}));
    },

    openBook(id) {
      return call('/api/books/' + id + '/open', JSON_OPTS('POST', {}));
    },

    // 关闭当前作品：只把界面切回空白页，数据一点不动
    closeBook() {
      return call('/api/books/close', JSON_OPTS('POST', {}));
    },

    delBook(id) {
      return call('/api/books/' + id, { method: 'DELETE' });
    },

    exportAll() {
      return call('/api/export');
    },
  };
})();
