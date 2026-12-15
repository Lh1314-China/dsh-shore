// 极简、零依赖、纯数据的 Markdown 解析器（0.7.0 Phase B）
// 绝不生成 HTML 字符串：只输出结构化块/行内片段，由客户端用 DOM textContent 渲染。
// 支持：围栏代码块、# ~ ### 标题、无序/有序列表、引用、段落；
// 行内：**粗体**、`code`、[text](http(s)://...)。
// 危险链接（javascript:/data: 等非 http/https）按普通文本保留。

function isBlockStart(line) {
  return /^\s*```/.test(line)
    || /^#{1,3}\s+/.test(line)
    || /^\s*[-*]\s+/.test(line)
    || /^\s*\d+\.\s+/.test(line)
    || /^\s*>\s?/.test(line);
}

export function parseMarkdown(input) {
  const src = input === undefined || input === null ? '' : String(input);
  if (!src.trim()) return [];
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }

    // 围栏代码块
    const fence = /^\s*```\s*([^\s`]*)\s*$/.exec(line);
    if (fence) {
      const lang = fence[1] || '';
      const body = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // 跳过闭合围栏；未闭合则吃到结尾
      blocks.push({ type: 'code', lang, text: body.join('\n') });
      continue;
    }

    // 标题 # ~ ###
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) {
      blocks.push({ type: 'heading', level: h[1].length, text: h[2].trim() });
      i += 1;
      continue;
    }

    // 无序列表
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'list', ordered: false, items });
      continue;
    }

    // 有序列表
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'list', ordered: true, items });
      continue;
    }

    // 引用
    if (/^\s*>\s?/.test(line)) {
      const q = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        q.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'quote', text: q.join('\n') });
      continue;
    }

    // 段落：直到空行或下一个块起始
    const para = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      para.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: 'paragraph', text: para.join('\n') });
  }
  return blocks;
}

function safeHref(raw) {
  const href = String(raw || '').trim();
  if (!/^https?:\/\//i.test(href)) return '';
  if (/[\u0000-\u0020\u007f]/.test(href)) return '';
  try {
    const u = new URL(href);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.href;
  } catch {
    return '';
  }
}

export function parseInline(input) {
  const text = input === undefined || input === null ? '' : String(input);
  const spans = [];
  let buf = '';
  const flush = () => {
    if (buf) { spans.push({ type: 'text', text: buf }); buf = ''; }
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    // 行内 code：`...`
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        spans.push({ type: 'code', text: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    // 粗体：**...**
    if (ch === '*' && text[i + 1] === '*') {
      const end = text.indexOf('**', i + 2);
      if (end > i + 2) {
        flush();
        spans.push({ type: 'strong', text: text.slice(i + 2, end) });
        i = end + 2;
        continue;
      }
    }
    // 链接：[text](url)
    if (ch === '[') {
      const close = text.indexOf(']', i + 1);
      if (close > i && text[close + 1] === '(') {
        // 目标里可能有括号（如 javascript:alert(1)），按深度找配对的 ')'
        let depth = 1;
        let j = close + 2;
        for (; j < text.length; j += 1) {
          if (text[j] === '(') depth += 1;
          else if (text[j] === ')') { depth -= 1; if (depth === 0) break; }
        }
        const paren = depth === 0 ? j : -1;
        if (paren > close + 1) {
          const label = text.slice(i + 1, close);
          const rawHref = text.slice(close + 2, paren);
          const href = safeHref(rawHref);
          const whole = text.slice(i, paren + 1);
          if (href) {
            flush();
            spans.push({ type: 'link', text: label || href, href });
          } else {
            // 非 http/https 链接（javascript:/data:/相对等）按字面文本保留
            buf += whole;
          }
          i = paren + 1;
          continue;
        }
      }
    }
    buf += ch;
    i += 1;
  }
  flush();
  return spans;
}
