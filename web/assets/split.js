/* 章节切分 */
const Split = (() => {
  // 关键约束：标题后必须紧跟分隔符或行尾，避免「第三章的内容让他愣住了」被误切
  const TAIL = '(?:\\s*$|[\\s\u3000：:·、\\-—.．]+\\S.{0,26}$)';
  const HEAD_PATTERNS = [
    new RegExp('^(?:#+\\s*)?第\\s*[0-9零一二三四五六七八九十百千万两〇]+\\s*[章回节幕篇卷部]' + TAIL),
    new RegExp('^(?:#+\\s*)?chapter\\s*[0-9ivxlcdm]+' + TAIL, 'i'),
    new RegExp('^(?:#+\\s*)?(?:序章|序言|自序|前言|引子|楔子|尾声|终章|结局|后记|附录)' + TAIL),
    new RegExp('^(?:#+\\s*)?番外(?:\\s*[0-9一二三四五六七八九十]+)?' + TAIL),
  ];
  const MAX_HEAD_LEN = 40;
  const MIN_CONTENT = 10;
  const FALLBACK_SIZE = 4000;

  function isHeading(line) {
    const t = line.trim();
    if (!t || t.length > MAX_HEAD_LEN) return false;
    return HEAD_PATTERNS.some(re => re.test(t));
  }

  function countWords(s) {
    return (s || '').replace(/\s/g, '').length;
  }

  function fallbackChunk(text) {
    const paras = text.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
    const out = [];
    let buf = [], len = 0;
    const flush = () => {
      if (!buf.length) return;
      out.push({ idx: out.length, title: '片段 ' + (out.length + 1), content: buf.join('\n\n'), words: countWords(buf.join('')) });
      buf = []; len = 0;
    };
    for (const p of paras) {
      if (len + p.length > FALLBACK_SIZE && buf.length) flush();
      buf.push(p); len += p.length;
    }
    flush();
    return out.length ? out : [{ idx: 0, title: '全文', content: text.trim(), words: countWords(text) }];
  }

  function split(text) {
    const raw = (text || '').replace(/\r\n?/g, '\n');
    const lines = raw.split('\n');
    const marks = [];
    lines.forEach((ln, i) => {
      if (isHeading(ln)) marks.push({ i, title: ln.trim().replace(/^#+\s*/, '') });
    });

    if (marks.length < 2) return fallbackChunk(raw);

    const chapters = [];
    const head = lines.slice(0, marks[0].i).join('\n').trim();
    if (countWords(head) >= 200) {
      chapters.push({ idx: 0, title: '开篇', content: head, words: countWords(head) });
    }

    for (let k = 0; k < marks.length; k++) {
      const start = marks[k].i + 1;
      const end = k + 1 < marks.length ? marks[k + 1].i : lines.length;
      const body = lines.slice(start, end).join('\n').trim();
      if (countWords(body) < MIN_CONTENT) continue;
      chapters.push({
        idx: chapters.length,
        title: marks[k].title.replace(/\s+/g, ' '),
        content: body,
        words: countWords(body),
      });
    }

    if (!chapters.length) return fallbackChunk(raw);
    chapters.forEach((c, i) => { c.idx = i; });
    return chapters;
  }

  return { split, isHeading, countWords, fallbackChunk };
})();
