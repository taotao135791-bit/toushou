import fs from 'node:fs';

export function cliError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  e.extra = extra || {};
  return e;
}

export function readUtf8File(filePath, label = '文件') {
  const p = String(filePath || '').trim();
  if (!p) throw cliError('MISSING_ARG', `${label} 路径为空`);
  if (!fs.existsSync(p)) throw cliError('FILE_NOT_FOUND', `${label} 不存在: ${p}`, { path: p });
  if (!fs.statSync(p).isFile()) throw cliError('FILE_NOT_FILE', `${label} 不是普通文件: ${p}`, { path: p });
  let txt;
  try { txt = fs.readFileSync(p, 'utf8'); }
  catch (e) { throw cliError('FILE_READ_FAIL', `读取${label}失败 (${p}): ${e.message}`, { path: p }); }
  return txt.charCodeAt(0) === 0xFEFF ? txt.slice(1) : txt;
}

export function readStdinUtf8() {
  if (process.stdin.isTTY) throw cliError('STDIN_TTY', '标准输入是交互式终端，用 - 读取时需要先通过管道或文件重定向提供内容（例如 cat data.json | fls ... 或 fls ... < data.json）');
  try {
    const txt = fs.readFileSync(0, 'utf8');
    return txt.charCodeAt(0) === 0xFEFF ? txt.slice(1) : txt;
  } catch (e) {
    throw cliError('STDIN_READ_FAIL', `从标准输入（-）读取内容失败: ${e.message}`);
  }
}

export function expandValueSource(raw, label = '参数') {
  if (typeof raw !== 'string') return raw;
  if (raw === '-') return readStdinUtf8();
  if (raw.startsWith('@') && raw.length > 1 && !raw.startsWith('@@')) return readUtf8File(raw.slice(1), label);
  if (raw.startsWith('@@')) return raw.slice(1);
  return raw;
}

export function parseJsonInput(raw, label = 'JSON 参数') {
  const expanded = expandValueSource(raw, label);
  if (typeof expanded !== 'string') return expanded;
  const s = expanded.charCodeAt(0) === 0xFEFF ? expanded.slice(1) : expanded;
  try {
    return JSON.parse(s);
  } catch (e) {
    throw cliError('INVALID_JSON', `${label} 不是合法 JSON: ${e.message}`, {
      hint: '支持三种传法：直接写 JSON 字符串、写 @路径.json 从文件读取、或传 - 从标准输入读取（Windows 推荐写 .json 文件后用 @路径 或对应 --xxx-file 参数，避免引号转义问题）',
      inputPreview: s.slice(0, 120),
    });
  }
}

function levenshtein(a, b) {
  const s = String(a).toLowerCase(), t = String(b).toLowerCase();
  if (s === t) return 0;
  const m = s.length, n = t.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

export function suggestSimilar(input, candidates, maxItems = 3) {
  const q = String(input || '').trim();
  if (!q) return [];
  const maxDist = q.length <= 4 ? 1 : q.length <= 8 ? 2 : 3;
  const scored = [];
  for (const c of candidates) {
    const cs = String(c);
    let d = levenshtein(q, cs);
    if (cs.toLowerCase().startsWith(q.toLowerCase()) || q.toLowerCase().startsWith(cs.toLowerCase())) d = Math.min(d, 1);
    if (d <= maxDist) scored.push({ c: cs, d });
  }
  scored.sort((a, b) => a.d - b.d || a.c.length - b.c.length);
  return [...new Set(scored.map(x => x.c))].slice(0, maxItems);
}
