import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

export function unzipSync(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('无效的 ZIP 文件（过小）');
  const minPos = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('无效的 ZIP 文件（未找到中央目录结尾记录）');
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== CEN_SIG) throw new Error('ZIP 中央目录项损坏');
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const uncompSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    entries.push({ name, method, compSize, uncompSize, localOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  const out = [];
  for (const e of entries) {
    const lo = e.localOffset;
    if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== LOC_SIG) throw new Error('ZIP 本地文件头损坏: ' + e.name);
    const lNameLen = buf.readUInt16LE(lo + 26);
    const lExtraLen = buf.readUInt16LE(lo + 28);
    const dataStart = lo + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + e.compSize);
    let data;
    if (e.method === 0) data = Buffer.from(comp);
    else if (e.method === 8) data = zlib.inflateRawSync(comp, { maxOutputLength: 1024 * 1024 * 1024 });
    else throw new Error(`ZIP 不支持的压缩方式 ${e.method}: ${e.name}`);
    if (e.uncompSize && data.length !== e.uncompSize) throw new Error(`ZIP 解压大小不符: ${e.name}`);
    out.push({ name: e.name, data });
  }
  return out;
}

function decodeXmlEntities(text) {
  if (!text || text.indexOf('&') === -1) return text;
  return text.replace(/&(?:amp|lt|gt|quot|apos|#x[0-9a-fA-F]+|#[0-9]+);/g, m => {
    if (m === '&amp;') return '&';
    if (m === '&lt;') return '<';
    if (m === '&gt;') return '>';
    if (m === '&quot;') return '"';
    if (m === '&apos;') return "'";
    if (m[1] === '#') {
      const code = m[2] === 'x' || m[2] === 'X' ? parseInt(m.slice(3, -1), 16) : parseInt(m.slice(2, -1), 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch {}
      }
    }
    return m;
  });
}

const localNameOf = name => {
  const i = name.indexOf(':');
  return i >= 0 ? name.slice(i + 1) : name;
};

function parseXmlSax(xml, handlers) {
  const s = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  const len = s.length;
  let i = 0;
  while (i < len) {
    const lt = s.indexOf('<', i);
    if (lt === -1) {
      if (i < len && handlers.onText) handlers.onText(decodeXmlEntities(s.slice(i)));
      break;
    }
    if (lt > i && handlers.onText) handlers.onText(decodeXmlEntities(s.slice(i, lt)));
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (s.startsWith('<![CDATA[', lt)) {
      const end = s.indexOf(']]>', lt + 9);
      const stop = end === -1 ? len : end;
      if (handlers.onText) handlers.onText(s.slice(lt + 9, stop));
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (s.startsWith('<?', lt)) {
      const end = s.indexOf('?>', lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (s.startsWith('<!', lt)) {
      let j = lt + 2, bracket = 0;
      while (j < len) {
        const ch = s[j];
        if (ch === '[') bracket++;
        else if (ch === ']') bracket = Math.max(0, bracket - 1);
        else if (ch === '>' && bracket === 0) break;
        j++;
      }
      i = j + 1;
      continue;
    }
    if (s.startsWith('</', lt)) {
      const gt = s.indexOf('>', lt + 2);
      const rawName = s.slice(lt + 2, gt === -1 ? len : gt).trim();
      if (handlers.onEndTag) handlers.onEndTag(localNameOf(rawName));
      i = gt === -1 ? len : gt + 1;
      continue;
    }
    let p = lt + 1;
    while (p < len) {
      const c = s.charCodeAt(p);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 62 || c === 47) break;
      p++;
    }
    const rawTag = s.slice(lt + 1, p);
    const tag = localNameOf(rawTag);
    const attrs = {};
    let selfClose = false;
    while (p < len) {
      while (p < len) {
        const c = s.charCodeAt(p);
        if (c === 32 || c === 9 || c === 10 || c === 13) p++; else break;
      }
      if (p >= len) break;
      if (s[p] === '>') { p++; break; }
      if (s[p] === '/') { selfClose = true; p++; continue; }
      const aStart = p;
      while (p < len) {
        const c = s.charCodeAt(p);
        if (c === 61 || c === 62 || c === 47 || c === 32 || c === 9 || c === 10 || c === 13) break;
        p++;
      }
      if (p === aStart) { p++; continue; }
      const attrRawName = s.slice(aStart, p);
      const attrName = localNameOf(attrRawName);
      while (p < len && (s[p] === ' ' || s[p] === '\t' || s[p] === '\n' || s[p] === '\r')) p++;
      let value = '';
      if (s[p] === '=') {
        p++;
        while (p < len && (s[p] === ' ' || s[p] === '\t' || s[p] === '\n' || s[p] === '\r')) p++;
        const q = s[p];
        if (q === '"' || q === "'") {
          const endQ = s.indexOf(q, p + 1);
          const stop = endQ === -1 ? len : endQ;
          value = decodeXmlEntities(s.slice(p + 1, stop));
          p = endQ === -1 ? len : endQ + 1;
        } else {
          const vStart = p;
          while (p < len && s[p] !== ' ' && s[p] !== '>' && s[p] !== '\t' && s[p] !== '\n' && s[p] !== '\r') p++;
          value = decodeXmlEntities(s.slice(vStart, p));
        }
      }
      if (!(attrName in attrs)) attrs[attrName] = value;
    }
    if (handlers.onStartTag) handlers.onStartTag(tag, attrs);
    if (selfClose) {
      if (handlers.onEndTag) handlers.onEndTag(tag);
    }
    i = p;
  }
}

export function unzipMarkdownBuffer(buf, extractDir = null) {
  const entries = unzipSync(buf);
  const names = entries.filter(e => {
    const low = e.name.toLowerCase();
    return (low.endsWith('.md') || low.endsWith('.markdown')) && !e.name.endsWith('/');
  }).map(e => e.name);
  if (!names.length) throw new Error('no markdown file in exported zip');
  const first = entries.find(e => e.name === names[0]);
  let data = first.data.toString('utf8');
  const mediaFiles = [];
  if (extractDir) {
    fs.mkdirSync(extractDir, { recursive: true });
    const exts = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg'];
    for (const entry of entries) {
      const name = entry.name;
      const low = name.toLowerCase();
      if (name.endsWith('/')) continue;
      if (low.startsWith('word/media/') || exts.some(ext => low.endsWith(ext))) {
        const base = path.basename(name);
        if (!base || base === '.' || base === '..') continue;
        const target = path.join(extractDir, base);
        fs.writeFileSync(target, entry.data);
        mediaFiles.push(target);
      }
    }
    for (const target of mediaFiles) {
      const base = path.basename(target);
      const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = new RegExp('(\\]\\()([^\\s\\)]+)' + esc + '(\\))', 'g');
      const posixTarget = target.split(path.sep).join('/');
      const linkTarget = posixTarget.includes(' ') ? '<' + posixTarget + '>' : posixTarget;
      data = data.replace(pattern, (m, p1, p2, p3) => p1 + linkTarget + p3);
      data = data.replace('(<' + base + '>)', '(<' + posixTarget + '>)');
    }
  }
  return { ok: true, filename: names[0], markdown: data, images: mediaFiles };
}

function parseNum(s) {
  if (s === null || s === undefined) return null;
  const t = String(s).trim();
  if (t === '') return s;
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(t)) return s;
  const f = Number(t);
  if (!Number.isFinite(f)) return s;
  if (/^[+-]?\d+$/.test(t)) return f;
  return Number.isInteger(f) && !t.includes('.') ? Math.trunc(f) : f;
}

function colLettersToIndex(letters) {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.toUpperCase().charCodeAt(0) - 65 + 1);
  return n;
}

function colIndexToLetters(n) {
  let out = '';
  n += 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function parseCellRef(ref) {
  const m = String(ref).toUpperCase().match(/^\$?([A-Z]+)\$?(\d+)$/);
  if (!m) return null;
  return [colLettersToIndex(m[1]) - 1, parseInt(m[2], 10) - 1];
}

function parseRangeBounds(rng) {
  if (!rng) return null;
  const parts = String(rng).split(':');
  const a = parseCellRef(parts[0]);
  const b = parts.length > 1 ? parseCellRef(parts[1]) : a;
  if (!a || !b) return null;
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
}

function colRangeLabel(c1, r1, c2, r2) {
  return `${colIndexToLetters(c1)}${r1 + 1}:${colIndexToLetters(c2)}${r2 + 1}`;
}

function parseSharedStrings(xml) {
  const shared = [];
  let inSi = false, inT = false, parts = null;
  parseXmlSax(xml, {
    onStartTag(tag) {
      if (tag === 'si' && !inSi) { inSi = true; parts = []; }
      else if (inSi && tag === 't') { inT = true; }
    },
    onText(text) {
      if (inSi && inT && parts) parts.push(text);
    },
    onEndTag(tag) {
      if (tag === 't') inT = false;
      else if (tag === 'si' && inSi) { shared.push(parts.join('')); inSi = false; parts = null; }
    },
  });
  return shared;
}

function parseRels(xml) {
  const rels = {};
  parseXmlSax(xml, {
    onStartTag(tag, attrs) {
      if (tag !== 'Relationship') return;
      const rid = attrs.Id;
      let target = attrs.Target || '';
      if (!rid) return;
      if (target.startsWith('/')) target = target.replace(/^\/+/, '');
      else if (!target.startsWith('xl/')) target = 'xl/' + target;
      rels[rid] = target;
    },
  });
  return rels;
}

function parseWorkbookSheets(xml) {
  const sheetsFull = [];
  let m;
  const sheetTagRe = /<(?:[A-Za-z0-9_-]+:)?sheet\b([^>]*)>/g;
  while ((m = sheetTagRe.exec(xml))) {
    const attrStr = m[1];
    const nameM = attrStr.match(/\bname\s*=\s*(?:"([^"]*)"|'([^']*)')/);
    const ridM = attrStr.match(/\br:id\s*=\s*(?:"([^"]*)"|'([^']*)')/) || attrStr.match(/\bid\s*=\s*(?:"([^"]*)"|'([^']*)')/);
    sheetsFull.push({ name: decodeXmlEntities(nameM ? (nameM[1] !== undefined ? nameM[1] : nameM[2]) : ''), rid: ridM ? (ridM[1] !== undefined ? ridM[1] : ridM[2]) : undefined });
  }
  return sheetsFull;
}

function parseWorksheetCells(xml, { rng, onCell }) {
  let inCell = false, cellAttrs = null, field = null, valParts = [], fParts = [], isParts = [], inIs = false, inT = false, hasIs = false;
  const finishCell = () => {
    if (!cellAttrs) return;
    const ref = cellAttrs.r;
    if (ref) {
      const pos = parseCellRef(ref);
      if (pos && (!rng || (rng[1] <= pos[1] && pos[1] <= rng[3] && rng[0] <= pos[0] && pos[0] <= rng[2]))) {
        onCell({ ref, ctype: cellAttrs.t || null, valText: valParts.length ? valParts.join('') : null, fText: fParts.length ? fParts.join('') : null, hasIs, isText: isParts.join('') }, pos);
      }
    }
  };
  parseXmlSax(xml, {
    onStartTag(tag, attrs) {
      if (tag === 'c' && !inCell) {
        inCell = true; cellAttrs = attrs; valParts = []; fParts = []; isParts = []; field = null; inIs = false; hasIs = false;
        return;
      }
      if (!inCell) return;
      if (tag === 'v') { field = 'v'; valParts = []; }
      else if (tag === 'f') { field = 'f'; fParts = []; }
      else if (tag === 'is') { inIs = true; hasIs = true; }
      else if (tag === 't' && inIs) { inT = true; }
    },
    onText(text) {
      if (!inCell) return;
      if (field === 'v') valParts.push(text);
      else if (field === 'f') fParts.push(text);
      if (inIs && inT) isParts.push(text);
    },
    onEndTag(tag) {
      if (!inCell) return;
      if (tag === 'v' && field === 'v') field = null;
      else if (tag === 'f' && field === 'f') field = null;
      else if (tag === 't') inT = false;
      else if (tag === 'is') { inIs = false; inT = false; }
      else if (tag === 'c') { finishCell(); inCell = false; cellAttrs = null; }
    },
  });
}

export function xlsxBufferToJson(buf, options = {}) {
  const sheetName = options.sheetName ? String(options.sheetName) : null;
  const rangeStr = options.rangeStr || null;
  const withRows = Boolean(options.withRows);
  let maxCells = Number(options.maxCells ?? 5000);
  let maxRows = Number(options.maxRows ?? 200);
  let maxCols = Number(options.maxCols ?? 40);
  const noCap = Boolean(options.noCap);
  maxCells = Math.trunc(maxCells); maxRows = Math.trunc(maxRows); maxCols = Math.trunc(maxCols);
  if (maxRows < 1) maxRows = 1;
  if (maxCols < 1) maxCols = 1;

  const zipEntries = unzipSync(buf);
  const byName = new Map();
  for (const e of zipEntries) if (!byName.has(e.name)) byName.set(e.name, e.data);

  let shared = [];
  if (byName.has('xl/sharedStrings.xml')) {
    shared = parseSharedStrings(byName.get('xl/sharedStrings.xml').toString('utf8'));
  }
  let rels = {};
  if (byName.has('xl/_rels/workbook.xml.rels')) {
    rels = parseRels(byName.get('xl/_rels/workbook.xml.rels').toString('utf8'));
  }
  if (!byName.has('xl/workbook.xml')) return { ok: false, error: 'SHEET_PARSE_ERROR', message: 'xlsx 中缺少 xl/workbook.xml' };
  const sheetElems = parseWorkbookSheets(byName.get('xl/workbook.xml').toString('utf8'));
  const allNames = sheetElems.map(sh => sh.name);

  let selected = sheetElems;
  if (sheetName) {
    const q = sheetName;
    let exact = sheetElems.filter(sh => sh.name === q);
    if (!exact.length) exact = sheetElems.filter(sh => sh.name.toLowerCase() === q.toLowerCase());
    if (!exact.length) {
      const partials = sheetElems.filter(sh => sh.name.toLowerCase().includes(q.toLowerCase()));
      if (partials.length > 1) {
        return {
          ok: false, error: 'AMBIGUOUS_SHEET',
          message: `工作表名「${q}」匹配到多个工作表，请传精确名称`,
          candidates: partials.map(sh => sh.name),
          sheetNames: allNames,
        };
      }
      selected = partials;
    } else selected = exact;
  }

  const rng = rangeStr ? parseRangeBounds(rangeStr) : null;
  const sheetsOut = [];
  let anyTruncated = false;

  for (const sh of selected) {
    const name = sh.name;
    const target = (sh.rid && rels[sh.rid]) || `xl/worksheets/sheet${allNames.indexOf(name) + 1}.xml`;
    if (!byName.has(target)) continue;
    const xml = byName.get(target).toString('utf8');
    const cells = {};
    const formulas = {};
    let cellKeyCount = 0;
    let totalNonempty = 0;
    let minR = null, minC = null, maxR = null, maxC = null;

    parseWorksheetCells(xml, {
      rng,
      onCell: (c, pos) => {
        let val = null;
        const { ctype, valText, fText, hasIs, isText } = c;
        if (ctype === 's' && valText !== null) {
          const idx = parseInt(valText, 10);
          val = Number.isFinite(idx) && String(idx) === String(valText).trim() && shared[idx] !== undefined ? shared[idx] : valText;
        } else if (ctype === 'inlineStr' && hasIs) {
          val = isText;
        } else if (ctype === 'str') {
          val = valText;
        } else if (ctype === 'b' && valText !== null) {
          val = (valText === '1');
        } else if (valText !== null) {
          val = parseNum(valText);
        }

        const hasContent = (val !== null && val !== '') || (fText !== null && fText !== '');
        if (!hasContent) return;
        totalNonempty += 1;
        const r = pos[1], cc = pos[0];
        minR = minR === null ? r : Math.min(minR, r);
        maxR = maxR === null ? r : Math.max(maxR, r);
        minC = minC === null ? cc : Math.min(minC, cc);
        maxC = maxC === null ? cc : Math.max(maxC, cc);

        const hadKey = Object.prototype.hasOwnProperty.call(cells, c.ref);
        if (noCap || maxCells <= 0 || cellKeyCount < maxCells) {
          if (fText !== null && fText !== '') formulas[c.ref] = '=' + fText;
          if (val !== null && val !== '') cells[c.ref] = val;
          else if (fText !== null && fText !== '') cells[c.ref] = '=' + fText;
          if (!hadKey && Object.prototype.hasOwnProperty.call(cells, c.ref)) cellKeyCount++;
        }
      },
    });

    const filteredFormulas = {};
    for (const k of Object.keys(formulas)) if (Object.prototype.hasOwnProperty.call(cells, k)) filteredFormulas[k] = formulas[k];
    const returnedCells = Object.keys(cells).length;
    const cellsTruncated = totalNonempty > returnedCells;
    const entry = { name, nonEmptyCount: totalNonempty, returnedCells, cellsTruncated, cells };
    if (cellsTruncated) anyTruncated = true;
    if (Object.keys(filteredFormulas).length) entry.formulas = filteredFormulas;

    if (withRows || rangeStr) {
      const rows = [];
      let rowsTruncated = false;
      let rowsRange = null;
      let rStart = 0, rEnd = 0, cStart = 0, cEnd = 0, totalRowsBounds = 0, totalColsBounds = 0;
      if (rng) {
        rStart = rng[1]; rEnd = rng[3]; cStart = rng[0]; cEnd = rng[2];
        totalRowsBounds = Math.max(0, rEnd - rStart + 1);
        totalColsBounds = Math.max(0, cEnd - cStart + 1);
        if (!noCap) {
          if (maxRows > 0 && rStart + maxRows - 1 < rEnd) { rEnd = rStart + maxRows - 1; rowsTruncated = true; }
          if (maxCols > 0 && cStart + maxCols - 1 < cEnd) { cEnd = cStart + maxCols - 1; rowsTruncated = true; }
          if ((rEnd - rStart + 1) * (cEnd - cStart + 1) > 200000) {
            const spanC = (cEnd - cStart + 1);
            const maxRAllowed = Math.max(1, Math.floor(200000 / Math.max(spanC, 1)));
            if (rStart + maxRAllowed - 1 < rEnd) { rEnd = rStart + maxRAllowed - 1; rowsTruncated = true; }
          }
        }
      } else if (minR !== null && maxR !== null && minC !== null && maxC !== null) {
        rStart = minR; rEnd = maxR; cStart = minC; cEnd = maxC;
        totalRowsBounds = rEnd - rStart + 1;
        totalColsBounds = cEnd - cStart + 1;
        if (!noCap) {
          if (maxRows > 0 && rEnd > rStart + maxRows - 1) { rEnd = rStart + maxRows - 1; rowsTruncated = true; }
          if (maxCols > 0 && cEnd > cStart + maxCols - 1) { cEnd = cStart + maxCols - 1; rowsTruncated = true; }
          if ((rEnd - rStart + 1) * (cEnd - cStart + 1) > 200000) {
            const spanC = (cEnd - cStart + 1);
            const maxRAllowed = Math.max(1, Math.floor(200000 / Math.max(spanC, 1)));
            if (rStart + maxRAllowed - 1 < rEnd) { rEnd = rStart + maxRAllowed - 1; rowsTruncated = true; }
          }
        }
      }

      if (rEnd >= rStart && cEnd >= cStart) {
        for (let rr = rStart; rr <= rEnd; rr++) {
          const rowArr = [];
          for (let cc = cStart; cc <= cEnd; cc++) {
            const key = `${colIndexToLetters(cc)}${rr + 1}`;
            rowArr.push(Object.prototype.hasOwnProperty.call(cells, key) ? cells[key] : '');
          }
          rows.push(rowArr);
        }
        rowsRange = colRangeLabel(cStart, rStart, cEnd, rEnd);
      }
      if (rowsTruncated) anyTruncated = true;
      entry.rows = rows;
      entry.rowsTruncated = rowsTruncated;
      entry.rowsRange = rowsRange;
      entry.totalBounds = { rows: totalRowsBounds, cols: totalColsBounds };
    }
    sheetsOut.push(entry);
  }

  const result = { ok: true, sheetNames: allNames, sheets: sheetsOut };
  if (anyTruncated) result.truncated = true;
  return result;
}
