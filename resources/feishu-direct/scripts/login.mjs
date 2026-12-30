#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { launchBrowser, connectPageCdp, closeBrowser } from './browser_util.mjs';

const CONFIG_DIR = path.join(os.homedir(), '.feishu-direct');

function parseArgs(argv) {
  const f = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) f[a.slice(2, eq)] = a.slice(eq + 1);
    else if (a === '--headless') f.headless = true;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) f[a.slice(2)] = argv[++i];
    else f[a.slice(2)] = true;
  }
  return f;
}

const flags = parseArgs(process.argv.slice(2));
const profile = String(flags.profile || process.env.FLS_PROFILE || '');
const safeProfile = profile.replace(/[^\w-]/g, '_');
const SESSION_FILE = (flags['session-file'] ? path.resolve(String(flags['session-file'])) : null)
  || process.env.FLS_SESSION_FILE
  || (safeProfile ? path.join(CONFIG_DIR, 'sessions', `${safeProfile}.json`) : path.join(CONFIG_DIR, 'session.json'));

const timeoutSec = Math.max(1, Number(flags.timeout || 300));
const headless = Boolean(flags.headless);
const tenantArg = flags.tenant ? String(flags.tenant).replace(/\/$/, '') : '';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const safeUrl = u => { try { const x = new URL(u); return x.origin + x.pathname; } catch { return ''; } };

let finished = false;
let outFn = null;

function out(obj, code = 0) {
  if (finished) return;
  finished = true;
  try { process.stdout.write(JSON.stringify(obj, null, 2) + '\n'); } catch {}
  process.exit(code);
}

if (typeof WebSocket !== 'function') {
  out({ ok: false, error: 'NODE_VERSION_TOO_OLD', message: `当前 Node 版本 ${process.version} 未内置 WebSocket，fls login 需要 Node 22 或更高版本（飞书读写 HTTP 命令本身不受影响）` }, 1);
}

fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true, mode: 0o700 });
try { fs.chmodSync(CONFIG_DIR, 0o700); } catch {}

let prevCookies = [];
let prevOrigin = '';
if (fs.existsSync(SESSION_FILE)) {
  try {
    const prev = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    prevCookies = Array.isArray(prev.cookies) ? prev.cookies : [];
    prevOrigin = prev.origin || '';
  } catch {}
}

const startOrigin = (tenantArg || prevOrigin || 'https://www.feishu.cn').replace(/\/$/, '');
const startUrl = `${startOrigin}/drive/home/`;
const envSessStem = process.env.FLS_SESSION_FILE ? path.basename(process.env.FLS_SESSION_FILE, '.json').replace(/[^\w-]/g, '_') : '';
const profileSuffix = safeProfile ? `-${safeProfile}` : (envSessStem && envSessStem !== 'session' ? `-${envSessStem}` : '');
const userDataDir = path.join(CONFIG_DIR, `login-profile${profileSuffix}${headless ? '-headless' : ''}`);
fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
try { fs.chmodSync(userDataDir, 0o700); } catch {}

const TENANT_COOKIE_DOMAINS_EXCLUDE = new Set(['www', 'accounts', 'login', 'open', 'internal-api', 'internal-api-lark-api', 'internal-api-lark-file', 'internal-api-security', 'internal-api-drive-stream', 'internal-api-space', 'security', 'helpdesk', 'mp', 'applink', 'passport']);

function detectTenantOrigin(cookies, pageUrl) {
  const origins = new Set();
  for (const c of cookies || []) {
    const d = (c.domain || '').replace(/^\./, '').toLowerCase();
    const m = d.match(/^([a-z0-9-]+)\.(feishu\.cn|larksuite\.com)$/);
    if (m && !TENANT_COOKIE_DOMAINS_EXCLUDE.has(m[1]) && !m[1].startsWith('internal-')) {
      if (['et', 'i18n_locale', 'js_version', 'template-branch-list', '_csrf_token', 'swp_csrf_token'].includes(c.name)) origins.add(`https://${d}`);
    }
  }
  try {
    const u = new URL(pageUrl);
    if (/\.(feishu\.cn|larksuite\.com)$/i.test(u.hostname)) {
      const sub = u.hostname.split('.')[0].toLowerCase();
      if (!TENANT_COOKIE_DOMAINS_EXCLUDE.has(sub) && !u.hostname.startsWith('www.')) origins.add(u.origin);
    }
  } catch {}
  if (origins.size) return [...origins][0];
  return null;
}

function cookieHeaderFrom(cookies, urlStr) {
  const host = new URL(urlStr).hostname;
  const matched = cookies.filter(c => { const d = (c.domain || '').replace(/^\./, ''); return host === d || host.endsWith('.' + d); });
  matched.sort((a, b) => (b.domain || '').length - (a.domain || '').length);
  const seen = new Set(); const outArr = [];
  for (const c of matched) { if (!seen.has(c.name)) { seen.add(c.name); outArr.push(`${c.name}=${c.value}`); } }
  return outArr.join('; ');
}

(async () => {
  let browser = null;
  let cdpClient = null;
  const hardTimer = setTimeout(() => {
    if (browser) closeBrowser(browser).finally(() => {
      out({ ok: false, error: 'LOGIN_HARD_TIMEOUT', message: '登录流程超出最大等待时间，已自动关闭登录浏览器窗口' }, 1);
    });
  }, timeoutSec * 1000 + 60000);

  try {
    browser = await launchBrowser({ userDataDir, headless, width: 1366, height: 860 });
    cdpClient = await connectPageCdp(browser.port, { timeoutMs: 15000 });
    const { cdp } = cdpClient;
    await cdp('Network.enable');
    await cdp('Page.enable');

    for (const c of prevCookies) {
      try {
        await cdp('Network.setCookie', {
          name: c.name, value: c.value, domain: c.domain, path: c.path || '/',
          secure: !!c.secure, httpOnly: !!c.httpOnly,
          sameSite: ['Strict', 'Lax', 'None'].includes(c.sameSite) ? c.sameSite : 'Lax',
        }, 8000);
      } catch {}
    }

    await cdp('Page.navigate', { url: startUrl }, 15000);

    const deadline = Date.now() + timeoutSec * 1000;
    let loggedIn = false;
    let lastUrl = '';
    let cookies = [];
    let origin = null;
    let lastNavRetry = Date.now();

    while (Date.now() < deadline && !finished) {
      await sleep(1500);
      try {
        const ck = await cdp('Storage.getCookies', {}, 8000);
        cookies = ck.cookies || [];
        const sess = cookies.find(c => c.name === 'session' && c.value && c.value.length > 20);
        const ev = await cdp('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, 8000);
        lastUrl = ev?.result?.value || '';

        if (sess && lastUrl && !lastUrl.includes('accounts.') && !lastUrl.includes('login.') && /\.(feishu\.cn|larksuite\.com)/.test(lastUrl)) {
          origin = detectTenantOrigin(cookies, lastUrl);
          if (origin) { loggedIn = true; break; }
          if (Date.now() - lastNavRetry > 8000) {
            lastNavRetry = Date.now();
            try { await cdp('Page.navigate', { url: startUrl }, 10000); } catch {}
            await sleep(2500);
          }
          const u = new URL(lastUrl);
          if (!u.hostname.startsWith('accounts') && sess) { origin = u.origin; loggedIn = true; break; }
        }
      } catch (e) {
        if (e && (e.code === 'CDP_WS_CLOSED' || e.code === 'CDP_TARGET_NOT_FOUND')) throw e;
      }
    }

    if (loggedIn) {
      try {
        const ck = await cdp('Storage.getCookies', {}, 8000);
        cookies = ck.cookies || [];
      } catch {}
      let userId = null;
      const candidateOrigins = [...new Set([origin, detectTenantOrigin(cookies, lastUrl), startOrigin, 'https://www.feishu.cn'].filter(Boolean))];
      for (const cand of candidateOrigins) {
        try {
          const r = await fetch(`${cand}/space/api/user/`, { headers: { 'Cookie': cookieHeaderFrom(cookies, cand + '/'), 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' }, redirect: 'follow', signal: AbortSignal.timeout(10000) });
          const j = await r.json().catch(() => null);
          if (j && j.code === 0 && j.data && j.data.id) {
            origin = cand;
            userId = String(j.data.id);
            break;
          }
        } catch {}
      }
      clearTimeout(hardTimer);
      await closeBrowser(browser, cdpClient);
      const tmpSess = `${SESSION_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmpSess, JSON.stringify({ savedAt: new Date().toISOString(), origin, ...(userId ? { userId } : {}), cookies }, null, 2), { mode: 0o600 });
      fs.renameSync(tmpSess, SESSION_FILE);
      try { fs.chmodSync(SESSION_FILE, 0o600); } catch {}
      out({
        ok: true, sessionFile: SESSION_FILE, origin, userId,
        headless,
        message: headless ? '静默续期成功，会话 Cookie 已更新；后续所有 fls 操作均走纯 HTTP' : '登录成功，会话 Cookie 已保存；后续所有 fls 操作均走纯 HTTP',
      });
      return;
    }

    clearTimeout(hardTimer);
    await closeBrowser(browser, cdpClient);
    out({
      ok: false,
      error: headless ? 'HEADLESS_REFRESH_FAILED' : 'LOGIN_TIMEOUT_OR_INCOMPLETE',
      message: headless ? '静默续期未成功（已有 Cookie 票据已彻底失效，需要扫码）' : '在超时时间内未完成扫码登录或未能确认登录状态',
      lastUrl: safeUrl(lastUrl),
      hint: headless ? '运行 fls login --timeout 300 弹出浏览器窗口，用手机飞书 App 扫码完成登录' : '重新运行 fls login --timeout 300，并在弹出的 Chrome/Edge 窗口里用飞书 App 扫码确认',
    }, 1);
  } catch (e) {
    clearTimeout(hardTimer);
    try { await closeBrowser(browser, cdpClient); } catch {}
    out({
      ok: false,
      error: e?.code || 'LOGIN_FAILED',
      message: String(e?.message || e),
      ...(e?.hint ? { hint: e.hint } : {}),
    }, 1);
  }
})();
