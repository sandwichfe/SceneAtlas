/* 后端业务接口：抽取、出图任务、设置、ComfyUI 探测 */
const API = (() => {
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
    body: JSON.stringify(body || {}),
  });

  // ComfyUI 的探测接口是 GET：地址和自定义请求头都走查询串，请求头整体 JSON 编码
  function comfyQuery(url, headers) {
    const q = [];
    if (url) q.push('url=' + encodeURIComponent(url));
    if (headers && Object.keys(headers).length) q.push('headers=' + encodeURIComponent(JSON.stringify(headers)));
    return q.length ? '?' + q.join('&') : '';
  }

  return {
    getSettings: () => call('/api/settings'),
    saveSettings: (s) => call('/api/settings', JSON_OPTS('PUT', s)),
    // 内置默认提示词，设置页「恢复默认」用
    promptDefaults: () => call('/api/prompts/defaults'),
    // 用表单里当前填的内容探活云端 AI，顺便拉模型列表
    llmTest: (cfg) => call('/api/llm/test', JSON_OPTS('POST', cfg)),
    // 探活 OpenAI 兼容图像接口，同样把模型列表拉回来
    imageTest: (cfg) => call('/api/image/test', JSON_OPTS('POST', cfg)),

    extractCharacters: () => call('/api/extract/characters', JSON_OPTS('POST', {})),
    // 角色出场索引：全书扫一遍，给「补齐外观」挑原文片段用（本地检索，不调模型）
    charOccurrences: () => call('/api/characters/occurrences'),
    // 建卡前的出场预览：只按名字检索全书，不建卡，用来先看片段再决定（片段分页取）
    charOccPreview: (name, offset = 0, limit = 20) =>
      call(`/api/characters/occurrences/preview?name=${encodeURIComponent(name)}&offset=${offset}&limit=${limit}`),
    // 已建卡角色的全部出场片段，分页取：弹窗里能一页页翻完
    charOccPage: (cid, offset = 0, limit = 20) =>
      call(`/api/characters/${encodeURIComponent(cid)}/occurrences?offset=${offset}&limit=${limit}`),
    // 全书人物扫描：抽样几段让模型挑名字，再在全书正文里做字面计数（结果按作品落库）
    scanCharacters: (chapters) => call('/api/characters/scan', JSON_OPTS('POST', { chapters })),
    // 上一次的扫描结果：刷新、切书回来直接用，不用再花一次模型调用
    charScanSaved: () => call('/api/characters/scan'),
    // 按选中的片段归纳外观串；只返回结果，写哪些字段由前端决定
    describeCharacter: (cid, texts) => call('/api/characters/' + cid + '/describe', JSON_OPTS('POST', { texts })),
    extractScenes: (chapterId) => call('/api/extract/scenes', JSON_OPTS('POST', { chapterId })),
    // 作品类型：按全书抽样（开头密、中后段疏）判断古装/现代这类大类并落库
    analyzeWorld: () => call('/api/world/analyze', JSON_OPTS('POST', {})),
    // 抽取过程中的调用日志（逐段/逐批的模型请求与耗时）
    extractLog: (chapterId) => call('/api/extract/log/' + encodeURIComponent(chapterId)),
    // 提示词台：粘一段正文直接拆镜头 + 写中英出图串，不落库
    previewPrompts: (text, limit) => call('/api/prompt/preview', JSON_OPTS('POST', { text, limit })),
    // 只补/重写本章的中英出图串，不重新切场景
    fillPrompts: (chapterId, force) => call('/api/extract/prompts', JSON_OPTS('POST', { chapterId, force: !!force })),

    // 章节侧栏统计：后端按章汇总场数 / 已出图分镜 / 配图，前端不再自己拉全量选段去数。
    // filter='scenes' / 'snips' 时后端只返回命中的章，前端直接拿结果铺列表
    chapterStats: (filter) => call('/api/chapters/stats'
      + (filter && filter !== 'all' ? '?filter=' + encodeURIComponent(filter) : '')),

    // 切章解析一律在后端做：粘贴的文本走 JSON，文件走 multipart
    importText: (text) => call('/api/import/text', JSON_OPTS('POST', { text })),
    importFile: (file) => {
      const fd = new FormData();
      fd.append('file', file, file.name);
      return call('/api/import/file', { method: 'POST', body: fd });
    },

    generate: (payload) => call('/api/generate', JSON_OPTS('POST', payload)),

    // 自定义出图：不挂分镜/选段，出的图按作品存进「出图历史」
    customGenerate: (payload) => call('/api/custom/generate', JSON_OPTS('POST', payload)),
    // 出图历史分页取：offset 往后翻，一页 20 条
    customImages: (offset = 0, limit = 20) =>
      call(`/api/custom/images?offset=${offset}&limit=${limit}`),
    // 进行中的出图任务：排队中 / 出图中，前端轮询它画历史顶部的任务行
    customPending: () => call('/api/custom/pending'),

    // 原文选段配图：和分镜是两套数据，接口也分开
    listSnips: (chapterId) => call('/api/snips' + (chapterId ? '?chapterId=' + encodeURIComponent(chapterId) : '')),
    createSnip: (payload) => call('/api/snips', JSON_OPTS('POST', payload)),
    generateSnip: (sid, payload) => call('/api/snips/' + sid + '/generate', JSON_OPTS('POST', payload || {})),
    snipImages: (sid) => call('/api/snips/' + sid + '/images'),
    pickSnipImage: (sid, iid) => call('/api/snips/' + sid + '/pick/' + iid, JSON_OPTS('POST', {})),
    deleteSnip: (sid) => call('/api/snips/' + sid, { method: 'DELETE' }),
    getJob: (id) => call('/api/jobs/' + id),
    cancelJob: (id) => call('/api/jobs/' + id + '/cancel', { method: 'POST' }),

    alignChapter: (cid) => call('/api/chapters/' + cid + '/align', JSON_OPTS('POST', {})),

    comfyPing: (url, headers) => call('/api/comfy/ping' + comfyQuery(url, headers)),
    defaultWorkflow: () => call('/api/default-workflow'),

    // ComfyUI 里保存的工作流：列出来 + 拉一份转成 API 格式
    comfyWorkflows: (url, headers) => call('/api/comfy/workflows' + comfyQuery(url, headers)),
    comfyPullWorkflow: (cfg) => call('/api/comfy/workflow', JSON_OPTS('POST', cfg)),
    // 转换口径版本：模板来源里记的比它小 = 按老口径转的，提示重拉一份
    comfyConvVersion: () => call('/api/comfy/convert-version'),

    uploadCharRef: async (charId, blob) => {
      const fd = new FormData();
      fd.append('file', blob, 'ref.png');
      return call('/api/characters/' + charId + '/ref', { method: 'POST', body: fd });
    },
    clearCharRef: (charId) => call('/api/characters/' + charId + '/ref', { method: 'DELETE' }),
    asRef: (imageId, charId) => call('/api/images/' + imageId + '/as-ref/' + charId, { method: 'POST' }),
    // 图库：这本书出过的全部图（挑角色参考图用）
    images: () => call('/api/images'),
    // 单张图：任务刚出完时按 job 回报的 imageId 取这一条
    image: (iid) => call('/api/images/' + iid),

    waitJob: async (jobId, onTick, timeoutMs = 600000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        const j = await call('/api/jobs/' + jobId);
        if (onTick) onTick(j);
        if (j.status === 'done') return j;
        if (j.status === 'failed') throw new Error(j.error || '出图失败');
        if (j.status === 'canceled') throw new Error('已取消');
        await new Promise(r => setTimeout(r, 900));
      }
      throw new Error('等待出图超时');
    },
  };
})();
