import net from 'node:net'
import { createHmac, randomBytes, webcrypto } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => process.env.TOUSSHOU_CHROME_TEST_DIR || process.env.TEMP || process.env.TMP || 'C:\\\\Windows\\\\Temp' },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
  clipboard: { writeText: vi.fn(), readText: vi.fn(() => 'previous-clipboard') }
}))
vi.mock('../bundledPackages', () => ({
  bundledResourcePath: (dir: string) => `${process.env.TOUSSHOU_CHROME_TEST_DIR}/resources/${dir}`
}))
const preferences = vi.hoisted(() => new Map<string, unknown>())
vi.mock('../store', () => ({
  getStore: (key: string) => preferences.get(key),
  setStore: (key: string, value: unknown) => { preferences.set(key, value) }
}))

const authority = vi.hoisted(() => ({
  epoch: 1 as number | null, active: true, mode: 'full' as 'full' | 'ask' | 'readonly', remoteReadonly: false
}))
vi.mock('../computerUse/live', () => ({
  currentRunEpoch: () => authority.epoch,
  isActiveRun: () => authority.active,
  peekState: () => authority.active ? {} : null
}))
vi.mock('../omp', () => ({
  getSessionBridgeAccess: () => ({ cwd: '/fixture', mode: authority.mode, remoteReadonly: authority.remoteReadonly })
}))

import { noteAgentToolCall } from '../agentToolCalls'
import { clipboard, dialog } from 'electron'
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

const toolNames: Record<string, string> = {
  status: 'toushou_bridge_status', browsers: 'toushou_bridge_browsers', tabs: 'toushou_bridge_tabs',
  new_tab: 'toushou_bridge_open', read: 'toushou_bridge_read', click: 'toushou_bridge_click',
  type: 'toushou_bridge_type', key: 'toushou_bridge_key', paste: 'toushou_bridge_paste',
  navigate: 'toushou_bridge_navigate', screenshot: 'toushou_bridge_screenshot'
}
let callCount = 0
async function callBridge(
  url: string, body: Record<string, unknown>,
  binding: { tool?: string; epoch?: number; callId?: string } = {}
): Promise<Record<string, unknown>> {
  const toolCallId = binding.callId ?? 'call-' + ++callCount
  if (!binding.callId) {
    noteAgentToolCall('session-test', toolCallId, binding.tool ?? toolNames[String(body.action)] ?? 'unsupported', binding.epoch ?? authority.epoch ?? 0)
  }
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ toolCallId, ...body })
  })
  return await response.json() as Record<string, unknown>
}

function proof(token: string, role: 'host' | 'app', hostNonce: string, appNonce: string, processName = '') {
  return createHmac('sha256', token).update(['toushou.chrome-bridge.v2', role, hostNonce, appNonce, processName].join('\n')).digest('hex')
}

const EXAMPLE_DOCUMENT = { title: 'Synthetic tab', url: 'https://example.com/', documentId: 'fixture-document' }
const SYNTHETIC_TARGET = { targetId: 'prepared-target', label: 'Synthetic button' }

describe('chrome bridge', () => {
  let dir = ''
  let tokenPath = ''
  let url = ''
  let host: net.Socket
  const methods: string[] = []

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'chrome-bridge-'))
    vi.stubEnv('TOUSSHOU_CHROME_TEST_DIR', dir)
    vi.stubEnv('TOUSSHOU_CHROME_BRIDGE_PIPE', process.platform === 'win32' ? PIPE : path.join(dir, 'bridge.sock'))
    // macOS CI 同样跑这些管道用例：跳过平台门禁（生产环境 macOS 走“待接入”界面）。
    vi.stubEnv('TOUSSHOU_CHROME_BRIDGE_FORCE', '1')
    vi.stubEnv('NO_PROXY', '127.0.0.1,localhost')
    tokenPath = path.join(dir, 'chrome-bridge', 'bridge-token')
    await initChromeBridge()
    await expect(readFile(tokenPath)).rejects.toMatchObject({ code: 'ENOENT' })
    setChromeBridgeEnabled(true)
    await initChromeBridge()
    // 回环 HTTP 端口在 init 之后的微任务里就绪；短轮询拿 URL。
    for (let i = 0; i < 100 && !url; i++) {
      url = chromeBridgeEnv('session-test').TOUSHOU_CHROME_BRIDGE ?? ''
      if (!url) await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//)
    const token = (await readFile(tokenPath, 'utf8')).trim()
    host = net.connect(chromeBridgePipeName())
    await new Promise<void>((resolve, reject) => { host.once('connect', () => resolve()); host.once('error', reject) })
    // 双向认证：主机先发 nonce，应用用运行期令牌回 HMAC；主机再用应用给的 nonce 回 HMAC。
    const nonce = randomBytes(32).toString('hex')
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
        const params = (message.params ?? {}) as Record<string, unknown>
        if (message.method !== 'auth_response' || typeof params.nonce !== 'string' || params.mac !== proof(token, 'app', nonce, params.nonce)) {
          reject(new Error('auth failed'))
          return
        }
        const confirm = proof(token, 'host', nonce, params.nonce)
        writeFrame(host, { id: 0, method: 'auth_confirm', params: { mac: confirm } })
        resolve()
      }
      host.on('data', onData)
    })
    frameReader(host, message => {
      methods.push(String(message.method))
      const reply = (result: unknown) => writeFrame(host, { id: message.id, result })
      switch (message.method) {
        case 'tabs.list': reply([{ tabId: 7, title: 'Synthetic tab', url: 'https://example.com/?fixture=query#fragment', active: true }]); break
        case 'tab.ax': reply({ tabId: 7, url: 'https://example.com/?fixture=query#fragment', text: '7\tbutton\t"Submit"', nodes: 3 }); break
        case 'tab.navigateDocument': reply({ tabId: 7, url: 'https://example.com/other?fixture=query#fragment' }); break
        case 'tab.screenshot': reply({ data: Buffer.from('png-fixture').toString('base64') }); break
        case 'tab.info': reply(EXAMPLE_DOCUMENT); break
        case 'tab.prepare': reply(SYNTHETIC_TARGET); break
        case 'tab.commit': reply({ clicked: true }); break
        case 'tab.key': reply({ pressed: true }); break
        case 'tab.paste': reply({ pasted: true }); break
        default: writeFrame(host, { id: message.id, error: 'Unknown method: ' + String(message.method) })
      }
    })
  })

  afterAll(async () => {
    host?.destroy()
    setChromeBridgeEnabled(false)
    vi.unstubAllEnvs()
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('lists tabs without query or fragment values through the real pipe transport', async () => {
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

  it('reads, clicks and saves approved screenshots', async () => {
    const read = await callBridge(url, { action: 'read', tabId: 7 })
    expect(read).toMatchObject({ ok: true, result: { tabId: 7, url: 'https://example.com/' } })
    const click = await callBridge(url, { action: 'click', tabId: 7, text: 'Submit' })
    expect(click).toMatchObject({ ok: true, result: { clicked: true } })
    vi.mocked(dialog.showMessageBox).mockClear()
    const shot = await callBridge(url, { action: 'screenshot', tabId: 7 })
    expect(shot.ok).toBe(true)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    const file = (shot.result as { file: string }).file
    expect(path.dirname(file)).toBe(path.join(dir, 'chrome-bridge', 'shots'))
    expect((await readFile(file, 'utf8'))).toBe('png-fixture')
  })

  it('skips capture on dismiss or a document change during screenshot confirmation', async () => {
    const before = methods.filter(method => method === 'tab.screenshot').length
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 1 } as never)
    await expect(callBridge(url, { action: 'screenshot', tabId: 7 })).resolves.toMatchObject({ ok: false })
    expect(methods.filter(method => method === 'tab.screenshot')).toHaveLength(before)

    let reads = 0
    setChromeBridgeTransportForTest(async method => {
      expect(method).toBe('tab.info')
      reads += 1
      return { ...EXAMPLE_DOCUMENT, documentId: String(reads) }
    })
    try {
      await expect(callBridge(url, { action: 'screenshot', tabId: 7 })).resolves.toMatchObject({
        ok: false, error: expect.stringContaining('页面已变化')
      })
      expect(reads).toBe(2)
    } finally {
      setChromeBridgeTransportForTest(null)
    }
  })

  it('uses only guarded navigation and excludes query and fragment values from the response', async () => {
    const result = await callBridge(url, { action: 'navigate', tabId: 7, url: 'https://example.com/other?fixture=query#fragment' })
    expect(result).toMatchObject({ ok: true, result: { tabId: 7, url: 'https://example.com/other' } })
    expect(methods).toContain('tab.navigateDocument')
    expect(methods).not.toContain('tab.navigate')
  })

  it('sends trusted keyboard keys and paste through the bridge with clipboard restore', async () => {
    vi.mocked(clipboard.writeText).mockClear()
    vi.mocked(clipboard.readText).mockReturnValue('user-clipboard')
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    setChromeBridgeTransportForTest(async (method, params) => {
      calls.push({ method, params })
      if (method === 'tab.info') return EXAMPLE_DOCUMENT
      if (method === 'tab.key') return { pressed: true }
      if (method === 'tab.paste') return { pasted: true }
      return {}
    })
    try {
      await expect(runChromeAction({ action: 'key', tabId: 7, key: 'Tab', modifiers: ['Shift'], count: 2 })).resolves.toMatchObject({ pressed: true })
      expect(calls.find(call => call.method === 'tab.key')?.params).toMatchObject({
        tabId: 7, documentId: EXAMPLE_DOCUMENT.documentId, url: EXAMPLE_DOCUMENT.url,
        key: 'Tab', modifiers: ['Shift'], count: 2, approved: false
      })
      await expect(runChromeAction({ action: 'paste', tabId: 7, text: 'a\tb\nc\td' })).resolves.toMatchObject({ pasted: true })
      expect(clipboard.writeText).toHaveBeenCalledWith('a\tb\nc\td')
      expect(calls.find(call => call.method === 'tab.paste')?.params).toMatchObject({
        tabId: 7, documentId: EXAMPLE_DOCUMENT.documentId, url: EXAMPLE_DOCUMENT.url, approved: false
      })
      expect(clipboard.writeText).toHaveBeenLastCalledWith('user-clipboard')
    } finally { setChromeBridgeTransportForTest(null) }
  })

  it('restores clipboard on paste failure and serializes concurrent pastes', async () => {
    let currentText = 'user-clipboard'
    const writes: string[] = []
    vi.mocked(clipboard.readText).mockImplementation(() => currentText)
    vi.mocked(clipboard.writeText).mockImplementation((value: string) => { currentText = value; writes.push(value) })
    let releaseFirst: ((value: unknown) => void) | undefined
    let calls = 0
    setChromeBridgeTransportForTest(async (method) => {
      if (method === 'tab.info') return EXAMPLE_DOCUMENT
      if (method === 'tab.paste') {
        calls++
        if (calls === 1) {
          return new Promise(resolve => { releaseFirst = resolve })
        }
        if (calls === 2) throw new Error('模拟第二次粘贴失败')
        return { pasted: true }
      }
      return {}
    })
    try {
      const p1 = runChromeAction({ action: 'paste', tabId: 7, text: 'first-copy' })
      const p2 = runChromeAction({ action: 'paste', tabId: 7, text: 'second-copy' })
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(writes).toContain('first-copy')
      expect(writes).not.toContain('second-copy')
      releaseFirst?.({ pasted: true })
      await expect(p1).resolves.toMatchObject({ pasted: true })
      await expect(p2).rejects.toThrow('模拟第二次粘贴失败')
      expect(currentText).toBe('user-clipboard')
      expect(writes).toEqual(['first-copy', 'user-clipboard', 'second-copy', 'user-clipboard'])
    } finally {
      setChromeBridgeTransportForTest(null)
      vi.mocked(clipboard.writeText).mockReset()
      vi.mocked(clipboard.readText).mockReturnValue('previous-clipboard')
    }
  })

  it('keeps DOM clicks as the background-safe default and forwards trusted only for canvas pages', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    setChromeBridgeTransportForTest(async (method, params) => {
      calls.push({ method, params })
      if (method === 'tab.info') return EXAMPLE_DOCUMENT
      if (method === 'tab.prepare') return SYNTHETIC_TARGET
      return { clicked: true }
    })
    try {
      await runChromeAction({ action: 'click', tabId: 7, text: 'Submit' })
      expect(calls.find(call => call.method === 'tab.prepare')?.params.trusted).toBeUndefined()
      calls.length = 0
      await runChromeAction({ action: 'click', tabId: 7, text: 'Name box', trusted: true })
      expect(calls.find(call => call.method === 'tab.prepare')?.params).toMatchObject({ trusted: true })
      await expect(runChromeAction({ action: 'click', tabId: 7, text: 'Submit', trusted: 'yes' })).rejects.toThrow('布尔值')
    } finally { setChromeBridgeTransportForTest(null) }
  })

  it('validates key/paste input and keeps the three-confirmation ad gate', async () => {
    await expect(runChromeAction({ action: 'key', tabId: 7, key: 'Script' })).rejects.toThrow('不支持')
    await expect(runChromeAction({ action: 'key', tabId: 7, key: 'Enter', modifiers: ['Hyper'] })).rejects.toThrow('不支持的修饰键')
    await expect(runChromeAction({ action: 'key', tabId: 7, key: 'Enter', count: 51 })).rejects.toThrow('1 到 50')
    await expect(runChromeAction({ action: 'paste', tabId: 7, text: '' })).rejects.toThrow('需要粘贴文本')
    await expect(runChromeAction({ action: 'paste', tabId: 7, text: 'x'.repeat(200_001) })).rejects.toThrow('过大')

    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    setChromeBridgeTransportForTest(async (method, params) => {
      calls.push({ method, params })
      if (method === 'tab.info') return { ...EXAMPLE_DOCUMENT, url: 'https://ads.google.com/aw/campaigns', title: 'Google Ads' }
      if (method === 'tab.key') return { pressed: true }
      return {}
    })
    try {
      vi.mocked(dialog.showMessageBox).mockClear()
      vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1 } as never)
      await expect(runChromeAction({ action: 'key', tabId: 7, key: 'Enter' })).rejects.toThrow('取消')
      expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
      expect(calls.map(call => call.method)).not.toContain('tab.key')
      vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0 } as never)
      await runChromeAction({ action: 'key', tabId: 7, key: 'Enter' })
      expect(dialog.showMessageBox).toHaveBeenCalledTimes(4)
      expect(calls.find(call => call.method === 'tab.key')?.params).toMatchObject({ approved: true })
    } finally { setChromeBridgeTransportForTest(null) }
  })

  it('refuses unknown tokens and methods', async () => {
    const unauthorized = await fetch(url.replace(/\/[a-f0-9]+$/, '/deadbeef'), { method: 'POST', body: '{}' })
    expect(unauthorized.status).toBe(403)
    const unknown = await callBridge(url, { action: 'launch_missiles' })
    expect(unknown).toMatchObject({ ok: false })
  })

  it('requires matching current local tool authority and enforces write restrictions', async () => {
    try {
      await expect(callBridge(url, { action: 'tabs' }, { tool: toolNames.read })).resolves.toMatchObject({ ok: false })
      await expect(callBridge(url, { action: 'tabs' }, { epoch: 0 })).resolves.toMatchObject({ ok: false })
      authority.active = false
      await expect(callBridge(url, { action: 'tabs' })).resolves.toMatchObject({ ok: false })
      authority.active = true
      authority.remoteReadonly = true
      await expect(callBridge(url, { action: 'tabs' })).resolves.toMatchObject({ ok: false })
      authority.remoteReadonly = false
      authority.mode = 'readonly'
      await expect(callBridge(url, { action: 'click', tabId: 7, text: 'Synthetic' })).resolves.toMatchObject({ ok: false })
      await expect(callBridge(url, { action: 'tabs' })).resolves.toMatchObject({ ok: true })
      noteAgentToolCall('session-test', 'one-use', toolNames.tabs, 1)
      await expect(callBridge(url, { action: 'tabs' }, { callId: 'one-use' })).resolves.toMatchObject({ ok: true })
      await expect(callBridge(url, { action: 'tabs' }, { callId: 'one-use' })).resolves.toMatchObject({ ok: false })
    } finally {
      Object.assign(authority, { epoch: 1, active: true, mode: 'full', remoteReadonly: false })
    }
  })

  it('rechecks the turn after a normal write confirmation', async () => {
    try {
      authority.mode = 'ask'
      vi.mocked(dialog.showMessageBox).mockClear()
      vi.mocked(dialog.showMessageBox).mockImplementationOnce(async () => {
        authority.epoch = 2
        return { response: 0 } as never
      })
      const precedingCommits = methods.filter(method => method === 'tab.commit').length
      await expect(callBridge(url, { action: 'click', tabId: 7, text: 'Synthetic' })).resolves.toMatchObject({ ok: false })
      expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
      expect(methods.filter(method => method === 'tab.commit')).toHaveLength(precedingCommits)
    } finally {
      Object.assign(authority, { epoch: 1, mode: 'full' })
    }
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
      if (method === 'tab.info') return { ...EXAMPLE_DOCUMENT, url: 'https://adsmanager.facebook.com/adsmanager', title: 'Ads Manager' }
      if (method === 'tab.prepare') return SYNTHETIC_TARGET
      return { clicked: true }
    })
    try {
      vi.mocked(dialog.showMessageBox).mockClear()
      vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0 } as never)
      const result = await runChromeAction({ action: 'click', tabId: 7, text: '暂停' })
      expect(result).toMatchObject({ clicked: true })
      expect(dialog.showMessageBox).toHaveBeenCalledTimes(3)
      const click = calls.find(call => call.method === 'tab.commit')
      expect(click?.params).toMatchObject({
        tabId: 7, documentId: EXAMPLE_DOCUMENT.documentId, url: 'https://adsmanager.facebook.com/adsmanager',
        targetId: SYNTHETIC_TARGET.targetId, action: 'click', approved: true
      })
    } finally { setChromeBridgeTransportForTest(null) }
  })

  it('refuses the ad action if any of the three confirmations is cancelled', async () => {
    const calls: string[] = []
    setChromeBridgeTransportForTest(async (method) => {
      calls.push(method)
      if (method === 'tab.info') return { ...EXAMPLE_DOCUMENT, url: 'https://ads.google.com/aw/campaigns', title: 'Google Ads' }
      if (method === 'tab.prepare') return SYNTHETIC_TARGET
      return {}
    })
    try {
      vi.mocked(dialog.showMessageBox).mockClear()
      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 0 } as never).mockResolvedValueOnce({ response: 1 } as never)
      await expect(runChromeAction({ action: 'click', tabId: 7, text: '暂停' })).rejects.toThrow('取消')
      expect(calls).not.toContain('tab.commit')
    } finally { setChromeBridgeTransportForTest(null) }
  })

  it('skips confirmation on non-ad pages and refuses when the page is unknown', async () => {
    setChromeBridgeTransportForTest(async method => {
      if (method === 'tab.info') return EXAMPLE_DOCUMENT
      if (method === 'tab.prepare') return SYNTHETIC_TARGET
      return { clicked: true }
    })
    try {
      vi.mocked(dialog.showMessageBox).mockClear()
      await runChromeAction({ action: 'click', tabId: 7, text: 'Submit' })
      expect(dialog.showMessageBox).not.toHaveBeenCalled()
    } finally { setChromeBridgeTransportForTest(null) }

    const calls: string[] = []
    setChromeBridgeTransportForTest(async (method) => {
      calls.push(method)
      if (method === 'tab.info') return { tabId: 9 }
      return {}
    })
    try {
      // 站点策略拿不到页面地址时失败即拒绝（比广告页三次确认更严格）。
      await expect(runChromeAction({ action: 'click', tabId: 9, text: 'Open' })).rejects.toThrow('无法确认页面')
      expect(calls).not.toContain('tab.commit')
    } finally { setChromeBridgeTransportForTest(null) }
  })

  it('enforces site allow/block policy and fails closed on unknown pages', async () => {
    const info = (url: string) => async (method: string) => {
      if (method === 'tab.info') return { ...EXAMPLE_DOCUMENT, url }
      if (method === 'tab.prepare') return SYNTHETIC_TARGET
      return { clicked: true }
    }
    setChromeBridgeHostPolicy([], ['blocked.example'])
    setChromeBridgeTransportForTest(info('https://blocked.example/page'))
    await expect(runChromeAction({ action: 'click', tabId: 11, text: 'Open' })).rejects.toThrow('禁止')
    setChromeBridgeHostPolicy(['allowed.example'], [])
    setChromeBridgeTransportForTest(info('https://other.example/'))
    await expect(runChromeAction({ action: 'click', tabId: 12, text: 'Open' })).rejects.toThrow('白名单')
    setChromeBridgeTransportForTest(info('https://allowed.example/'))
    await expect(runChromeAction({ action: 'click', tabId: 13, text: 'Open' })).resolves.toMatchObject({ clicked: true })
    setChromeBridgeHostPolicy([], [])
    setChromeBridgeTransportForTest(null)
  })

  it('identifies the browser by the native host process name, not the extension UA', async () => {
    const token = (await readFile(tokenPath, 'utf8')).trim()
    const second = net.connect(chromeBridgePipeName())
    await new Promise<void>((resolve, reject) => { second.once('connect', () => resolve()); second.once('error', reject) })
    const nonce = randomBytes(32).toString('hex')
    let authed: (value: { mac: unknown; nonce: unknown }) => void = () => undefined
    const authDone = new Promise<{ mac: unknown; nonce: unknown }>(resolve => { authed = resolve })
    frameReader(second, message => {
      if (message.method !== 'auth_response') return
      const params = message.params as Record<string, unknown> | undefined
      authed({ mac: params?.mac, nonce: params?.nonce })
    })
    writeFrame(second, { id: 0, method: 'auth_challenge', params: { nonce, process: 'brave' } })
    const auth = await authDone
    expect(auth.mac).toBe(proof(token, 'app', nonce, String(auth.nonce), 'brave'))
    expect(typeof auth.nonce).toBe('string')
    writeFrame(second, { id: 0, method: 'auth_confirm', params: { mac: proof(token, 'host', nonce, String(auth.nonce), 'brave') } })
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
    writeFrame(fake, { id: 0, method: 'auth_challenge', params: { nonce: randomBytes(32).toString('hex') } })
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

describe.each(['chrome-bridge-extension', 'chrome-bridge-firefox-extension'])('%s document protection', packageName => {
  it('rejects expired targets on page changes and excludes stored form values', async () => {
    const source = await readFile(path.join(process.cwd(), 'resources', packageName, 'background.js'), 'utf8')
    const inertEvent = { addListener: () => undefined }
    const extension = {
      debugger: { onDetach: inertEvent },
      tabs: { onRemoved: inertEvent },
      runtime: { onInstalled: inertEvent, onStartup: inertEvent },
      alarms: { create: () => undefined, onAlarm: inertEvent }
    }
    const context = vm.createContext({ chrome: extension, browser: extension, crypto: webcrypto, URL, setInterval: () => undefined, addEventListener: () => undefined })
    const result = await vm.runInContext(source + fixturePageTest, context)
    expect(result).toEqual({
      labelsOnly: true, sensitiveFieldRefused: true, wrongDocumentRejected: true, changedTargetRejected: true, approvedTargetExecuted: true,
      navigationBoundToDocument: true
    })
  })
})

const fixturePageTest = `
;(async () => {
  class Input {
    type = 'password'
    autocomplete = 'current-password'
    value = 'Synthetic stored value'
    isConnected = true
    tagName = 'INPUT'
    getAttribute() { return null }
    getBoundingClientRect() { return { width: 1, height: 1 } }
  }
  const passwordField = new Input()
  const button = {
    tagName: 'BUTTON', innerText: 'Apply once', isConnected: true, clicked: 0,
    getAttribute() { return null },
    getBoundingClientRect() { return { width: 1, height: 1 } },
    click() { this.clicked += 1 },
  }
  let requestedNavigation
  globalThis.location = {
    protocol: 'https:', href: 'https://example.test/settings',
    assign: url => { requestedNavigation = url }
  }
  globalThis.document = { querySelector: () => passwordField, querySelectorAll: () => [passwordField, button], title: 'Synthetic test page' }
  globalThis.HTMLInputElement = Input
  globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' })
  button.ownerDocument = document
  passwordField.ownerDocument = document
  const targetDocument = pageAccess('identity', {})
  let capture
  if (typeof ensureAttached === 'function') {
    // Chrome uses AX records; test the adapter which projects them for Main.
    ensureAttached = async () => ({ nodes: new Map() })
    runPage = async () => ({ ok: true })
    cdp = async () => ({ nodes: [
      { role: { value: 'button' }, name: { value: 'Apply once' } },
      { role: { value: 'textbox' }, name: { value: 'Password' }, value: { value: passwordField.value } }
    ] })
    capture = await snapshot({ tabId: 7, ...targetDocument })
  } else {
    capture = pageAccess('snapshot', targetDocument)
  }
  const sensitiveField = pageAccess('prepare', { ...targetDocument, action: 'type', selector: 'input' })
  const prepared = pageAccess('prepare', { ...targetDocument, action: 'click', text: 'Apply once' })
  const params = { ...targetDocument, action: 'click', targetId: prepared.targetId }
  location.href = 'https://example.test/another-section'
  const wrongDocument = pageAccess('commit', params)
  const destination = 'https://example.test/next'
  const staleNavigation = pageAccess('navigate', { ...targetDocument, targetUrl: destination })
  const navigationDenied = Boolean(staleNavigation.error) && !requestedNavigation
  location.href = targetDocument.url
  button.innerText = 'Changed action'
  const changedTarget = pageAccess('commit', params)
  const final = pageAccess('prepare', { ...targetDocument, action: 'click', text: 'Changed action' })
  const correctTarget = pageAccess('commit', { ...params, targetId: final.targetId })
  const navigation = pageAccess('navigate', { ...targetDocument, targetUrl: destination })
  return {
    navigationBoundToDocument: navigationDenied && navigation.unchanged === false && requestedNavigation === destination,
    labelsOnly: capture.text.includes('Apply once') && !capture.text.includes(passwordField.value),
    sensitiveFieldRefused: Boolean(sensitiveField.error),
    wrongDocumentRejected: Boolean(wrongDocument.error),
    changedTargetRejected: Boolean(changedTarget.error),
    approvedTargetExecuted: Boolean(correctTarget.clicked) && button.clicked === 1
  }
})()
`

it('drives canvas pages with trusted mouse, key and paste events', async () => {
  const source = await readFile(path.join(process.cwd(), 'resources', 'chrome-bridge-extension', 'background.js'), 'utf8')
  const inertEvent = { addListener: () => undefined }
  const extension = {
    debugger: { onDetach: inertEvent },
    tabs: {
      onRemoved: inertEvent,
      get: async (tabId: number) => ({ id: tabId, active: true, windowId: 1 }),
      update: async () => ({})
    },
    windows: { update: async () => ({}) },
    runtime: { onInstalled: inertEvent, onStartup: inertEvent },
    alarms: { create: () => undefined, onAlarm: inertEvent }
  }
  const context = vm.createContext({ chrome: extension, browser: extension, crypto: webcrypto, URL, setInterval: () => undefined, addEventListener: () => undefined })
  const result = await vm.runInContext(source + `\n;(async () => {
    const cdpCalls = []
    runPage = async (tabId, command) => command === 'commit' ? { clicked: { mode: 'mouse', x: 120, y: 80 } } : { ok: true }
    cdp = async (tabId, method, params) => {
      cdpCalls.push({ method, params })
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F1' } } }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 }
      if (method === 'Runtime.callFunctionOn') {
        return params.awaitPromise ? { result: { value: { pasteObserved: true } } } : { result: { value: { armed: true } } }
      }
      return {}
    }
    const doc = { tabId: 7, url: 'https://docs.google.com/spreadsheets/d/synthetic/edit', documentId: 'doc' }
    const clicked = await commit({ ...doc, action: 'click', targetId: 't', approved: false })
    await keyAction({ ...doc, key: 'Enter' })
    await keyAction({ ...doc, key: 'ArrowDown', count: 2 })
    await pasteAction({ ...doc })
    let refused = false
    try { await keyAction({ ...doc, url: 'https://ads.google.com/aw/campaigns', key: 'Enter' }) } catch { refused = true }
    const keys = cdpCalls.filter(call => call.method === 'Input.dispatchKeyEvent')
    return {
      clicked: clicked.clicked,
      mouse: cdpCalls.filter(call => call.method === 'Input.dispatchMouseEvent').map(call => call.params.type),
      enter: keys[0].params,
      arrows: keys.filter(call => call.params.key === 'ArrowDown').map(call => call.params.type),
      pasteKey: keys.find(call => call.params.modifiers === 2 && call.params.key === 'v').params,
      refused
    }
  })()`, context)
  expect(result.clicked).toEqual({ mode: 'mouse', x: 120, y: 80 })
  expect(result.mouse).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased'])
  expect(result.enter).toMatchObject({ type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r' })
  expect(result.arrows).toEqual(['rawKeyDown', 'keyUp', 'rawKeyDown', 'keyUp'])
  expect(result.pasteKey).toMatchObject({ type: 'keyDown', key: 'v', code: 'KeyV', modifiers: 2, commands: ['paste'] })
  expect(result.refused).toBe(true)
})

it('drops stale Chromium AX references on debugger detach and restores a fresh map on reattach', async () => {
  const source = await readFile(path.join(process.cwd(), 'resources', 'chrome-bridge-extension', 'background.js'), 'utf8')
  let onDetach = (_event: { tabId: number }) => undefined
  const event = { addListener: () => undefined }
  const commands: string[] = []
  const extension = {
    debugger: {
      onDetach: { addListener: (listener: typeof onDetach) => { onDetach = listener } },
      attach: (_target: unknown, _version: string, callback: () => void) => callback(),
      sendCommand: (_target: unknown, method: string, _params: unknown, callback: (result: unknown) => void) => {
        commands.push(method)
        callback({})
      }
    },
    tabs: { onRemoved: event },
    runtime: { onInstalled: event, onStartup: event },
    alarms: { create: () => undefined, onAlarm: event }
  }
  const context = vm.createContext({ chrome: extension })
  vm.runInContext(source, context)
  vm.runInContext("tabState.set(7, { documentId: 'stale-document', nodes: new Map([[123, 456]]), attached: true })", context)
  onDetach({ tabId: 7 })
  expect(vm.runInContext('tabState.has(7)', context)).toBe(false)
  expect(await vm.runInContext("ensureAttached(7).then(state => ({ attached: state.attached, emptyNodes: state.nodes instanceof Map && state.nodes.size === 0 }))", context))
    .toEqual({ attached: true, emptyNodes: true })
  expect(commands).toContain('Emulation.setFocusEmulationEnabled')
})
