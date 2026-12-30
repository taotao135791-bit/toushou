const LANGUAGE_TO_FENCE = {
  'Plain Text': 'text', JavaScript: 'js', TypeScript: 'ts', Python: 'python', Shell: 'bash', Bash: 'bash',
  Java: 'java', Go: 'go', Rust: 'rust', 'C++': 'cpp', 'C#': 'csharp', 'C': 'c', SQL: 'sql', HTML: 'html',
  CSS: 'css', JSON: 'json', YAML: 'yaml', Markdown: 'markdown', PHP: 'php', Ruby: 'ruby', Swift: 'swift',
  Kotlin: 'kotlin', Lua: 'lua', Vue: 'vue',
};

function dataOf(block) {
  return block ? (block.data || block) : {};
}

export function plainTextOfData(d) {
  const tx = d?.text?.initialAttributedTexts?.text;
  if (!tx || typeof tx !== 'object') return '';
  return Object.keys(tx).sort((a, b) => Number(a) - Number(b)).map(k => tx[k] || '').join('');
}

function safeDecodeUri(s) {
  const str = String(s || '');
  try { return decodeURIComponent(str); } catch { return str; }
}

function parseSegSpans(textObj) {
  const textMap = textObj?.initialAttributedTexts?.text;
  if (!textMap || typeof textMap !== 'object') return [];
  const keys = Object.keys(textMap).sort((a, b) => Number(a) - Number(b));
  const fullText = keys.map(k => textMap[k] || '').join('');
  if (!fullText) return [];
  const attMap = textObj?.initialAttributedTexts?.attribs || {};
  const attribs = Object.keys(attMap).sort((a, b) => Number(a) - Number(b)).map(k => attMap[k] || '').join('');
  if (!attribs) return [{ text: fullText, attrs: [] }];

  const n2a = textObj?.apool?.numToAttrib || {};
  const spans = [];
  const re = /((?:\*[0-9a-z]+|\|[0-9a-z]+)*)([+=])([0-9a-z]+)/gi;
  let m, strIdx = 0;
  while ((m = re.exec(attribs))) {
    const len = parseInt(m[3], 36);
    if (!Number.isFinite(len) || len <= 0) continue;
    const nums = [];
    const nr = /\*([0-9a-z]+)/gi;
    let nm;
    while ((nm = nr.exec(m[1]))) nums.push(parseInt(nm[1], 36));
    const chunk = m[2] === '+' ? fullText.slice(strIdx, strIdx + len) : (strIdx + len <= fullText.length ? fullText.slice(strIdx, strIdx + len) : ' '.repeat(len));
    strIdx += len;
    if (!chunk) continue;
    const attrs = [];
    for (const n of nums) {
      const pair = n2a[String(n)];
      if (Array.isArray(pair) && pair.length >= 2 && pair[0] !== 'author' && pair[0] !== 'ai-extra') attrs.push([String(pair[0]), String(pair[1])]);
    }
    spans.push({ text: chunk, attrs });
  }
  if (strIdx < fullText.length) spans.push({ text: fullText.slice(strIdx), attrs: [] });
  return spans;
}

function spanSignature(attrs) {
  return attrs.map(([k, v]) => `${k}=${v}`).sort().join('\u0001');
}

function inlineText(textObj) {
  const rawSpans = parseSegSpans(textObj);
  if (!rawSpans.length) return '';
  const merged = [];
  for (const sp of rawSpans) {
    const sig = spanSignature(sp.attrs);
    const last = merged[merged.length - 1];
    if (last && last.sig === sig) last.text += sp.text;
    else merged.push({ text: sp.text, attrs: sp.attrs, sig });
  }

  let out = '';
  for (const sp of merged) {
    const map = new Map(sp.attrs);
    const compRaw = map.get('inline-component');
    if (compRaw) {
      let comp = null;
      try { comp = JSON.parse(compRaw); } catch {}
      const cd = comp?.data || {};
      const ctype = comp?.type || '';
      if (ctype === 'user' || cd.uid || cd.user_id) {
        const uid = String(cd.uid || cd.user_id || '');
        const name = cd.name || cd.cn_name || cd.display_name || '';
        const mentionMd = `[@${name || uid}](mention:${uid})`;
        const rest = (sp.text === ' ' || sp.text === '') ? '' : sp.text;
        out += mentionMd + rest;
        continue;
      }
      const rawLink = cd.url || cd.link || cd.doc_url || cd.href || '';
      if (rawLink) {
        const url = safeDecodeUri(rawLink);
        const title = cd.title || cd.name || sp.text.trim() || url;
        out += `[${title}](${url})`;
        continue;
      }
    }

    const text = sp.text;
    if (!text) continue;
    const lead = text.match(/^\s*/)[0];
    const trail = text.match(/\s*$/)[0];
    const core = text.slice(lead.length, text.length - trail.length);
    if (!core) { out += text; continue; }

    let body = core;
    const isCode = map.get('inlineCode') === 'true' || map.get('inlineCode') === true;
    const bold = map.get('bold') === 'true' || map.get('bold') === true;
    const italic = map.get('italic') === 'true' || map.get('italic') === true;
    const strike = map.get('strike') === 'true' || map.get('strikethrough') === 'true';
    if (isCode) {
      body = '`' + body.replace(/`/g, '\\`') + '`';
    } else {
      if (bold && italic) body = `***${body}***`;
      else if (bold) body = `**${body}**`;
      else if (italic) body = `*${body}*`;
      if (strike) body = `~~${body}~~`;
    }
    const link = map.get('link');
    if (link && link !== 'null' && link !== 'undefined') {
      body = `[${body}](${safeDecodeUri(link)})`;
    }
    out += lead + body + trail;
  }
  return out;
}

const LIST_TYPES = new Set(['bullet', 'ordered', 'todo']);

export function blocksToMarkdown(blockMap, rootBlockId, options = {}) {
  const meta = { images: [], whiteboards: [], embeddedSheets: [], files: [] };
  const imageUrlMap = options.imageUrlMap || null;
  const baseOrigin = options.baseOrigin || '';
  const imageUrlFor = tok => (imageUrlMap && imageUrlMap.has(tok) ? imageUrlMap.get(tok) : `${baseOrigin}/space/api/box/stream/download/all/${tok}/`);
  const data = id => dataOf(blockMap[id]);
  const childIds = id => {
    const ch = data(id)?.children;
    return Array.isArray(ch) ? ch : [];
  };

  function renderInlineBlockText(id) {
    const d = data(id);
    if (!d) return '';
    if (d.text) return inlineText(d.text);
    const ch = childIds(id);
    if (ch.length) return ch.map(renderInlineBlockText).filter(Boolean).join('<br>');
    return plainTextOfData(d);
  }

  function renderTable(id) {
    const d = data(id);
    const rows = Array.isArray(d.rows_id) ? d.rows_id : [];
    const cols = Array.isArray(d.columns_id) ? d.columns_id : [];
    if (!rows.length || !cols.length) return '';
    const cellSet = d.cell_set || {};
    const grid = rows.map((rid, ri) => {
      return cols.map((cid) => {
        const cs = cellSet[rid + cid];
        if (!cs || !cs.block_id) return '';
        const txt = childIds(cs.block_id).map(renderInlineBlockText).filter(Boolean).join('<br>');
        return txt.replace(/\r?\n/g, '<br>').replace(/\|/g, '\\|');
      });
    });
    const header = grid[0];
    const sep = cols.map(() => '---');
    const lines = [`| ${header.join(' | ')} |`, `| ${sep.join(' | ')} |`];
    for (let r = 1; r < grid.length; r++) lines.push(`| ${grid[r].join(' | ')} |`);
    return lines.join('\n');
  }

  function quoteWrap(md) {
    const lines = String(md || '').split('\n');
    return lines.map(l => (l ? `> ${l}` : '>')).join('\n');
  }

  function renderListItem(id, orderedNum, depth) {
    const d = data(id);
    const t = d.type;
    const indent = '  '.repeat(depth);
    const txt = inlineText(d.text);
    let head = `${indent}- ${txt}`;
    if (t === 'bullet') head = `${indent}- ${txt}`;
    else if (t === 'ordered') head = `${indent}${orderedNum}. ${txt}`;
    else if (t === 'todo') head = `${indent}- [${(d.done ?? d.checked) ? 'x' : ' '}] ${txt}`;
    const out = [head];
    const ch = childIds(id);
    for (const cid of ch) {
      const cd = data(cid);
      if (LIST_TYPES.has(cd?.type)) out.push(renderListItem(cid, 1, depth + 1));
      else {
        const sub = renderSingle(cid, depth + 1);
        if (sub) out.push(...sub.split('\n').map(l => l ? `${indent}  ${l}` : ''));
      }
    }
    return out.join('\n');
  }

  function renderSingle(id, depth = 0) {
    if (!blockMap[id]) return '';
    const d = data(id);
    const t = d.type || 'text';
    if (t === 'text') {
      const txt = inlineText(d.text);
      const ch = childIds(id);
      if (ch.length) {
        const sub = renderSequence(ch, depth);
        return [txt, sub].filter(Boolean).join('\n\n');
      }
      return txt;
    }
    const hm = /^heading(\d+)$/.exec(t);
    if (hm) {
      const lvl = Math.min(6, Math.max(1, Number(hm[1])));
      return `${'#'.repeat(lvl)} ${inlineText(d.text)}`;
    }
    if (t === 'divider') return '---';
    if (t === 'code') {
      const codeText = plainTextOfData(d);
      let longest = 0;
      const runs = codeText.match(/`+/g) || [];
      for (const r of runs) longest = Math.max(longest, r.length);
      const fence = '`'.repeat(Math.max(3, longest + 1));
      const lang = LANGUAGE_TO_FENCE[d.language] || (d.language ? String(d.language).toLowerCase().replace(/\s+/g, '') : 'text');
      return `${fence}${lang}\n${codeText}\n${fence}`;
    }
    if (t === 'quote') {
      const txt = inlineText(d.text);
      if (txt) return quoteWrap(txt);
      return quoteWrap(renderSequence(childIds(id), 0));
    }
    if (t === 'quote_container') return quoteWrap(renderSequence(childIds(id), 0));
    if (t === 'callout') {
      let inner = renderSequence(childIds(id), 0);
      if (d.emoji_value && /^[0-9a-f]+$/i.test(String(d.emoji_value))) {
        try {
          const emoji = String.fromCodePoint(parseInt(d.emoji_value, 16));
          inner = inner ? `${emoji} ${inner}` : emoji;
        } catch {}
      }
      return quoteWrap(inner);
    }
    if (t === 'table') return renderTable(id);
    if (t === 'image') {
      const img = d.image || {};
      const tok = img.token || '';
      const name = String(img.name || 'image').replace(/[\[\]\n\r]/g, '');
      if (tok) {
        meta.images.push({ token: tok, name, blockId: id, ...(img.width ? { width: img.width } : {}), ...(img.height ? { height: img.height } : {}) });
        return `![${name}](${imageUrlFor(tok)})`;
      }
      return `![${name}]()`;
    }
    if (t === 'whiteboard') {
      const tok = d.token || '';
      meta.whiteboards.push({ token: tok, blockId: id });
      return `[画板/画布 token=${tok}]`;
    }
    if (t === 'sheet') {
      const tok = d.token || '';
      meta.embeddedSheets.push({ token: tok, blockId: id });
      return `[内嵌电子表格 token=${tok}]`;
    }
    if (t === 'file' || t === 'attachment') {
      const f = d.file || {};
      const tok = f.token || d.token || '';
      const name = f.name || d.name || 'file';
      meta.files.push({ token: tok, name, blockId: id });
      return `[文件: ${name}${tok ? ' token=' + tok : ''}]`;
    }
    if (t === 'grid' || t === 'page') return renderSequence(childIds(id), 0);
    if (t === 'grid_column') return renderSequence(childIds(id), 0);
    if (t === 'table_cell') return childIds(id).map(renderInlineBlockText).filter(Boolean).join('<br>');
    if (t === 'view') return renderSequence(childIds(id), depth);
    if (d.text) {
      const txt = inlineText(d.text);
      const sub = renderSequence(childIds(id), depth);
      return [txt, sub].filter(Boolean).join('\n\n');
    }
    const plain = plainTextOfData(d);
    const sub = renderSequence(childIds(id), depth);
    return [plain, sub].filter(Boolean).join('\n\n');
  }

  function renderSequence(ids, depth = 0) {
    const chunks = [];
    let i = 0;
    while (i < ids.length) {
      const id = ids[i];
      const d = data(id);
      if (!d) { i++; continue; }
      if (LIST_TYPES.has(d.type)) {
        const group = [];
        const isOrdered = d.type === 'ordered';
        let ordNum = 1;
        while (i < ids.length) {
          const nid = ids[i];
          const nd = data(nid);
          if (!nd || !LIST_TYPES.has(nd.type)) break;
          if (isOrdered !== (nd.type === 'ordered')) break;
          group.push(renderListItem(nid, isOrdered ? ordNum++ : 1, depth));
          i++;
        }
        if (group.length) { chunks.push(group.join('\n')); continue; }
      }
      const one = renderSingle(id, depth);
      if (one) chunks.push(one);
      i++;
    }
    return chunks.join('\n\n');
  }

  const rootId = blockMap[rootBlockId] ? rootBlockId : (blockMap[options.fallbackRootId] ? options.fallbackRootId : rootBlockId);
  const rootChildren = Array.isArray(options.onlyIds) ? options.onlyIds : (blockMap[rootId] ? childIds(rootId) : (options.pageChildren || []));
  const markdown = renderSequence(rootChildren, 0).trim();
  return { markdown, ...meta };
}

export function buildDocOutline(blockMap, rootBlockId) {
  const root = dataOf(blockMap[rootBlockId]);
  const ids = Array.isArray(root?.children) ? root.children : [];
  const outline = [];
  ids.forEach((id, blockIndex) => {
    const d = dataOf(blockMap[id]);
    const m = /^heading(\d+)$/.exec(d?.type || '');
    if (m) outline.push({ index: outline.length, blockIndex, blockId: id, level: Number(m[1]), type: d.type, text: plainTextOfData(d).trim() });
  });
  return outline;
}
