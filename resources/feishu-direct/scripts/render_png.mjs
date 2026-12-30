#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchBrowser, connectPageCdp, closeBrowser } from './browser_util.mjs';

function parseArgs(argv) {
  const f = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const k = argv[i].slice(2);
      f[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    }
  }
  return f;
}

function out(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
  process.exitCode = code;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const file = flags.file || flags.html;
  if (!file || file === true) {
    return out({ ok: false, error: 'MISSING_FILE', message: '请用 --file 指定本地 HTML 文件', hint: '用法: fls chart render --file chart.html --out chart.png [--width 1200 --height 640] [--scale 2] [--selector "#chart"] [--wait-ms 1500]' }, 1);
  }
  const htmlPath = path.resolve(String(file));
  if (!fs.existsSync(htmlPath) || !fs.statSync(htmlPath).isFile()) {
    return out({ ok: false, error: 'FILE_NOT_FOUND', message: `HTML 文件不存在: ${htmlPath}` }, 1);
  }
  if (typeof WebSocket !== 'function') {
    return out({ ok: false, error: 'NODE_VERSION_TOO_OLD', message: `当前 Node 版本 ${process.version} 未内置 WebSocket，图表渲染需要 Node 22+` }, 1);
  }

  const outPath = path.resolve(String(flags.out || file.replace(/\.[^.]+$/, '') + '.png'));
  const width = Number(flags.width || 1200);
  const height = Number(flags.height || 640);
  const scale = Number(flags.scale || 2);
  if (!(width > 0 && height > 0 && scale > 0)) {
    return out({ ok: false, error: 'BAD_ARG', message: '--width / --height / --scale 必须是大于 0 的数字' }, 1);
  }
  const waitMs = flags['wait-ms'] !== undefined ? Number(flags['wait-ms']) : (flags.waitMs !== undefined ? Number(flags.waitMs) : 1200);

  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'fls-render-'));
  let browser = null;
  let cdpClient = null;
  const cleanupTmp = () => { try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {} };

  try {
    browser = await launchBrowser({ userDataDir: tmpProfile, headless: true, width, height });
    cdpClient = await connectPageCdp(browser.port, { timeoutMs: 15000 });
    const { cdp, waitEvent } = cdpClient;

    await cdp('Page.enable');
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
    const loaded = waitEvent('Page.loadEventFired', 20000).catch(() => null);
    await cdp('Page.navigate', { url: pathToFileURL(htmlPath).href });
    await loaded;
    await cdp('Runtime.evaluate', { expression: 'document.fonts ? document.fonts.ready.then(()=>1) : 1', awaitPromise: true, returnByValue: true }, 10000).catch(() => {});
    if (Number.isFinite(waitMs) && waitMs > 0) await sleep(Math.min(waitMs, 30000));

    let clip;
    if (flags.selector && flags.selector !== true) {
      const sel = JSON.stringify(String(flags.selector));
      const r = await cdp('Runtime.evaluate', {
        expression: `(() => { const el = document.querySelector(${sel}); if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.x + scrollX, y: b.y + scrollY, width: b.width, height: b.height }; })()`,
        returnByValue: true,
      });
      const box = r?.result?.value;
      if (!box) return out({ ok: false, error: 'SELECTOR_NOT_FOUND', message: `未找到 selector 对应元素: ${flags.selector}` }, 1);
      if (!(box.width > 0 && box.height > 0)) return out({ ok: false, error: 'SELECTOR_EMPTY', message: `selector 元素尺寸为 0，无法截图: ${flags.selector}` }, 1);
      clip = { ...box, scale: 1 };
    } else {
      clip = { x: 0, y: 0, width, height, scale: 1 };
    }

    const shot = await cdp('Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: true }, 30000);
    const b64 = shot?.data;
    if (!b64) return out({ ok: false, error: 'SCREENSHOT_FAIL', message: '截图失败（浏览器未返回图像数据）' }, 1);
    const buf = Buffer.from(b64, 'base64');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buf);
    return out({ ok: true, out: outPath, width: Math.round(clip.width * scale), height: Math.round(clip.height * scale), bytes: buf.length }, 0);
  } catch (e) {
    return out({ ok: false, error: e?.code || 'CHART_RENDER_FAIL', message: String(e?.message || e), ...(e?.hint ? { hint: e.hint } : {}) }, 1);
  } finally {
    try { await closeBrowser(browser, cdpClient); } catch {}
    cleanupTmp();
  }
}

main().catch(e => {
  out({ ok: false, error: 'CHART_RENDER_FAIL', message: String(e?.message || e) }, 1);
});
