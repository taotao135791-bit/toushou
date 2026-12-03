import net from 'node:net'
import { createHmac } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => process.env.TOUSSHOU_CHROME_TEST_DIR || process.env.TEMP || process.env.TMP || 'C:\\\\Windows\\\\Temp' },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) }
}))
vi.mock('../bundledPackages', () => ({
  bundledResourcePath: (dir: string) => `${process.env.TOUSSHOU_CHROME_TEST_DIR}/resources/${dir}`
}))

import { dialog } from 'electron'
import { AD_PLATFORM_HOSTS, chromeBridgeBrowsers, chromeBridgeEnv, chromeBridgePipeName, initChromeBridge, isAdPlatformUrl, runChromeAction, setChromeBridgeEnabled, setChromeBridgeHostPolicy, setChromeBridgeTransportForTest } from '../chromeBridge'

const PIPE = `\\\\.\\pipe\\toushou-chrome-bridge-test-${process.pid}`

function writeFrame(socket: net.Socket, value: unknown): void {
  const payload = Buffer.from(JSON.stringify(value), 'utf8')
  const header = Buffer.alloc(4)
  header.writeUInt32LE(payload.length, 0)
  socket.write(Buffer.concat([header, payload]))
}

function frameReader(socket: net.Socket, onMessage: (message: Record<string, unknown>) => void): void {
  let buffer = Buffer.alloc(0)
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    for (;;) {
      if (buffer.length < 4) return
      const length = buffer.readUInt32LE(0)
      if (buffer.length < 4 + length) return
      const payload = buffer.subarray(4, 4 + length)
      buffer = buffer.subarray(4 + length)
      onMessage(JSON.parse(payload.toString('utf8')))
    }
  })
}

async function callBridge(url: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return await response.json() as Record<string, unknown>
}

describe('chrome bridge', () => {
  let dir = ''
  let url = ''
  let host: net.Socket
  const methods: string[] = []

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'chrome-bridge-'))
    process.env.TOUSSHOU_CHROME_TEST_DIR = dir
    process.env.TOUSSHOU_CHROME_BRIDGE_PIPE = PIPE
    // macOS CI 同样跑这些管道用例：跳过平台门禁（生产环境 macOS 走“待接入”界面）。
    process.env.TOUSSHOU_CHROME_BRIDGE_FORCE = '1'
    process.env.NO_PROXY = '127.0.0.1,localhost'
    await initChromeBridge()
    // 回环 HTTP 端口在 init 之后的微任务里就绪；短轮询拿 URL。
    for (let i = 0; i < 100 && !url; i++) {
      url = chromeBridgeEnv('session-test').TOUSHOU_CHROME_BRIDGE ?? ''
      if (!url) await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//)
    const token = (await readFile(path.join(dir, 'chrome-bridge', 'bridge-token'), 'utf8')).trim()
    host = net.connect(chromeBridgePipeName())
    await new Promise<void>((resolve, reject) => { host.once('connect', () => resolve()); host.once('error', reject) })
    // 双向认证：主机先发 nonce，应用用运行期令牌回 HMAC；主机再用应用给的 nonce 回 HMAC。
    const nonce = 'test-nonce-' + Date.now()
    writeFrame(host, { id: 0, method: 'auth_challenge', params: { nonce } })
    await new Promise<void>((resolve, reject) => {
      let buffer = Buffer.alloc(0)
      const onData = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk])
        if (buffer.length < 4) return
        const length = buffer.readUInt32LE(0)
        if (buffer.length < 4 + length) return
        const message = JSON.parse(buffer.subarray(4, 4 + length).toString('utf8'))
        host.off('data', onData)
        const expected = createHmac('sha256', token).update(nonce).digest('hex')
        const params = (message.params ?? {}) as Record<string, unknown>
        if (message.method !== 'auth_response' || params.mac !== expected || typeof params.nonce !== 'string') {
          reject(new Error('auth failed'))
          return
        }
        const confirm = createHmac('sha256', token).update(params.nonce).digest('hex')
        writeFrame(host, { id: 0, method: 'auth_confirm', params: { mac: confirm } })
        resolve()
      }
      host.on('data', onData)
    })
    frameReader(host, message => {
      methods.push(String(message.method))
      const reply = (result: unknown) => writeFrame(host, { id: message.id, result })
      switch (message.method) {
        case 'tabs.list': reply([{ tabId: 7, title: 'Synthetic tab', url: 'https://example.com/', active: true }]); break
        case 'tab.ax': reply({ tabId: 7, text: '7\tbutton\t"Submit"', nodes: 3 }); break
        case 'tab.screenshot': reply({ data: Buffer.from('png-fixture').toString('base64') }); break
        case 'tab.click': reply({ clicked: { text: (message.params as Record<string, unknown>).text } }); break
        default: writeFrame(host, { id: message.id, error: 'Unknown method: ' + String(message.method) })
      }
    })
  })

  afterAll(async () => {
    host?.destroy()
    delete process.env.TOUSSHOU_CHROME_TEST_DIR
    delete process.env.TOUSSHOU_CHROME_BRIDGE_PIPE
    delete process.env.TOUSSHOU_CHROME_BRIDGE_FORCE
    await rm(dir, { recursive: true, force: true })
  })

  it('lists tabs through the real pipe transport', async () => {
    const body = await callBridge(url, { action: 'tabs' })
    expect(body.ok).toBe(true)
    expect(body.result).toEqual([{ tabId: 7, title: 'Synthetic tab', url: 'https://example.com/', active: true }])
    expect(methods).toContain('tabs.list')
  })

  it('rejects invalid tabs and URLs before reaching the extension', async () => {
    const missing = await callBridge(url, { action: 'read' })
    expect(missing.ok).toBe(false)
    const badUrl = await callBridge(url, { action: 'navigate', tabId: 7, url: 'file:///etc/passwd' })
    expect(badUrl).toMatchObject({ ok: false })
    expect(String(badUrl.error)).toContain('http')
  })

  it('reads, clicks and saves screenshots', async () => {
    const read = await callBridge(url, { action: 'read', tabId: 7 })
    expect(read).toMatchObject({ ok: true, result: { tabId: 7 } })
    const click = await callBridge(url, { action: 'click', tabId: 7, text: 'Submit' })
    expect(click).toMatchObject({ ok: true, result: { clicked: { text: 'Submit' } } })
    const shot = await callBridge(url, { action: 'screenshot', tabId: 7 })
    expect(shot.ok).toBe(true)
    const file = (shot.result as { file: string }).file
    expect(path.dirname(file)).toBe(path.join(dir, 'chrome-bridge', 'shots'))
    expect((await readFile(file, 'utf8'))).toBe('png-fixture')
  })

  it('refuses unknown tokens and methods', async () => {
    const unauthorized = await fetch(url.replace(/\/[a-f0-9]+$/, '/deadbeef'), { method: 'POST', body: '{}' })
    expect(unauthorized.status).toBe(403)
    const unknown = await callBridge(url, { action: 'launch_missiles' })
    expect(unknown).toMatchObject({ ok: false })
  })

  it('recognizes ad platform URLs', () => {
    expect(isAdPlatformUrl('https://adsmanager.facebook.com/adsmanager/manage/accounts')).toBe(true)
    expect(isAdPlatformUrl('https://business.facebook.com/adsmanager')).toBe(true)
    expect(isAdPlatformUrl('https://ads.google.com/aw/campaigns')).toBe(true)
    expect(isAdPlatformUrl('https://ads.tiktok.com/i18n/dashboard')).toBe(true)
    expect(isAdPlatformUrl('https://ads.linkedin.com/campaignmanager')).toBe(true)
    expect(isAdPlatformUrl('https://www.linkedin.com/campaignmanager/accounts')).toBe(true)
    expect(isAdPlatformUrl('https://www.linkedin.com/feed/')).toBe(false)
    expect(isAdPlatformUrl('https://ads.snapchat.com/')).toBe(true)
    expect(isAdPlatformUrl('https://ads.x.com/')).toBe(true)
    expect(isAdPlatformUrl('https://advertising.amazon.com/')).toBe(true)
    expect(isAdPlatformUrl('https://ads.pinterest.com/')).toBe(true)
    expect(isAdPlatformUrl('https://example.com/adsmanager.facebook.com')).toBe(false)
    expect(isAdPlatformUrl('not a url')).toBe(false)
  })

  it('requires three separate confirmations for clicks on ad platform pages', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    setChromeBridgeTransportForTest(async (method, params) => {
      calls.push({ method, params })
      if (method === 'tab.info') return { tabId: 7, url: 'https://adsmanager.facebook.com/adsmanager', title: 'Ads Manager' }
      return { clicked: { text: params.text } }
    })
    try {
      vi.mocked(dialog.showMessageBox).mockClear()
      vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0 } as never)
      const result = await runChromeAction({ action: 'click', tabId: 7, text: '暂停' })
      expect(result).toMatchObject({ clicked: { text: '暂停' } })
      expect(dialog.showMessageBox).toHaveBeenCalledTimes(3)
      const click = calls.find(call => call.method === 'tab.click')
      expect(click?.params).toMatchObject({ tabId: 7, text: '暂停', approved: true })
    } finally { setChromeBridgeTransportForTest(null) }
  })

  it('refuses the ad action if any of the three confirmations is cancelled', async () => {
    const calls: string[] = []
    setChromeBridgeTransportForTest(async (method) => {
      calls.push(method)
      if (method === 'tab.info') return { tabId: 7, url: 'https://ads.google.com/aw/campaigns', title: 'Google Ads' }
      return {}
    })
    try {
      vi.mocked(dialog.showMessageBox).mockClear()
      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 0 } as never).mockResolvedValueOnce({ response: 1 } as never)
      await expect(runChromeAction({ action: 'click', tabId: 7, text: '暂停' })).rejects.toThrow('取消')
      expect(calls).not.toContain('tab.click')
    } finally { setChromeBridgeTransportForTest(null) }
  })

  it('skips confirmation on non-ad pages and refuses when the page is unknown', async () => {
    setChromeBridgeTransportForTest(async (method, params) => {
      if (method === 'tab.info') return { tabId: 7, url: 'https://example.com/', title: 'Example' }
      return { clicked: { text: params.text } }
    })
    try {
      vi.mocked(dialog.showMessageBox).mockClear()
      await runChromeAction({ action: 'click', tabId: 7, text: 'Submit' })
      expect(dialog.showMessageBox).not.toHaveBeenCalled()
    } finally { setChromeBridgeTransportForTest(null) }

    const calls: string[] = []
    setChromeBridgeTransportForTest(async (method) => {
      calls.push(method)
      if (method === 'tab.info') throw new Error('unsupported')
      if (method === 'tabs.list') return [{ tabId: 9 }]
      return {}
    })
    try {
      // 站点策略拿不到页面地址时失败即拒绝（比广告页三次确认更严格）。
      await expect(runChromeAction({ action: 'click', tabId: 9, text: 'Open' })).rejects.toThrow('无法确认页面地址')
      expect(calls).not.toContain('tab.click')
    } finally { setChromeBridgeTransportForTest(null) }
  })

  it('enforces site allow/block policy and fails closed on unknown pages', async () => {
    const info = (url: string) => async (method: string, params: Record<string, unknown>) => {
      if (method === 'tab.info') return { tabId: params.tabId, url, title: 'Synthetic' }
      return { clicked: { text: params.text } }
    }
    setChromeBridgeHostPolicy([], ['blocked.example'])
    setChromeBridgeTransportForTest(info('https://blocked.example/page'))
    await expect(runChromeAction({ action: 'click', tabId: 11, text: 'Open' })).rejects.toThrow('禁止')
    setChromeBridgeHostPolicy(['allowed.example'], [])
    setChromeBridgeTransportForTest(info('https://other.example/'))
    await expect(runChromeAction({ action: 'click', tabId: 12, text: 'Open' })).rejects.toThrow('白名单')
    setChromeBridgeTransportForTest(info('https://allowed.example/'))
    await expect(runChromeAction({ action: 'click', tabId: 13, text: 'Open' })).resolves.toMatchObject({ clicked: { text: 'Open' } })
    setChromeBridgeHostPolicy([], [])
    setChromeBridgeTransportForTest(null)
  })

  it('identifies the browser by the native host process name, not the extension UA', async () => {
    const token = (await readFile(path.join(dir, 'chrome-bridge', 'bridge-token'), 'utf8')).trim()
    const second = net.connect(chromeBridgePipeName())
    await new Promise<void>((resolve, reject) => { second.once('connect', () => resolve()); second.once('error', reject) })
    const nonce = 'brave-nonce-' + Date.now()
    let authed: (value: { mac: unknown; nonce: unknown }) => void = () => undefined
    const authDone = new Promise<{ mac: unknown; nonce: unknown }>(resolve => { authed = resolve })
    frameReader(second, message => {
      if (message.method !== 'auth_response') return
      const params = message.params as Record<string, unknown> | undefined
      authed({ mac: params?.mac, nonce: params?.nonce })
    })
    writeFrame(second, { id: 0, method: 'auth_challenge', params: { nonce, process: 'brave' } })
    const auth = await authDone
    expect(auth.mac).toBe(createHmac('sha256', token).update(nonce).digest('hex'))
    expect(typeof auth.nonce).toBe('string')
    writeFrame(second, { id: 0, method: 'auth_confirm', params: { mac: createHmac('sha256', token).update(String(auth.nonce)).digest('hex') } })
    await new Promise(resolve => setTimeout(resolve, 50))
    // Brave 的 UA 只能报 chrome；进程名 brave 必须优先。
    writeFrame(second, { id: 0, method: 'hello', params: { browser: 'chrome', extension: 'brave-extension', version: '9.9.9' } })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(chromeBridgeBrowsers().some(info => info.browser === 'brave' && info.version === '9.9.9')).toBe(true)
    second.destroy()
  })

  it('keeps the ad platform host list in sync across main and both extensions', async () => {
    const extract = (text: string) => {
      const match = text.match(/const AD_PLATFORM_HOSTS = \[([\s\S]*?)\]/)
      return match ? [...match[1].matchAll(/'([^']+)'/g)].map(item => item[1]).sort() : []
    }
    const read = (file: string) => readFile(path.join(process.cwd(), 'resources', file), 'utf8')
    const expected = [...AD_PLATFORM_HOSTS].sort()
    expect(extract(await read('chrome-bridge-extension/background.js'))).toEqual(expected)
    expect(extract(await read('chrome-bridge-firefox-extension/background.js'))).toEqual(expected)
  })

  it('normalizes pasted URLs, ports and wildcard site rules', () => {
    const policy = setChromeBridgeHostPolicy(
      ['https://internal.example/path?q=1', 'Example.COM:8443', '*.internal.example'],
      ['*.bank.example']
    )
    expect(policy.allowedHosts).toEqual(['internal.example', 'example.com'])
    expect(policy.blockedHosts).toEqual(['bank.example'])
    setChromeBridgeHostPolicy([], [])
  })

  it('rejects a connection that cannot prove it knows the bridge token', async () => {
    const fake = net.connect(chromeBridgePipeName())
    await new Promise<void>((resolve, reject) => { fake.once('connect', () => resolve()); fake.once('error', reject) })
    let sawChallenge = false
    const closed = new Promise<boolean>(resolve => {
      fake.once('close', () => resolve(true))
      setTimeout(() => resolve(false), 2000)
    })
    frameReader(fake, message => {
      if (message.method !== 'auth_response') return
      sawChallenge = true
      writeFrame(fake, { id: 0, method: 'auth_confirm', params: { mac: '0'.repeat(64) } })
    })
    writeFrame(fake, { id: 0, method: 'auth_challenge', params: { nonce: 'fake-' + Date.now() } })
    expect(await closed).toBe(true)
    expect(sawChallenge).toBe(true)
  })

  it('rejects every action while the bridge is switched off', async () => {
    setChromeBridgeEnabled(false)
    try {
      await expect(runChromeAction({ action: 'status' })).resolves.toMatchObject({ enabled: false, connected: false })
      await expect(runChromeAction({ action: 'tabs', browser: 'chrome' })).rejects.toThrow('已关闭')
    } finally {
      setChromeBridgeEnabled(true)
    }
  })
})
