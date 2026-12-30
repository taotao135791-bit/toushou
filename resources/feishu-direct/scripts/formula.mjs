// Pure JS formula string -> Feishu Sheet formulaData compiler (no runtime dependencies)

const COL_RE = /^[A-Za-z]{1,3}$/;
function colLettersToIdx(letters) {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function tokenize(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '"') {
      let s = '', j = i + 1;
      while (j < src.length) {
        if (src[j] === '"' && src[j + 1] === '"') { s += '"'; j += 2; continue; }
        if (src[j] === '"') break;
        s += src[j++];
      }
      tokens.push({ type: 'str', value: s, raw: '"' + s.replace(/"/g, '""') + '"' });
      i = j + 1;
      continue;
    }
    // Optional sheet prefix before ref: Sheet1!A1 or 'Sheet 1'!A1
    const rest = src.slice(i);
    const sheetPrefixM = rest.match(/^(?:'([^']+)'|([A-Za-z0-9_\u4e00-\u9fa5]+))!/);
    if (sheetPrefixM) {
      const name = sheetPrefixM[1] || sheetPrefixM[2];
      const afterBang = src.slice(i + sheetPrefixM[0].length);
      const refM = afterBang.match(/^(\$?[A-Za-z]{1,3}\$?\d+)(?::(\$?[A-Za-z]{1,3}\$?\d+))?/);
      if (refM) {
        tokens.push({ type: 'ref', a: refM[1], b: refM[2] || null, sheetName: name, raw: sheetPrefixM[0] + refM[0] });
        i += sheetPrefixM[0].length + refM[0].length;
        continue;
      }
    }
    const refM = rest.match(/^(\$?[A-Za-z]{1,3}\$?\d+)(?::(\$?[A-Za-z]{1,3}\$?\d+))?/);
    if (refM && !(src[i + refM[1].length] === '(')) {
      tokens.push({ type: 'ref', a: refM[1], b: refM[2] || null, sheetName: null, raw: refM[0] });
      i += refM[0].length;
      continue;
    }
    const numM = rest.match(/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (numM && /\d/.test(ch)) {
      tokens.push({ type: 'num', value: Number(numM[0]), raw: numM[0] });
      i += numM[0].length;
      continue;
    }
    const fnM = rest.match(/^[A-Za-z_][A-Za-z0-9_.]*(?=\s*\()/);
    if (fnM) {
      tokens.push({ type: 'func', value: fnM[0].toUpperCase(), raw: fnM[0] });
      i += fnM[0].length;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === ',') {
      tokens.push({ type: ch, raw: ch });
      i++;
      continue;
    }
    const op2 = src.slice(i, i + 2);
    if (op2 === '<=' || op2 === '>=' || op2 === '<>') {
      tokens.push({ type: 'op', value: op2, raw: op2 });
      i += 2;
      continue;
    }
    if ('+-*/^&=<>%'.includes(ch)) {
      tokens.push({ type: 'op', value: ch, raw: ch });
      i++;
      continue;
    }
    throw new Error(`公式中存在无法识别的字符: ${ch} (位置 ${i})`);
  }
  return tokens;
}

function makeRefObj(tok, sheetIdResolver) {
  const parseA = m => {
    const mm = m.match(/^(\$?)([A-Za-z]{1,3})(\$?)(\d+)$/);
    return { absCol: mm[1] === '$', col: colLettersToIdx(mm[2]), absRow: mm[3] === '$', row: Number(mm[4]) - 1 };
  };
  const a = parseA(tok.a);
  const b = tok.b ? parseA(tok.b) : a;
  const col = Math.min(a.col, b.col), row = Math.min(a.row, b.row);
  const colCount = Math.abs(b.col - a.col) + 1, rowCount = Math.abs(b.row - a.row) + 1;
  let type = 0;
  if (a.absRow || a.absCol || (tok.b && (b.absRow || b.absCol))) {
    const absC = a.absCol ? 1 : 0, absR = a.absRow ? 2 : 0;
    // For ranges type stays 0 unless absolute flags present; test base 0 first
  }
  const obj = { type, col, colCount, row, rowCount };
  if (tok.sheetName && sheetIdResolver) {
    const sid = sheetIdResolver(tok.sheetName);
    if (sid) obj.sheetId = sid;
  }
  return obj;
}

export function compileFormulaData(formulaInput, { sheetIdResolver = null } = {}) {
  let text = String(formulaInput).trim();
  if (text.startsWith('=')) text = text.slice(1);
  const tokens = tokenize(text);

  // Build AST via recursive descent (precedence climbing)
  let pos = 0;
  const peek = () => tokens[pos];
  const eat = () => tokens[pos++];

  const PREC = { '=': 1, '<>': 1, '<': 1, '>': 1, '<=': 1, '>=': 1, '&': 2, '+': 3, '-': 3, '*': 4, '/': 4, '^': 5 };

  function parseExpr(minP = 0) {
    let left = parseUnary();
    while (peek() && peek().type === 'op' && PREC[peek().value] !== undefined && PREC[peek().value] >= minP) {
      const opTok = eat();
      const p = PREC[opTok.value];
      const right = parseExpr(p + (opTok.value === '^' ? 0 : 1));
      left = { kind: 'bin', op: opTok.value, left, right, raw: opTok.raw };
    }
    return left;
  }

  function parseUnary() {
    if (peek() && peek().type === 'op' && (peek().value === '-' || peek().value === '+')) {
      const t = eat();
      const arg = parseUnary();
      return { kind: 'unary', op: t.value, arg, raw: t.raw };
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const t = peek();
    if (!t) throw new Error('公式意外结束');
    if (t.type === '(') {
      eat();
      const inner = parseExpr(0);
      if (peek() && peek().type === ')') eat();
      return { kind: 'paren', inner, raw: '(' + ')' };
    }
    if (t.type === 'num') { eat(); return { kind: 'num', value: t.value, raw: t.raw }; }
    if (t.type === 'str') { eat(); return { kind: 'str', value: t.value, raw: t.raw }; }
    if (t.type === 'ref') { eat(); return { kind: 'ref', tok: t, raw: t.raw }; }
    if (t.type === 'func') {
      eat();
      if (peek() && peek().type === '(') eat();
      const args = [];
      while (peek() && peek().type !== ')') {
        args.push(parseExpr(0));
        if (peek() && peek().type === ',') { eat(); continue; }
        break;
      }
      if (peek() && peek().type === ')') eat();
      return { kind: 'func', name: t.value, args, rawName: t.raw };
    }
    throw new Error(`公式解析失败于 token: ${t.raw}`);
  }

  const ast = parseExpr(0);

  // Build display tokens array (interleaving "C"+text and "R<n>")
  const displayParts = [];
  let textBuf = '';
  const flushText = () => { if (textBuf) { displayParts.push('C' + textBuf); textBuf = ''; } };
  const refs = {};
  let refCounter = 0;

  // First walk AST in pre-order to build tokens in original textual order is easier via original tokens list with ref keys assigned during AST traversal
  // Assign ref keys in AST encounter order, then walk original tokens to pair them
  const refQueue = [];
  function collectRefs(n) {
    if (!n) return;
    if (n.kind === 'ref') {
      const key = 'R' + (++refCounter);
      refs[key] = makeRefObj(n.tok, sheetIdResolver);
      refQueue.push(key);
      return;
    }
    if (n.kind === 'bin') { collectRefs(n.left); collectRefs(n.right); return; }
    if (n.kind === 'unary') { collectRefs(n.arg); return; }
    if (n.kind === 'paren') { collectRefs(n.inner); return; }
    if (n.kind === 'func') { for (const a of n.args) collectRefs(a); return; }
  }
  collectRefs(ast);
  let rqIdx = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'ref') {
      flushText();
      displayParts.push(refQueue[rqIdx++]);
    } else if (t.type === 'str') {
      textBuf += '"' + t.value + '"';
    } else {
      textBuf += t.raw;
    }
  }
  flushText();

  // Build RPN tree
  const tree = [];
  function emit(n) {
    if (!n) return;
    switch (n.kind) {
      case 'num': tree.push('D' + String(n.value)); break;
      case 'str': tree.push('S' + n.value); break;
      case 'bool': tree.push(n.value ? 'B1' : 'B0'); break;
      case 'ref': {
        // Find key matching this node occurrence via queue in preorder
        const key = refQueue[emit._refIdx++];
        tree.push(key);
        break;
      }
      case 'unary':
        emit(n.arg);
        tree.push('OP' + n.op);
        break;
      case 'bin':
        emit(n.left);
        emit(n.right);
        tree.push('OB' + n.op);
        break;
      case 'paren':
        emit(n.inner);
        break;
      case 'func':
        for (const a of n.args) emit(a);
        tree.push(`F:${n.name}:${n.args.length}`);
        break;
    }
  }
  emit._refIdx = 0;
  emit(ast);

  return { v: 1, refs, tree, tokens: displayParts, formulaText: text };
}

export function makeFormulaCellValue(formulaStr, opts = {}) {
  const compiled = compileFormulaData(formulaStr, opts);
  return {
    cellJson: {
      style: null,
      formula: compiled.formulaText,
      value: null,
      multipleValues: null,
      reminder: null,
      dataValidation: null,
      formulaData: { v: compiled.v, refs: compiled.refs, tree: compiled.tree, tokens: compiled.tokens },
    },
    plain: false,
  };
}
