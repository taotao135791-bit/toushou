import crypto from 'node:crypto';

// Pure HTTP docx block engine (uses GET /space/api/docx/pages/client_vars + POST /space/api/docx/blocks/user_change)
export function createDocEngine(deps) {
  const { api, baseOrigin, CliError, getUserId, genBlockId, makeChangeset } = deps;
  const randId = genBlockId;
  const randUuid = () => crypto.randomUUID();

  async function fetchBlockMap(docToken) {
    let blockMap = {};
    let pageId = docToken;
    let queue = [];
    const seenCursors = new Set();
    let pages = 0;
    let hasMore = true;
    while (pages < 40) {
      const params = new URLSearchParams({ id: pageId === docToken ? docToken : docToken, limit: '500' });
      params.set('id', docToken);
      if (pages > 0 && queue.length) {
        const cur = queue.shift();
        if (!seenCursors.has(cur)) {
          seenCursors.add(cur);
          params.set('cursor', cur);
        } else continue;
      } else if (pages > 0 && !queue.length) break;

      const { json } = await api(`/space/api/docx/pages/client_vars?${params.toString()}`, {
        headers: { 'Referer': `${baseOrigin}/docx/${docToken}` },
      });
      if (!json || json.code !== 0 || !json.data) throw new CliError(json?.code || 'DOC_CV_FAIL', json?.msg || '读取文档块结构失败');
      const d = json.data;
      pageId = d.id || docToken;
      if (d.block_map && typeof d.block_map === 'object') Object.assign(blockMap, d.block_map);
      hasMore = !!d.has_more;
      const nc = Array.isArray(d.next_cursors) ? d.next_cursors : [];
      for (const c of nc) if (c && !seenCursors.has(c) && !queue.includes(c)) queue.push(c);
      pages++;
      if (!hasMore && !queue.length) break;
    }
    const pageBlock = blockMap[pageId] || blockMap[docToken];
    const pageData = pageBlock ? (pageBlock.data || pageBlock) : {};
    const pageChildren = Array.isArray(pageData.children) ? pageData.children : [];
    const pageVersion = pageBlock?.version ?? 1;
    return { blockMap, pageId: pageBlock ? (pageBlock.id || pageId) : pageId, rootKey: blockMap[pageId] ? pageId : docToken, pageVersion, pageChildren };
  }

  function plainTextOf(d) {
    const tx = d?.text?.initialAttributedTexts?.text;
    if (!tx || typeof tx !== 'object') return '';
    return Object.keys(tx).sort((a, b) => Number(a) - Number(b)).map(k => tx[k]).join('');
  }

  function summaryTextOf(bm, bid, depth = 0) {
    const b = bm[bid];
    if (!b) return '';
    const d = b.data || b;
    const t = d.type;
    if (t === 'table') {
      const cols = d.columns_id?.length || 0, rows = d.rows_id?.length || 0;
      return `[表格 ${rows}行×${cols}列]`;
    }
    if (t === 'whiteboard') return `[画板/画布 token=${d.token || ''}]`;
    if (t === 'grid') return `[分栏 ${d.children?.length || ''}列]`;
    if (Array.isArray(d.children) && d.children.length && (t === 'callout' || t === 'quote_container' || t === 'table_cell')) {
      return d.children.map(c => plainTextOf(bm[c]?.data || bm[c])).filter(Boolean).join(' / ');
    }
    return plainTextOf(d);
  }

  async function listBlocks(docToken) {
    const { blockMap, pageChildren, pageVersion, rootKey, pageId } = await fetchBlockMap(docToken);
    const blocks = pageChildren.map((bid, index) => {
      const b = blockMap[bid] || {};
      const d = b.data || b;
      return {
        index, blockId: bid, type: d.type, text: summaryTextOf(blockMap, bid), version: b.version ?? 1,
        ...(Array.isArray(d.children) && d.children.length && d.type !== 'table_cell' ? { childCount: d.children.length } : {}),
      };
    });
    return { blocks, pageVersion, blockMap, pageChildren, rootKey, pageId };
  }

  async function getVersionOfBlock(docToken, blockId) {
    const { blockMap, rootKey } = await fetchBlockMap(docToken);
    const b = blockMap[blockId] || blockMap[rootKey];
    if (!b) throw new CliError('BLOCK_NOT_FOUND', '块不存在: ' + blockId);
    return b.version ?? 1;
  }

  const docMemberIds = new Map();
  const memberIdForDoc = docToken => {
    let mid = docMemberIds.get(docToken);
    if (!mid) { mid = String(Math.floor(1e13 + Math.random() * 9e13)); docMemberIds.set(docToken, mid); }
    return mid;
  };

  async function postUserChange(docToken, changeMap, label = 'docx user_change') {
    const { json } = await api(`${baseOrigin}/space/api/docx/blocks/user_change`, {
      method: 'POST',
      body: { member_id: memberIdForDoc(docToken), uuid: crypto.randomUUID(), page_id: docToken, change_map: changeMap },
      headers: { 'Referer': `${baseOrigin}/docx/${docToken}` },
    });
    if (json.code !== 0 || json.data?.type === 'ERROR' || (json.data?.code && json.data.code !== 0)) {
      throw new CliError(json.code || json.data?.code || 'USER_CHANGE_FAIL', json.msg || json.data?.msg || `${label} 失败`, { detail: json.data });
    }
    return json;
  }

  function buildTextObj(runs, author) {
    const cleanRuns = runs.length ? runs : [{ text: '' }];
    const numToAttrib = { '0': ['author', String(author)] };
    const attribToNum = { ['author,' + author]: 0 };
    let nextNum = 1;
    const getNum = (k, v) => {
      const key = k + ',' + v;
      if (attribToNum[key] !== undefined) return attribToNum[key];
      const num = nextNum++;
      numToAttrib[String(num)] = [k, v];
      attribToNum[key] = num;
      return num;
    };
    let fullText = '', attribStr = '';
    for (const r of cleanRuns) {
      if (r.mention || r.mentionUserId) {
        const uid = String(r.mention || r.mentionUserId);
        const compJson = JSON.stringify({ id: randUuid(), type: 'user', data: { uid, mention_id: randUuid() } });
        const n = getNum('inline-component', compJson);
        fullText += ' ';
        attribStr += `*0*${n.toString(36)}+1`;
        continue;
      }
      const t = String(r.text || '');
      if (!t) continue;
      fullText += t;
      const nums = [0];
      if (r.bold) nums.push(getNum('bold', 'true'));
      if (r.italic) nums.push(getNum('italic', 'true'));
      if (r.code) nums.push(getNum('inlineCode', 'true'));
      if (r.link) nums.push(getNum('link', encodeURIComponent(r.link)));
      const attrPrefix = nums.map(n => '*' + n.toString(36)).join('');
      const lines = t.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const isLast = i === lines.length - 1;
        const segLen = lines[i].length + (isLast ? 0 : 1);
        if (segLen <= 0) continue;
        attribStr += isLast ? `${attrPrefix}+${segLen.toString(36)}` : `${attrPrefix}|1+${segLen.toString(36)}`;
      }
    }
    return { apool: { numToAttrib, nextNum }, initialAttributedTexts: { attribs: { '0': attribStr }, text: { '0': fullText } } };
  }

  function pushStyledRun(out, text, style = {}) {
    if (!text) return;
    if (style.bold || style.italic || style.code || style.link) {
      const lead = text.match(/^\s*/)[0];
      const trail = text.match(/\s*$/)[0];
      const core = text.slice(lead.length, text.length - trail.length);
      if (core) {
        if (lead) out.push({ text: lead });
        out.push({ text: core, ...style });
        if (trail) out.push({ text: trail });
      } else out.push({ text });
    } else out.push({ text });
  }

  function parseInlineRuns(input) {
    const s = String(input || '');
    const out = [];
    const re = /\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|`([^`]+)`|\*([^*\n]+)\*/g;
    let last = 0, m;
    while ((m = re.exec(s))) {
      if (m.index > last) pushStyledRun(out, s.slice(last, m.index));
      if (m[1] !== undefined) pushStyledRun(out, m[1], { bold: true });
      else if (m[2] !== undefined) {
        if (String(m[3]).startsWith('mention:')) out.push({ mention: String(m[3]).slice(8) });
        else pushStyledRun(out, m[2], { link: m[3] });
      }
      else if (m[4] !== undefined) pushStyledRun(out, m[4], { code: true });
      else if (m[5] !== undefined) pushStyledRun(out, m[5], { italic: true });
      last = re.lastIndex;
    }
    if (last < s.length) pushStyledRun(out, s.slice(last));
    return out.length ? out : [{ text: '' }];
  }

  function parseTableRow(line) {
    let t = line.trim();
    if (t.startsWith('|')) t = t.slice(1);
    if (t.endsWith('|')) t = t.slice(0, -1);
    return t.split('|').map(c => c.trim());
  }
  function isSepRow(line) {
    if (!line.trim().startsWith('|')) return false;
    return parseTableRow(line).every(c => /^:?-{2,}:?$/.test(c.trim()) || /^:?-+:?$/.test(c.trim()));
  }

  function normalizeCodeLanguage(lang) {
    const k = String(lang || '').trim().toLowerCase();
    if (!k || k === 'text' || k === 'plaintext' || k === 'plain') return 'Plain Text';
    const map = {
      js: 'JavaScript', javascript: 'JavaScript', jsx: 'JavaScript', ts: 'TypeScript', typescript: 'TypeScript', tsx: 'TypeScript',
      py: 'Python', python: 'Python', sh: 'Shell', bash: 'Shell', shell: 'Shell', zsh: 'Shell', java: 'Java',
      go: 'Go', golang: 'Go', rs: 'Rust', rust: 'Rust', c: 'C', 'c++': 'C++', cpp: 'C++', cs: 'C#', 'c#': 'C#',
      sql: 'SQL', html: 'HTML', css: 'CSS', json: 'JSON', yaml: 'YAML', yml: 'YAML', md: 'Markdown', markdown: 'Markdown',
      php: 'PHP', rb: 'Ruby', ruby: 'Ruby', swift: 'Swift', kt: 'Kotlin', kotlin: 'Kotlin', lua: 'Lua', r: 'R', vue: 'Vue',
    };
    return map[k] || (k.length <= 20 ? k.charAt(0).toUpperCase() + k.slice(1) : 'Plain Text');
  }

  function markdownToPlan(md) {
    const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
    const plan = [];
    let i = 0, inFence = false;
    while (i < lines.length) {
      const raw = lines[i];
      const t = raw.trim();
      if (!inFence && /^```/.test(t)) {
        const langRaw = t.replace(/^```+/, '').trim().split(/\s+/)[0] || '';
        const codeLines = [];
        i++;
        while (i < lines.length && !/^```/.test(lines[i].trim())) { codeLines.push(lines[i]); i++; }
        i++;
        if (codeLines.length && codeLines[codeLines.length - 1] === '') codeLines.pop();
        plan.push({ kind: 'code', language: normalizeCodeLanguage(langRaw), text: codeLines.join('\n') });
        continue;
      }
      if (!t) { i++; continue; }

      // Markdown table
      if (t.startsWith('|') && i + 1 < lines.length && isSepRow(lines[i + 1])) {
        const rows = [];
        rows.push(parseTableRow(raw).map(parseInlineRuns));
        i += 2;
        while (i < lines.length && lines[i].trim().startsWith('|') && !isSepRow(lines[i])) {
          rows.push(parseTableRow(lines[i]).map(parseInlineRuns));
          i++;
        }
        if (rows.length) plan.push({ kind: 'table', rows });
        continue;
      }

      // Blockquote / Callout
      if (t.startsWith('>')) {
        const collected = [];
        let isCallout = false;
        while (i < lines.length && lines[i].trim().startsWith('>')) {
          let inner = lines[i].trim().replace(/^>\s?/, '');
          const cm = inner.match(/^\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\]\s*(.*)$/i);
          if (cm) { isCallout = true; inner = cm[2] || ''; }
          if (inner.trim()) collected.push(parseInlineRuns(inner.trim()));
          i++;
        }
        if (collected.length) {
          if (isCallout) plan.push({ kind: 'callout', lines: collected });
          else plan.push({ kind: 'quote', lines: collected });
        }
        continue;
      }

      const hm = t.match(/^(#{1,6})\s+(.+)$/);
      if (hm) {
        const lvl = hm[1].length;
        const type = `heading${lvl}`;
        plan.push({ kind: 'leaf', type, runs: parseInlineRuns(hm[2].trim()) });
        i++; continue;
      }
      if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { plan.push({ kind: 'divider' }); i++; continue; }
      const tm = t.match(/^[-*+]\s+\[([ xX])\]\s+(.*)$/);
      if (tm) { plan.push({ kind: 'todo', runs: parseInlineRuns(tm[2].trim()), checked: tm[1].toLowerCase() === 'x' }); i++; continue; }
      const bm = t.match(/^[-*+]\s+(.+)$/);
      if (bm) { plan.push({ kind: 'leaf', type: 'bullet', runs: parseInlineRuns(bm[1].trim()) }); i++; continue; }
      const om = t.match(/^\d+[.)]\s+(.+)$/);
      if (om) { plan.push({ kind: 'leaf', type: 'ordered', runs: parseInlineRuns(om[1].trim()) }); i++; continue; }
      plan.push({ kind: 'leaf', type: 'text', runs: parseInlineRuns(t) });
      i++;
    }
    return plan;
  }

  function makeSimpleTextOi(parentId, type, runs, author) {
    return {
      parent_id: parentId, type, children: [], comments: [], revisions: [], author: String(author),
      text: buildTextObj(runs, author), folded: false,
    };
  }

  function buildPlanChangeMap(plan, docToken, author) {
    const changeMap = {};
    const topIds = [];
    const addNewBlock = (bid, ops) => { changeMap[bid] = { id: bid, version: 0, payload: { ops } }; };
    const oiOp = oi => ({ p: [], action: { oi } });
    const liOp = (idx, id) => ({ p: ['children', idx], action: { li: id } });

    for (const item of plan) {
      if (item.kind === 'leaf') {
        const bid = randId();
        addNewBlock(bid, [oiOp(makeSimpleTextOi(docToken, item.type, item.runs, author))]);
        topIds.push(bid);
      } else if (item.kind === 'divider') {
        const bid = randId();
        addNewBlock(bid, [oiOp({ parent_id: docToken, type: 'divider', children: [], comments: [], revisions: [], author: String(author) })]);
        topIds.push(bid);
      } else if (item.kind === 'todo') {
        const bid = randId();
        const oi = makeSimpleTextOi(docToken, 'todo', item.runs, author);
        oi.done = !!item.checked;
        addNewBlock(bid, [oiOp(oi)]);
        topIds.push(bid);
      } else if (item.kind === 'code') {
        const bid = randId();
        const oi = { parent_id: docToken, type: 'code', children: [], comments: [], revisions: [], author: String(author), text: buildTextObj([{ text: item.text || '' }], author), language: item.language || 'Plain Text', wrap: false, align: '', folded: false };
        addNewBlock(bid, [oiOp(oi)]);
        topIds.push(bid);
      } else if (item.kind === 'grid') {
        const gid = randId();
        const cols = item.columns || [];
        const nCols = Math.max(cols.length, 1);
        const colIds = cols.map(() => randId());
        const ratios = item.widths && item.widths.length === nCols ? item.widths : colIds.map(() => Number((1 / nCols).toFixed(4)));
        addNewBlock(gid, [oiOp({ parent_id: docToken, type: 'grid', children: [], comments: [], revisions: [], author: String(author) }), ...colIds.map((cid, i) => liOp(i, cid))]);
        colIds.forEach((cid, ci) => {
          const paras = Array.isArray(cols[ci]) ? cols[ci] : [[{ text: String(cols[ci] || '') }]];
          const tids = paras.map(() => randId());
          addNewBlock(cid, [oiOp({ parent_id: gid, type: 'grid_column', children: [], width_ratio: ratios[ci], comments: [], revisions: [], author: String(author) }), ...tids.map((tid, i) => liOp(i, tid))]);
          paras.forEach((runs, pi) => addNewBlock(tids[pi], [oiOp(makeSimpleTextOi(cid, 'text', Array.isArray(runs) ? runs : [{ text: String(runs) }], author))]));
        });
        topIds.push(gid);
      } else if (item.kind === 'callout' || item.kind === 'quote') {
        const cid = randId();
        const tids = item.lines.map(() => randId());
        const oi = item.kind === 'callout'
          ? { parent_id: docToken, type: 'callout', children: [], comments: [], revisions: [], author: String(author), emoji_id: 'bulb', emoji_value: '1f4a1', background_color: 'rgb(255,245,235)', border_color: 'rgb(254,212,164)', text_color: '', align: 'left' }
          : { parent_id: docToken, type: 'quote_container', children: [], comments: [], revisions: [], author: String(author) };
        addNewBlock(cid, [oiOp(oi), ...tids.map((tid, i) => liOp(i, tid))]);
        item.lines.forEach((runs, i) => addNewBlock(tids[i], [oiOp(makeSimpleTextOi(cid, 'text', runs, author))]));
        topIds.push(cid);
      } else if (item.kind === 'table') {
        const rows = item.rows;
        const nCols = Math.max(...rows.map(r => r.length), 1);
        const tid = randId();
        const rowIds = rows.map(() => 'row' + randUuid());
        const colIds = Array.from({ length: nCols }, () => 'col' + randUuid());
        const column_set = {};
        for (const c of colIds) column_set[c] = { column_width: Math.max(90, Math.min(220, Math.floor(660 / nCols))) };
        const cell_set = {};
        const extraNewBlocks = [];
        rows.forEach((row, r) => {
          for (let c = 0; c < nCols; c++) {
            const cellId = randId(), textId = randId();
            cell_set[rowIds[r] + colIds[c]] = { block_id: cellId, merge_info: { row_span: 1, col_span: 1 } };
            const cellOi = { parent_id: tid, type: 'table_cell', children: [], comments: [], revisions: [], author: String(author) };
            const runs = row[c] ? (r === 0 ? row[c].map(x => ({ ...x, bold: true })) : row[c]) : [{ text: '' }];
            extraNewBlocks.push([cellId, [oiOp(cellOi), liOp(0, textId)]]);
            extraNewBlocks.push([textId, [oiOp(makeSimpleTextOi(cellId, 'text', runs, author))]]);
          }
        });
        const tableOi = { type: 'table', children: [], comments: [], revisions: [], author: String(author), columns_id: colIds, rows_id: rowIds, column_set, cell_set, parent_id: docToken };
        addNewBlock(tid, [oiOp(tableOi)]);
        for (const [bid, ops] of extraNewBlocks) addNewBlock(bid, ops);
        topIds.push(tid);
      }
    }
    return { changeMap, topIds };
  }

  async function insertMarkdownBlocks(docToken, md, opts = {}) {
    return insertPlan(markdownToPlan(md), docToken, opts);
  }

  async function insertGrid(docToken, columnsInput, { widths, afterText, afterBlockId, index } = {}) {
    const cols = columnsInput.map(col => {
      if (Array.isArray(col)) return col.map(x => Array.isArray(x) ? x : parseInlineRuns(String(x)));
      return String(col ?? '').split('\n').map(line => parseInlineRuns(line));
    });
    return insertPlan([{ kind: 'grid', columns: cols, ...(widths ? { widths } : {}) }], docToken, { afterText, afterBlockId, index });
  }

  async function insertPlan(plan, docToken, { afterText, afterBlockId, index } = {}) {
    const author = await getUserId();
    if (!plan.length) return { writtenBlocks: 0, insertedTopBlocks: 0, position: 'end' };

    for (let attempt = 0; attempt < 2; attempt++) {
      const { blocks, pageVersion, pageChildren, rootKey } = await listBlocks(docToken);
      let targetIdx = pageChildren.length;
      if (index !== undefined && index !== null) targetIdx = Math.max(0, Math.min(pageChildren.length, Number(index)));
      else if (afterBlockId) {
        const idx = pageChildren.indexOf(afterBlockId);
        if (idx === -1) throw new CliError('BLOCK_NOT_FOUND', '未找到锚点块: ' + afterBlockId);
        targetIdx = idx + 1;
      } else if (afterText) {
        const idx = blocks.findIndex(b => b.text && b.text.includes(afterText));
        if (idx === -1) throw new CliError('TEXT_NOT_FOUND', '未找到包含锚点文字「' + afterText + '」的顶层块，未做任何修改');
        targetIdx = idx + 1;
      }
      const { changeMap, topIds } = buildPlanChangeMap(plan, rootKey, author);
      const pageOps = topIds.map((id, i) => ({ p: ['children', targetIdx + i], action: { li: id } }));
      changeMap[rootKey] = { id: rootKey, version: pageVersion, payload: { ops: pageOps } };
      try {
        await postUserChange(docToken, changeMap, 'insert rich blocks');
        return { writtenBlocks: topIds.length, insertedTopBlocks: topIds.length, position: `index ${targetIdx}`, blockIds: topIds };
      } catch (e) {
        if (attempt === 0 && /version|rev|ot|冲突|409/i.test(String(e.message))) continue;
        throw e;
      }
    }
  }

  async function appendMarkdown(docToken, md) {
    const r = await insertMarkdownBlocks(docToken, md, {});
    return { writtenBlocks: r.writtenBlocks, insertedTopBlocks: r.insertedTopBlocks };
  }

  async function deleteBlocks(docToken, blockIds) {
    if (!blockIds.length) return 0;
    const { pageChildren, pageVersion, rootKey } = await listBlocks(docToken);
    const simIds = [...pageChildren];
    const removals = [];
    for (const bid of blockIds) {
      const idx = simIds.indexOf(bid);
      if (idx === -1) throw new CliError('BLOCK_NOT_FOUND', `块 ${bid} 不在顶层块列表中`);
      removals.push(idx);
      simIds.splice(idx, 1);
    }
    // Recompute indices by deleting in descending original position order
    const sortedPositions = blockIds.map(bid => pageChildren.indexOf(bid)).sort((a, b) => b - a);
    const ops = sortedPositions.map(idx => ({ p: ['children', idx], action: { ld: pageChildren[idx] } }));
    await postUserChange(docToken, { [rootKey]: { id: rootKey, version: pageVersion, payload: { ops } } }, 'delete blocks');
    return ops.length;
  }

  async function replaceSection(docToken, headingQuery, newMarkdown, opts = {}) {
    const author = opts.dryRun ? null : await getUserId();
    for (let attempt = 0; attempt < 2; attempt++) {
      const { blocks, pageVersion, pageChildren, rootKey } = await listBlocks(docToken);
      let hIdx = blocks.findIndex(b => /^heading[1-6]$/.test(b.type) && b.text.trim() === headingQuery);
      if (hIdx === -1) hIdx = blocks.findIndex(b => /^heading[1-6]$/.test(b.type) && b.text.includes(headingQuery));
      if (hIdx === -1) throw new CliError('HEADING_NOT_FOUND', `未找到标题包含「${headingQuery}」的章节，可用 docs blocks 查看标题`);
      const hType = blocks[hIdx].type;
      const hLvl = Number((hType.match(/heading(\d)/) || [])[1] || 3);
      let endIdx = blocks.length;
      for (let j = hIdx + 1; j < blocks.length; j++) {
        const m = /^heading(\d)$/.exec(blocks[j].type || '');
        if (m && Number(m[1]) <= hLvl) { endIdx = j; break; }
      }
      const removeIds = blocks.slice(hIdx + 1, endIdx).map(b => b.blockId);
      if (opts.dryRun) {
        return {
          dryRun: true, heading: blocks[hIdx].text, headingIndex: hIdx,
          wouldRemoveBlocks: removeIds.length, removedBlockIds: removeIds,
          newContentPreview: String(newMarkdown ?? '').slice(0, 300),
        };
      }
      const plan = markdownToPlan(newMarkdown);
      const { changeMap, topIds } = buildPlanChangeMap(plan, rootKey, author);

      // Ops on simulated root children: first delete old section body blocks (descending index), then insert new blocks at hIdx+1
      const sim = [...pageChildren];
      const sortedDel = removeIds.map(id => pageChildren.indexOf(id)).sort((a, b) => b - a);
      const pageOps = [];
      for (const idx of sortedDel) { pageOps.push({ p: ['children', idx], action: { ld: sim[idx] } }); sim.splice(idx, 1); }
      topIds.forEach((id, i) => { const pos = hIdx + 1 + i; pageOps.push({ p: ['children', pos], action: { li: id } }); sim.splice(pos, 0, id); });
      if (!pageOps.length) return { removedBlocks: 0, insertedTopBlocks: 0, heading: blocks[hIdx].text };
      changeMap[rootKey] = { id: rootKey, version: pageVersion, payload: { ops: pageOps } };
      try {
        await postUserChange(docToken, changeMap, 'replace section');
        return { heading: blocks[hIdx].text, headingIndex: hIdx, removedBlocks: removeIds.length, insertedTopBlocks: topIds.length, insertedBlockIds: topIds };
      } catch (e) {
        if (attempt === 0 && /version|rev|ot|冲突|409/i.test(String(e.message))) continue;
        throw e;
      }
    }
  }

  async function replaceDocText(docToken, changes) {
    const userId = await getUserId();
    const changeMap = {};
    for (const c of changes) {
      const cs = makeChangeset(c.oldText, c.newText);
      changeMap[c.blockId] = {
        id: c.blockId, version: c.version ?? 1,
        payload: { ops: [{ p: ['text'], subType: { t: 'easysync', o: { zone_changesets: { '0': cs }, apool: { numToAttrib: { '0': ['author', userId] }, nextNum: 1, attribToNum: { ['author,' + userId]: 0 } } } } }] },
      };
    }
    await postUserChange(docToken, changeMap, 'replace text');
    return changes.length;
  }

  function colLetter(n) {
    let s = '', c = n + 1;
    while (c > 0) { c--; s = String.fromCharCode(65 + (c % 26)) + s; c = Math.floor(c / 26); }
    return s;
  }
  function parseCellRefA1(ref) {
    const m = String(ref || '').trim().toUpperCase().match(/^([A-Z]+)(\d+)$/);
    if (!m) throw new CliError('BAD_CELL_REF', `无效的文档表格单元格坐标: ${ref}（示例 A1、B2）`);
    let col = 0;
    for (const ch of m[1]) col = col * 26 + (ch.charCodeAt(0) - 64);
    return { row: parseInt(m[2], 10) - 1, col: col - 1 };
  }

  function findTableOnPage(bm, pageChildren, { tableBlockId, tableIndex = 0 } = {}) {
    const tableIds = (pageChildren || []).filter(id => (bm[id]?.data || bm[id])?.type === 'table');
    const allTablesInMap = Object.keys(bm).filter(id => (bm[id]?.data || bm[id])?.type === 'table');
    if (tableBlockId) {
      if (!bm[tableBlockId]) throw new CliError('TABLE_NOT_FOUND', '未找到表格块: ' + tableBlockId);
      return { tableIds: tableIds.length ? tableIds : allTablesInMap, targetId: String(tableBlockId) };
    }
    const ids = tableIds.length ? tableIds : allTablesInMap;
    const idx = Math.max(0, Number(tableIndex || 0));
    if (!ids[idx]) throw new CliError('TABLE_NOT_FOUND', `未找到第 ${idx + 1} 张表格（文档中当前有 ${ids.length} 张顶层表格）`);
    return { tableIds: ids, targetId: ids[idx] };
  }

  function cellInfoFromBm(bm, tData, cellId) {
    const cb = bm[cellId];
    const cd = cb ? (cb.data || cb) : {};
    const childIds = Array.isArray(cd.children) ? cd.children : [];
    const texts = childIds.map(id => plainTextOf(bm[id]?.data || bm[id]));
    return { cellBlockId: cellId, textBlockIds: childIds, text: texts.filter(Boolean).join('\n'), texts };
  }

  async function readDocTable(docToken, opts = {}) {
    const { blockMap, pageChildren } = await fetchBlockMap(docToken);
    const { tableIds, targetId } = findTableOnPage(blockMap, pageChildren, opts);
    const b = blockMap[targetId];
    const tData = b.data || b;
    const rows = tData.rows_id || [], cols = tData.columns_id || [];
    const cellSet = tData.cell_set || {};
    const values = [], cells = [];
    for (let r = 0; r < rows.length; r++) {
      const rowVals = [];
      for (let c = 0; c < cols.length; c++) {
        const cs = cellSet[rows[r] + cols[c]];
        const ref = colLetter(c) + (r + 1);
        if (!cs || !cs.block_id) { rowVals.push(''); continue; }
        const info = cellInfoFromBm(blockMap, tData, cs.block_id);
        rowVals.push(info.text);
        cells.push({ ref, row: r, col: c, text: info.text, cellBlockId: info.cellBlockId, textBlockIds: info.textBlockIds, ...(cs.merge_info && (cs.merge_info.row_span > 1 || cs.merge_info.col_span > 1) ? { mergeInfo: cs.merge_info } : {}) });
      }
      values.push(rowVals);
    }
    return { tableBlockId: targetId, availableTables: tableIds, rowCount: rows.length, colCount: cols.length, values, cells };
  }

  async function writeDocTableCells(docToken, opts = {}, cellsMap = {}) {
    const entries = Object.entries(cellsMap || {});
    if (!entries.length) throw new CliError('MISSING_CELLS', '请提供要写入的单元格，如 --cells \'{"A1":"文本","B2":"值"}\' 或 --cell B2 --text ...');
    const userId = await getUserId();
    const parsedTargets = entries.map(([ref, val]) => {
      if (/^\d+,\d+$/.test(String(ref).trim())) {
        const [r, c] = String(ref).split(',').map(Number);
        return { ref: colLetter(c) + (r + 1), row: r, col: c, newText: String(val ?? '') };
      }
      const { row, col } = parseCellRefA1(ref);
      return { ref: colLetter(col) + (row + 1), row, col, newText: String(val ?? '') };
    });

    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const { blockMap, pageChildren } = await fetchBlockMap(docToken);
      const { targetId } = findTableOnPage(blockMap, pageChildren, opts);
      const tData = blockMap[targetId].data || blockMap[targetId];
      const rows = tData.rows_id || [], cols = tData.columns_id || [];
      const cellSet = tData.cell_set || {};
      const changeMap = {};
      const meta = [];
      for (const t of parsedTargets) {
        if (t.row < 0 || t.row >= rows.length || t.col < 0 || t.col >= cols.length) {
          throw new CliError('CELL_OUT_OF_RANGE', `单元格 ${t.ref} 超出表格范围（表格为 ${rows.length} 行 × ${cols.length} 列）`);
        }
        const cs = cellSet[rows[t.row] + cols[t.col]];
        const cellId = cs?.block_id;
        const childIds = cellId ? (blockMap[cellId]?.data?.children || blockMap[cellId]?.children || []) : [];
        const tbId = childIds[0];
        if (!tbId) throw new CliError('CELL_NO_TEXT_BLOCK', `单元格 ${t.ref} 内部无可写文本块`);
        const tb = blockMap[tbId];
        const oldText = plainTextOf(tb?.data || tb);
        if (oldText === t.newText) { meta.push({ ...t, tbId, oldText, skipped: true }); continue; }
        const csStr = makeChangeset(oldText, t.newText);
        changeMap[tbId] = {
          id: tbId, version: tb?.version ?? 1,
          payload: { ops: [{ p: ['text'], subType: { t: 'easysync', o: { zone_changesets: { '0': csStr }, apool: { numToAttrib: { '0': ['author', String(userId)] }, nextNum: 1, attribToNum: { ['author,' + userId]: 0 } } } } }] },
        };
        meta.push({ ...t, tbId, oldText, skipped: false });
      }
      if (Object.keys(changeMap).length) {
        try {
          await postUserChange(docToken, changeMap, 'write table cells');
        } catch (e) {
          lastErr = e;
          await new Promise(r => setTimeout(r, 350 * (attempt + 1)));
          continue;
        }
      }
      await new Promise(r => setTimeout(r, 700));
      const after = await fetchBlockMap(docToken);
      let allMatch = true;
      const results = meta.map(m => {
        const tb = after.blockMap[m.tbId];
        const actual = tb ? plainTextOf(tb?.data || tb) : null;
        const match = m.skipped ? (m.oldText === m.newText) : (actual === m.newText);
        if (!match) allMatch = false;
        return { ref: m.ref, row: m.row, col: m.col, oldText: m.oldText, text: m.newText, actual, match };
      });
      if (allMatch) return { ok: true, tableBlockId: targetId, updatedCells: meta.filter(m => !m.skipped).length, verified: true, results };

      lastErr = new CliError('TABLE_CELL_VERIFY_FAIL', '表格单元格写入后回读未完全一致，重试中');
      await new Promise(r => setTimeout(r, 350));
    }
    throw lastErr || new CliError('TABLE_CELL_WRITE_FAIL', '表格单元格写入失败');
  }

  return { listBlocks, fetchBlockMap, getVersionOfBlock, postUserChange, insertMarkdownBlocks, insertPlan, insertGrid, appendMarkdown, deleteBlocks, replaceSection, replaceDocText, readDocTable, writeDocTableCells, markdownToPlan, memberIdForDoc };
}
