import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

const sleep = ms => new Promise(r => setTimeout(r, ms));

export function findBrowser() {
  const isWin = process.platform === 'win32';
  const localApp = process.env.LOCALAPPDATA || '';
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/usr/local/bin/chromium', '/snap/bin/chromium',
    path.join(os.homedir(), '.local/bin/chrome'),
    localApp ? path.join(localApp, 'Google/Chrome/Application/chrome.exe') : '',
    localApp ? path.join(localApp, 'Microsoft/Edge/Application/msedge.exe') : '',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.existsSync(c) && fs.statSync(c).isFile()) return c; } catch {}
  }
  const binNames = isWin ? ['chrome.exe', 'msedge.exe'] : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'chrome'];
  for (const bin of binNames) {
    try {
      const p = isWin
        ? execFileSync('where', [bin], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim().split(/\r?\n/)[0]
        : execFileSync('sh', ['-c', 'command -v "$1"', 'sh', bin], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim().split(/\r?\n/)[0];
      if (p && fs.existsSync(p)) return p;
    } catch {}
  }
  const err = new Error('未找到 Chrome/Chromium/Edge 浏览器（仅 fls login 扫码登录和 fls chart render 本地图表渲染需要浏览器；其余读写命令不受影响）');
  err.code = 'NO_BROWSER';
  err.hint = '安装 Chrome / Edge / Chromium，或设置环境变量 CHROME_BIN 指向浏览器可执行文件（Windows PowerShell: $env:CHROME_BIN="C:\\...\\msedge.exe"）';
  throw err;
}

export function findBrowserSafe() {
  try { return { ok: true, path: findBrowser() }; }
  catch (e) { return { ok: false, error: e.message, hint: e.hint, note: '仅 login / chart render 需要浏览器，纯 HTTP 读写不受影响' }; }
}

export function killBrowserTree(child) {
  if (!child) return;
  try {
    if (child.exitCode !== null || child.signalCode) return;
    if (process.platform === 'win32') {
      try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 }); return; } catch {}
    }
    child.kill('SIGKILL');
  } catch {}
}

export async function launchBrowser({ userDataDir, headless = false, extraArgs = [], width = 1366, height = 860 } = {}) {
  const bin = findBrowser();
  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  try { fs.unlinkSync(portFile); } catch {}
  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run', '--no-default-browser-check',
    '--disable-features=TranslateUI',
    '--disable-dev-shm-usage',
    `--window-size=${width},${height}`,
    ...(headless ? ['--headless=new'] : []),
    ...extraArgs,
    'about:blank',
  ];
  const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  let spawnErr = null;
  child.stderr.on('data', d => { stderr = (stderr + d.toString('utf8')).slice(-3000); });
  child.on('error', e => { spawnErr = e; });
  child.on('exit', () => {});

  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (spawnErr) {
      killBrowserTree(child);
      const err = new Error(`浏览器启动失败: ${spawnErr.message}`);
      err.code = 'BROWSER_SPAWN_FAIL';
      throw err;
    }
    if (child.exitCode !== null || child.signalCode) {
      const err = new Error(`浏览器启动后提前退出 (exit=${child.exitCode ?? child.signalCode}): ${stderr.slice(-400) || '无 stderr 输出'}`);
      err.code = 'BROWSER_EXITED';
      throw err;
    }
    try {
      const txt = fs.readFileSync(portFile, 'utf8');
      const firstLine = txt.split(/\r?\n/)[0].trim();
      const port = Number(firstLine);
      if (Number.isInteger(port) && port > 0) {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) }).catch(() => null);
        if (r && r.ok) {
          const version = await r.json().catch(() => ({}));
          return { child, bin, port, version, getStderr: () => stderr };
        }
      }
    } catch {}
    await sleep(200);
  }
  killBrowserTree(child);
  const err = new Error('浏览器 DevTools 端口 30s 内未就绪: ' + stderr.slice(-400));
  err.code = 'BROWSER_DEVTOOLS_TIMEOUT';
  throw err;
}

export async function connectPageCdp(port, { timeoutMs = 15000 } = {}) {
  if (typeof WebSocket !== 'function') {
    const err = new Error(`当前 Node 版本 ${process.version} 未内置 WebSocket，需要 Node 22+`);
    err.code = 'NODE_VERSION_TOO_OLD';
    throw err;
  }
  const deadline = Date.now() + timeoutMs;
  let pt = null;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
      const list = await r.json();
      pt = list.find(t => t.type === 'page');
      if (pt && pt.webSocketDebuggerUrl) break;
    } catch {}
    await sleep(200);
  }
  if (!pt) {
    const err = new Error(`无法在 ${timeoutMs}ms 内找到浏览器页面目标 (port=${port})`);
    err.code = 'CDP_TARGET_NOT_FOUND';
    throw err;
  }
  const ws = new WebSocket(pt.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error('连接浏览器 WebSocket 超时'), { code: 'CDP_WS_TIMEOUT' })), timeoutMs);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(Object.assign(new Error('连接浏览器 WebSocket 失败'), { code: 'CDP_WS_ERROR' })); }, { once: true });
    ws.addEventListener('close', () => { clearTimeout(timer); reject(Object.assign(new Error('浏览器 WebSocket 提前关闭'), { code: 'CDP_WS_CLOSED' })); }, { once: true });
  });

  let mid = 0;
  const pending = new Map();
  const eventWaiters = new Map();
  ws.addEventListener('message', ev => {
    let m;
    try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch { return; }
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(Object.assign(new Error(m.error.message || 'CDP error'), { code: 'CDP_ERROR', detail: m.error }));
      else p.resolve(m.result || {});
    } else if (m.method && eventWaiters.has(m.method)) {
      for (const w of eventWaiters.get(m.method)) {
        clearTimeout(w.timer);
        w.resolve(m.params || {});
      }
      eventWaiters.delete(m.method);
    }
  });
  ws.addEventListener('close', () => {
    for (const [, p] of pending) { clearTimeout(p.timer); p.reject(Object.assign(new Error('CDP WebSocket 已关闭'), { code: 'CDP_WS_CLOSED' })); }
    pending.clear();
  });

  const cdp = (method, params = {}, callTimeoutMs = 30000) => new Promise((resolve, reject) => {
    const id = ++mid;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(Object.assign(new Error(`CDP ${method} 超时 (${callTimeoutMs}ms)`), { code: 'CDP_TIMEOUT' }));
    }, callTimeoutMs);
    pending.set(id, { resolve, reject, timer });
    try { ws.send(JSON.stringify({ id, method, params })); } catch (e) { clearTimeout(timer); pending.delete(id); reject(e); }
  });

  const waitEvent = (method, waitTimeoutMs = 20000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const arr = eventWaiters.get(method) || [];
      const rest = arr.filter(x => x.resolve !== resolve);
      if (rest.length) eventWaiters.set(method, rest); else eventWaiters.delete(method);
      reject(Object.assign(new Error(`等待 CDP 事件 ${method} 超时`), { code: 'CDP_EVENT_TIMEOUT' }));
    }, waitTimeoutMs);
    const arr = eventWaiters.get(method) || [];
    arr.push({ resolve, timer });
    eventWaiters.set(method, arr);
  });

  return { ws, cdp, waitEvent, close: () => { try { ws.close(); } catch {} } };
}

export async function closeBrowser({ child, port }, cdpClient = null) {
  if (cdpClient) { try { cdpClient.close(); } catch {} }
  try {
    if (port) {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) }).catch(() => null);
      const v = r ? await r.json().catch(() => ({})) : {};
      if (v.webSocketDebuggerUrl && typeof WebSocket === 'function') {
        const bws = new WebSocket(v.webSocketDebuggerUrl);
        await new Promise(res => {
          const t = setTimeout(() => { try { bws.close(); } catch {} res(); }, 1500);
          bws.addEventListener('open', () => { try { bws.send(JSON.stringify({ id: 1, method: 'Browser.close' })); } catch {} }, { once: true });
          bws.addEventListener('close', () => { clearTimeout(t); res(); }, { once: true });
          bws.addEventListener('error', () => { clearTimeout(t); try { bws.close(); } catch {} res(); }, { once: true });
        });
      }
    }
  } catch {}
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && child && child.exitCode === null && !child.signalCode) await sleep(150);
  killBrowserTree(child);
}
