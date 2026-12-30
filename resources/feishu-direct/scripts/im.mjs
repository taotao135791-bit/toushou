import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { parseTimeMs as parseTimeMsShared, fmtTimeMs, isValidTimeZone, DEFAULT_TZ } from './time_util.mjs';
import { parseJsonInput, suggestSimilar } from './cli_util.mjs';

function domainSuffix(ctx) {
  return (ctx?.baseOrigin || '').includes('larksuite.com') ? 'larksuite.com' : 'feishu.cn';
}
function imGatewayUrl(ctx) { return `https://internal-api-lark-api.${domainSuffix(ctx)}/im/gateway/`; }
function fileBaseUrl(ctx) { return `https://internal-api-lark-file.${domainSuffix(ctx)}`; }
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

class ImError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

export function encVarint(n) {
  let v = BigInt(n);
  if (v < 0n) v = BigInt.asUintN(64, v);
  const out = [];
  while (v > 127n) { out.push(Number((v & 127n) | 128n)); v >>= 7n; }
  out.push(Number(v));
  return Buffer.from(out);
}
export const pbTag = (f, wt) => encVarint((BigInt(f) << 3n) | BigInt(wt));
export const pbV = (f, v) => Buffer.concat([pbTag(f, 0), encVarint(v)]);
export function pbB(f, b) {
  const u = Buffer.isBuffer(b) ? b : Buffer.from(String(b), 'utf8');
  return Buffer.concat([pbTag(f, 2), encVarint(u.length), u]);
}

export function readVarint(buf, pos) {
  let v = 0n, sh = 0n, p = pos;
  while (p < buf.length) {
    const b = BigInt(buf[p++]);
    v |= (b & 0x7fn) << sh;
    if (!(b & 0x80n)) return [v, p];
    sh += 7n;
    if (sh > 70n) break;
  }
  return [null, buf.length + 1];
}

export function decodeFields(buf) {
  const o = [];
  let p = 0;
  while (p < buf.length) {
    const [t, np] = readVarint(buf, p);
    if (t === null || t === 0n || p > buf.length) break;
    p = np;
    const f = Number(t >> 3n), wt = Number(t & 7n);
    if (wt === 0) { const [v, np2] = readVarint(buf, p); if (v === null) break; p = np2; o.push({ f, wt, v }); }
    else if (wt === 2) {
      const [n, np2] = readVarint(buf, p);
      if (n === null) break;
      p = np2;
      const len = Number(n);
      if (len < 0 || p + len > buf.length) break;
      o.push({ f, wt, buf: buf.subarray(p, p + len) });
      p += len;
    } else if (wt === 5) { if (p + 4 > buf.length) break; o.push({ f, wt, v: buf.readUInt32LE(p) }); p += 4; }
    else if (wt === 1) { if (p + 8 > buf.length) break; o.push({ f, wt, v: buf.readBigUInt64LE(p) }); p += 8; }
    else break;
  }
  return o;
}

const strF = (fields, f) => {
  const x = fields.find(e => e.f === f && e.wt === 2 && e.buf);
  return x && isUtf8(x.buf) ? x.buf.toString('utf8') : null;
};
const vF = (fields, f) => {
  const x = fields.find(e => e.f === f && e.wt === 0);
  return x ? x.v : null;
};
const numF = (fields, f) => { const v = vF(fields, f); return v === null ? null : Number(v); };
const subF = (fields, f) => {
  const x = fields.find(e => e.f === f && e.wt === 2 && e.buf);
  return x ? decodeFields(x.buf) : null;
};
const randCid = () => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const b = crypto.randomBytes(10);
  let s = '';
  for (let i = 0; i < 10; i++) s += chars[b[i] % chars.length];
  return s;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
let lastFetchFailedBatches = 0;
const lastFetchErrors = [];

function buildFrame(cmd, innerPayload, reqIdStr) {
  return Buffer.concat([pbV(2, 1), pbV(3, cmd), pbB(5, innerPayload), pbB(6, reqIdStr)]);
}

const AUTH_EXPIRED_HINT = '先运行 fls login --headless --timeout 45 静默续期；若仍失败再运行 fls login 扫码登录';

function isAuthExpiredPayload(buf) {
  const head = buf.subarray(0, 400).toString('utf8');
  if (!head.trim().startsWith('{')) return false;
  try {
    const j = JSON.parse(head);
    if (j.code === 5 || j.err_no === 5 || j.code === 401) return true;
    if (typeof j.msg === 'string' && /login|session|expire|csrf|登录|过期/i.test(j.msg)) return true;
  } catch {}
  return false;
}

function readableErrorText(outer, buf) {
  const s1 = strF(outer, 1);
  if (s1 && /[\u4e00-\u9fa5A-Za-z]{2}/.test(s1)) return s1.slice(0, 200);
  for (const f of outer) {
    if (f.wt === 2 && f.buf && isUtf8(f.buf)) {
      const t = f.buf.toString('utf8');
      if (t.length >= 3 && t.length <= 300 && /[\u4e00-\u9fa5A-Za-z]{2}/.test(t) && !/[\x00-\x08\x0e-\x1f]/.test(t)) return t.slice(0, 200);
    }
  }
  return '';
}

export async function imRpc(cmd, innerPayload, ctx, opts = {}) {
  const url = imGatewayUrl(ctx);
  const reqId = crypto.randomBytes(6).toString('hex');
  const body = buildFrame(cmd, innerPayload, reqId);
  const maxRetries = opts.retries ?? 3;
  const timeoutMs = opts.timeoutMs || 25000;
  const authError = () => new ImError('AUTH_EXPIRED', '飞书会话已过期或未登录，无法访问 IM 网关。' + AUTH_EXPIRED_HINT, { hint: AUTH_EXPIRED_HINT, status: 401 });

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const headers = {
      'Cookie': ctx.cookieHeaderFor(url),
      'User-Agent': UA,
      'Content-Type': 'application/x-protobuf',
      'Accept': '*/*',
      'Origin': ctx.baseOrigin,
      'Referer': ctx.baseOrigin + '/next/messenger/',
      'x-appid': '161471', 'x-source': 'web', 'x-command': String(cmd),
      'x-command-version': '8.11.0', 'x-lgw-os-type': '3', 'x-lgw-req-sdk-type': '220',
      'x-lgw-terminal-type': '2', 'x-lsc-bizid': '1', 'x-lsc-version': '1',
      'x-request-id': reqId, 'x-web-version': '8.11.0', 'locale': 'zh-CN',
    };
    if (!headers.Cookie || !headers.Cookie.trim()) {
      throw new ImError('NO_SESSION', '尚未登录飞书（无可用会话 Cookie），请先运行 fls login 扫码登录', { hint: '运行 fls login 扫码登录' });
    }
    let lastErr = null;
    try {
      const resp = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
      ctx.updateCookiesFromResponse?.(url, resp);
      const buf = Buffer.from(await resp.arrayBuffer());
      if (resp.status === 401 || isAuthExpiredPayload(buf)) throw authError();
      const outer = decodeFields(buf);
      const f5 = outer.find(x => x.f === 5 && x.wt === 2 && x.buf);
      if (resp.status === 429 || resp.status >= 500) {
        lastErr = new ImError('IM_HTTP_' + resp.status, `IM 网关繁忙或限流 (HTTP ${resp.status}, cmd=${cmd})`, { status: resp.status, hint: '已自动退避重试；若持续失败请稍后再试' });
      } else if (resp.status !== 200 || !f5) {
        if (resp.status === 403 && /login|csrf|session|登录|过期/i.test(readableErrorText(outer, buf))) throw authError();
        const msg = readableErrorText(outer, buf) || '网关返回异常或空响应';
        throw new ImError('IM_CMD_' + cmd + '_ERR', `IM 命令 ${cmd} 失败 (HTTP ${resp.status}): ${msg}`, { status: resp.status });
      } else {
        return { innerBuf: f5.buf, inner: decodeFields(f5.buf), raw: buf, outer, status: resp.status };
      }
    } catch (e) {
      if (e instanceof ImError && (e.code.startsWith('IM_CMD_') || e.code === 'AUTH_EXPIRED' || e.code === 'NO_SESSION')) throw e;
      const isTimeout = e?.name === 'TimeoutError' || e?.name === 'AbortError' || /timed out/i.test(String(e?.message || ''));
      lastErr = new ImError(isTimeout ? 'IM_NETWORK_TIMEOUT' : 'IM_NETWORK_ERROR',
        isTimeout ? `IM 请求超时（cmd=${cmd}，${timeoutMs}ms）` : `IM 网络连接失败（cmd=${cmd}）: ${e?.cause?.code || e?.code || e?.message || e}`,
        {
          cmd,
          hint: isTimeout ? '若为发消息等写操作，请先执行 fls im history <会话> --limit 10 确认是否已发出，避免重复发送；纯网络波动可直接重试' : '请检查网络连接后重试',
        });
    }
    if (attempt < maxRetries) await sleep(Math.round((300 * 2 ** attempt) * (0.8 + Math.random() * 0.4)));
    else throw lastErr;
  }
  throw lastErr || new ImError('IM_RPC_FAIL', `IM 请求失败 cmd=${cmd}`);
}

async function poolMap(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, Math.max(items.length, 1)) }, async () => {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await fn(items[cur], cur);
    }
  });
  await Promise.all(workers);
  return results;
}

const MSG_TYPES = {
  1: 'text_legacy', 2: 'post', 3: 'file', 4: 'text', 5: 'image', 6: 'system', 7: 'audio', 8: 'email',
  9: 'share_chat', 10: 'sticker', 11: 'merge_forward', 12: 'calendar', 13: 'cloud_file', 14: 'card',
  15: 'media', 16: 'share_calendar', 17: 'hongbao', 18: 'general_calendar', 19: 'video_chat', 20: 'location',
  23: 'share_user', 24: 'todo', 25: 'folder', 27: 'vote', 28: 'link', 29: 'doubao',
};

function decodeHtmlEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function htmlToText(html) {
  if (!html) return '';
  let s = String(html);
  s = s.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>\s*<p[^>]*>/gi, '\n').replace(/<\/(div|li|h\d|p)>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeHtmlEntities(s);
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

const NOISE_RE = /^(marginTop|marginBottom|marginLeft|marginRight|textAlign|fontSize|fontWeight|fontStyle|color|colorToken|colorDarkMode|backgroundColor|block_markdown|txt_plain|txt_content_link|textDecoration|lineHeight|letterSpacing|paddingTop|paddingBottom|borderRadius|justifyContent|alignItems|flexDirection|width|height|minWidth|maxWidth|zIndex|opacity|display|overflow|cursor|position|top|left|right|bottom|fontFamily|whiteSpace|wordBreak|verticalAlign|boxShadow|transform|transition|userSelect|pointerEvents)$/;
const COLOR_RE = /^(#[0-9a-fA-F]{3,8}|rgba?\([\d.,\s]+\)|linear-gradient\(.*\))$/;

function extractStringsLoose(buf, out = [], depth = 0) {
  if (depth > 7 || out.length > 80 || !Buffer.isBuffer(buf) || !buf.length) return out;
  for (const e of decodeFields(buf)) {
    if (!e.buf || e.wt !== 2 || !e.buf.length) continue;
    if (isUtf8(e.buf)) {
      const s = e.buf.toString('utf8');
      const hasBad = [...s].some(c => { const code = c.charCodeAt(0); return (code < 32 && code !== 10 && code !== 9) || code === 0xfffd; });
      const t = s.trim();
      if (!hasBad && t.length >= 1) {
        if (!NOISE_RE.test(t) && !COLOR_RE.test(t) && !/^\d+$/.test(t) && !/^[a-z_]+:\d+$/.test(t) && !/^(image|file|audio|media|lark|feishu)[_-]/i.test(t) && !/^\d{2,}x\d{2,}$/.test(t) && !/^(center|left|right|bold|italic|underline|normal|solid|none|block|inline|flex|absolute|relative|hidden|visible|transparent|inherit|default|zh|zh-CN|en|en-US|not_lang|TEXT|IMAGE|P|AT|emoji|style|margin|font)$/i.test(t)) {
          out.push(t);
          continue;
        }
      }
    }
    if (depth < 6 && e.buf.length > 2) extractStringsLoose(e.buf, out, depth + 1);
  }
  return out;
}

const RT_CONTAINER_TAGS = new Set([3, 14, 15, 22, 23, 24, 25, 26, 27, 28, 29, 44, 45, 46]);

function parseRichText(rtBytes) {
  if (!rtBytes) return { text: '', imageKeys: [] };
  const rt = decodeFields(rtBytes);
  const ids = rt.filter(e => e.f === 1 && e.wt === 2 && e.buf && isUtf8(e.buf)).map(e => e.buf.toString('utf8'));
  const innerText = strF(rt, 2) || '';
  const elsWrap = subF(rt, 3);
  const dictEntries = elsWrap ? elsWrap.filter(e => e.f === 1 && e.wt === 2 && e.buf) : [];
  const nodes = new Map();
  const imageKeys = new Set();
  for (const ent of dictEntries) {
    const ef = decodeFields(ent.buf);
    const id = strF(ef, 1);
    const elB = ef.find(x => x.f === 2 && x.wt === 2)?.buf;
    if (!id || !elB) continue;
    const el = decodeFields(elB);
    const tag = numF(el, 1) ?? 0;
    const prop = subF(el, 3) || [];
    const childIds = el.filter(x => x.f === 4 && x.wt === 2 && x.buf && isUtf8(x.buf)).map(x => x.buf.toString('utf8'));
    if (tag === 2 || tag === 18) {
      const propB = el.find(x => x.f === 3 && x.wt === 2)?.buf || null;
      const strs = propB ? extractStringsLoose(propB) : [];
      const imgK = strs.find(s => /^img_v3_|^img_/i.test(s)) || strF(prop, 1);
      if (imgK && imgK.length > 15 && !imgK.includes(' ')) imageKeys.add(imgK);
    }
    nodes.set(id, { tag, prop, childIds });
  }
  const textOfId = (id, seen = new Set()) => {
    if (seen.has(id)) return '';
    seen.add(id);
    const n = nodes.get(id);
    if (!n) return '';
    const { tag, prop, childIds } = n;
    const childText = childIds.map(cid => textOfId(cid, seen)).join('');
    let own = '';
    if (tag === 1 || tag === 7 || tag === 8 || tag === 9 || tag === 30) own = strF(prop, 1) || '';
    else if (tag === 5) own = strF(prop, 2) || (strF(prop, 1) ? '@' + strF(prop, 1) : '');
    else if (tag === 6 || tag === 17) {
      const content = strF(prop, 2) || '', href = strF(prop, 1) || '';
      own = content && href && content !== href ? `${content}(${href})` : (content || href);
    } else if (tag === 10) own = '[表情]';
    else if (tag === 2) own = '[图片]';
    else if (tag === 18) own = '[媒体]';
    return own + childText;
  };
  let text = '';
  if (ids.length && nodes.size) {
    const hasContainer = ids.some(id => RT_CONTAINER_TAGS.has(nodes.get(id)?.tag));
    text = ids.map(id => textOfId(id)).join(hasContainer ? '\n' : '');
  } else if (nodes.size) {
    text = [...nodes.keys()].map(id => textOfId(id)).join('');
  } else text = innerText;
  if (!text.trim() && innerText) text = innerText;
  text = text.replace(/\u0000/g, '').replace(/\n{3,}/g, '\n\n').trim();
  for (const v of rt.filter(e => e.f === 5 && e.wt === 2 && e.buf && isUtf8(e.buf))) imageKeys.add(v.buf.toString('utf8'));
  return { text, imageKeys: [...imageKeys] };
}

function richMapEntry(k, vBytes) { return Buffer.concat([pbB(1, k), pbB(2, vBytes)]); }

function buildRichTextBytes({ text, segments } = {}) {
  const leafSpecs = [];
  const pushSeg = (seg) => {
    if (!seg) return;
    const t = seg.type || (seg.url || seg.href ? 'link' : seg.userId ? 'at' : 'text');
    if (t === 'br' || t === 'p') { leafSpecs.push({ paraBreak: true }); return; }
    const content = seg.text !== undefined ? String(seg.text) : '';
    if (content.includes('\n') && t !== 'link') {
      const parts = content.split('\n');
      parts.forEach((part, i) => {
        if (i > 0) leafSpecs.push({ paraBreak: true });
        if (part) leafSpecs.push({ ...seg, type: t, text: part });
      });
      return;
    }
    leafSpecs.push({ ...seg, type: t });
  };
  if (Array.isArray(segments) && segments.length) segments.forEach(pushSeg);
  else {
    const s = String(text || '');
    const re = /\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
    let last = 0, m;
    while ((m = re.exec(s))) {
      if (m.index > last) pushSeg({ type: 'text', text: s.slice(last, m.index) });
      if (m[1] !== undefined) pushSeg({ type: 'bold', text: m[1] });
      else pushSeg({ type: 'link', text: m[2], url: m[3] });
      last = re.lastIndex;
    }
    if (last < s.length) pushSeg({ type: 'text', text: s.slice(last) });
  }

  const paragraphs = [];
  let cur = [];
  for (const it of leafSpecs) {
    if (it.paraBreak) { paragraphs.push(cur); cur = []; } else cur.push(it);
  }
  if (cur.length || !paragraphs.length) paragraphs.push(cur);

  const dictEntries = [];
  const topIds = [];
  const atIds = [], anchorIds = [];
  const plainLines = [];
  const mkLeaf = (id, tag, propBuf) => {
    const el = Buffer.concat([pbV(1, tag), ...(propBuf !== undefined ? [pbB(3, propBuf)] : [])]);
    dictEntries.push(pbB(1, richMapEntry(id, el)));
  };

  paragraphs.forEach((segs, pi) => {
    const pid = `p${pi + 1}`;
    topIds.push(pid);
    const cids = [];
    const lineParts = [];
    segs.forEach((seg, si) => {
      const id = `e${pi + 1}_${si + 1}`;
      cids.push(id);
      const t = seg.type;
      if (t === 'at') {
        const uid = String(seg.userId || seg.token || '');
        const label = String(seg.name || seg.content || uid);
        const atText = label.startsWith('@') ? label : '@' + label;
        mkLeaf(id, 5, Buffer.concat([pbB(1, uid), pbB(2, atText)]));
        if (!atIds.includes(uid)) atIds.push(uid);
        lineParts.push(atText);
      } else if (t === 'link' || t === 'url') {
        const href = String(seg.url || seg.href || '');
        const label = String(seg.text || seg.label || href);
        mkLeaf(id, 6, Buffer.concat([pbB(1, href), pbB(2, label)]));
        anchorIds.push(id);
        lineParts.push(label);
      } else if (t === 'bold' || t === 'b') {
        mkLeaf(id, 7, pbB(1, String(seg.text || '')));
        lineParts.push(String(seg.text || ''));
      } else if (t === 'italic' || t === 'i') {
        mkLeaf(id, 8, pbB(1, String(seg.text || '')));
        lineParts.push(String(seg.text || ''));
      } else if (t === 'underline' || t === 'u') {
        mkLeaf(id, 9, pbB(1, String(seg.text || '')));
        lineParts.push(String(seg.text || ''));
      } else if (t === 'code') {
        mkLeaf(id, 30, pbB(1, String(seg.text || '')));
        lineParts.push(String(seg.text || ''));
      } else {
        mkLeaf(id, 1, pbB(1, String(seg.text || '')));
        lineParts.push(String(seg.text || ''));
      }
    });
    const pEl = Buffer.concat([pbV(1, 3), pbB(3, Buffer.alloc(0)), ...cids.map(cid => pbB(4, cid))]);
    dictEntries.push(pbB(1, richMapEntry(pid, pEl)));
    plainLines.push(lineParts.join(''));
  });

  const innerText = plainLines.join('\n');
  const rt = Buffer.concat([
    ...topIds.map(id => pbB(1, id)),
    pbB(2, innerText),
    pbB(3, Buffer.concat(dictEntries)),
    ...atIds.map(u => pbB(6, u)),
    ...anchorIds.map(a => pbB(7, a)),
    pbV(13, 1),
  ]);
  return { rt, plainText: innerText };
}

function decodeSentMessageMeta(rInner, rInnerBuf) {
  const msgB = rInner.find(x => x.f === 1 && x.buf)?.buf;
  const mf = msgB ? decodeFields(msgB) : [];
  let messageId = strF(mf, 1);
  if (!messageId) {
    const found = [];
    const walk = (b, d) => {
      if (d > 5 || found.length) return;
      for (const f of decodeFields(b)) {
        if (f.wt === 2 && f.buf) {
          const sub = decodeFields(f.buf);
          if (sub.some(x => x.f === 1 && x.wt === 2 && /^\d{18,20}$/.test(x.buf.toString('utf8'))) && sub.some(x => x.f === 2 && x.wt === 0) && sub.some(x => x.f === 4 && x.wt === 0)) {
            found.push(sub); return;
          }
          walk(f.buf, d + 1);
        }
      }
    };
    walk(rInnerBuf, 0);
    if (found[0]) messageId = strF(found[0], 1);
  }
  return { messageId, position: numF(mf, 13) };
}

async function sendRichPostMessage(chatId, opts, ctx) {
  const { rt, plainText } = buildRichTextBytes({ text: opts.text, segments: opts.segments });
  const contentParts = [];
  if (opts.title) contentParts.push(pbB(3, String(opts.title)));
  contentParts.push(pbB(14, rt));
  const innerParts = [pbV(1, 2), pbB(2, Buffer.concat(contentParts)), pbB(3, chatId), pbB(6, randCid()), pbV(7, 1), pbV(8, 1)];
  if (opts.replyTo) innerParts.push(pbB(4, String(opts.replyTo)), pbB(5, String(opts.replyTo)));
  const r = await imRpc(5, Buffer.concat(innerParts), ctx);
  const meta = decodeSentMessageMeta(r.inner, r.innerBuf);
  return { ...meta, plainText: opts.title ? `${opts.title}\n${plainText}` : plainText };
}

async function sendCardMessage(chatId, opts, ctx) {
  const { rt } = buildRichTextBytes({ text: opts.text, segments: opts.segments });
  const contentParts = [pbB(14, rt), pbV(20, 2)];
  let actionCount = 0;
  const rawActions = opts.actions;
  if (rawActions) {
    const list = Array.isArray(rawActions)
      ? rawActions.map((a, i) => ({ id: String(a.id || a.key || `btn${i + 1}`), url: String(a.url || a.href || '') }))
      : Object.entries(rawActions).map(([id, url]) => ({ id, url: String(url) }));
    for (const a of list) {
      if (!a.url) continue;
      const caBuf = Buffer.concat([pbB(1, a.url), pbV(2, 4), pbB(7, pbB(1, a.url))]);
      contentParts.push(pbB(21, richMapEntry(a.id, caBuf)));
      actionCount++;
    }
  }
  const inner = Buffer.concat([pbV(1, 14), pbB(2, Buffer.concat(contentParts)), pbB(3, chatId), pbB(6, randCid()), pbV(7, 1), pbV(8, 1)]);
  const r = await imRpc(5, inner, ctx);
  const meta = decodeSentMessageMeta(r.inner, r.innerBuf);
  return { ...meta, cardType: 2, actionCount };
}

function findMessagesInBuffer(buf, out = [], seen = new Set(), depth = 0) {
  if (depth > 6 || out.length >= 50) return out;
  for (const f of decodeFields(buf)) {
    if (f.wt !== 2 || !f.buf) continue;
    const sub = decodeFields(f.buf);
    const f1s = sub.find(x => x.f === 1 && x.wt === 2 && x.buf);
    const s1 = f1s ? f1s.buf.toString('utf8') : '';
    const hasType = sub.some(x => x.f === 2 && x.wt === 0);
    const tF = sub.find(x => x.f === 4 && x.wt === 0);
    const tNum = tF ? Number(tF.v) : 0;
    if (/^\d{18,20}$/.test(s1) && hasType && tNum > 1000000000 && tNum < 4000000000) {
      if (!seen.has(s1)) { seen.add(s1); out.push({ messageId: s1, typeCode: Number(sub.find(x => x.f === 2 && x.wt === 0)?.v || 0) }); }
      continue;
    }
    if (f.buf.length > 20) findMessagesInBuffer(f.buf, out, seen, depth + 1);
  }
  return out;
}

async function universalSearch(query, kind, flags, ctx) {
  const t0 = Date.now();
  const typeStr = String(kind || flags.type || 'message').toLowerCase();
  let entityType = 5, tagName = 'SEARCH_MESSAGES', filterFieldNo = 3, resultKind = 'message';
  if (['chat', 'group', 'chats', 'groups', '群', '群聊'].includes(typeStr)) { entityType = 3; tagName = 'SEARCH_CHATS'; filterFieldNo = 2; resultKind = 'chat'; }
  else if (['user', 'contact', 'chatter', 'users', '人', '联系人', '用户'].includes(typeStr)) { entityType = 1; tagName = 'SEARCH_CHATTERS'; filterFieldNo = 1; resultKind = 'user'; }

  const limit = Math.max(1, Math.min(Number(flags.limit || flags['page-size'] || 20), 200));
  const pageSize = Math.max(5, Math.min(Number(flags['page-size'] || Math.min(limit, 50)), 50));

  let filterBuf = null;
  if (resultKind === 'message') {
    const mf = [];
    const startInput = flags.from ?? flags.start ?? flags['start-time'];
    const endInput = flags.to ?? flags.end ?? flags['end-time'];
    const startMs = parseTimeInput(startInput, false), endMs = parseTimeInput(endInput, true);
    if (startMs !== null || endMs !== null) {
      const tr = [];
      if (startMs !== null) tr.push(pbV(1, Math.floor(startMs / 1000)));
      if (endMs !== null) tr.push(pbV(2, Math.floor(endMs / 1000)));
      mf.push(pbB(1, Buffer.concat(tr)));
    }
    const creators = String(flags['from-user'] || flags.creator || flags.creatorIds || '').split(',').map(s => s.trim()).filter(Boolean);
    if (flags['from-me']) creators.push(await getMyUserId(ctx));
    for (const uid of [...new Set(creators)]) mf.push(pbB(2, uid));
    const chatInput = flags['chat-id'] || flags['in-chat'] || flags.chat || '';
    if (chatInput) {
      const t = await resolveChatTarget(String(chatInput), ctx);
      mf.push(pbB(3, String(t.chatId)));
    }
    if (flags.pin || flags.pinned) mf.push(pbV(4, 1));
    if (flags['at-me'] || flags.atMe) mf.push(pbB(6, await getMyUserId(ctx)));
    if (flags['at-all'] || flags.atAll) mf.push(pbV(14, 1));
    const mt = flags['msg-type'] || flags['message-type'];
    if (mt) {
      const mapT = { text: 4, post: 2, image: 5, file: 3, card: 14, audio: 7, media: 15 };
      const code = mapT[String(mt).toLowerCase()] || Number(mt);
      if (code) mf.push(pbV(5, code));
    }
    filterBuf = mf.length ? Buffer.concat(mf) : null;
  } else if (filterFieldNo === 2) filterBuf = Buffer.alloc(0);
  else filterBuf = Buffer.alloc(0);

  const eiParts = [pbV(1, entityType)];
  if (filterBuf !== null) eiParts.push(pbB(2, pbB(filterFieldNo, filterBuf)));
  const ei = Buffer.concat(eiParts);
  const sc = Buffer.concat([pbB(1, tagName), pbB(2, ei), pbB(3, pbV(1, 1))]);

  const sid = crypto.randomBytes(6).toString('hex');
  const allRows = [];
  const seenIds = new Set();
  let pageToken = flags['page-token'] ? Buffer.from(String(flags['page-token'])) : Buffer.alloc(0);
  let total = null, hasMore = false, pages = 0, seq = 0;
  while (allRows.length < limit && pages < 20) {
    seq += 1; pages += 1;
    const hParts = [pbB(1, sid), pbV(2, seq), pbB(3, String(query || ''))];
    if (pageToken.length) hParts.push(pbB(4, pageToken));
    hParts.push(pbB(5, sc), pbB(6, 'zh_CN'), pbB(7, `${sid}_${seq}`), pbB(9, pbV(2, 40)), pbB(10, pbV(2, 28)), pbV(11, pageSize));
    const r = await imRpc(11021, pbB(1, Buffer.concat(hParts)), ctx);
    const hdr = subF(r.inner, 1) || [];
    total = numF(hdr, 3) ?? total;
    hasMore = Boolean(numF(hdr, 4));
    const nt = strF(hdr, 5);
    pageToken = nt ? Buffer.from(nt, 'utf8') : Buffer.alloc(0);

    for (const row of r.inner.filter(x => x.f === 2 && x.buf)) {
      const f = decodeFields(row.buf);
      const rid = strF(f, 1);
      const rtype = numF(f, 2) ?? 0;
      const title = decodeHtmlEntities(String(strF(f, 3) || '').replace(/<[^>]+>/g, '')).trim();
      const summary = decodeHtmlEntities(String(strF(f, 4) || '').replace(/<[^>]+>/g, '')).trim();
      const metaWrap = subF(f, 7) || [];
      const item = { id: rid, type: rtype, kind: resultKind, title, summary };
      const uMeta = subF(metaWrap, 1), gMeta = subF(metaWrap, 3), mMeta = subF(metaWrap, 5);
      if (mMeta) {
        const mf = mMeta;
        const ct = numF(mf, 4) || numF(mf, 3) || null;
        let pos = vF(mf, 5);
        pos = pos === null ? null : (pos > 2147483647n && pos < 9223372036854775807n ? Number(BigInt.asIntN(32, pos)) : Number(pos));
        Object.assign(item, {
          messageId: strF(mf, 1) || rid, chatId: strF(mf, 6) || null, msgType: numF(mf, 2),
          position: pos, senderId: strF(mf, 8) || null,
          tsMs: ct ? ct * 1000 : null, time: ct ? fmtLocalTime(ct * 1000) : null,
        });
      } else if (gMeta) {
        const gf = gMeta;
        Object.assign(item, { chatId: strF(gf, 1) || rid, userCount: numF(gf, 11), isMember: Boolean(numF(gf, 9)) });
      } else if (uMeta) {
        const uf = uMeta;
        Object.assign(item, { userId: strF(uf, 1) || rid, p2pChatId: strF(uf, 7) || null });
      }
      const dedupKey = item.messageId || item.chatId || item.userId || rid;
      if (seenIds.has(dedupKey)) continue;
      seenIds.add(dedupKey);
      allRows.push(item);
      if (allRows.length >= limit) break;
    }
    if (!hasMore || !pageToken.length || !rowsAddedProgress(allRows, seenIds, pages)) break;
  }

  if (resultKind === 'message' && allRows.length && !flags['no-enrich']) {
    try {
      const chatIds = [...new Set(allRows.map(x => x.chatId).filter(Boolean))];
      const cmap = await fetchChatsByIds(chatIds.slice(0, 50), ctx);
      for (const it of allRows) {
        const c = it.chatId ? cmap.get(it.chatId) : null;
        if (c?.name) it.chatName = c.name;
      }
    } catch {}
    try {
      const senderIds = [...new Set(allRows.map(x => x.senderId).filter(x => x && /^\d{15,20}$/.test(x)))].slice(0, 40);
      if (senderIds.length) {
        const nm = await resolveUserNames(senderIds, ctx);
        for (const it of allRows) {
          const info = it.senderId ? nm.get(it.senderId) : null;
          if (info?.name) it.senderName = info.name;
        }
      }
    } catch {}
  }
  return {
    ok: true, type: resultKind, query: String(query || ''), total, returned: allRows.length, hasMore: hasMore && pageToken.length > 0,
    nextPageToken: hasMore && pageToken.length ? pageToken.toString('utf8') : undefined,
    tookMs: Date.now() - t0, results: allRows,
  };
}
function rowsAddedProgress(allRows) { return allRows.length > 0; }

function parseChatPinsInner(inner) {
  return inner.filter(x => x.f === 3 && x.buf).map(e => {
    const f = decodeFields(e.buf);
    const pid = vF(f, 1);
    const type = numF(f, 2);
    const mp = subF(f, 11);
    const mid = mp ? vF(mp, 1) : null;
    const up = subF(f, 12);
    const url = up ? strF(up, 1) || strF(up, 4) || null : null;
    return { pinId: pid !== null ? String(pid) : null, type, messageId: mid !== null ? String(mid) : null, ...(url ? { url } : {}) };
  });
}

function extractDocLinks(text) {
  if (!text) return [];
  const m = text.match(/https?:\/\/[^\s"'<>（）()]*(?:feishu\.cn|larksuite\.com)\/(?:docx|docs|wiki|sheets|base|file|drive|minutes)\/[A-Za-z0-9_-]+[^\s"'<>（）()]*/g);
  return m ? [...new Set(m)] : [];
}

let activeTimeZone = DEFAULT_TZ;

function fmtLocalTime(ms) {
  return fmtTimeMs(ms, activeTimeZone);
}

function parseTimeInput(input, isEnd = false) {
  if (input === undefined || input === null || input === '' || input === true) return null;
  const t = parseTimeMsShared(input, { endOfDay: isEnd, timeZone: activeTimeZone });
  if (t === null) throw new ImError('BAD_TIME', `无法解析时间: ${input}（支持 "2026-12-01"、"2026-12-01 14:30"、带时区 ISO 或秒/毫秒时间戳；纯日期默认按 ${activeTimeZone} 解析）`);
  return t;
}

function findImageKeyIn(mf, bf) {
  const iv2 = subF(bf, 2);
  const k1 = iv2 ? strF(iv2, 1) : null;
  if (k1 && /^(img_|v3_)/.test(k1)) return k1;
  const im1 = subF(bf, 1);
  if (im1) {
    const k2 = strF(im1, 4) || strF(im1, 1);
    if (k2 && /^(img_|v3_)/.test(k2)) return k2;
    const orig = subF(im1, 2);
    if (orig && strF(orig, 1)) return strF(orig, 1);
  }
  for (const e of mf) {
    if (e.wt !== 2 || !e.buf || e.buf.length < 25 || e.buf.length > 300) continue;
    const sub = decodeFields(e.buf);
    const s1 = strF(sub, 1);
    if (s1 && /^img_v3_/.test(s1)) return s1;
  }
  return null;
}

function decodeMessageFromMf(mf, baseOrigin) {
  const id = strF(mf, 1);
  const typeCode = numF(mf, 2) ?? 0;
  const senderId = strF(mf, 3);
  const createSec = numF(mf, 4);
  const body = mf.find(e => e.f === 5 && e.wt === 2)?.buf || Buffer.alloc(0);
  const status = numF(mf, 6);
  const fromType = numF(mf, 7);
  const rootId = strF(mf, 8);
  const parentId = strF(mf, 9);
  const chatId = strF(mf, 10);
  const position = numF(mf, 13);
  const tsMs = createSec ? createSec * 1000 : null;
  const type = MSG_TYPES[typeCode] || `type_${typeCode}`;
  const out = {
    messageId: id,
    position,
    type,
    senderId,
    chatId: chatId || undefined,
    isBot: fromType === 2 || undefined,
    tsMs,
    time: tsMs ? fmtLocalTime(tsMs) : null,
  };
  if (rootId) out.rootId = rootId;
  if (parentId) out.parentId = parentId;
  const rc = strF(mf, 16);
  if (rc && Number(rc) > 0) out.replyCount = Number(rc);

  if (status === 2) {
    out.recalled = true;
    out.text = '[已撤回]';
    return out;
  }

  const bf = body.length ? decodeFields(body) : [];
  if (typeCode === 4) {
    let text = htmlToText(strF(bf, 1) || '');
    if (!text) text = parseRichText(findSubBuf(body, 3)).text;
    out.text = text;
  } else if (typeCode === 2) {
    const title = strF(bf, 1) || '';
    const html = strF(bf, 2) || '';
    let text = htmlToText(html);
    let imageKeys = [];
    const rtBuf = findSubBuf(body, 6);
    if (rtBuf) {
      const rtRes = parseRichText(rtBuf);
      imageKeys = rtRes.imageKeys;
      if (!text && rtRes.text) text = rtRes.text;
    }
    out.text = text;
    if (title) out.title = title;
    if (imageKeys.length) {
      out.imageKeys = [...new Set(imageKeys)];
      out.mediaKeys = out.imageKeys;
      out.downloadable = true;
      out.images = out.imageKeys.map(k => ({ imageKey: k, url: `${fileBaseUrl(ctx)}/download/messages/${id}/keys/${k}?chat_id=${chatId}&scene=1` }));
    }
  } else if (typeCode === 5) {
    const imageKey = findImageKeyIn(mf, bf);
    if (imageKey) {
      out.imageKey = imageKey;
      out.mediaKey = imageKey;
      out.downloadable = true;
    }
    if (!out.text) out.text = '[图片]';
    const iv2 = subF(bf, 2);
    const attrEntry = iv2 ? iv2.find(e => e.f === 4 && e.buf) : null;
    if (attrEntry) {
      const wh = subF(decodeFields(attrEntry.buf), 2);
      if (wh) { const w = numF(wh, 1), h = numF(wh, 2); if (w && h) out.width = w, out.height = h; }
    }
  } else if (typeCode === 3) {
    const fileKey = strF(bf, 1);
    const fileName = strF(bf, 2);
    const size = numF(bf, 3);
    const mime = strF(bf, 4);
    if (fileKey) { out.fileKey = fileKey; out.mediaKey = fileKey; out.downloadable = true; }
    if (fileName) out.fileName = fileName;
    if (size !== null) out.fileSize = size;
    if (mime) out.mime = mime;
    out.text = fileName || '[文件]';
  } else if (typeCode === 7) {
    const audioKey = strF(bf, 1);
    const dur = numF(bf, 2);
    if (audioKey) { out.mediaKey = audioKey; out.fileKey = audioKey; out.downloadable = true; }
    if (dur !== null) out.duration = dur;
    out.text = '[语音]';
  } else if (typeCode === 15) {
    const k = strF(bf, 1), name = strF(bf, 2), dur = numF(bf, 7);
    if (k) { out.mediaKey = k; out.fileKey = k; out.downloadable = true; }
    if (name) out.fileName = name;
    if (dur !== null) out.duration = dur;
    out.text = name || '[视频/媒体]';
  } else if (typeCode === 6) {
    const tpl = strF(bf, 1) || '';
    out.text = tpl.replace(/\{from_user\}/g, '[某人]').replace(/\{to_chatters\}/g, '[成员]').replace(/\{group_name\}/g, '[群名]').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim() || '[系统消息]';
  } else if (typeCode === 14) {
    const jsonCard = strF(bf, 20);
    const rtCardBuf = bf.find(e => e.f === 2 && e.wt === 2)?.buf || null;
    let summary = '';
    if (!jsonCard && rtCardBuf) {
      const rr = parseRichText(rtCardBuf);
      if (rr.text) summary = rr.text;
      if (rr.imageKeys?.length) out.imageKeys = rr.imageKeys;
    }
    if (!summary && jsonCard) {
      try {
        const cardObj = JSON.parse(jsonCard);
        const texts = [];
        const CARD_TAG_WORDS = new Set(['div', 'markdown', 'lark_md', 'plain_text', 'text', 'action', 'actions', 'button', 'buttons', 'note', 'link', 'card_header', 'tag', 'at', 'img', 'image', 'hr', 'column', 'columns', 'column_set', 'form', 'input', 'title', 'content', 'elements', 'element', 'config', 'wide_screen_mode', 'template', 'blue', 'default']);
        const walk = v => {
          if (texts.length >= 24 || v === null || v === undefined || typeof v !== 'object') return;
          if (Array.isArray(v)) { for (const x of v) walk(x); return; }
          if (typeof v.content === 'string' && v.content.trim()) {
            const tagOk = !v.tag || ['markdown', 'plain_text', 'lark_md', 'text', 'link', 'button', 'note'].includes(v.tag);
            if (tagOk) texts.push(v.content.trim());
          }
          if (v.title && typeof v.title === 'object' && typeof v.title.content === 'string' && v.title.content.trim()) texts.push(v.title.content.trim());
          for (const [k, val] of Object.entries(v)) {
            if (['i18n', 'behaviors', 'style', 'styles', 'config', 'platforms', 'theme'].includes(k)) continue;
            if (val && typeof val === 'object') walk(val);
          }
        };
        walk(cardObj);
        summary = [...new Set(texts)].slice(0, 12).join(' | ').slice(0, 1200);
      } catch {}
    }
    if (!summary) summary = extractStringsLoose(body).slice(0, 15).join(' ').slice(0, 500);
    out.text = summary || '[卡片消息]';
  } else {
    const strs = extractStringsLoose(body);
    out.text = strs.slice(0, 15).join(' ').slice(0, 500) || `[${type} 消息]`;
    const fk = strs.find(s => /^file_v3_/.test(s));
    if (fk) { out.fileKey = fk; out.mediaKey = fk; out.downloadable = true; }
  }

  if (out.text) {
    const links = extractDocLinks(out.text);
    if (links.length) out.links = links;
  }
  if (out.mediaKey && id && chatId) {
    out.mediaUrl = `${fileBaseUrl(ctx)}/download/messages/${id}/keys/${out.mediaKey}?chat_id=${chatId}&scene=1`;
  }
  return out;
}

function findSubBuf(buf, fieldNo) {
  const f = decodeFields(buf).find(e => e.f === fieldNo && e.wt === 2 && e.buf);
  return f ? f.buf : null;
}

function parseMfFields(mf) {
  return mf;
}

// Extract wrapper messages from cmd=43 / cmd=1000 / cmd=8 responses
function parseWrappedMsgs(items) {
  const res = [];
  for (const it of items) {
    const w = decodeFields(it.buf);
    const pos = numF(w, 1);
    const mfB = w.find(x => x.f === 2 && x.wt === 2)?.buf;
    if (mfB) res.push({ pos, mf: decodeFields(mfB) });
    else if (strF(w, 1) && /^\d{15,20}$/.test(strF(w, 1))) res.push({ pos: numF(decodeFields(mfB || it.buf), 13), mf: w });
  }
  return res;
}

function parseMapMessages(inner, fieldNo = 1) {
  const out = [];
  for (const it of inner.filter(e => e.f === fieldNo && e.wt === 2 && e.buf)) {
    const w = decodeFields(it.buf);
    const mfB = w.find(x => x.f === 2 && x.wt === 2)?.buf;
    if (mfB) out.push(decodeFields(mfB));
  }
  return out;
}

function parseChatObj(cf) {
  const id = strF(cf, 1);
  if (!id || !/^\d{15,20}$/.test(id)) return null;
  const type = numF(cf, 2) || 0;
  const lastMs = numF(cf, 26) || (numF(cf, 9) ? numF(cf, 9) * 1000 : null);
  return {
    chatId: id,
    type: type === 2 ? 'group' : type === 1 ? 'p2p' : 'type_' + type,
    typeCode: type,
    name: strF(cf, 4) || null,
    description: strF(cf, 11) || undefined,
    lastMessageId: strF(cf, 3) || null,
    lastMessagePosition: numF(cf, 15) ?? null,
    memberCount: numF(cf, 12) ?? null,
    ownerId: strF(cf, 6) || null,
    lastMessageTimeMs: lastMs,
    lastMessageTime: lastMs ? fmtLocalTime(lastMs) : null,
    key: strF(cf, 10) || undefined,
    tenantId: strF(cf, 25) || undefined,
    ...(subF(cf, 24) ? { announcementUrl: strF(subF(cf, 24), 4) || undefined } : {}),
  };
}

function parseChatterFromCh(buf) {
  const cf = decodeFields(buf);
  const id = strF(cf, 1);
  if (!id) return null;
  return {
    id,
    name: strF(cf, 2) || strF(cf, 14) || id,
    isBot: (numF(cf, 9) === 2) || cf.some(e => e.f === 17),
    type: numF(cf, 9) ?? null,
  };
}

function cacheDirFor(ctx) {
  const stem = path.basename(ctx.sessionFile || 'session.json', '.json');
  const sub = stem && stem !== 'session' ? path.join('cache', stem) : 'cache';
  const dir = path.join(path.dirname(ctx.sessionFile), sub);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export async function resolveUserNames(userIds, ctx) {
  const result = new Map();
  const cachePath = path.join(cacheDirFor(ctx), 'chatters.json');
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(cachePath, 'utf8')); } catch {}
  const now = Date.now();
  const missing = [];
  for (const id of [...new Set(userIds.filter(Boolean))]) {
    const c = cache[id];
    if (c && now - c.ts < 24 * 3600 * 1000) result.set(id, c);
    else missing.push(id);
  }
  for (let i = 0; i < missing.length; i += 50) {
    const chunk = missing.slice(i, i + 50);
    const r = await imRpc(46, Buffer.concat([...chunk.map(id => pbB(1, id)), pbV(2, 1)]), ctx).catch(() => null);
    if (!r) continue;
    for (const it of r.inner.filter(e => e.f === 1 && e.buf)) {
      const w = decodeFields(it.buf);
      const cb = w.find(x => x.f === 2 && x.wt === 2)?.buf;
      if (!cb) continue;
      const info = parseChatterFromCh(cb);
      if (info && info.id) {
        const entry = { name: info.name, isBot: info.isBot, ts: now };
        cache[info.id] = entry;
        result.set(info.id, entry);
      }
    }
  }
  try { const tmp = cachePath + '.' + process.pid + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 }); fs.renameSync(tmp, cachePath); } catch {}
  return result;
}

async function getMyUserId(ctx) {
  if (ctx.getUserId) return ctx.getUserId();
  throw new ImError('NO_USER_ID', '无法获取当前用户 ID');
}

async function pullFeedChats(ctx, { maxPages = 5, pageSize = 50, targetCount = Infinity } = {}) {
  const byId = new Map();
  let cursorMs = 0;
  let pagesFetched = 0;
  for (let page = 0; page < maxPages; page++) {
    const inner = Buffer.concat([
      pbV(1, 0), pbV(2, page === 0 ? 1 : 2), pbV(3, cursorMs), pbV(4, pageSize),
      pbV(5, 0), pbV(7, 1), pbV(8, 2), pbV(10, 1), pbV(11, 0),
    ]);
    const r = await imRpc(1000, inner, ctx);
    const items = [...r.inner.filter(e => e.f === 1 && e.buf), ...r.inner.filter(e => e.f === 2 && e.buf)];
    let newOnPage = 0;
    let minMs = cursorMs || Infinity;
    for (const it of items) {
      const cf = decodeFields(it.buf);
      let chat = null;
      const subB = cf.find(x => x.f === 2 && x.wt === 2)?.buf;
      if (subB) chat = parseChatObj(decodeFields(subB));
      if (!chat || !(chat.typeCode === 1 || chat.typeCode === 2 || chat.typeCode === 3)) {
        const direct = parseChatObj(cf);
        if (direct && (direct.typeCode === 1 || direct.typeCode === 2 || direct.typeCode === 3)) chat = direct;
        else continue;
      }
      if (!byId.has(chat.chatId)) { byId.set(chat.chatId, chat); newOnPage++; }
      if (chat.lastMessageTimeMs && chat.lastMessageTimeMs < minMs) minMs = chat.lastMessageTimeMs;
    }
    pagesFetched++;
    if (newOnPage === 0 || !Number.isFinite(minMs) || minMs === cursorMs) break;
    cursorMs = minMs;
    if (byId.size >= targetCount && targetCount !== Infinity) break;
    if (items.length < pageSize * 0.5) break;
  }
  return { chats: [...byId.values()], pagesFetched };
}

function applyP2pNames(chats, nameMap, myUserId) {
  return chats.map(c => {
    const out = { ...c };
    if (c.type === 'p2p') {
      const peers = (c.key || '').split(':').filter(x => x && x !== myUserId);
      const peerId = peers[0] || (c.key ? c.key.split(':')[0] : null);
      if (peerId && nameMap.has(peerId)) {
        const info = nameMap.get(peerId);
        out.name = info.isBot ? `${info.name}（机器人）` : info.name;
        out.peerUserId = peerId;
        out.peerIsBot = !!info.isBot;
      } else if (!out.name && peerId === myUserId) out.name = '我（自聊）';
    }
    delete out.key;
    return out;
  });
}

async function searchChats(query, ctx, { pages = 5, typeFilter = null, limit = 50 } = {}) {
  const { chats, pagesFetched } = await pullFeedChats(ctx, { maxPages: pages, pageSize: 50, targetCount: Infinity });
  const myId = await getMyUserId(ctx);
  const peerIds = chats.filter(c => c.type === 'p2p').map(c => (c.key || '').split(':').find(x => x && x !== myId)).filter(Boolean);
  const nameMap = await resolveUserNames(peerIds, ctx);
  let all = applyP2pNames(chats, nameMap, myId).filter(c => !typeFilter || c.type === typeFilter);
  if (!query) return { items: all.slice(0, limit), pagesFetched };
  const q = String(query).toLowerCase();
  const scored = all.map(c => {
    const n = (c.name || '').toLowerCase();
    if (!n) return { c, s: 99 };
    if (n === q) return { c, s: 0 };
    if (n.startsWith(q)) return { c, s: 1 };
    if (n.includes(q)) return { c, s: 2 };
    return { c, s: 99 };
  }).filter(x => x.s < 99).sort((a, b) => a.s - b.s || (b.c.lastMessageTimeMs || 0) - (a.c.lastMessageTimeMs || 0));
  return { items: scored.map(x => x.c).slice(0, limit), pagesFetched, allCount: scored.length };
}

async function fetchChatsByIds(chatIds, ctx) {
  const map = new Map();
  for (let i = 0; i < chatIds.length; i += 50) {
    const ids = chatIds.slice(i, i + 50);
    const r = await imRpc(64, Buffer.concat(ids.map(id => pbB(1, id))), ctx);
    for (const it of r.inner.filter(e => e.f === 1 && e.buf)) {
      const w = decodeFields(it.buf);
      const cb = w.find(x => x.f === 2 && x.wt === 2)?.buf;
      if (!cb) continue;
      const c = parseChatObj(decodeFields(cb));
      if (c) map.set(c.chatId, c);
    }
  }
  return map;
}

async function resolveChatTarget(input, ctx, { forWrite = false, pages = 5 } = {}) {
  const s = String(input || '').trim();
  if (!s) throw new ImError('MISSING_CHAT', '请提供 chatId 或群名/单聊名');
  if (/^\d{15,20}$/.test(s)) {
    const infoMap = await fetchChatsByIds([s], ctx).catch(() => new Map());
    return { chatId: s, info: infoMap.get(s) || null, matchedBy: 'chatId' };
  }
  const low = s.toLowerCase();
  if (['self', 'me', 'myself', '自聊', '文件传输助手', '我'].includes(low)) {
    const myId = await getMyUserId(ctx);
    const inner = Buffer.concat([pbV(1, 1), pbB(2, myId), pbB(6, myId), pbB(16, randCid())]);
    const r = await imRpc(13, inner, ctx);
    const chatWrap = r.inner.find(x => x.f === 1 && x.buf);
    let chatObj = chatWrap ? parseChatObj(decodeFields(chatWrap.buf)) : null;
    if (!chatObj && chatWrap) {
      const subB = decodeFields(chatWrap.buf).find(x => x.f === 2 && x.wt === 2)?.buf;
      if (subB) chatObj = parseChatObj(decodeFields(subB));
    }
    if (chatObj?.chatId) return { chatId: chatObj.chatId, info: chatObj, matchedBy: 'self' };
    throw new ImError('SELF_CHAT_FAIL', '未能获取自聊会话 ID');
  }

  // Search in recent chats
  let res = await searchChats(s, ctx, { pages, limit: 50 });
  let exact = res.items.filter(c => (c.name || '') === s);
  if (!exact.length) exact = res.items.filter(c => (c.name || '').toLowerCase() === low);
  if (exact.length === 1) return { chatId: exact[0].chatId, info: exact[0], matchedBy: 'name' };

  const candidates = (exact.length ? exact : res.items).slice(0, 12).map(c => ({ chatId: c.chatId, name: c.name, type: c.type, memberCount: c.memberCount }));
  if (candidates.length === 1 && !exact.length && !forWrite) {
    return { chatId: candidates[0].chatId, info: candidates[0], matchedBy: 'uniquePartialName' };
  }
  if (!candidates.length) {
    throw new ImError('CHAT_NOT_FOUND', `未在最近会话（已扫描约 ${res.pagesFetched} 页）中找到名称包含「${s}」的会话`, {
      hint: '可加大 --pages 扫描更多会话，或用 fls im search "<关键词>" --type chat 全局搜索群聊，或直接传 chatId。',
      query: s,
    });
  }
  if (exact.length === 0) {
    throw new ImError('AMBIGUOUS_CHAT', `未找到精确同名的会话「${s}」（找到 ${candidates.length} 个名称相近的会话）。为防止误发，写操作不会自动猜测目标，请从 candidates 中确认后改用精确群名或 chatId 重试`, {
      candidates, exactMatch: false, query: s,
      hint: '从 candidates 里挑出正确会话，把它的 chatId 作为目标重发',
    });
  }
  throw new ImError('AMBIGUOUS_CHAT', `名称「${s}」匹配到多个同名会话，请改用明确的 chatId 指定，未执行任何操作`, { candidates, exactMatch: true, query: s });
}

async function fetchMessagesByPositions(chatId, positions, ctx) {
  if (!positions.length) return [];
  const parts = [pbB(1, chatId)];
  for (const p of positions) parts.push(pbV(2, p));
  parts.push(pbV(3, 1), pbV(6, 1), pbV(7, 2), pbV(12, 1));
  const r = await imRpc(43, Buffer.concat(parts), ctx);
  const msgs = parseWrappedMsgs(r.inner.filter(e => e.f === 1 && e.buf));
  return msgs.map(({ mf }) => {
    try {
      return decodeMessageFromMf(mf, ctx.baseOrigin);
    } catch (e) {
      return {
        messageId: strF(mf, 1), position: numF(mf, 13), type: MSG_TYPES[numF(mf, 2)] || 'unknown',
        senderId: strF(mf, 3), tsMs: numF(mf, 4) ? numF(mf, 4) * 1000 : null, partial: true,
      };
    }
  });
}

async function locateBoundaryByTime(chatId, targetMs, maxPos, mode, ctx) {
  const targetSec = Math.floor(targetMs / 1000);
  let lo = 0;
  let hi = Math.max(maxPos + 20, 30);

  for (let iter = 0; iter < 16 && hi - lo > 80; iter++) {
    const probes = [];
    for (let i = 1; i <= 15; i++) {
      const p = Math.floor(lo + ((hi - lo) * i) / 16);
      if (!probes.includes(p)) probes.push(p);
    }
    if (!probes.length) break;
    const msgs = await fetchMessagesByPositions(chatId, probes, ctx).catch(() => []);
    const pts = msgs.filter(m => m.tsMs).map(m => ({ pos: m.position, ts: Math.floor(m.tsMs / 1000) })).sort((a, b) => a.pos - b.pos);
    if (!pts.length) {
      hi = Math.max(lo + 1, Math.floor((lo + hi) / 2));
      continue;
    }
    if (mode === 'firstGte') {
      const idx = pts.findIndex(p => p.ts >= targetSec);
      if (idx === -1) lo = pts[pts.length - 1].pos + 1;
      else {
        const prevLo = idx > 0 ? pts[idx - 1].pos + 1 : lo;
        lo = Math.max(lo, prevLo);
        hi = Math.min(hi, pts[idx].pos);
        if (hi < lo) hi = lo;
      }
    } else {
      let idx = -1;
      for (let i = 0; i < pts.length; i++) if (pts[i].ts <= targetSec) idx = i;
      if (idx === -1) hi = pts[0].pos - 1;
      else {
        hi = idx < pts.length - 1 ? pts[idx + 1].pos - 1 : hi;
        lo = Math.max(lo, pts[idx].pos);
        if (lo > hi) lo = hi;
      }
    }
  }
  return { lo, hi };
}

async function fetchRangeDense(chatId, startP, endP, ctx, concurrency = 4, maxFetch = 50000) {
  const s = Math.max(0, Math.floor(startP));
  let e = Math.max(s, Math.floor(endP));
  if (e - s + 1 > maxFetch) e = s + maxFetch - 1;
  const batches = [];
  for (let p = s; p <= e; p += 200) {
    batches.push(Array.from({ length: Math.min(200, e - p + 1) }, (_, i) => p + i));
  }
  const t0 = Date.now();
  const failedBatches = [];
  const chunks = await poolMap(batches, concurrency, async (batch, idx) => {
    try { return await fetchMessagesByPositions(chatId, batch, ctx); }
    catch (err) {
      if (err && (err.code === 'AUTH_EXPIRED' || err.code === 'NO_SESSION')) throw err;
      failedBatches.push({ idx, batch, err: String(err?.message || err) });
      return [];
    }
  });
  // Retry failed batches sequentially once so transient network/rate-limit hiccups do not silently drop messages
  let stillFailed = 0;
  const retriedChunks = [];
  for (const f of failedBatches) {
    try {
      const got = await fetchMessagesByPositions(chatId, f.batch, ctx);
      retriedChunks.push(got);
    } catch (err) {
      if (err && (err.code === 'AUTH_EXPIRED' || err.code === 'NO_SESSION')) throw err;
      stillFailed++;
      if (!lastFetchErrors.length) lastFetchErrors.push(String(err?.message || err));
      retriedChunks.push([]);
    }
  }
  lastFetchFailedBatches = stillFailed;
  const flat = [...chunks.flat(), ...retriedChunks.flat()];
  const seen = new Map();
  for (const m of flat) if (m.position !== null && m.position !== undefined) seen.set(m.position, m);
  const all = [...seen.values()].sort((a, b) => a.position - b.position);
  return {
    messages: all, batchesCount: batches.length, fetchMs: Date.now() - t0,
    windowStart: s, windowEnd: e, scannedPositions: e - s + 1, failedBatches: stillFailed,
  };
}

async function enrichMessages(messages, ctx, flags) {
  const myId = await getMyUserId(ctx).catch(() => null);
  if (flags['no-senders'] || flags.noSenders) return messages;
  const ids = [...new Set(messages.map(m => m.senderId).filter(Boolean))];
  const nameMap = await resolveUserNames(ids, ctx);
  for (const m of messages) {
    const info = nameMap.get(m.senderId);
    if (info) { m.senderName = info.name; if (info.isBot) m.senderIsBot = true; }
    else if (m.senderId === myId) m.senderName = '我';
  }
  return messages;
}

function filterMessageFlags(messages, flags) {
  const includeRecalled = !!flags['include-recalled'];
  const includeSystem = !!flags['include-system'];
  const typesArg = flags.types ? String(flags.types).split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : null;
  let filteredSystem = 0, filteredRecalled = 0;
  const out = [];
  for (const m of messages) {
    if (m.recalled && !includeRecalled) { filteredRecalled++; continue; }
    if (m.type === 'system' && !includeSystem) { filteredSystem++; continue; }
    if (typesArg && typesArg.length) {
      const t = m.type.toLowerCase();
      if (!typesArg.some(w => t === w || (w === 'media_all' && (m.mediaKey || (m.imageKeys && m.imageKeys.length) || (m.mediaKeys && m.mediaKeys.length))) || (w === 'pic' && t === 'image'))) continue;
    }
    out.push(m);
  }
  return { messages: out, filteredSystem, filteredRecalled };
}

async function imHistory(posArgs, flags, ctx) {
  const chatInput = posArgs[0] || flags['chat-id'] || flags.chat || flags.chatId;
  const target = await resolveChatTarget(chatInput, ctx, { forWrite: false });
  const chatId = target.chatId;
  const infoMap = await fetchChatsByIds([chatId], ctx).catch(() => new Map());
  const chatInfo = infoMap.get(chatId) || target.info || {};
  let maxPos = chatInfo.lastMessagePosition;
  if (maxPos === null || maxPos === undefined || maxPos < 0) {
    // Fallback binary search maxPos
    let a = 0, b = 1024;
    while (b < 50_000_000) {
      const probe = await fetchMessagesByPositions(chatId, [b], ctx);
      if (!probe.length) break;
      a = b; b *= 4;
    }
    while (b - a > 1) { const mid = (a + b) >> 1; if ((await fetchMessagesByPositions(chatId, [mid], ctx)).length) a = mid; else b = mid; }
    maxPos = a;
  }

  const hasRange = flags.from !== undefined || flags.to !== undefined || flags.start !== undefined || flags.end !== undefined || flags['after-time'] !== undefined;
  const fromMs = flags.from !== undefined ? parseTimeInput(flags.from, false) : (flags.start !== undefined ? parseTimeInput(flags.start, false) : null);
  const toMs = flags.to !== undefined ? parseTimeInput(flags.to, true) : (flags.end !== undefined ? parseTimeInput(flags.end, true) : null);
  const concurrency = Math.min(12, Math.max(1, Number(flags.concurrency || 4)));

  let rawMessages = [];
  let mode = 'range';
  let rangeInfo = null;

  const maxFetch = Math.max(200, Number(flags['max-fetch'] || 50000));
  let failedBatchesTotal = 0;
  let hasMoreOlder = false;
  let hasMoreNewer = false;
  let scanPartial = false;
  const preBEnd = (toMs !== null && fromMs === null) ? await locateBoundaryByTime(chatId, toMs, maxPos, 'lastLte', ctx) : null;
  const bEnd = preBEnd || { hi: maxPos + 5 };

  if (hasRange || flags['before-pos'] !== undefined || flags['after-pos'] !== undefined || flags.cursor !== undefined) {
    if (flags['before-pos'] !== undefined || flags.cursor !== undefined || flags['after-pos'] !== undefined) {
      mode = 'cursor';
      const limit = Math.min(5000, Math.max(1, Number(flags.limit || 20)));
      if (flags['after-pos'] !== undefined) {
        const afterPos = Number(flags['after-pos']);
        if (!Number.isFinite(afterPos) || afterPos < 0) throw new ImError('BAD_ARG', '--after-pos 需为非负整数 position');
        const endPos = Math.min(maxPos + 5, Math.floor(afterPos) + Math.ceil(limit * 1.6) + 100);
        const dense = await fetchRangeDense(chatId, Math.floor(afterPos), endPos, ctx, concurrency);
        failedBatchesTotal = dense.failedBatches || 0;
        const all = dense.messages.filter(m => m.position !== null && m.position > afterPos).sort((a, b) => a.position - b.position);
        hasMoreNewer = all.length > limit || endPos < maxPos;
        rawMessages = all.slice(0, limit);
        rangeInfo = { afterPosExclusive: afterPos, windowEndPos: endPos, scannedPositions: dense.scannedPositions };
      } else {
        const endPos = Number(flags['before-pos'] ?? flags.cursor);
        if (!Number.isFinite(endPos) || endPos < 0) throw new ImError('BAD_ARG', '--before-pos 需为非负整数 position');
        const startPos = Math.max(0, Math.floor(endPos) - Math.ceil(limit * 1.6) - 50);
        const dense = await fetchRangeDense(chatId, startPos, Math.floor(endPos), ctx, concurrency);
        failedBatchesTotal = dense.failedBatches || 0;
        const all = dense.messages.filter(m => m.position !== null && m.position < endPos).sort((a, b) => b.position - a.position);
        hasMoreOlder = all.length > limit || startPos > 0;
        rawMessages = all.slice(0, limit).sort((a, b) => a.position - b.position);
        rangeInfo = { startPos, endPosExclusive: endPos, scannedPositions: dense.scannedPositions };
      }
      scanPartial = failedBatchesTotal > 0;
    } else if (fromMs === null && toMs !== null) {
      mode = 'range';
      const wantLimit = flags.limit !== undefined && Number(flags.limit) > 0 ? Number(flags.limit) : null;
      const hi = Math.min(maxPos + 5, Math.floor(bEnd.hi) + 150);
      let curHi = hi;
      const collectedMap = new Map();
      const pageSpan = 2000;
      let scannedTotal = 0;
      while (curHi > 0 && scannedTotal < maxFetch) {
        const lo = Math.max(0, curHi - pageSpan);
        const dense = await fetchRangeDense(chatId, lo, curHi, ctx, concurrency, curHi - lo);
        scannedTotal += curHi - lo;
        failedBatchesTotal += dense.failedBatches || 0;
        for (const m of dense.messages) if (m.tsMs !== null && m.tsMs <= toMs) collectedMap.set(m.position, m);
        curHi = lo;
        if (wantLimit && collectedMap.size >= Math.ceil(wantLimit * 1.5) + 20) break;
      }
      rawMessages = [...collectedMap.values()].sort((a, b) => a.position - b.position);
      hasMoreOlder = curHi > 0 && scannedTotal >= maxFetch;
      scanPartial = hasMoreOlder || failedBatchesTotal > 0;
      rangeInfo = { startPos: curHi, endPos: hi, scannedPositions: scannedTotal, failedBatches: failedBatchesTotal };
    } else {
      const fMs = fromMs ?? 0;
      const tMsLocal = toMs ?? (Date.now() + 24 * 3600 * 1000);
      const t0 = Date.now();
      const bStart = fromMs !== null ? await locateBoundaryByTime(chatId, fMs, maxPos, 'firstGte', ctx) : { lo: 0, hi: 0 };
      const startP = fromMs !== null ? Math.max(0, bStart.lo - 150) : 0;
      const bEnd2 = toMs !== null ? await locateBoundaryByTime(chatId, tMsLocal, maxPos, 'lastLte', ctx) : { hi: maxPos + 5 };
      const endP = Math.min(maxPos + 5, (toMs !== null ? bEnd2.hi : maxPos) + 150);
      const locateMs = Date.now() - t0;
      const sliceSize = Math.min(50000, maxFetch);
      const collectedMap = new Map();
      let curS = startP;
      let scannedTotal = 0;
      let slices = 0;
      while (curS <= endP && scannedTotal < maxFetch) {
        const sliceEnd = Math.min(endP, curS + sliceSize - 1);
        const dense = await fetchRangeDense(chatId, curS, sliceEnd, ctx, concurrency, sliceSize);
        for (const m of dense.messages) collectedMap.set(m.position, m);
        failedBatchesTotal += dense.failedBatches || 0;
        scannedTotal += dense.scannedPositions || (sliceEnd - curS + 1);
        slices++;
        curS = sliceEnd + 1;
      }
      hasMoreNewer = curS <= endP;
      rawMessages = [...collectedMap.values()].filter(m => m.tsMs !== null && m.tsMs >= fMs && m.tsMs <= tMsLocal).sort((a, b) => a.position - b.position);
      scanPartial = hasMoreNewer || failedBatchesTotal > 0;
      rangeInfo = {
        startPos: startP, endPos: endP, scannedPositions: scannedTotal, slices,
        locateMs, totalMs: Date.now() - t0,
      };
    }
  } else {
    mode = 'latest';
    const limit = Math.min(5000, Math.max(1, Number(flags.limit || 20)));
    let endPos = maxPos + 1;
    const collected = [];
    let totalScanned = 0;
    while (collected.length < limit && endPos > 0 && totalScanned < 20000) {
      const span = Math.max(limit - collected.length + 10, 80);
      const s = Math.max(0, endPos - span);
      const batch = Array.from({ length: endPos - s }, (_, i) => s + i);
      const got = await fetchMessagesByPositions(chatId, batch, ctx);
      const filtered = got.filter(m => m.position !== null && m.position < endPos);
      collected.push(...filtered);
      totalScanned += batch.length;
      endPos = s;
      if (s === 0) break;
    }
    const uniq = new Map();
    for (const m of collected) uniq.set(m.position, m);
    rawMessages = [...uniq.values()].sort((a, b) => a.position - b.position);
    const { messages: fm, filteredSystem, filteredRecalled } = filterMessageFlags(rawMessages, flags);
    const tail = fm.slice(-limit);
    await enrichMessages(tail, ctx, flags);
    let final = flags.desc ? [...tail].reverse() : tail;
    if (flags['download-media']) final = await downloadMediaForMessages(final, flags['out-dir'] || flags.outDir || path.join(os.homedir(), 'Downloads', 'fls-im-media'), ctx);
    const chatTitle = chatInfo.name || target.info?.name || null;
    const posList = final.map(m => m.position).filter(n => typeof n === 'number');
    const minP = posList.length ? Math.min(...posList) : null;
    const hasOlder = fm.length > limit || endPos > 0;
    const pagination = minP !== null && hasOlder ? { beforePos: minP } : {};
    return {
      ok: true, mode, chatId, chatName: chatTitle, timezone: activeTimeZone,
      limit, count: final.length, returned: final.length, filteredSystem, filteredRecalled,
      fromTime: fromMs ? fmtLocalTime(fromMs) : null,
      toTime: toMs ? fmtLocalTime(toMs) : null,
      ...(Object.keys(pagination).length ? { hasMore: true, pagination, nextBeforePos: pagination.beforePos } : {}),
      ...(flags['download-media'] ? { mediaStats: summarizeMediaDownloads(final) } : {}),
      messages: final,
    };
  }

  const { messages: fm, filteredSystem, filteredRecalled } = filterMessageFlags(rawMessages, flags);
  await enrichMessages(fm, ctx, flags);
  let final = flags.desc ? [...fm].reverse() : fm;
  let truncated = false;
  if (flags.limit !== undefined && Number(flags.limit) > 0 && final.length > Number(flags.limit)) {
    final = final.slice(0, Number(flags.limit));
    truncated = true;
  }
  if (flags['download-media']) final = await downloadMediaForMessages(final, flags['out-dir'] || flags.outDir || path.join(os.homedir(), 'Downloads', 'fls-im-media'), ctx);
  const posList = final.map(m => m.position).filter(n => typeof n === 'number');
  const minP = posList.length ? Math.min(...posList) : null;
  const maxP = posList.length ? Math.max(...posList) : null;
  const pagination = {};
  if (minP !== null && (hasMoreOlder || (truncated && flags.desc))) pagination.beforePos = minP;
  if (maxP !== null && (hasMoreNewer || (truncated && !flags.desc && mode !== 'cursor'))) pagination.afterPos = maxP;
  const hasMoreAny = Object.keys(pagination).length > 0;

  return {
    ok: true, mode, chatId, chatName: chatInfo.name || target.info?.name || null, timezone: activeTimeZone,
    fromTime: fromMs !== null ? fmtLocalTime(fromMs) : null,
    toTime: toMs !== null ? fmtLocalTime(toMs) : null,
    count: final.length, returned: final.length, truncated,
    partial: scanPartial,
    ...(failedBatchesTotal ? { failedBatches: failedBatchesTotal } : {}),
    ...(hasMoreAny ? { hasMore: true, pagination } : {}),
    ...(pagination.beforePos !== undefined ? { nextBeforePos: pagination.beforePos } : {}),
    ...(pagination.afterPos !== undefined ? { nextAfterPos: pagination.afterPos } : {}),
    filteredSystem, filteredRecalled,
    ...(rangeInfo ? { scan: rangeInfo, rangeInfo } : {}),
    ...(flags['download-media'] ? { mediaStats: summarizeMediaDownloads(final) } : {}),
    ...(scanPartial ? {
      hint: [
        failedBatchesTotal ? ('有 ' + failedBatchesTotal + ' 个拉取批次重试后仍失败，结果可能缺少少量消息，可直接重试该命令') : '',
        hasMoreNewer ? '区间尾部超出单次 --max-fetch 扫描位置上限，可使用返回的 pagination.afterPos 传 --after-pos 继续向后拉取（或调大 --max-fetch / 缩小时间段）' : '',
        hasMoreOlder && mode !== 'cursor' ? '更前面的历史超出单次 --max-fetch 扫描位置上限，可使用返回的 pagination.beforePos 传 --before-pos 继续向前拉取（或调大 --max-fetch / 缩小时间段）' : '',
      ].filter(Boolean).join('；'),
    } : {}),
    messages: final,
  };
}

function summarizeMediaDownloads(messages) {
  let downloaded = 0, failed = 0;
  for (const m of messages || []) {
    if (Array.isArray(m.localMedia)) {
      for (const item of m.localMedia) { if (item.ok) downloaded++; else failed++; }
    }
  }
  return { downloaded, failed };
}

async function downloadOneMedia(msg, outDir, ctx) {
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const key = msg.mediaKey || msg.imageKey || msg.fileKey;
  if (!key || !msg.messageId) throw new ImError('NO_MEDIA', '该消息没有可下载的图片或文件 key');
  const chatId = msg.chatId || msg.chat_id || ctx.currentChatId || '';
  const url = `${fileBaseUrl(ctx)}/download/messages/${msg.messageId}/keys/${encodeURIComponent(key)}?chat_id=${chatId}&scene=1`;
  const r = await fetch(url, { headers: { 'Cookie': ctx.cookieHeaderFor(url), 'Referer': ctx.baseOrigin + '/next/messenger/', 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(60000) });
  ctx.updateCookiesFromResponse?.(url, r);
  if (r.status !== 200) {
    const t = await r.text().catch(() => '');
    throw new ImError('MEDIA_DL_' + r.status, `媒体下载失败 (HTTP ${r.status}): ${t.slice(0, 120)}`, { messageId: msg.messageId });
  }
  const buf = Buffer.from(await r.arrayBuffer());
  const ct = (r.headers.get('content-type') || '').split(';')[0].trim();
  let fileName = msg.fileName || '';
  fileName = fileName.replace(/[\\/:*?"<>|\n\r]/g, '_').slice(0, 120);
  if (!fileName) {
    const extMap = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/jpg': '.jpg' };
    const ext = extMap[ct] || (ct.startsWith('image/') ? '.' + ct.split('/')[1] : '.bin');
    fileName = `${msg.messageId}_${String(key).slice(0, 24)}${ext}`;
  }
  const extName = path.extname(fileName);
  const baseName = extName ? fileName.slice(0, fileName.length - extName.length) : fileName;
  const stem = `${msg.messageId.slice(-6)}_${baseName}`.slice(0, 140);
  const filePath = path.join(outDir, stem + extName.slice(0, 10));
  fs.writeFileSync(filePath, buf, { mode: 0o600 });
  return { path: filePath, bytes: buf.length, contentType: ct };
}

function messageMediaKeys(m) {
  return [...new Set([
    m.mediaKey,
    ...((Array.isArray(m.mediaKeys) && m.mediaKeys.length) ? m.mediaKeys : []),
    ...((Array.isArray(m.imageKeys) && m.imageKeys.length) ? m.imageKeys : []),
    m.imageKey, m.fileKey,
  ].filter(Boolean))];
}

function moveFileSafe(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try { fs.renameSync(src, dest); }
  catch (e) {
    if (e.code === 'EXDEV' || e.code === 'EPERM' || e.code === 'EBUSY') {
      fs.copyFileSync(src, dest);
      try { fs.unlinkSync(src); } catch {}
    } else throw e;
  }
}

async function downloadMediaForMessages(messages, outDir, ctx) {
  const out = messages.map(m => ({ ...m }));
  const tasks = [];
  out.forEach((m, idx) => {
    for (const key of messageMediaKeys(m)) tasks.push({ idx, key });
  });
  if (!tasks.length) return out;
  const downloaded = await poolMap(tasks, 4, async t => {
    try {
      const m = out[t.idx];
      const dl = await downloadOneMedia({ ...m, mediaKey: t.key, imageKey: undefined, fileName: t.key === m.mediaKey ? m.fileName : undefined }, outDir, ctx);
      return { idx: t.idx, key: t.key, ok: true, path: dl.path, bytes: dl.bytes, contentType: dl.contentType };
    } catch (e) {
      return { idx: t.idx, key: t.key, ok: false, error: String(e.message || e) };
    }
  });
  const byIdx = new Map();
  for (const d of downloaded) {
    if (!byIdx.has(d.idx)) byIdx.set(d.idx, []);
    byIdx.get(d.idx).push(d);
  }
  for (const [idx, list] of byIdx) {
    const oks = list.filter(d => d.ok);
    const fails = list.filter(d => !d.ok);
    out[idx].localMedia = list.map(({ idx: _i, key, ...rest }) => ({ key, ...rest }));
    if (oks.length) {
      out[idx].localPath = oks[0].path;
      out[idx].localPaths = oks.map(d => d.path);
      out[idx].localBytes = oks[0].bytes;
    }
    if (fails.length) out[idx].downloadError = fails.map(f => f.error).join('; ');
  }
  return out;
}

async function fetchMessagesByIds(messageIds, ctx) {
  const out = new Map();
  for (let i = 0; i < messageIds.length; i += 50) {
    const chunk = messageIds.slice(i, i + 50);
    const r = await imRpc(8, Buffer.concat(chunk.map(id => pbB(1, id))), ctx);
    for (const mf of parseMapMessages(r.inner, 1)) {
      const m = decodeMessageFromMf(mf, ctx.baseOrigin);
      if (m.messageId) out.set(m.messageId, m);
    }
  }
  return out;
}

async function uploadImageFile(filePath, ctx) {
  const buf = fs.readFileSync(filePath);
  const name = path.basename(filePath);
  const mime = guessMime(name, 'image');
  const base = `${fileBaseUrl(ctx)}/upload`;
  const hdrs = (url, ct) => ({
    'Cookie': ctx.cookieHeaderFor(url), 'Referer': ctx.baseOrigin + '/next/messenger/', 'Origin': ctx.baseOrigin, 'User-Agent': UA,
    'x-lgw-terminal-type': '2', 'x-lgw-os-type': '3', 'x-lsc-bizid': '1', 'x-lsc-version': '1',
    'x-source': 'web', 'x-web-version': '8.11.0', 'x-appId': '161471', 'locale': 'zh-CN',
    ...(ct ? { 'Content-Type': ct } : {}),
  });
  const rawFetch = async (url, body, ct) => {
    let lastE = null;
    for (let a = 0; a < 3; a++) {
      try {
        const r = await fetch(url, { method: 'POST', headers: hdrs(url, ct), body, signal: AbortSignal.timeout(60000) });
        ctx.updateCookiesFromResponse?.(url, r);
        const ab = Buffer.from(await r.arrayBuffer());
        if (r.status === 429 || r.status >= 500) { lastE = new ImError('UPLOAD_HTTP_' + r.status, `上传失败 HTTP ${r.status}: ${ab.toString('utf8').slice(0, 120)}`); await sleep(500 * (a + 1)); continue; }
        return { status: r.status, buf: ab };
      } catch (e) { lastE = e; await sleep(500 * (a + 1)); }
    }
    throw lastE;
  };

  const cRes = await rawFetch(base + '/create', Buffer.concat([pbV(3, 2), pbB(5, name), pbV(6, buf.length)]), 'application/x-protobuf');
  const uploadId = strF(decodeFields(cRes.buf), 1);
  if (cRes.status !== 200 || !uploadId) throw new ImError('IMG_CREATE_FAIL', `图片上传初始化失败 (HTTP ${cRes.status})`);

  const CHUNK = 4 * 1024 * 1024;
  const partIds = [];
  const partCrcs = [];
  for (let n = 0, start = 0; start < buf.length || n === 0; n++, start += CHUNK) {
    const slice = buf.subarray(start, Math.min(start + CHUNK, buf.length));
    const endOffset = Math.min((n + 1) * CHUNK, buf.length);
    const pUrl = `${base}/part?upload_id=${uploadId}&part_id=${n + 1}&offset=${endOffset}`;
    const pRes = await rawFetch(pUrl, slice, 'application/octet-stream');
    const pf = decodeFields(pRes.buf);
    const crc = vF(pf, 2);
    if (pRes.status !== 200 || crc === null) throw new ImError('IMG_PART_FAIL', `图片分片上传失败 part=${n + 1} (HTTP ${pRes.status})`);
    partIds.push(n + 1);
    partCrcs.push(crc);
    if (buf.length === 0) break;
  }
  const partMap = partIds.map((pid, i) => pbB(3, Buffer.concat([pbV(1, pid), pbV(2, partCrcs[i])])));
  const compBody = Buffer.concat([pbB(1, uploadId), pbV(2, 2), ...partMap, pbB(4, name), pbB(5, mime)]);
  const rcomp = await rawFetch(base + '/complete', compBody, 'application/x-protobuf');
  const cf = decodeFields(rcomp.buf);
  const code = numF(cf, 1);
  const finalKey = strF(cf, 2);
  if (rcomp.status !== 200 || code !== 0 || !finalKey) throw new ImError('IMG_COMPLETE_FAIL', `图片上传完成失败: code=${code}, status=${rcomp.status}`);
  return { imageKey: finalKey, size: buf.length, name, mime };
}

async function uploadFileForChat(filePath, ctx) {
  const buf = fs.readFileSync(filePath);
  const name = path.basename(filePath);
  const mime = guessMime(name, 'file');
  const base = `${fileBaseUrl(ctx)}/upload`;
  const hdrs = (url, ct) => ({
    'Cookie': ctx.cookieHeaderFor(url), 'Referer': ctx.baseOrigin + '/next/messenger/', 'Origin': ctx.baseOrigin, 'User-Agent': UA,
    'x-lgw-terminal-type': '2', 'x-lgw-os-type': '3', 'x-lsc-bizid': '1', 'x-lsc-version': '1',
    'x-source': 'web', 'x-web-version': '8.11.0', 'x-appId': '161471', 'locale': 'zh-CN',
    ...(ct ? { 'Content-Type': ct } : {}),
  });
  const rawFetch = async (url, body, ct) => {
    let lastE = null;
    for (let a = 0; a < 3; a++) {
      try {
        const r = await fetch(url, { method: 'POST', headers: hdrs(url, ct), body, signal: AbortSignal.timeout(90000) });
        ctx.updateCookiesFromResponse?.(url, r);
        const ab = Buffer.from(await r.arrayBuffer());
        if (r.status === 429 || r.status >= 500) { lastE = new ImError('UPLOAD_HTTP_' + r.status, `上传失败 HTTP ${r.status}`); await sleep(500 * (a + 1)); continue; }
        return { status: r.status, buf: ab };
      } catch (e) { lastE = e; await sleep(500 * (a + 1)); }
    }
    throw lastE;
  };
  const cRes = await rawFetch(base + '/create', Buffer.concat([pbV(3, 1), pbB(5, name), pbV(6, buf.length)]), 'application/x-protobuf');
  const uploadId = strF(decodeFields(cRes.buf), 1);
  if (cRes.status !== 200 || !uploadId) throw new ImError('FILE_CREATE_FAIL', `文件上传初始化失败 (HTTP ${cRes.status})`);

  const CHUNK = 4 * 1024 * 1024;
  const partIds = [], partCrcs = [];
  for (let n = 0, start = 0; start < buf.length; n++, start += CHUNK) {
    const slice = buf.subarray(start, Math.min(start + CHUNK, buf.length));
    const endOffset = Math.min((n + 1) * CHUNK, buf.length);
    const pUrl = `${base}/part?upload_id=${uploadId}&part_id=${n + 1}&offset=${endOffset}`;
    const pRes = await rawFetch(pUrl, slice, 'application/octet-stream');
    const crc = vF(decodeFields(pRes.buf), 2);
    if (pRes.status !== 200 || crc === null) throw new ImError('FILE_PART_FAIL', `文件分片上传失败 part=${n + 1}`);
    partIds.push(n + 1); partCrcs.push(crc);
  }
  const partMap = partIds.map((pid, i) => pbB(3, Buffer.concat([pbV(1, pid), pbV(2, partCrcs[i])])));
  const rcomp = await rawFetch(base + '/complete', Buffer.concat([pbB(1, uploadId), pbV(2, 1), ...partMap, pbB(4, name), pbB(5, mime)]), 'application/x-protobuf');
  const cf = decodeFields(rcomp.buf);
  const code = numF(cf, 1);
  const fileKey = strF(cf, 2);
  if (rcomp.status !== 200 || code !== 0 || !fileKey) throw new ImError('FILE_COMPLETE_FAIL', `文件上传完成失败 code=${code} status=${rcomp.status}`);
  return { fileKey, size: buf.length, name, mime };
}

function guessMime(name, kind = 'file') {
  const ext = (path.extname(name || '').toLowerCase() || '').slice(1);
  const map = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml',
    csv: 'text/csv', txt: 'text/plain', md: 'text/markdown', json: 'application/json', pdf: 'application/pdf',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    xls: 'application/vnd.ms-excel', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    doc: 'application/msword', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    zip: 'application/zip', mp4: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav',
  };
  return map[ext] || (kind === 'image' ? 'image/png' : 'application/octet-stream');
}

async function sendPutMessage(chatId, type, contentBuf, flags, ctx) {
  const extra = [];
  if (flags['reply-to']) extra.push(pbB(4, String(flags['reply-to'])), pbB(5, String(flags['reply-to'])));
  if (flags.thread) extra.push(pbV(12, 1));
  const inner = Buffer.concat([
    pbV(1, type), pbB(2, contentBuf), pbB(3, chatId), pbB(6, randCid()),
    pbV(7, 1), pbV(8, 1), ...extra,
  ]);
  const t0 = Date.now();
  const r = await imRpc(5, inner, ctx);
  const msgB = r.inner.find(x => x.f === 1 && x.buf)?.buf;
  const mf = msgB ? decodeFields(msgB) : [];
  const messageId = strF(mf, 1);
  const position = numF(mf, 13);
  return { messageId, position, tsMs: numF(mf, 4) ? numF(mf, 4) * 1000 : null, sendMs: Date.now() - t0 };
}

async function imSend(posArgs, flags, ctx) {
  const chatInput = posArgs[0] || flags['chat-id'] || flags.chat;
  const text = flags.text;
  const imgPath = flags.image || (flags.file && /\.(png|jpe?g|webp|gif|bmp)$/i.test(String(flags.file)) && flags['as-image'] ? flags.file : null);
  const filePath = flags.file && !imgPath ? flags.file : flags['file-path'];
  if (!chatInput) throw new ImError('MISSING_CHAT', '请提供目标会话（chatId、精确群名或 self）');
  if (text === undefined && !imgPath && !filePath) throw new ImError('MISSING_CONTENT', '请提供 --text、--image <图片路径> 或 --file <文件路径>（可同时组合）');

  const target = await resolveChatTarget(chatInput, ctx, { forWrite: true });
  const chatId = target.chatId;
  if (flags['dry-run']) {
    const imgFile = imgPath || (flags.image && flags.image !== true ? flags.image : null);
    const flFile = filePath || (flags.file && !imgPath && flags.file !== true ? flags.file : null);
    if (imgFile && !fs.existsSync(String(imgFile))) throw new ImError('NO_FILE', '图片文件不存在: ' + String(imgFile));
    if (flFile && !fs.existsSync(String(flFile))) throw new ImError('NO_FILE', '文件不存在: ' + String(flFile));
    return {
      ok: true, dryRun: true, action: 'im send',
      target: { chatId, chatName: target.info?.name || null, matchedBy: target.matchedBy },
      plan: [
        ...(imgFile ? [{ kind: 'image', file: String(imgFile) }] : []),
        ...(flFile ? [{ kind: 'file', file: String(flFile) }] : []),
        ...(text !== undefined ? [{ kind: 'text', preview: String(text).slice(0, 300), length: String(text).length }] : []),
      ],
      hint: 'dry-run 预演完成：未上传文件、未发送任何消息。确认无误后去掉 --dry-run 执行。',
    };
  }
  const results = [];
  if (imgPath || flags.image) {
    const p = String(imgPath || flags.image);
    if (!fs.existsSync(p)) throw new ImError('NO_FILE', '图片文件不存在: ' + p);
    const up = await uploadImageFile(p, ctx);
    const content = Buffer.concat([pbB(2, up.imageKey), pbB(10, up.imageKey)]);
    const r = await sendPutMessage(chatId, 5, content, flags, ctx);
    results.push({ kind: 'image', imageKey: up.imageKey, ...r });
  }
  if (filePath || (flags.file && !imgPath)) {
    const p = String(filePath || flags.file);
    if (!fs.existsSync(p)) throw new ImError('NO_FILE', '文件不存在: ' + p);
    const up = await uploadFileForChat(p, ctx);
    const content = Buffer.concat([pbB(6, up.fileKey), pbB(11, up.name), pbB(12, up.mime), pbV(13, up.size)]);
    const r = await sendPutMessage(chatId, 3, content, flags, ctx);
    results.push({ kind: 'file', fileKey: up.fileKey, fileName: up.name, ...r });
  }
  if (text !== undefined) {
    const r = await sendPutMessage(chatId, 4, pbB(1, String(text)), flags, ctx);
    results.push({ kind: 'text', ...r });
  }
  return { ok: true, chatId, chatName: target.info?.name || null, sent: results.length, results };
}

function parseReactionSummary(inner) {
  // cmd=24 response inner f1 items per message
  const out = [];
  for (const it of inner.filter(e => e.f === 1 && e.buf)) {
    const w = decodeFields(it.buf);
    const mid = strF(w, 1);
    const reactions = [];
    for (const rItem of w.filter(e => e.f === 2 && e.buf)) {
      const rf = decodeFields(rItem.buf);
      const key = strF(rf, 1);
      const count = numF(rf, 2) || 0;
      const users = [];
      for (const uItem of rf.filter(e => e.f === 5 && e.buf)) {
        const uf = decodeFields(uItem.buf);
        const uid = strF(uf, 1);
        if (uid) users.push(uid);
      }
      if (key) reactions.push({ emoji: key, count, userIds: [...new Set(users)] });
    }
    if (mid) out.push({ messageId: mid, reactions });
  }
  return out;
}

export async function runIm(sub, posArgs, flags, ctx) {
  // ctx: { sessionFile, baseOrigin, cookieHeaderFor, updateCookiesFromResponse, getUserId }
  if (ctx.sessionFile && !fs.existsSync(ctx.sessionFile)) {
    throw new ImError('NO_SESSION', '尚未登录飞书（未找到会话文件），请先运行 fls login 扫码登录' + (flags.profile ? `（当前 profile: ${flags.profile}）` : ''), { hint: '运行 fls login 扫码登录' });
  }
  activeTimeZone = flags.tz ? String(flags.tz) : DEFAULT_TZ;
  if (!isValidTimeZone(activeTimeZone)) throw new ImError('BAD_TZ', `无效时区 --tz: ${flags.tz}（支持 Asia/Shanghai、America/New_York 等 IANA 时区或 +08:00 偏移格式）`);
  ctx.currentChatId = posArgs[0] && /^\d{15,20}$/.test(String(posArgs[0])) ? String(posArgs[0]) : null;

  if (sub === 'chats' || sub === 'list' || sub === 'search-chats' || sub === 'resolve') {
    const query = flags.query || flags.q || (sub === 'search-chats' || sub === 'resolve' ? posArgs[0] : (posArgs[0] || undefined));
    const typeFilter = flags.type === 'group' ? 'group' : flags.type === 'p2p' ? 'p2p' : null;
    const limit = Number(flags.limit || (query ? 20 : 50));
    const pages = Number(flags.pages || (query ? 5 : 3));
    if (query) {
      const r = await searchChats(query, ctx, { pages, typeFilter, limit });
      return { ok: true, query, pagesFetched: r.pagesFetched, count: r.items.length, totalMatched: r.allCount ?? r.items.length, chats: r.items };
    }
    const { chats, pagesFetched } = await pullFeedChats(ctx, { maxPages: pages, pageSize: 50, targetCount: limit });
    const myId = await getMyUserId(ctx);
    const peerIds = chats.filter(c => c.type === 'p2p').map(c => (c.key || '').split(':').find(x => x && x !== myId)).filter(Boolean);
    const nameMap = await resolveUserNames(peerIds, ctx);
    let list = applyP2pNames(chats, nameMap, myId).filter(c => !typeFilter || c.type === typeFilter);
    list = list.slice(0, limit);
    return { ok: true, pagesFetched, count: list.length, chats: list };
  }

  if (sub === 'info') {
    const input = posArgs[0] || flags['chat-id'] || flags.chat;
    const t = await resolveChatTarget(input, ctx);
    const map = await fetchChatsByIds([t.chatId], ctx);
    const info = map.get(t.chatId) || t.info || { chatId: t.chatId };
    const out = { ...info };
    if (out.type === 'p2p' && !out.name) {
      const myId = await getMyUserId(ctx);
      const peerId = (out.key || '').split(':').find(x => x && x !== myId) || myId;
      const nm = await resolveUserNames([peerId], ctx);
      if (nm.has(peerId)) out.name = nm.get(peerId).name + (nm.get(peerId).isBot ? '（机器人）' : '');
    }
    if (out.key) delete out.key;
    return { ok: true, chat: out };
  }

  if (sub === 'members') {
    const input = posArgs[0] || flags['chat-id'] || flags.chat;
    const t = await resolveChatTarget(input, ctx);
    const limit = Number(flags.limit || 200);
    const members = [];
    let cursor = 0;
    let pages = 0;
    while (members.length < limit && pages < 30) {
      const parts = [pbB(1, t.chatId), pbV(2, 1), pbV(5, Math.min(100, limit - members.length))];
      if (cursor) parts.push(pbV(3, cursor));
      const r = await imRpc(44, Buffer.concat(parts), ctx);
      pages++;
      const got = [];
      for (const it of r.inner.filter(e => e.f === 1 && e.buf)) {
        const w = decodeFields(it.buf);
        const cb = w.find(x => x.f === 2 && x.wt === 2)?.buf;
        if (!cb || cb.length < 40) continue;
        const info = parseChatterFromCh(cb);
        if (info) got.push(info);
      }
      if (!got.length) break;
      for (const g of got) { g.type = g.isBot ? 'bot' : 'user'; delete g.type; if (!members.some(m => m.id === g.id)) members.push(g); }
      const nextCursor = numF(r.inner, 5) ?? numF(r.inner, 6);
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }
    return { ok: true, chatId: t.chatId, chatName: t.info?.name || null, count: members.length, members };
  }

  if (sub === 'history' || sub === 'read-history') {
    return imHistory(posArgs, flags, ctx);
  }

  if (sub === 'read' || sub === 'mget') {
    const idsArg = posArgs.length ? posArgs : String(flags.ids || flags['message-id'] || flags.id || '').split(',').filter(Boolean);
    const ids = idsArg.flatMap(s => String(s).split(',')).map(s => s.trim()).filter(Boolean);
    if (!ids.length) throw new ImError('MISSING_ARG', '请提供 messageId（多个用空格或逗号分隔）');
    const map = await fetchMessagesByIds(ids, ctx);
    const list = ids.map(id => map.get(id) || { messageId: id, notFound: true }).filter(m => flags['include-recalled'] || !m.recalled || m.notFound);
    await enrichMessages(list.filter(m => !m.notFound), ctx, flags);
    return { ok: true, count: list.length, messages: list };
  }

  if (sub === 'send' || sub === 'push') {
    const chatInput = posArgs[0] || flags['chat-id'] || flags.chat;
    if (chatInput && (flags.post || flags.rich || flags.card || flags.segments || flags.title)) {
      if (flags.text === undefined && !flags.segments && !flags.title) throw new ImError('MISSING_CONTENT', '请提供 --text、--segments 或 --title');
      const target = await resolveChatTarget(chatInput, ctx, { forWrite: true });
      let segs = null;
      if (flags.segments) segs = typeof flags.segments === 'string' ? parseJsonInput(flags.segments, '--segments') : flags.segments;
      let actions = null;
      if (flags.actions) actions = typeof flags.actions === 'string' ? parseJsonInput(flags.actions, '--actions') : flags.actions;
      if (flags['dry-run']) {
        return {
          ok: true, dryRun: true, action: 'im send', kind: flags.card ? 'card' : 'post',
          target: { chatId: target.chatId, chatName: target.info?.name || null, matchedBy: target.matchedBy },
          preview: {
            title: flags.title || null, text: String(flags.text || '').slice(0, 300),
            segmentsCount: Array.isArray(segs) ? segs.length : (segs ? 1 : 0),
            actionCount: actions && typeof actions === 'object' ? Object.keys(actions).length : 0,
          },
          hint: 'dry-run 预演完成：未发送消息。确认无误后去掉 --dry-run 执行。',
        };
      }
      if (flags.card) {
        const r = await sendCardMessage(target.chatId, { text: flags.text, segments: segs, actions }, ctx);
        return { ok: true, kind: 'card', chatId: target.chatId, ...r };
      }
      const r = await sendRichPostMessage(target.chatId, { text: flags.text, title: flags.title, segments: segs, replyTo: flags['reply-to'] }, ctx);
      return { ok: true, kind: 'post', chatId: target.chatId, ...r };
    }
    return imSend(posArgs, flags, ctx);
  }

  if (sub === 'search' || sub === 'search-messages' || sub === 'search-chats-global' || sub === 'search-users') {
    const query = flags.query !== undefined ? String(flags.query) : (flags.q !== undefined ? String(flags.q) : posArgs.join(' '));
    if (!query && !flags['at-me'] && !flags['at-all'] && !flags.pin && !flags['from-me']) {
      throw new ImError('MISSING_QUERY', '请提供搜索关键词（或用 --at-me 搜 @我的消息、--pin 搜置顶消息）');
    }
    const kind = sub === 'search-chats-global' ? 'chat' : sub === 'search-users' ? 'user' : (flags.type || 'message');
    return universalSearch(query, kind, flags, ctx);
  }

  if (sub === 'edit') {
    const mid = posArgs[0] || flags['message-id'] || flags.id;
    if (!mid) throw new ImError('MISSING_ARG', '请提供 messageId');
    if (flags.text === undefined && !flags.segments && !flags.title) throw new ImError('MISSING_CONTENT', '请提供 --text 或 --segments/--title');
    const asPost = Boolean(flags.post || flags.title || (flags.segments && String(flags.segments).includes('bold')) || flags.rich);
    if (asPost) {
      let segs = flags.segments ? (typeof flags.segments === 'string' ? parseJsonInput(flags.segments, '--segments') : flags.segments) : null;
      const { rt } = buildRichTextBytes({ text: flags.text, segments: segs });
      const content = Buffer.concat([pbB(1, rt), ...(flags.title ? [pbB(2, String(flags.title))] : [])]);
      await imRpc(900010, Buffer.concat([pbV(1, BigInt(String(mid))), pbV(3, 2), pbB(4, content)]), ctx);
      const back = await fetchMessagesByIds([String(mid)], ctx);
      const m = back.get(String(mid));
      const expectedText = String(flags.text ?? '');
    return { ok: true, messageId: String(mid), type: m?.type, text: m?.text, title: m?.title, verified: Boolean(m && m.type === 'text' ? m.text === expectedText : (m && (m.text || m.title))) };
    }
    const { rt } = buildRichTextBytes({ text: String(flags.text) });
    await imRpc(900010, Buffer.concat([pbV(1, BigInt(String(mid))), pbV(3, 4), pbB(4, pbB(1, rt))]), ctx);
    await sleep(400);
    const back = await fetchMessagesByIds([String(mid)], ctx);
    const m = back.get(String(mid));
    const expected = String(flags.text);
    return { ok: true, messageId: String(mid), text: m?.text, verified: Boolean(m && (m.text || '').includes(expected.slice(0, Math.min(expected.length, 30)))) };
  }

  if (sub === 'forward') {
    const mid = posArgs[0] || flags['message-id'] || flags.id || flags.mid;
    const toInput = posArgs[1] || flags.to || flags['to-chat'] || flags['chat-id'];
    if (!mid || !toInput) throw new ImError('MISSING_ARG', '用法: fls im forward <messageId> <目标会话(精确群名或chatId或self)>');
    const target = await resolveChatTarget(String(toInput), ctx, { forWrite: true });
    const toChatId = String(target.chatId);
    const inner = Buffer.concat([pbB(1, toChatId), pbB(2, String(mid)), pbB(3, Buffer.concat([pbB(1, toChatId), pbB(2, randCid())])), pbV(4, 1)]);
    const r = await imRpc(51, inner, ctx);
    await sleep(600);
    let found = findMessagesInBuffer(r.innerBuf).map(x => x.messageId).filter(id => id !== String(mid));
    if (!found.length) {
      // fallback: pull latest few messages in target chat to locate forwarded one
      const recent = await imRpc(43, Buffer.concat([pbB(1, toChatId), pbV(3, 5)]), ctx).catch(() => null);
      if (recent) found = findMessagesInBuffer(recent.innerBuf).map(x => x.messageId);
    }
    let readback = [];
    if (found.length) {
      const m = await fetchMessagesByIds(found.slice(0, 5), ctx);
      readback = [...m.values()].filter(x => x && !x.recalled).map(x => ({ messageId: x.messageId, type: x.type, text: (x.text || '').slice(0, 120), chatId: x.chatId }));
    }
    return { ok: true, sourceMessageId: String(mid), toChatId, forwardedMessageIds: [...new Set(found)], messages: readback };
  }

  if (sub === 'merge-forward' || sub === 'mergeforward') {
    const ids = String(flags.ids || posArgs[0] || '').split(',').map(s => s.trim()).filter(Boolean);
    const toInput = posArgs[1] || flags.to || flags['to-chat'] || flags['chat-id'];
    if (ids.length < 2 || !toInput) throw new ImError('MISSING_ARG', '用法: fls im merge-forward <id1,id2,...> <目标会话>');
    const target = await resolveChatTarget(String(toInput), ctx, { forWrite: true });
    const toChatId = String(target.chatId);
    const parts = [...ids.map(id => pbB(1, id)), pbB(2, toChatId)];
    const r = await imRpc(1201, Buffer.concat(parts), ctx);
    await sleep(800);
    const found = findMessagesInBuffer(r.innerBuf).map(x => x.messageId).filter(id => !ids.includes(id));
    const uniq = [...new Set(found)];
    let msgs = [];
    if (uniq.length) {
      const m = await fetchMessagesByIds(uniq.slice(0, 5), ctx);
      msgs = [...m.values()].map(x => ({ messageId: x.messageId, type: x.type, text: (x.text || '').slice(0, 120) }));
    }
    return { ok: true, toChatId, sourceCount: ids.length, messageIds: uniq, messages: msgs };
  }

  if (sub === 'pins') {
    const input = posArgs[0] || flags['chat-id'] || flags.chat;
    const t = await resolveChatTarget(input, ctx);
    const r = await imRpc(431, Buffer.concat([pbV(1, BigInt(String(t.chatId))), pbV(3, 100)]), ctx);
    const pins = parseChatPinsInner(r.inner);
    return { ok: true, chatId: String(t.chatId), count: pins.length, pins };
  }

  if (sub === 'pin') {
    const mid = posArgs[0] || flags['message-id'] || flags.id;
    if (!mid) throw new ImError('MISSING_ARG', '请提供要置顶的消息 messageId');
    let chatId = flags['chat-id'] || flags.chat || null;
    if (!chatId) {
      const m = await fetchMessagesByIds([String(mid)], ctx);
      chatId = m.get(String(mid))?.chatId;
    }
    if (!chatId) throw new ImError('NO_CHAT_ID', '无法从该消息获取 chatId，请显式传 --chat-id');
    await imRpc(440, Buffer.concat([pbV(1, BigInt(String(chatId))), pbV(2, BigInt(String(mid))), pbV(3, 1)]), ctx);
    await sleep(600);
    const pr = await imRpc(431, Buffer.concat([pbV(1, BigInt(String(chatId))), pbV(3, 100)]), ctx);
    const pins = parseChatPinsInner(pr.inner);
    const mine = pins.find(p => p.messageId === String(mid));
    return { ok: Boolean(mine), chatId: String(chatId), messageId: String(mid), pinId: mine?.pinId || null, verified: Boolean(mine) };
  }

  if (sub === 'unpin') {
    const key = posArgs[0] || flags['pin-id'] || flags['message-id'] || flags.id;
    if (!key) throw new ImError('MISSING_ARG', '请提供 pinId 或 messageId');
    let chatId = flags['chat-id'] || flags.chat || null;
    if (!chatId) {
      const m = await fetchMessagesByIds([String(key)], ctx).catch(() => new Map());
      chatId = m.get(String(key))?.chatId;
    }
    if (!chatId) throw new ImError('NO_CHAT_ID', '按 pinId 取消置顶时请同时提供 --chat-id');
    const pr = await imRpc(431, Buffer.concat([pbV(1, BigInt(String(chatId))), pbV(3, 100)]), ctx);
    const pins = parseChatPinsInner(pr.inner);
    const target = pins.find(p => p.pinId === String(key) || p.messageId === String(key));
    if (!target) return { ok: false, message: '未找到对应的置顶项（可能已被取消）', pins };
    await imRpc(436, Buffer.concat([pbV(1, BigInt(String(chatId))), pbV(2, BigInt(String(target.pinId)))]), ctx);
    await sleep(600);
    const pr2 = await imRpc(431, Buffer.concat([pbV(1, BigInt(String(chatId))), pbV(3, 100)]), ctx);
    const left = parseChatPinsInner(pr2.inner);
    return { ok: true, chatId: String(chatId), unpinnedPinId: target.pinId, verified: !left.some(p => p.pinId === target.pinId) };
  }

  if (sub === 'group-rename' || sub === 'rename-group') {
    const input = posArgs[0] || flags['chat-id'] || flags.chat;
    const name = String(flags.name || posArgs[1] || '');
    if (!input || !name) throw new ImError('MISSING_ARG', '用法: fls im group-rename <精确群名或chatId> --name "新群名"');
    const t = await resolveChatTarget(String(input), ctx, { forWrite: true });
    await imRpc(72, Buffer.concat([pbV(1, BigInt(String(t.chatId))), pbB(2, name), pbV(999, 1)]), ctx);
    await sleep(600);
    const cm = await fetchChatsByIds([String(t.chatId)], ctx);
    const afterName = cm.get(String(t.chatId))?.name || null;
    return { ok: afterName === name, chatId: String(t.chatId), name: afterName, verified: afterName === name };
  }

  if (sub === 'group-desc' || sub === 'set-group-desc') {
    const input = posArgs[0] || flags['chat-id'] || flags.chat;
    const desc = String(flags.desc ?? flags.description ?? posArgs[1] ?? '');
    if (!input) throw new ImError('MISSING_ARG', '用法: fls im group-desc <精确群名或chatId> --desc "新群描述"');
    const t = await resolveChatTarget(String(input), ctx, { forWrite: true });
    await imRpc(72, Buffer.concat([pbV(1, BigInt(String(t.chatId))), pbB(4, desc), pbV(999, 3)]), ctx);
    await sleep(600);
    const cm = await fetchChatsByIds([String(t.chatId)], ctx);
    const afterDesc = cm.get(String(t.chatId))?.description ?? '';
    return { ok: afterDesc === desc, chatId: String(t.chatId), description: afterDesc, verified: afterDesc === desc };
  }

  if (sub === 'group-add' || sub === 'group-remove' || sub === 'group-kick') {
    const input = posArgs[0] || flags['chat-id'] || flags.chat;
    const usersStr = flags.users || flags['user-ids'] || posArgs.slice(1).join(',') || '';
    const users = String(usersStr).split(',').map(s => s.trim()).filter(Boolean);
    if (!input || !users.length) throw new ImError('MISSING_ARG', '用法: fls im group-add|group-remove <精确群名或chatId> --users uid1,uid2');
    const t = await resolveChatTarget(String(input), ctx, { forWrite: true });
    const chatId = String(t.chatId);
    const cmd = sub === 'group-add' ? 47 : 45;
    await imRpc(cmd, Buffer.concat([pbB(1, chatId), ...users.map(u => pbB(2, u))]), ctx);
    await sleep(700);
    let verified = null, memberCount = null;
    try {
      const mres = await runIm('members', [chatId], { limit: 200 }, ctx);
      const ids = (mres.members || []).map(m => String(m.id));
      memberCount = ids.length;
      verified = sub === 'group-add' ? users.every(u => ids.includes(u)) : users.every(u => !ids.includes(u));
    } catch {}
    return { ok: verified !== false, action: sub === 'group-add' ? 'add' : 'remove', chatId, users, verified, memberCount };
  }

  if (sub === 'mute' || sub === 'unmute') {
    const input = posArgs[0] || flags['chat-id'] || flags.chat;
    if (!input) throw new ImError('MISSING_ARG', '请提供会话（精确群名或chatId）');
    const t = await resolveChatTarget(String(input), ctx);
    const chatId = String(t.chatId);
    const isRemind = sub === 'unmute' ? 1 : 0;
    await imRpc(60, Buffer.concat([pbB(1, chatId), pbB(2, pbV(1, isRemind)), pbV(3, 1)]), ctx);
    return { ok: true, chatId, muted: sub === 'mute', isRemind: Boolean(isRemind) };
  }

  if (sub === 'top-notice' || sub === 'untop-notice') {
    const input = posArgs[0] || flags['chat-id'] || flags.chat;
    const mid = posArgs[1] || flags['message-id'] || flags.id;
    if (!input || (sub === 'top-notice' && !mid)) throw new ImError('MISSING_ARG', '用法: fls im top-notice <精确群名或chatId> <messageId>  或  fls im untop-notice <精确群名或chatId>');
    const t = await resolveChatTarget(String(input), ctx, { forWrite: true });
    const chatId = String(t.chatId);
    const getVer = async () => {
      const pr = await imRpc(1103702, pbV(1, BigInt(chatId)), ctx);
      const e0 = pr.inner.find(x => x.f === 1)?.buf;
      if (!e0) return { ver: 0, msgId: null };
      const ntB = subF(decodeFields(e0), 2);
      if (!ntB) return { ver: 0, msgId: null };
      const ntf = ntB;
      const ver = numF(ntf, 2) ?? 0;
      const closed = Boolean(numF(ntf, 3));
      const cont = subF(ntf, 1);
      const curMid = cont ? vF(cont, 2) : null;
      return { ver, msgId: curMid !== null ? String(curMid) : null, closed };
    };
    const before = await getVer();
    if (sub === 'top-notice') {
      await imRpc(1103701, Buffer.concat([pbV(1, BigInt(chatId)), pbV(2, 1), pbV(3, BigInt(String(mid))), pbV(4, before.ver)]), ctx);
      await sleep(600);
      const after = await getVer();
      return { ok: after.msgId === String(mid) && !after.closed, chatId, messageId: String(mid), noticeVersion: after.ver, currentMessageId: after.msgId, verified: after.msgId === String(mid) && !after.closed };
    }
    if (!before.msgId || before.closed) return { ok: true, chatId, removed: true, alreadyNone: true, verified: true };
    await imRpc(1103701, Buffer.concat([pbV(1, BigInt(chatId)), pbV(2, 3), pbV(4, before.ver)]), ctx);
    await sleep(600);
    const after = await getVer();
    return { ok: true, chatId, removed: true, verified: after.closed || !after.msgId };
  }

  if (sub === 'recall' || sub === 'withdraw') {
    const id = posArgs[0] || flags['message-id'] || flags.id;
    if (!id) throw new ImError('MISSING_ARG', '请提供 messageId');
    const r = await imRpc(9, pbB(1, String(id)), ctx);
    const ok = strF(r.inner, 1) === 'ok';
    return { ok, messageId: String(id), recalled: ok };
  }

  if (sub === 'react' || sub === 'unreact') {
    const id = posArgs[0] || flags['message-id'] || flags.id;
    const emoji = String(flags.emoji || posArgs[1] || 'THUMBSUP');
    if (!id) throw new ImError('MISSING_ARG', '请提供 messageId');
    const cmd = sub === 'react' ? 25 : 26;
    const r = await imRpc(cmd, Buffer.concat([pbB(1, String(id)), pbB(2, emoji)]), ctx);
    return { ok: r.status === 200, action: sub, messageId: String(id), emoji };
  }

  if (sub === 'reactions') {
    const ids = (posArgs.length ? posArgs.join(',') : String(flags.ids || '')).split(',').map(s => s.trim()).filter(Boolean);
    if (!ids.length) throw new ImError('MISSING_ARG', '请提供 messageId 列表');
    const r = await imRpc(24, Buffer.concat([...ids.map(id => pbB(1, id)), pbV(2, 1)]), ctx);
    return { ok: true, count: ids.length, items: parseReactionSummary(r.inner) };
  }

  if (sub === 'download' || sub === 'dl') {
    const ids = (posArgs.length ? posArgs.join(',') : String(flags.ids || flags['message-id'] || '')).split(',').map(s => s.trim()).filter(Boolean);
    if (!ids.length) throw new ImError('MISSING_ARG', '请提供要下载的 messageId（可用逗号分隔多个）');
    const explicitOut = flags.out ? String(flags.out) : null;
    const outDir = String(flags['out-dir'] || flags.outDir || (explicitOut && !String(explicitOut).match(/\.[a-z0-9]{2,5}$/i) ? explicitOut : '') || path.join(os.homedir(), 'Downloads', 'fls-im-media'));
    if (explicitOut && ids.length > 1 && String(explicitOut).match(/\.[a-z0-9]{2,5}$/i)) {
      throw new ImError('BAD_ARG', '--out 指定单个文件路径时只能下载一条消息（多个 messageId 请用 --out-dir 指定目录）');
    }
    const map = await fetchMessagesByIds(ids, ctx);
    const results = [];
    for (const id of ids) {
      const m = map.get(id);
      if (!m) { results.push({ messageId: id, ok: false, error: '消息不存在或不可见' }); continue; }
      if (explicitOut && String(explicitOut).match(/\.[a-z0-9]{2,5}$/i) && ids.length === 1) {
        const keys = messageMediaKeys(m);
        if (!keys.length) { results.push({ messageId: id, ok: false, error: '该消息不含可下载的图片或文件' }); continue; }
        if (keys.length > 1) { results.push({ messageId: id, ok: false, error: `该消息含 ${keys.length} 个媒体文件，--out 只能指定单个文件，请改用 --out-dir 目录一次性下载全部` }); continue; }
        const dl = await downloadOneMedia({ ...m, mediaKey: keys[0] }, outDir, ctx);
        const destPath = path.resolve(explicitOut);
        moveFileSafe(dl.path, destPath);
        results.push({ messageId: id, ok: true, path: destPath, bytes: dl.bytes, contentType: dl.contentType });
      } else {
        const keys = [...new Set([m.mediaKey, ...(m.mediaKeys || []), ...(m.imageKeys || []), ...(m.imageKey ? [m.imageKey] : []), ...(m.fileKey ? [m.fileKey] : [])].filter(Boolean))];
        if (!keys.length) { results.push({ messageId: id, ok: false, error: '该消息不含可下载的图片或文件（若文档链接请用 fls docs read）' }); continue; }
        for (const key of keys) {
          try {
            const dl = await downloadOneMedia({ ...m, mediaKey: key }, outDir, ctx);
            results.push({ messageId: id, ok: true, type: m.type, key, fileName: m.fileName || null, ...dl });
          } catch (e) {
            results.push({ messageId: id, key, ok: false, error: String(e.message || e) });
          }
        }
      }
    }
    return { ok: results.every(r => r.ok), outDir: fs.existsSync(outDir) ? outDir : undefined, count: results.filter(r => r.ok).length, results };
  }

  if (sub === 'resources') {
    const input = posArgs[0] || flags['chat-id'];
    const t = await resolveChatTarget(input, ctx);
    const parts = [pbB(1, t.chatId), pbV(4, Number(flags.limit || 20))];
    if (flags['before-time']) parts.push(pbV(2, Number(parseTimeInput(flags['before-time']))));
    if (flags.type === 'image') parts.push(pbV(6, 1));
    else if (flags.type === 'video') parts.push(pbV(6, 2));
    const r = await imRpc(11013, Buffer.concat(parts), ctx);
    const msgs = r.inner.filter(e => e.f === 1 && e.buf).map(m => decodeMessageFromMf(decodeFields(m.buf), ctx.baseOrigin));
    await enrichMessages(msgs, ctx, flags);
    return { ok: true, chatId: t.chatId, count: msgs.length, messages: msgs };
  }

  if (sub === 'create-group') {
    const name = String(flags.name || flags.title || '新建群聊');
    const memberIds = flags.members ? String(flags.members).split(',').map(s => s.trim()).filter(Boolean) : [];
    const parts = [pbV(1, 2), pbB(3, name)];
    for (const id of memberIds) parts.push(pbB(2, id), pbB(6, id));
    parts.push(pbB(16, randCid()));
    const r = await imRpc(13, Buffer.concat(parts), ctx);
    const chatWrap = r.inner.find(x => x.f === 1 && x.buf);
    let chatObj = chatWrap ? parseChatObj(decodeFields(chatWrap.buf)) : null;
    if (!chatObj && chatWrap) {
      const subB = decodeFields(chatWrap.buf).find(x => x.f === 2 && x.wt === 2)?.buf;
      if (subB) chatObj = parseChatObj(decodeFields(subB));
    }
    return { ok: true, chatId: chatObj?.chatId || null, chat: chatObj };
  }

  const imSubs = ["chats","list","info","members","history","read","send","search","edit","forward","merge-forward","pins","pin","unpin","group-rename","group-desc","group-add","group-remove","mute","unmute","top-notice","untop-notice","recall","react","unreact","reactions","download","resources","create-group"];
  const similar = suggestSimilar(sub, imSubs);
  throw new ImError('UNKNOWN_IM_CMD', `未知 im 子命令: ${sub}${similar.length ? `（你是不是想用: ${similar.join(', ')}？）` : ''}`, {
    ...(similar.length ? { didYouMean: similar } : {}),
    availableCommands: imSubs,
    hint: '运行 fls im --help 查看该域全部命令与用法',
  });
}
