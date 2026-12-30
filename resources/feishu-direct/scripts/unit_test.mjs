import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { unzipSync, xlsxBufferToJson, unzipMarkdownBuffer } from './zip_xlsx.mjs';
import { blocksToMarkdown, buildDocOutline } from './doc_md_read.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const FLS_MJS = path.join(SCRIPT_DIR, 'fls.mjs');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const comp = zlib.deflateRawSync(raw);
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(0x5000, 10);
    lh.writeUInt16LE(22561, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(0x5000, 12);
    ch.writeUInt16LE(22561, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([ch, nameBuf]));
    offset += lh.length + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function buildXlsxFixture() {
  const wb = `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="明细&amp;汇总" sheetId="1" r:id="rId1"/><sheet name="明细2" sheetId="2" r:id="rId2"/></sheets></workbook>`;
  const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="/xl/worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`;
  const ss = `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>渠道</t></si><si><r><t>消</t></r><r><t>耗</t></r></si><si><t>A &amp; B</t></si></sst>`;
  const s1 = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
<row r="2"><c r="A2" t="inlineStr"><is><t>抖音</t></is></c><c r="B2"><v>100</v></c><c r="C2" t="b"><v>1</v></c><c r="D2"><f>SUM(B2:B3)</f><v/></c><c r="E2" t="s"><v>2</v></c></row>
<row r="3"><c r="A3"><v> </v></c><c r="B3"><v>1.5</v></c><c r="C3" t="b"><v>0</v></c><c r="D3"><f>B2*2</f><v>200</v></c><c r="E3"><v/></c></row>
</sheetData></worksheet>`;
  const s2 = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>999</v></c></row></sheetData></worksheet>`;
  return buildZip([
    ['xl/workbook.xml', wb], ['xl/_rels/workbook.xml.rels', rels],
    ['xl/sharedStrings.xml', ss], ['xl/worksheets/sheet1.xml', s1], ['xl/worksheets/sheet2.xml', s2],
  ]);
}

function textObj(text, numToAttrib = { 0: ['author', 'u1'] }, attribs = null) {
  const attrStr = attribs || `*0+${text.length.toString(36)}`;
  return { apool: { numToAttrib, nextNum: 2 }, initialAttributedTexts: { text: { '0': text }, attribs: { '0': attrStr } } };
}

function makeFixtureBlockMap() {
  const mk = (id, data) => [id, { id, version: 1, data: { children: [], ...data } }];
  const entries = [
    mk('root', { type: 'page', children: ['h1', 'p1', 'b1', 'o1', 'o2', 't1', 't2', 'c1', 'tb1', 'q1', 'co1', 'div1', 'wb1', 'img1', 'h2', 'p2'] }),
    mk('h1', { type: 'heading1', text: textObj('第一章') }),
    mk('p1', { type: 'text', text: textObj('普通粗体代码链接', { 0: ['author', 'u1'], 1: ['bold', 'true'], 2: ['inlineCode', 'true'], 3: ['link', encodeURIComponent('https://example.com/?a=1&b=2')] }, '*0+2*0*1+2*0*2+2*0*3+2') }),
    mk('b1', { type: 'bullet', text: textObj('子项'), children: ['b2'] }),
    mk('b2', { type: 'bullet', text: textObj('嵌套子项') }),
    mk('o1', { type: 'ordered', text: textObj('甲') }),
    mk('o2', { type: 'ordered', text: textObj('乙') }),
    mk('t1', { type: 'todo', done: true, text: textObj('已完成') }),
    mk('t2', { type: 'todo', done: false, text: textObj('未完成') }),
    mk('c1', { type: 'code', language: 'JSON', text: textObj('{"a":"```"}') }),
    mk('tb1', { type: 'table', columns_id: ['cA', 'cB'], rows_id: ['r1', 'r2'], cell_set: {
      'r1cA': { block_id: 'tc11', merge_info: { row_span: 1, col_span: 1 } }, 'r1cB': { block_id: 'tc12', merge_info: { row_span: 1, col_span: 1 } },
      'r2cA': { block_id: 'tc21', merge_info: { row_span: 1, col_span: 1 } }, 'r2cB': { block_id: 'tc22', merge_info: { row_span: 1, col_span: 1 } },
    } }),
    mk('tc11', { type: 'table_cell', children: ['tt11'] }), mk('tt11', { type: 'text', text: textObj('表头A') }),
    mk('tc12', { type: 'table_cell', children: ['tt12'] }), mk('tt12', { type: 'text', text: textObj('表头B') }),
    mk('tc21', { type: 'table_cell', children: ['tt21a', 'tt21b'] }), mk('tt21a', { type: 'text', text: textObj('a|b') }), mk('tt21b', { type: 'text', text: textObj('第二行') }),
    mk('tc22', { type: 'table_cell', children: ['tt22'] }), mk('tt22', { type: 'text', text: textObj('v2') }),
    mk('q1', { type: 'quote_container', children: ['qt1'] }), mk('qt1', { type: 'text', text: textObj('引用内容') }),
    mk('co1', { type: 'callout', emoji_value: '1f4a1', children: ['ct1'] }), mk('ct1', { type: 'text', text: textObj('高亮提示') }),
    mk('div1', { type: 'divider' }),
    mk('wb1', { type: 'whiteboard', token: 'WBtok123' }),
    mk('img1', { type: 'image', image: { token: 'IMGtok456', name: '图 1.png', width: 100, height: 50 } }),
    mk('h2', { type: 'heading2', text: textObj('第二章') }),
    mk('p2', { type: 'text', text: textObj('第二章正文') }),
  ];
  return Object.fromEntries(entries);
}

const tests = [];
async function test(name, fn) {
  const t0 = Date.now();
  try { await fn(); tests.push({ name, ok: true, ms: Date.now() - t0 }); }
  catch (e) { tests.push({ name, ok: false, ms: Date.now() - t0, error: String(e?.message || e).slice(0, 500) }); }
}

const tempDirs = [];
try {
  await test('zip_unzip_crc_and_deflate_roundtrip', () => {
    const payload = Buffer.from('中文测试内容 1234567890 '.repeat(100), 'utf8');
    const zip = buildZip([['a/目录/hello.txt', payload], ['b.png', Buffer.from([0x89, 0x50, 0x4e, 0x47])]]);
    const entries = unzipSync(zip);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].name, 'a/目录/hello.txt');
    assert.ok(entries[0].data.equals(payload));
    assert.deepStrictEqual([...entries[1].data], [0x89, 0x50, 0x4e, 0x47]);
  });

  await test('xlsx_parse_shared_strings_types_formulas_and_rels', () => {
    const out = xlsxBufferToJson(buildXlsxFixture(), { withRows: true });
    assert.equal(out.ok, true);
    assert.deepStrictEqual(out.sheetNames, ['明细&汇总', '明细2']);
    const s0 = out.sheets[0];
    assert.equal(s0.name, '明细&汇总');
    assert.equal(s0.cells.A1, '渠道');
    assert.equal(s0.cells.B1, '消耗');
    assert.equal(s0.cells.E2, 'A & B');
    assert.equal(s0.cells.A2, '抖音');
    assert.equal(s0.cells.B2, 100);
    assert.equal(s0.cells.C2, true);
    assert.equal(s0.cells.C3, false);
    assert.equal(s0.cells.B3, 1.5);
    assert.equal(s0.cells.D3, 200);
    assert.equal(s0.cells.D2, '=SUM(B2:B3)');
    assert.equal(s0.formulas?.D2, '=SUM(B2:B3)');
    assert.equal(s0.formulas?.D3, '=B2*2');
    assert.equal(s0.cells.E3, undefined);
    assert.equal(out.sheets[1].cells.A1, 999);
    assert.deepStrictEqual(s0.rows[1][0], '抖音');
    assert.deepStrictEqual(s0.rows[2][0], ' ');
  });

  await test('xlsx_range_caps_and_sheet_matching', () => {
    const buf = buildXlsxFixture();
    const r = xlsxBufferToJson(buf, { rangeStr: 'B2:C3', withRows: true, maxRows: 1, maxCols: 1 });
    const s0 = r.sheets[0];
    assert.equal(s0.rowsTruncated, true);
    assert.equal(s0.truncated, undefined);
    assert.equal(r.truncated, true);
    assert.deepStrictEqual(s0.rows, [[100]]);
    assert.equal(s0.rowsRange, 'B2:B2');
    assert.deepStrictEqual(s0.totalBounds, { rows: 2, cols: 2 });
    const amb = xlsxBufferToJson(buf, { sheetName: '明细' });
    assert.equal(amb.ok, false);
    assert.equal(amb.error, 'AMBIGUOUS_SHEET');
    assert.deepStrictEqual(amb.candidates, ['明细&汇总', '明细2']);
    const ci = xlsxBufferToJson(buf, { sheetName: '明细&汇总', rangeStr: 'A1:A1' });
    assert.equal(ci.sheets.length, 1);
    assert.equal(ci.sheets[0].cells.A1, '渠道');
    const miss = xlsxBufferToJson(buf, { sheetName: '不存在表xyz' });
    assert.equal(miss.ok, true);
    assert.deepStrictEqual(miss.sheets, []);
  });

  await test('unzipMarkdownBuffer_extract_and_rewrite', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fls-unit-zip-'));
    tempDirs.push(dir);
    const outDir = path.join(dir, 'out imgs');
    const zip = buildZip([
      ['word/media/a b.png', Buffer.from('IMG_ONE_BYTES')],
      ['报告.md', '# 标题\n\n![图](a b.png)\n[链接](https://a.com/a b.png)\n'],
    ]);
    const r = unzipMarkdownBuffer(zip, outDir);
    assert.equal(r.markdown.includes('<'), true);
    assert.equal(r.images.length, 1);
    assert.ok(fs.existsSync(r.images[0]));
    assert.equal(fs.readFileSync(r.images[0]).toString(), 'IMG_ONE_BYTES');
    assert.ok(r.markdown.includes(r.images[0].split(path.sep).join('/')));
  });

  await test('blocksToMarkdown_rich_table_lists_code_and_outline', () => {
    const bm = makeFixtureBlockMap();
    const outline = buildDocOutline(bm, 'root');
    assert.deepStrictEqual(outline.map(o => o.text), ['第一章', '第二章']);
    const { markdown, whiteboards, images } = blocksToMarkdown(bm, 'root', { baseOrigin: 'https://example.feishu.cn' });
    assert.ok(markdown.includes('# 第一章'));
    assert.ok(markdown.includes('普通**粗体**`代码`[链接](https://example.com/?a=1&b=2)') || markdown.includes('**粗体**') && markdown.includes('`代码`') && markdown.includes('[链接](https://example.com/?a=1&b=2)'));
    assert.ok(markdown.includes('- 子项') && markdown.includes('  - 嵌套子项'));
    assert.ok(markdown.includes('1. 甲') && markdown.includes('2. 乙'));
    assert.ok(markdown.includes('- [x] 已完成') && markdown.includes('- [ ] 未完成'));
    assert.ok(markdown.includes('````') && markdown.includes('{"a":"```"}'));
    assert.ok(markdown.includes('a\\|b<br>第二行'), 'table cell pipe escaped and multi-para joined by <br>');
    assert.ok(markdown.includes('> 引用内容'));
    assert.ok(markdown.includes('💡') && markdown.includes('高亮提示'));
    assert.ok(markdown.includes('---'));
    assert.deepStrictEqual(whiteboards.map(w => w.token), ['WBtok123']);
    assert.equal(images.length, 1);

    const slice = blocksToMarkdown(bm, 'root', { onlyIds: ['h2', 'p2'] }).markdown;
    assert.ok(slice.includes('第二章正文') && !slice.includes('第一章'));
  });

  await test('cli_offline_compact_json_and_read_only_preflight', () => {
    const fakeSession = path.join(os.tmpdir(), `fls-nonexistent-session-${process.pid}-${Date.now()}.json`);
    const env = { ...process.env, FLS_SESSION_FILE: fakeSession };
    delete env.FLS_READ_ONLY;
    delete env.FLS_TASK_MODE;

    const v = spawnSync(process.execPath, [FLS_MJS, '--version'], { encoding: 'utf8', env });
    assert.equal(v.status, 0);
    assert.ok(!v.stdout.trim().includes('\n'));
    assert.equal(JSON.parse(v.stdout).version, '2.1.0');

    for (const args of [
      ['im', 'send', 'self', '--text', 'x', '--read-only'],
      ['docs', 'create', '--title', 'x', '--read-only'],
      ['drive', 'rm', 'abc', '--read-only'],
      ['perm', 'set-link', 'abc', '--perm', 'edit', '--read-only'],
    ]) {
      const r = spawnSync(process.execPath, [FLS_MJS, ...args], { encoding: 'utf8', env });
      assert.equal(r.status, 1);
      const j = JSON.parse(r.stdout);
      assert.equal(j.error, 'READ_ONLY_MODE', `guard should fire before session/network for ${args.join(' ')}`);
    }

    for (const args of [['login'], ['selftest'], ['im', 'send', 'self', '--text', 'x']]) {
      const r = spawnSync(process.execPath, [FLS_MJS, ...args], { encoding: 'utf8', env: { ...env, FLS_READ_ONLY: '1' } });
      const j = JSON.parse(r.stdout);
      assert.equal(j.error, 'READ_ONLY_MODE');
    }

    // --read-only=false 应关闭只读开关（进入 NO_SESSION 而非 READ_ONLY_MODE）
    const off = spawnSync(process.execPath, [FLS_MJS, 'im', 'send', 'self', '--text', 'x', '--read-only=false'], { encoding: 'utf8', env });
    const offJ = JSON.parse(off.stdout);
    assert.notEqual(offJ.error, 'READ_ONLY_MODE');

    // 内部任务模式 --task-mode：read 与 doc-write 在网络/登录检查前拦截，非法值 fail-closed，默认普通写不被误拦
    const dmIm = spawnSync(process.execPath, [FLS_MJS, 'im', 'send', 'self', '--text', 'x', '--task-mode', 'doc-write'], { encoding: 'utf8', env });
    assert.equal(dmIm.status, 1);
    assert.equal(JSON.parse(dmIm.stdout).error, 'TASK_MODE_RESTRICTED');
    for (const args of [
      ['perm', 'set-link', 'abc', '--perm', 'edit', '--task-mode', 'doc-write'],
      ['calendar', 'create', '--title', 'x', '--start', '2026-12-30 10:00', '--task-mode', 'doc-write'],
      ['task', 'create', '--title', 'x', '--task-mode', 'doc-write'],
      ['docs', 'add-comment', 'abc', '--text', 'x', '--task-mode', 'doc-write'],
    ]) {
      const r = spawnSync(process.execPath, [FLS_MJS, ...args], { encoding: 'utf8', env });
      assert.equal(r.status, 1);
      assert.equal(JSON.parse(r.stdout).error, 'TASK_MODE_RESTRICTED', `doc-write should block external op ${args.join(' ')}`);
    }
    const rEnv = spawnSync(process.execPath, [FLS_MJS, 'im', 'send', 'self', '--text', 'x'], { encoding: 'utf8', env: { ...env, FLS_TASK_MODE: 'doc-write' } });
    assert.equal(JSON.parse(rEnv.stdout).error, 'TASK_MODE_RESTRICTED');
    const rReadTm = spawnSync(process.execPath, [FLS_MJS, 'im', 'send', 'self', '--text', 'x', '--task-mode=read'], { encoding: 'utf8', env });
    assert.equal(JSON.parse(rReadTm.stdout).error, 'READ_ONLY_MODE');
    const rBad = spawnSync(process.execPath, [FLS_MJS, 'docs', 'read', 'abc', '--task-mode', 'nope'], { encoding: 'utf8', env });
    assert.equal(rBad.status, 1);
    assert.equal(JSON.parse(rBad.stdout).error, 'BAD_ARG');
    // 默认（不传 --task-mode）写命令不经过只读/doc-write 拦截，走到会话检查（此处无会话故报 NO_SESSION）
    const defW = spawnSync(process.execPath, [FLS_MJS, 'docs', 'create', '--title', 'x'], { encoding: 'utf8', env });
    const defJ = JSON.parse(defW.stdout);
    assert.ok(defJ.error !== 'READ_ONLY_MODE' && defJ.error !== 'TASK_MODE_RESTRICTED' && defJ.error !== 'BAD_ARG', 'default write must not be intercepted by internal modes');
    assert.ok(!v.stdout.includes('task-mode'), '--help/--version 不暴露内部 task-mode 入口');

    // --help / doctor --offline 在只读模式下仍可用
    const help = spawnSync(process.execPath, [FLS_MJS, 'im', '--help', '--read-only'], { encoding: 'utf8', env: { ...env, FLS_READ_ONLY: '1' } });
    assert.equal(help.status, 0);
    assert.equal(JSON.parse(help.stdout).name, 'fls im');
    const docOff = spawnSync(process.execPath, [FLS_MJS, 'doctor', '--offline', '--read-only'], { encoding: 'utf8', env });
    const dj = JSON.parse(docOff.stdout);
    assert.ok(Array.isArray(dj.checks) && dj.offline === true, 'doctor --offline allowed under --read-only');
  });
} finally {
  for (const d of tempDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
}

const passed = tests.filter(t => t.ok).length;
const failed = tests.length - passed;
process.stdout.write(JSON.stringify({ ok: failed === 0, total: tests.length, passed, failed, tests }, null, 2) + '\n');
process.exitCode = failed ? 1 : 0;
