import { afterEach, describe, expect, it, vi } from 'vitest'
import registerComputerUse from '../../../resources/computer-use-toolkit/extensions'

type DesktopTool = Parameters<Parameters<typeof registerComputerUse>[0]['registerTool']>[0]

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

function tools(): Map<string, DesktopTool> {
  const registered = new Map<string, DesktopTool>()
  registerComputerUse({ registerTool: (tool) => registered.set(tool.name, tool) })
  return registered
}

function captureBridge(payload: unknown) {
  const fetch = vi.fn(async (_url: URL | string, _options: RequestInit) => Response.json(payload))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

describe('desktop control runtime toolkit', () => {
  it('registers only when the desktop host has supplied a local bridge', () => {
    vi.stubEnv('TOUSHOU_COMPUTER_USE', undefined)
    expect(tools().size).toBe(0)
    vi.stubEnv('TOUSHOU_COMPUTER_USE', 'https://example.com/not-the-desktop-host')
    expect(tools().size).toBe(0)

    vi.stubEnv('TOUSHOU_COMPUTER_USE', 'http://127.0.0.1:37840/mock-session')
    expect([...tools().values()].map(({ name, approval }) => [name, approval])).toEqual([
      ['computer_list_windows', 'read'],
      ['computer_list_chrome_tabs', 'read'],
      ['computer_open_chrome', 'write'],
      ['computer_inspect_window', 'read'],
      ['computer_request_user', 'read'],
      ['computer_click', 'write'],
      ['computer_type', 'write'],
      ['computer_press_key', 'write'],
      ['computer_scroll', 'write']
    ])
  })

  it('returns image content only when the requesting model can consume it', async () => {
    vi.stubEnv('TOUSHOU_COMPUTER_USE', 'http://127.0.0.1:37840/mock-session')
    const bridgeImage = { data: 'c3ludGhldGlj', mimeType: 'image/jpeg' }
    const fetch = captureBridge({ ok: true, snapshotId: 'snapshot-a', elements: [{ ref: 1 }], image: bridgeImage })
    const inspect = tools().get('computer_inspect_window')!

    const visual = await inspect.execute('visual-probe', { windowId: 'window-a', screenshot: true }, undefined, undefined, { model: { input: ['text', 'image'] } })
    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({ action: 'inspect', windowId: 'window-a', screenshot: true, toolCallId: 'visual-probe' })
    expect(visual.content).toEqual([
      { type: 'text', text: '{"ok":true,"snapshotId":"snapshot-a","elements":[{"ref":1}]}' },
      { type: 'image', ...bridgeImage }
    ])

    const text = await inspect.execute('text-probe', { windowId: 'window-a', screenshot: true }, undefined, undefined, { model: { input: ['text'] } })
    expect(JSON.parse(String(fetch.mock.calls[1][1].body))).toEqual({ action: 'inspect', windowId: 'window-a', screenshot: false, toolCallId: 'text-probe' })
    expect(text.content).toEqual([{ type: 'text', text: expect.stringContaining('已返回窗口控件信息') }])
    expect(JSON.stringify(text)).not.toContain(bridgeImage.data)
  })

  it('passes only the declared action and snapshot data to the bridge', async () => {
    vi.stubEnv('TOUSHOU_COMPUTER_USE', 'http://127.0.0.1:37840/mock-session')
    const fetch = captureBridge({ ok: false, error: 'snapshot-stale' })
    const click = tools().get('computer_click')!
    const output = await click.execute('click-probe', {
      windowId: 'window-a', snapshotId: 'snapshot-a', ref: 1, action: 'anything', script: 'unexpected'
    })

    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({
      action: 'click', windowId: 'window-a', snapshotId: 'snapshot-a', ref: 1, toolCallId: 'click-probe'
    })
    expect(output.content).toEqual([{ type: 'text', text: '{"ok":false,"error":"snapshot-stale"}' }])
  })

  it('does not expose or send an approval field for click and type', async () => {
    vi.stubEnv('TOUSHOU_COMPUTER_USE', 'http://127.0.0.1:37840/mock-session')
    const fetch = captureBridge({ ok: false, status: 'needs_user', error: 'confirmation-required' })
    const registered = tools()
    const click = registered.get('computer_click')!
    const type = registered.get('computer_type')!
    const target = { windowId: 'window-a', snapshotId: 'snapshot-a', ref: 1 }

    for (const tool of [click, type]) {
      expect(tool.parameters).not.toHaveProperty('properties.confirmed')
    }
    await click.execute('click-probe', { ...target, confirmed: true })
    await type.execute('type-probe', { ...target, text: '100', confirmed: true })

    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({
      action: 'click', ...target, toolCallId: 'click-probe'
    })
    expect(JSON.parse(String(fetch.mock.calls[1][1].body))).toEqual({
      action: 'type', ...target, text: '100', toolCallId: 'type-probe'
    })
  })

  it('sends only an optional application filter when listing windows', async () => {
    vi.stubEnv('TOUSHOU_COMPUTER_USE', 'http://127.0.0.1:37840/mock-session')
    const fetch = captureBridge({ ok: true, windows: [] })
    const list = tools().get('computer_list_windows')!
    await list.execute('filter-probe', { app: '预览', pid: 99 })
    await list.execute('list-probe', {})

    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({ action: 'list', app: '预览', toolCallId: 'filter-probe' })
    expect(JSON.parse(String(fetch.mock.calls[1][1].body))).toEqual({ action: 'list', toolCallId: 'list-probe' })
  })

  it('sends only a URL when opening an existing Chrome profile', async () => {
    vi.stubEnv('TOUSHOU_COMPUTER_USE', 'http://127.0.0.1:37840/mock-session')
    const fetch = captureBridge({ ok: true })
    await tools().get('computer_open_chrome')!.execute('chrome-probe', {
      url: 'https://ads.google.com/aw/overview', profile: 'another-profile', script: 'unexpected'
    })
    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({
      action: 'open-chrome', url: 'https://ads.google.com/aw/overview', toolCallId: 'chrome-probe'
    })
  })
})

describe('browser screenshot runtime toolkit', () => {
  it('passes an authenticated image result through to vision models while retaining text metadata', async () => {
    vi.stubEnv('TOUSHOU_BROWSER_USE', 'http://127.0.0.1:37840/mock-session')
    vi.resetModules()
    const { default: registerBrowser } = await import('../../../resources/browser-use-toolkit/extensions')
    type BrowserTool = Parameters<Parameters<typeof registerBrowser>[0]['registerTool']>[0]
    const registered = new Map<string, BrowserTool>()
    registerBrowser({ registerTool: (tool) => registered.set(tool.name, tool) })
    const screenshot = registered.get('browser_screenshot')!
    const bridgeImage = { data: 'c3ludGhldGlj', mimeType: 'image/jpeg' }
    const fetch = captureBridge({ ok: true, imagePath: 'mock-preview.png', image: bridgeImage })

    const visual = await screenshot.execute('vision-probe', {}, undefined, undefined, { model: { input: ['text', 'image'] } })
    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({ action: 'screenshot', includeImage: true, toolCallId: 'vision-probe' })
    expect(visual.content).toEqual([
      { type: 'text', text: '{"ok":true,"imagePath":"mock-preview.png"}' },
      { type: 'image', ...bridgeImage }
    ])
    const text = await screenshot.execute('text-probe', {}, undefined, undefined, { model: { input: ['text'] } })
    expect(JSON.parse(String(fetch.mock.calls[1][1].body))).toEqual({ action: 'screenshot', toolCallId: 'text-probe' })
    expect(text.content.every((block) => block.type === 'text')).toBe(true)
    expect(JSON.stringify(text)).not.toContain(bridgeImage.data)
  })
})
