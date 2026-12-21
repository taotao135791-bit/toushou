import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WebContents } from 'electron'

const mocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  verifyStatus: vi.fn(),
  accessibility: vi.fn(),
  screen: vi.fn(),
  openExternal: vi.fn(),
  openChrome: vi.fn(),
  initialize: vi.fn(),
  driverCall: vi.fn(),
  sessionSnapshot: vi.fn(),
  sendMessage: vi.fn(),
  session: { cwd: '/fixture' }
}))
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: mocks.openChrome
}))
vi.mock('electron', () => ({
  shell: { openExternal: mocks.openExternal },
  systemPreferences: { isTrustedAccessibilityClient: mocks.accessibility, getMediaAccessStatus: mocks.screen }
}))
vi.mock('../computerUse/driver', async (importOriginal) => ({
  ...await importOriginal<typeof import('../computerUse/driver')>(),
  computerUseBinary: () => '/fixture/driver',
  computerUseHelperApp: () => '/fixture/helper.app',
  computerUseHelperArchive: () => '/fixture/helper.zip',
  installComputerUseHelper: () => ({ ok: true }),
  getComputerUseStatus: mocks.getStatus,
  verifyComputerUseStatus: mocks.verifyStatus,
  ComputerUseDriver: class {
    initialize = mocks.initialize
    call = mocks.driverCall
    close() {}
  }
}))
vi.mock('../omp', () => ({
  getSession: () => mocks.session,
  getSessionBridgeAccess: () => ({ cwd: '/fixture', mode: 'full', remoteReadonly: false }),
  getSessionRuntimeSnapshot: mocks.sessionSnapshot,
  sendMessage: mocks.sendMessage
}))
vi.mock('../store', () => ({ getStore: () => 'zh' }))

import { beginComputerUseTurn, computerUseEnv, continueComputerUse, endComputerUseTurn, initComputerUseBridge, parseComputerUseRequest, prepareMetaAdsPluginInChrome, revokeComputerUseSession, setupComputerUsePermission } from '../computerUseBridge'
import { inspectChromePage, isCampaignDelete, isCampaignManagementPage, isHighRiskField, isStableChromePage, riskCategory, validateChromeUrl } from '../computerUse/browserTarget'
import { noteAgentToolCall } from '../agentToolCalls'
import { currentRunEpoch, stateForTest } from '../computerUse/live'

const windowId = 'a'.repeat(32)
const snapshotId = 'b'.repeat(32)
const target = { windowId, snapshotId }

/** Mint a runtime-started call and attach its id to the bridge request. */
async function boundRequest(endpoint: string, sessionId: string, body: Record<string, unknown>) {
  const callId = 'call-' + Math.random().toString(36).slice(2)
  noteAgentToolCall(sessionId, callId, `computer_${String(body.action ?? 'list')}`, currentRunEpoch(sessionId) ?? 0)
  return (await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, toolCallId: callId })
  })).json()
}

describe('computer use system permissions', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  beforeEach(() => {
    vi.resetAllMocks()
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  })
  afterEach(() => {
    Object.defineProperty(process, 'platform', platform)
  })

  it('opens the ChatGPT plugins page, prepares Meta Ads with verified controls and leaves creation to the user', async () => {
    const url = 'https://chatgpt.com/plugins'
    const mcp = 'https://mcp.facebook.com/ads'
    const chrome = { pid: 1_000_000_000, window_id: 80, app_name: 'Google Chrome', title: '', bounds: { width: 1280, height: 800 } }
    const signal = new AbortController().signal
    mocks.verifyStatus.mockResolvedValueOnce({ accessibilityGranted: false })
    await expect(prepareMetaAdsPluginInChrome(signal)).resolves.toBe('unavailable')
    expect(mocks.driverCall).not.toHaveBeenCalled()
    expect(mocks.openChrome).not.toHaveBeenCalled()

    mocks.verifyStatus.mockResolvedValue({ accessibilityGranted: true, screenRecordingGranted: false })
    mocks.openChrome.mockImplementation((_bin, _args, _options, done) => done(null, '', ''))
    const ax = (role: string, index: number, label: string, value?: string) => ({
      role, label, value, in_web_content: true, actions: ['AXPress'], element_index: index, element_token: 's00000001:' + index
    })
    const add = ax('AXPopUpButton', 4, '添加')
    const catalog = Array.from({ length: 150 }, (_, index) => ax('AXButton', 20 + index, 'Catalog plugin ' + index))
    const menu = ax('AXMenuItem', 5, '添加自定义 MCP 服务器')
    const form = (name: string, server: string, auth: string) => [
      ax('AXHeading', 6, '添加自定义 MCP 服务器'),
      { ...ax('AXTextField', 7, '名称', name || '自定义工具'), placeholder: '自定义工具' },
      { ...ax('AXTextField', 8, '服务器 URL', server || 'https://example.com/mcp'), placeholder: 'https://example.com/mcp' },
      ax('AXPopUpButton', 9, '身份验证', auth),
      ax('AXCheckBox', 10, '我已了解，并希望继续'),
      ax('AXButton', 11, '创建为插件')
    ]
    const observation = (elements: object[]) => ({ structuredContent: {
      ...chrome, snapshot_id: 's00000001', ui_tree_revision: 2,
      elements: [{ role: 'AXTextField', label: 'Address and search bar', element_index: 3, value: url }, ...elements]
    } })
    const observe = (elements: object[]) => {
      mocks.driverCall.mockResolvedValueOnce(observation(elements)).mockResolvedValueOnce(observation(elements))
    }
    const delivered = () => mocks.driverCall.mockResolvedValueOnce({ structuredContent: { ok: true } })
    mocks.driverCall.mockResolvedValueOnce({ structuredContent: { windows: [chrome] } })
    observe([add]); delivered()
    observe([add, ...catalog, menu]); delivered()
    observe(form('', '', 'No authentication')); delivered()
    observe(form('Meta Ads', '', 'No authentication')); delivered()
    observe(form('Meta Ads', mcp, 'No authentication')); delivered()
    observe([...form('Meta Ads', mcp, 'No authentication'), ax('AXMenuItem', 12, 'OAuth')]); delivered()
    observe(form('Meta Ads', mcp, 'OAuth'))
    await expect(prepareMetaAdsPluginInChrome(signal)).resolves.toBe('ready-for-confirmation')
    expect(mocks.openChrome).toHaveBeenCalledWith('/usr/bin/open', ['-b', 'com.google.Chrome', url], expect.any(Object), expect.any(Function))
    const actions = mocks.driverCall.mock.calls.filter(([method]) => method === 'type_text' || method === 'click')
    expect(actions.every(([, args]) => args.delivery_mode === 'foreground')).toBe(true)
    expect(actions.map(([method, { element_token, text }]) => [method, element_token, text])).toEqual([
      ['click', 's00000001:4', undefined], ['click', 's00000001:5', undefined],
      ['type_text', 's00000001:7', 'Meta Ads'], ['type_text', 's00000001:8', mcp],
      ['click', 's00000001:9', undefined], ['click', 's00000001:12', undefined]
    ])
    expect(mocks.driverCall.mock.calls.filter(([method]) => method === 'get_window_state')
      .every(([, args]) => args.include_screenshot === false && args.max_elements >= 800)).toBe(true)

    mocks.driverCall.mockClear().mockResolvedValueOnce({ structuredContent: { windows: [chrome] } })
    observe(form('A different plugin', '', 'OAuth'))
    await expect(prepareMetaAdsPluginInChrome(signal)).resolves.toBe('needs-user')
    expect(mocks.driverCall.mock.calls.some(([method]) => method === 'type_text' || method === 'click')).toBe(false)
  })

  it('requests Accessibility only through explicit setup and returns the verified status', async () => {
    mocks.getStatus.mockReturnValue({ readiness: 'permission-required', accessibilityGranted: false })
    mocks.accessibility.mockReturnValue(false)
    mocks.verifyStatus.mockResolvedValue({
      readiness: 'screen-permission-required', accessibilityGranted: false, screenRecordingGranted: false
    })

    await expect(setupComputerUsePermission('accessibility')).resolves.toMatchObject({ readiness: 'screen-permission-required' })

    expect(mocks.openExternal.mock.calls).toEqual([['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility']])
    expect(mocks.verifyStatus).toHaveBeenCalledTimes(2)
    expect(mocks.accessibility).not.toHaveBeenCalled()
  })

  it('opens Screen Recording settings without requesting Accessibility', async () => {
    mocks.getStatus.mockReturnValue({ readiness: 'permission-required', accessibilityGranted: false })
    mocks.screen.mockReturnValue('denied')
    mocks.verifyStatus.mockResolvedValue({
      readiness: 'permission-required', accessibilityGranted: false, screenRecordingGranted: false
    })

    await setupComputerUsePermission('screen')
    expect(mocks.openExternal.mock.calls).toEqual([['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture']])
    expect(mocks.accessibility).not.toHaveBeenCalled()

    mocks.openExternal.mockClear()
    mocks.getStatus.mockReturnValue({ readiness: 'ready', accessibilityGranted: true, screenRecordingGranted: true })
    mocks.screen.mockReturnValue('granted')
    mocks.verifyStatus.mockResolvedValue({ readiness: 'ready', accessibilityGranted: true, screenRecordingGranted: true })
    await setupComputerUsePermission('screen')
    await setupComputerUsePermission('accessibility')
    expect(mocks.openExternal).not.toHaveBeenCalled()
    expect(mocks.accessibility).not.toHaveBeenCalled()
  })

  it('lists only titled Chrome windows so a blank utility window cannot be targeted', async () => {
    await initComputerUseBridge()
    const sessionId = 'chrome-window-fixture'
    const endpoint = computerUseEnv(sessionId).TOUSHOU_COMPUTER_USE
    beginComputerUseTurn(sessionId, { isDestroyed: () => false } as WebContents)
    try {
      mocks.getStatus.mockReturnValue({ readiness: 'ready', accessibilityGranted: true, screenRecordingGranted: true })
      mocks.driverCall.mockResolvedValueOnce({ structuredContent: { windows: [
        { pid: 495, window_id: 1, app_name: 'Google Chrome', title: '' },
        { pid: 495, window_id: 2, app_name: 'Google Chrome', title: '广告系列 - Google Ads' }
      ] } })
      const listed = await boundRequest(endpoint, sessionId, { action: 'list', app: 'Chrome' })
      expect(listed).toMatchObject({ ok: true, windows: [{ appName: 'Google Chrome', title: '广告系列 - Google Ads' }] })
      expect(listed.windows).toHaveLength(1)
    } finally {
      revokeComputerUseSession(sessionId)
    }
  })

  it('returns silent permission errors in chat and keeps AX reads available without screen access', async () => {
    await initComputerUseBridge()
    const sessionId = 'computer-use-permission-fixture'
    const endpoint = computerUseEnv(sessionId).TOUSHOU_COMPUTER_USE
    beginComputerUseTurn(sessionId, { isDestroyed: () => false } as WebContents)
    const request = (body: object) => boundRequest(endpoint, sessionId, body as Record<string, unknown>)
    try {
      mocks.getStatus.mockReturnValue({ readiness: 'permission-required', accessibilityGranted: false })
      await expect(request({ action: 'list' })).resolves.toMatchObject({
        ok: false, error: 'accessibility-required', hint: expect.stringContaining('插件 → 电脑控制')
      })
      expect(mocks.initialize).not.toHaveBeenCalled()

      mocks.getStatus.mockReturnValue({ readiness: 'screen-permission-required', accessibilityGranted: true, screenRecordingGranted: false })
      mocks.driverCall.mockResolvedValueOnce({
        structuredContent: { windows: [{ pid: 1_000_000_000, window_id: 80, app_name: 'Fixture', title: 'Fixture window' }] }
      }).mockResolvedValueOnce({
        structuredContent: { elements: [{ role: 'AXButton', label: 'Fixture button', element_token: 's00000001:4' }] }
      })
      const listed = await request({ action: 'list' })
      expect(listed.ok).toBe(true)
      const windowId = listed.windows[0].windowId
      await expect(request({ action: 'inspect', windowId, screenshot: true })).resolves.toMatchObject({
        ok: true, snapshotId: expect.any(String),
        elements: [{ label: 'Fixture button', ref: 1, role: 'AXButton', value: '' }],
        screenshotUnavailable: expect.stringContaining('插件 → 电脑控制')
      })
      expect(mocks.driverCall).toHaveBeenLastCalledWith('get_window_state',
        expect.objectContaining({ include_accessibility_tree: true, include_screenshot: false }), expect.any(AbortSignal))
      expect(mocks.driverCall).toHaveBeenCalledTimes(2)
      expect(mocks.openExternal).not.toHaveBeenCalled()
      expect(mocks.accessibility).not.toHaveBeenCalled()
      expect(mocks.screen).not.toHaveBeenCalled()
    } finally {
      revokeComputerUseSession(sessionId)
    }
  })
})

describe('computer use bridge input', () => {
  it('accepts window-scoped operations with refs and exact snapshot ids', () => {
    const click = { action: 'click', ...target, ref: 120 }
    expect(parseComputerUseRequest(click)).toEqual(click)
    const normalized = { action: 'click', ...target, nx: 0.9, ny: 0.5 }
    expect(parseComputerUseRequest(normalized)).toEqual(normalized)
    expect(parseComputerUseRequest({ ...click, confirmed: true })).toEqual(click)
    expect(parseComputerUseRequest({ action: 'click', ...target, nx: 1.2, ny: 0.5 })).toBeNull()
    expect(parseComputerUseRequest({ action: 'inspect', windowId, screenshot: true, path: '/tmp/ignored' }))
      .toEqual({ action: 'inspect', windowId, screenshot: true })
    expect(parseComputerUseRequest({ action: 'type', ...target, text: '中文\nText' }))
      .toEqual({ action: 'type', ...target, text: '中文\nText' })
  })

  it('rejects raw window ids, arbitrary commands and stale or ambiguous targets', () => {
    const cases = [
      { action: 'inspect', windowId: '42', screenshot: true },
      { action: 'launch', application: 'Terminal' },
      { action: 'click', windowId, ref: 1 },
      { action: 'click', ...target, ref: 1, x: 50, y: 80 },
      { action: 'click', ...target, x: -1, y: 20 },
      { action: 'key', ...target, key: 'Command+Space' },
      { action: 'type', ...target, text: 'bad\u0000input' },
      { action: 'scroll', ...target, direction: 'down', amount: 999 }
    ]
    for (const input of cases) expect(parseComputerUseRequest(input)).toBeNull()
  })
})

describe('external Chrome read scope', () => {
  const url = 'https://ads.google.com/aw/overview'
  const address = { role: 'AXTextField', label: '地址和搜索栏', value: 'ads.google.com/aw/overview', element_index: 3 }
  const content = {
    role: 'AXLink', label: '示例账户', url: 'https://ads.google.com/aw/overview?ocid=123', in_web_content: true
  }
  const state = {
    pid: 10,
    window_id: 14,
    window_title: 'Google Ads',
    elements: [
      address,
      content,
      { role: 'AXLink', label: '帮助', url: 'https://support.google.com/google-ads', in_web_content: true },
      { role: 'AXTextField', label: '搜索', value: 'edited text', in_web_content: true },
      { role: 'AXButton', label: '浏览器工具栏' }
    ],
    observations: [{ role: 'AXStaticText', label: '昨日消耗', value: '$100', in_web_content: true }]
  }
  it('uses the public URL from native Chrome and narrows observations to web page content', () => {
    expect(parseComputerUseRequest({ action: 'open-chrome', url })).toEqual({ action: 'open-chrome', url })
    expect(inspectChromePage(state)).toEqual({
      url: new URL(url),
      addressIndex: 3,
      controls: [],
      elements: [
        { role: 'AXStaticText', label: '昨日消耗', value: '$100' },
        { role: 'AXLink', label: '示例账户', href: content.url },
        { role: 'AXLink', label: '帮助' }
      ]
    })
  })
  it('projects scoped actionable controls and navigation without exposing edited values', () => {
    const button = { role: 'AXButton', in_web_content: true, actions: ['AXPress'], element_token: 's00000001:3' }
    const page = inspectChromePage({ ...state,
      observations: [...state.observations, { role: 'AXStaticText', parent_index: 6, label: 'fixture-edited-value', in_web_content: true }],
      elements: [address,
      { ...button, label: 'Save changes', actions: ['AXPress', 'AXShowMenu'] },
      { ...button, role: 'AXDisclosureTriangle', label: 'Browse metrics', element_token: 's00000001:4' },
      { ...button, role: 'AXLink', label: 'View chart', element_token: 's00000001:5', url: 'https://ads.google.com/aw/reports' },
      { ...button, role: 'AXTextField', title: 'Current query: fixture-edited-value', placeholder: 'Search report',
        label: 'fixture-edited-value', value: 'fixture-edited-value', actions: [], element_index: 6, element_token: 's00000001:6' },
      { ...button, role: 'AXTextArea', label: 'fixture-edited-value', value: 'fixture-edited-value',
        actions: [], element_token: 's00000001:7' },
      { ...button, role: 'AXStaticText', label: 'Not actionable', element_token: 's00000001:8' },
      { ...button, label: 'Browser chrome', in_web_content: false, element_token: 's00000001:9' },
      { ...button, label: 'Disabled', enabled: false, element_token: 's00000001:10' },
      { ...button, label: 'No actions', actions: [], element_token: 's00000001:11' },
      { ...button, label: 'Invalid token', element_token: 'fake-token' },
      { ...button, role: 'AXLink', label: 'Protected URL', url: 'https://ads.tiktok.com/', element_token: 's00000001:12' },
      { ...button, role: 'AXMenuItem', label: 'Remove item', element_token: 's00000001:13' }
    ] })
    expect(page).toMatchObject({ controls: [
      { ref: 1, token: 's00000001:3', role: 'AXButton', label: 'Save changes', canPress: true, canType: false, navigation: false },
      { ref: 2, token: 's00000001:4', role: 'AXDisclosureTriangle', label: 'Browse metrics', canPress: true, canType: false, navigation: true },
      { ref: 3, token: 's00000001:5', role: 'AXLink', label: 'View chart', canPress: true, canType: false, navigation: true },
      { ref: 4, token: 's00000001:6', role: 'AXTextField', label: 'Search report', canPress: false, canType: true, navigation: false },
      { ref: 5, token: 's00000001:7', role: 'AXTextArea', label: '', canPress: false, canType: true, navigation: false },
      { ref: 6, token: 's00000001:13', role: 'AXMenuItem', label: 'Remove item', canPress: true, canType: false, navigation: false }
    ] })
    expect(JSON.stringify(page)).not.toContain('fixture-edited-value')
  })
  it('rejects ambiguous or edited addresses, protected destinations and login content', () => {
    expect(inspectChromePage({ ...state, elements: [{ ...address, in_web_content: true }, content] }))
      .toEqual({ error: 'chrome-page-unverified' })
    expect(inspectChromePage({ ...state, elements: [...state.elements, { ...address, element_index: 5 }] }))
      .toEqual({ error: 'chrome-page-unverified' })
    expect(inspectChromePage({ ...state, elements: [...state.elements, { role: 'AXTextField', subrole: 'AXSecureTextField', in_web_content: true }] }))
      .toEqual({ error: 'chrome-sign-in-page' })
    expect(inspectChromePage({ ...state, elements: [{ ...address, value: 'adsmanager.facebook.com/adsmanager' }, content] }))
      .toEqual({ error: 'protected-meta-page' })
    expect(validateChromeUrl('https://ads.tiktok.com/i18n', 'open')).toEqual({ error: 'protected-tiktok-page' })
    expect(validateChromeUrl('https://accounts.google.com/ServiceLogin', 'open')).toEqual({ error: 'chrome-sign-in-page' })
    // Campaign money/status changes need one-time approval; report-editor work does not.
    expect(riskCategory('修改预算')).toBe('budget-bid')
    expect(riskCategory('调整出价')).toBe('budget-bid')
    expect(riskCategory('上广告')).toBe('launch')
    expect(riskCategory('启用广告系列')).toBe('launch')
    expect(riskCategory('暂停广告')).toBe('pause')
    for (const label of ['保存', '发布报告', '应用', '创建图表', '编辑', '确认', '下载', '导出 CSV', '搜索']) {
      expect(riskCategory(label)).toBeNull()
    }
    for (const label of ['预算', '出价', 'bid', 'budget']) {
      expect(isHighRiskField(label)).toBe(true)
    }
    for (const label of ['广告系列名称', '最终网址', '搜索']) {
      expect(isHighRiskField(label)).toBe(false)
    }
    expect(isCampaignDelete('删除广告系列', true)).toBe(true)
    expect(isCampaignDelete('Delete campaign', true)).toBe(true)
    expect(isCampaignDelete('删除', true)).toBe(true)
    expect(isCampaignDelete('删除报告', true)).toBe(false)
    expect(isCampaignDelete('删除图表', true)).toBe(false)
    expect(isCampaignDelete('删除', false)).toBe(false)
    expect(isCampaignManagementPage(new URL('https://ads.google.com/aw/campaigns'))).toBe(true)
    expect(isCampaignManagementPage(new URL('https://ads.google.com/aw/reporting/123'))).toBe(false)
    for (const value of ['https://127.0.0.1/', 'http://example.com/', 'https://user:pass@example.com/', 'chrome://settings/']) {
      expect(validateChromeUrl(value, 'open')).toEqual({ error: 'invalid-chrome-url' })
    }
    const verification = { ...state, since_status: 'no_change' }
    expect(isStableChromePage(state, verification, 3)).toBe(true)
    expect(isStableChromePage(state, { ...verification, focused_element: '[3] AXTextField "地址和搜索栏"' }, 3)).toBe(false)
    // Live pages change counters between reads; that alone is not a replaced tab.
    expect(isStableChromePage(state, { ...verification, since_status: 'diff' }, 3)).toBe(true)
    // A tab title can change while the page finishes loading; pid/window stay the same.
    expect(isStableChromePage(state, { ...verification, window_title: 'Google Ads · 加载中' }, 3)).toBe(true)
    expect(isStableChromePage(state, { ...verification, window_id: 15 }, 3)).toBe(false)
  })
})

describe('computer use run binding and handoff', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  beforeEach(() => {
    vi.resetAllMocks()
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
    mocks.getStatus.mockReturnValue({ readiness: 'ready', accessibilityGranted: true, screenRecordingGranted: true })
  })
  afterEach(() => {
    Object.defineProperty(process, 'platform', platform)
  })

  async function startChromeFixture(sessionId: string, focusedLabel?: string) {
    await initComputerUseBridge()
    const endpoint = computerUseEnv(sessionId).TOUSHOU_COMPUTER_USE
    const owner = { isDestroyed: () => false } as WebContents
    const chrome = { pid: 12995, window_id: 80, app_name: 'Google Chrome', title: 'Synthetic campaign fixture' }
    const state = {
      ...chrome, snapshot_id: 's00000001', ui_tree_revision: 1, window_title: chrome.title,
      ...(focusedLabel && { focused_element: `[9] AXTextField "${focusedLabel}"` }),
      elements: [
        { role: 'AXTextField', label: 'Address and search bar', value: 'ads.google.com/aw/overview', element_index: 3 },
        { role: 'AXButton', label: 'Pause campaign', actions: ['AXPress'], element_token: 's00000001:8', in_web_content: true },
        { role: 'AXButton', label: 'Delete campaign', actions: ['AXPress'], element_token: 's00000001:10', in_web_content: true },
        ...(focusedLabel ? [{ role: 'AXTextField', label: focusedLabel, element_index: 9, element_token: 's00000001:9', in_web_content: true }] : [])
      ]
    }
    let observedState: Record<string, unknown> = state
    mocks.driverCall.mockImplementation(async (name, args) => {
      if (name === 'get_window_state' && args?.include_screenshot) {
        return { structuredContent: { ...chrome, capture_id: 'capture-1', screenshot_width: 800, screenshot_height: 600 },
          content: [{ type: 'image', mimeType: 'image/png', data: 'cG5n' }] }
      }
      return { structuredContent: name === 'list_windows' ? { windows: [chrome] } : name === 'get_window_state' ? observedState : { ok: true } }
    })
    mocks.sessionSnapshot.mockReturnValue({ state: 'idle', pendingWork: false })
    mocks.sendMessage.mockImplementation((id, _message, _attachments, _options, sender, resumeEpoch) => {
      beginComputerUseTurn(id, sender, resumeEpoch)
      return true
    })
    beginComputerUseTurn(sessionId, owner)
    const request = (body: Record<string, unknown>) => boundRequest(endpoint, sessionId, body)
    const inspect = async () => {
      const listed = await request({ action: 'list', app: 'Chrome' })
      expect(listed).toMatchObject({ ok: true, windows: [{ appName: 'Google Chrome' }] })
      const windowId = listed.windows[0].windowId
      const observed = await request({ action: 'inspect', windowId })
      expect(observed).toMatchObject({ ok: true, snapshotId: expect.any(String) })
      return { windowId, snapshotId: observed.snapshotId }
    }
    return { owner, request, inspect, state, show: (next: Record<string, unknown>) => { observedState = next } }
  }

  it('accepts only the original owner’s Continue after terminal idle and keeps their approval in later runs', async () => {
    const sessionId = 'computer-use-risk-approved'
    const { owner, request, inspect } = await startChromeFixture(sessionId)
    const other = { isDestroyed: () => false } as WebContents
    try {
      await expect(request({ action: 'click', ...await inspect(), ref: 1, confirmed: true }))
        .resolves.toMatchObject({ ok: false, error: 'confirmation-required' })
      expect(mocks.driverCall.mock.calls.some(([name]) => name === 'click')).toBe(false)
      await expect(request({ action: 'request-user', reason: 'Another handoff' }))
        .resolves.toMatchObject({ ok: false, error: 'handed-off' })
      const initialEpoch = currentRunEpoch(sessionId)!
      endComputerUseTurn(sessionId)
      beginComputerUseTurn(sessionId, owner)
      expect(stateForTest(sessionId)).toMatchObject({ runEpoch: initialEpoch, phase: 'handed_off' })
      await expect(request({ action: 'list' })).resolves.toMatchObject({ ok: false, error: 'handed-off' })
      await expect(continueComputerUse(sessionId, other, initialEpoch)).resolves.toMatchObject({ ok: false, error: 'owner-mismatch' })
      await expect(continueComputerUse(sessionId, owner, initialEpoch + 1)).resolves.toMatchObject({ ok: false, error: 'stale-handoff' })
      expect(mocks.sendMessage).not.toHaveBeenCalled()
      await expect(continueComputerUse(sessionId, owner, initialEpoch)).resolves.toEqual({ ok: true })
      expect(mocks.sendMessage).toHaveBeenCalledWith(sessionId, '继续', undefined, undefined, owner, initialEpoch)
      expect(currentRunEpoch(sessionId)).toBe(initialEpoch + 1)
      await expect(request({ action: 'click', ...await inspect(), ref: 1 })).resolves.toMatchObject({ ok: true })
      endComputerUseTurn(sessionId)
      beginComputerUseTurn(sessionId, owner)
      await expect(request({ action: 'click', ...await inspect(), ref: 1 })).resolves.toMatchObject({ ok: true })
      await expect(request({ action: 'click', ...await inspect(), ref: 2 })).resolves.toMatchObject({ ok: false, error: 'campaign-delete-forbidden' })
      endComputerUseTurn(sessionId)
      beginComputerUseTurn(sessionId, other)
      await expect(request({ action: 'click', ...await inspect(), ref: 1 })).resolves.toMatchObject({ ok: false, error: 'confirmation-required' })
      expect(mocks.driverCall.mock.calls.filter(([name]) => name === 'click')).toHaveLength(2)
    } finally {
      revokeComputerUseSession(sessionId)
    }
  })

  it('keeps an ordinary login handoff distinct from approval for a risky action', async () => {
    const sessionId = 'computer-use-ordinary-handoff'
    const { owner, request, inspect } = await startChromeFixture(sessionId)
    try {
      await expect(request({ action: 'request-user', reason: 'Finish signing in' })).resolves.toMatchObject({ ok: true, status: 'needs_user' })
      endComputerUseTurn(sessionId)
      await expect(continueComputerUse(sessionId, owner, currentRunEpoch(sessionId)!)).resolves.toEqual({ ok: true })
      await expect(request({ action: 'click', ...await inspect(), ref: 1 })).resolves.toMatchObject({ ok: false, error: 'confirmation-required' })
      expect(mocks.driverCall.mock.calls.some(([name]) => name === 'click')).toBe(false)
    } finally {
      revokeComputerUseSession(sessionId)
    }
  })

  it('leaves no approval behind when sending Continue fails', async () => {
    const sessionId = 'computer-use-continue-send-failure'
    const { owner, request, inspect } = await startChromeFixture(sessionId)
    try {
      await expect(request({ action: 'click', ...await inspect(), ref: 1 })).resolves.toMatchObject({ ok: false, error: 'confirmation-required' })
      endComputerUseTurn(sessionId)
      mocks.sendMessage.mockReturnValueOnce(false)
      await expect(continueComputerUse(sessionId, owner, currentRunEpoch(sessionId)!)).resolves.toMatchObject({ ok: false, error: 'send-failed' })
      expect(stateForTest(sessionId)?.phase).toBe('handed_off')
      endComputerUseTurn(sessionId, 'stopped')
      beginComputerUseTurn(sessionId, owner)
      await expect(request({ action: 'click', ...await inspect(), ref: 1 })).resolves.toMatchObject({ ok: false, error: 'confirmation-required' })
      expect(mocks.driverCall.mock.calls.some(([name]) => name === 'click')).toBe(false)
    } finally {
      revokeComputerUseSession(sessionId)
    }
  })

  it('protects no-ref typing into a focused Chrome budget field', async () => {
    const sessionId = 'computer-use-focused-budget'
    const { request, inspect } = await startChromeFixture(sessionId, 'Daily budget')
    try {
      await expect(request({ action: 'type', ...await inspect(), text: '100', confirmed: true }))
        .resolves.toMatchObject({ ok: false, error: 'confirmation-required', hint: expect.stringContaining('Daily budget') })
      expect(mocks.driverCall.mock.calls.some(([name]) => name === 'type_text')).toBe(false)
    } finally {
      revokeComputerUseSession(sessionId)
    }
  })

  it('accepts updated ad filters and rejects the same table in another account', async () => {
    const sessionId = 'computer-use-chrome-account'
    const { request, inspect, state, show } = await startChromeFixture(sessionId)
    const report = (account: string, filter: string) => ({
      ...state, elements: [
        { ...state.elements[0], value: `ads.google.com/aw/overview?ocid=${account}&filter=${filter}` },
        { ...state.elements[1], label: 'Report settings' }
      ]
    })
    try {
      show(report('123', 'all'))
      const target = await inspect()
      show(report('456', 'all'))
      await expect(request({ action: 'click', ...target, ref: 1 })).resolves.toMatchObject({ error: 'snapshot-stale' })
      expect(mocks.driverCall.mock.calls.some(([name]) => name === 'click')).toBe(false)
      show(report('123', 'active'))
      await expect(request({ action: 'click', ...target, ref: 1 })).resolves.toMatchObject({ ok: true })
    } finally {
      revokeComputerUseSession(sessionId)
    }
  })

  it.each([
    { original: ['North', 'South'], updated: ['South', 'North'], forwarded: true },
    { original: ['North', 'South'], updated: ['South', 'West'], forwarded: false },
    { original: ['North', 'North'], updated: ['North', 'South'], forwarded: false },
    { original: ['North', 'South'], updated: ['North', 'North'], forwarded: false }
  ])('resolves a Chrome row target after a table changes (forwarded: $forwarded, original: $original, updated: $updated)', async ({ original, updated, forwarded }) => {
    const sessionId = 'computer-use-chrome-row'
    const { request, inspect, state, show } = await startChromeFixture(sessionId)
    try {
      const table = (names: string[], snapshotId: string, revision: number) => ({
        ...state, snapshot_id: snapshotId, ui_tree_revision: revision,
        elements: [state.elements[0], ...names.flatMap((name, index) => {
          const row = 8 + index * 3
          return [
            { role: 'AXRow', label: name, element_index: row, in_web_content: true },
            { role: 'AXGroup', label: 'Row actions', element_index: row + 1, parent_index: row, in_web_content: true },
            { role: 'AXButton', label: 'Edit', actions: ['AXPress'], element_index: row + 2, parent_index: row + 1,
              element_token: `${snapshotId}:${row + 2}`, in_web_content: true }
          ]
        })]
      })
      show(table(original, 's00000011', 8))
      const target = await inspect()
      show(table(updated, 's00000012', 10))
      const result = await request({ action: 'click', ...target, ref: 1 })
      if (forwarded) {
        expect(result).toMatchObject({ ok: true })
        expect(mocks.driverCall).toHaveBeenLastCalledWith('click',
          expect.objectContaining({ element_token: 's00000012:13', ui_tree_revision: 10 }), expect.any(AbortSignal))
      } else {
        expect(result).toMatchObject({ ok: false, error: 'snapshot-stale', hint: expect.stringContaining('重新查看') })
        expect(mocks.driverCall.mock.calls.some(([name]) => name === 'click')).toBe(false)
      }
    } finally {
      revokeComputerUseSession(sessionId)
    }
  })

  it('uses row names behind repeated Chrome buttons and ignores the AXColumn copy', async () => {
    const sessionId = 'computer-use-unnamed-ad-rows'
    const { request, inspect, state, show } = await startChromeFixture(sessionId)
    const root = { role: 'AXWindow', depth: 0, element_index: 0, frame: { x: 500, y: 200, w: 400, h: 300 } }
    const table = (snapshotId: string, names: string[], metric: string) => ({
      ...state, snapshot_id: snapshotId, elements: [root, state.elements[0], ...names.flatMap((label, index) => {
        const row = 10 + index * 8
        const position = { x: 680, y: 280 + index * 36, w: 40, h: 20 }
        return [
          { role: 'AXRow', element_index: row, in_web_content: true },
          { role: 'AXCell', element_index: row + 1, parent_index: row, in_web_content: true },
          { role: 'AXStaticText', label: 'Enabled', element_index: row + 2, parent_index: row + 1, in_web_content: true },
          { role: 'AXLink', label, url: `https://ads.google.com/aw/overview#${label.split(' ')[0]}`, element_index: row + 3, parent_index: row + 1, in_web_content: true },
          { role: 'AXStaticText', label: metric, element_index: row + 4, parent_index: row + 1, in_web_content: true },
          { role: 'AXButton', label: 'Edit', actions: ['AXPress'], element_index: row + 5, parent_index: row,
            element_token: `${snapshotId}:${row + 5}`, in_web_content: true, frame: position }
        ]
      }),
      { role: 'AXColumn', element_index: 80, in_web_content: true },
      { role: 'AXButton', label: 'Edit', actions: ['AXPress'], element_index: 81, parent_index: 80,
        element_token: `${snapshotId}:81`, in_web_content: true }]
    })
    try {
      show(table('s00000011', ['North budget campaign', 'South campaign'], '247'))
      const target = await inspect()
      const page = await request({ action: 'inspect', windowId: target.windowId, screenshot: true })
      expect(page.controls).toMatchObject([{ ref: 1, context: 'North budget campaign' }, { ref: 2, context: 'South campaign' }])
      expect(page).toMatchObject({ imageWidth: 800, imageHeight: 600, windowWidth: 400, windowHeight: 300 })
      const shot = { windowId: target.windowId, snapshotId: page.snapshotId }
      await expect(request({ action: 'click', ...shot, x: 400, y: 180 })).resolves.toMatchObject({ ok: true })
      expect(mocks.driverCall).toHaveBeenLastCalledWith('click',
        expect.objectContaining({ element_token: 's00000011:15' }), expect.any(AbortSignal))
      await expect(request({ action: 'click', ...shot, x: 400, y: 180 })).resolves.toMatchObject({ error: 'invalid-capture' })

      const old = await inspect()
      show(table('s00000012', ['South campaign', 'North budget campaign'], '981'))
      await expect(request({ action: 'click', ...old, ref: 1 })).resolves.toMatchObject({ ok: true })
      expect(mocks.driverCall).toHaveBeenLastCalledWith('click',
        expect.objectContaining({ element_token: 's00000012:23' }), expect.any(AbortSignal))
      const beforeMove = await request({ action: 'inspect', windowId: target.windowId, screenshot: true })
      show(table('s00000013', ['North budget campaign', 'South campaign'], '982'))
      await expect(request({ action: 'click', windowId: target.windowId, snapshotId: beforeMove.snapshotId, x: 400, y: 180 }))
        .resolves.toMatchObject({ error: 'snapshot-stale' })
      expect(mocks.driverCall.mock.calls.filter(([name]) => name === 'click')).toHaveLength(2)
    } finally {
      revokeComputerUseSession(sessionId)
    }
  })

  it('rejects a Chrome focus change and sends stable typing to the last observed control', async () => {
    const sessionId = 'computer-use-chrome-focus-change'
    const { request, inspect, state, show } = await startChromeFixture(sessionId)
    try {
      const page = (snapshotId: string, searchIndex: number, focusedIndex: number) => ({
        ...state, snapshot_id: snapshotId,
        focused_element: `[${focusedIndex}] AXTextField "Focused field"`,
        elements: [state.elements[0],
          { role: 'AXSearchField', label: 'Search', element_index: searchIndex, element_token: `${snapshotId}:${searchIndex}`, in_web_content: true },
          { role: 'AXTextField', label: 'Report name', element_index: 9, element_token: `${snapshotId}:9`, in_web_content: true }]
      })
      const first = page('s00000011', 8, 8)
      show(first)
      const target = await inspect()
      mocks.driverCall.mockResolvedValueOnce({ structuredContent: first })
        .mockResolvedValueOnce({ structuredContent: page('s00000012', 8, 9) })
      await expect(request({ action: 'type', ...target, text: 'Example' })).resolves
        .toMatchObject({ ok: false, error: 'snapshot-stale', hint: expect.stringContaining('输入框') })
      expect(mocks.driverCall.mock.calls.some(([name]) => name === 'type_text')).toBe(false)

      mocks.driverCall.mockResolvedValueOnce({ structuredContent: first })
        .mockResolvedValueOnce({ structuredContent: page('s00000013', 11, 11) })
      await expect(request({ action: 'type', ...target, text: 'Example' })).resolves.toMatchObject({ ok: true })
      expect(mocks.driverCall).toHaveBeenLastCalledWith('type_text',
        expect.objectContaining({ element_token: 's00000013:11', text: 'Example' }), expect.any(AbortSignal))
    } finally {
      revokeComputerUseSession(sessionId)
    }
  })

  it('mints a strictly increasing epoch across two ended runs', () => {
    const owner = { isDestroyed: () => false } as WebContents
    beginComputerUseTurn('epoch-fixture', owner)
    expect(currentRunEpoch('epoch-fixture')).toBe(1)
    endComputerUseTurn('epoch-fixture')
    beginComputerUseTurn('epoch-fixture', owner)
    expect(currentRunEpoch('epoch-fixture')).toBe(2)
    revokeComputerUseSession('epoch-fixture')
  })

  it('refuses actions that are not bound to a runtime tool call in the current run', async () => {
    await initComputerUseBridge()
    const sessionId = 'computer-use-binding-fixture'
    const endpoint = computerUseEnv(sessionId).TOUSHOU_COMPUTER_USE
    beginComputerUseTurn(sessionId, { isDestroyed: () => false } as WebContents)
    try {
      const unbound = await fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'list' })
      })
      expect(unbound.status).toBe(403)
      expect(await unbound.json()).toMatchObject({ ok: false, error: 'call-unbound' })

      // A call recorded in an older run cannot borrow the new run's authority.
      beginComputerUseTurn(sessionId, { isDestroyed: () => false } as WebContents)
      noteAgentToolCall(sessionId, 'stale-call', 'computer_click', 0)
      const stale = await fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'list', toolCallId: 'stale-call' })
      })
      expect(stale.status).toBe(403)
      expect(await stale.json()).toMatchObject({ ok: false, error: 'run-ended' })
    } finally {
      revokeComputerUseSession(sessionId)
    }
  })

  it('hands control to the user and refuses automatic input until resumed', async () => {
    await initComputerUseBridge()
    const sessionId = 'computer-use-handoff-fixture'
    const endpoint = computerUseEnv(sessionId).TOUSHOU_COMPUTER_USE
    beginComputerUseTurn(sessionId, { isDestroyed: () => false } as WebContents)
    const request = (body: object) => boundRequest(endpoint, sessionId, body as Record<string, unknown>)
    try {
      await expect(request({ action: 'request-user', reason: '需要用户登录' })).resolves.toMatchObject({
        ok: true, status: 'needs_user'
      })
      const blocked = await request({ action: 'click', ...target, ref: 1 })
      expect(blocked).toMatchObject({ ok: false, error: 'handed-off' })
      expect(mocks.driverCall).not.toHaveBeenCalled()

      // The handoff survives the agent's terminal idle, and a later user Stop
      // (no turn left) still clears the handed-off surface.
      endComputerUseTurn(sessionId)
      expect(stateForTest(sessionId)?.phase).toBe('handed_off')
      endComputerUseTurn(sessionId, 'stopped')
      expect(stateForTest(sessionId)?.phase).toBe('stopped')
    } finally {
      revokeComputerUseSession(sessionId)
    }
  })

  it('retires an idle handoff and its recovery state when the session closes', async () => {
    await initComputerUseBridge()
    const sessionId = 'computer-use-closed-handoff'
    const endpoint = computerUseEnv(sessionId).TOUSHOU_COMPUTER_USE
    const owner = { isDestroyed: () => false, send: vi.fn() } as unknown as WebContents
    beginComputerUseTurn(sessionId, owner)
    try {
      await expect(boundRequest(endpoint, sessionId, { action: 'request-user' })).resolves.toMatchObject({ status: 'needs_user' })
      endComputerUseTurn(sessionId)
      const epoch = currentRunEpoch(sessionId)!
      revokeComputerUseSession(sessionId)
      expect(owner.send).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ phase: 'stopped' }))
      expect(stateForTest(sessionId)).toBeNull()
      await expect(continueComputerUse(sessionId, owner, epoch)).resolves.toMatchObject({ ok: false, error: 'not-handed-off' })
    } finally {
      revokeComputerUseSession(sessionId)
    }
  })

  it('uses verified Windows window enumeration without macOS permission flags', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    await initComputerUseBridge()
    const sessionId = 'computer-use-windows-window-check'
    const endpoint = computerUseEnv(sessionId).TOUSHOU_COMPUTER_USE
    const owner = { isDestroyed: () => false } as WebContents
    beginComputerUseTurn(sessionId, owner)
    try {
      mocks.getStatus.mockReturnValue({
        readiness: 'observation-ready', windowsProbe: { driverResponding: true, windowEnumeration: 'verified' }
      })
      mocks.driverCall.mockResolvedValue({ structuredContent: { windows: [
        { pid: 4321, window_id: 21, app_name: 'Fixture', title: 'Fixture window' }
      ] } })
      await expect(boundRequest(endpoint, sessionId, { action: 'list' })).resolves.toMatchObject({
        ok: true, windows: [{ appName: 'Fixture', title: 'Fixture window' }]
      })
      expect(mocks.verifyStatus).not.toHaveBeenCalled()

      const unavailable = {
        readiness: 'driver-unavailable', windowsProbe: { driverResponding: true, windowEnumeration: 'failed' }
      }
      mocks.getStatus.mockReturnValue(unavailable)
      mocks.verifyStatus.mockResolvedValue(unavailable)
      mocks.driverCall.mockClear()
      await expect(boundRequest(endpoint, sessionId, { action: 'list' })).resolves.toMatchObject({
        ok: false, error: 'driver-unavailable', hint: expect.stringContaining('重新检测')
      })
      expect(mocks.driverCall).not.toHaveBeenCalled()
    } finally {
      revokeComputerUseSession(sessionId)
    }
  })

  it('returns a capture-bound screenshot and uses its capture id for coordinate clicks', async () => {
    await initComputerUseBridge()
    const sessionId = 'computer-use-capture-fixture'
    const endpoint = computerUseEnv(sessionId).TOUSHOU_COMPUTER_USE
    beginComputerUseTurn(sessionId, { isDestroyed: () => false } as WebContents)
    const request = (body: object) => boundRequest(endpoint, sessionId, body as Record<string, unknown>)
    const fixtureWindow = { pid: 4321, window_id: 21, app_name: 'Fixture', title: 'Fixture window' }
    try {
      mocks.driverCall.mockResolvedValueOnce({ structuredContent: { windows: [fixtureWindow] } })
      // Inspect now takes the screenshot-only PNG read first (mints capture_id)
      // and the accessibility tree read last (final refs/revision).
      mocks.driverCall
        .mockResolvedValueOnce({ structuredContent: { capture_id: 'capture-1', screenshot_width: 400, screenshot_height: 300 },
          content: [{ type: 'image', mimeType: 'image/png', data: 'cG5n' }] })
        .mockResolvedValueOnce({ structuredContent: { elements: [], observations: [], window_bounds: { width: 400, height: 300 }, ui_tree_revision: 7 } })
      const listed = await request({ action: 'list' })
      const inspected = await request({ action: 'inspect', windowId: listed.windows[0].windowId, screenshot: true })
      expect(inspected).toMatchObject({ ok: true, image: { data: 'cG5n', mimeType: 'image/png' }, snapshotId: expect.any(String) })

      mocks.driverCall
        .mockResolvedValueOnce({ structuredContent: { windows: [fixtureWindow] } })
        .mockResolvedValueOnce({ structuredContent: { ok: true } })
      const clicked = await request({ action: 'click', windowId: listed.windows[0].windowId, snapshotId: inspected.snapshotId, x: 10, y: 20 })
      expect(clicked).toMatchObject({ ok: true })
      expect(mocks.driverCall).toHaveBeenLastCalledWith('click',
        expect.objectContaining({ x: 10, y: 20, capture_id: 'capture-1' }), expect.any(AbortSignal))
    } finally {
      revokeComputerUseSession(sessionId)
    }
  })

  it('returns static observations separately from actionable element refs', async () => {
    await initComputerUseBridge()
    const sessionId = 'computer-use-observations-fixture'
    const endpoint = computerUseEnv(sessionId).TOUSHOU_COMPUTER_USE
    beginComputerUseTurn(sessionId, { isDestroyed: () => false } as WebContents)
    const request = (body: object) => boundRequest(endpoint, sessionId, body as Record<string, unknown>)
    try {
      mocks.driverCall
        .mockResolvedValueOnce({ structuredContent: { windows: [{ pid: 4321, window_id: 21, app_name: 'Fixture', title: 'Fixture window' }] } })
        .mockResolvedValueOnce({ structuredContent: {
          elements: [{ role: 'AXButton', label: 'Save', element_token: 's00000001:3' }],
          observations: [
            { role: 'AXStaticText', label: '昨日消耗', value: '$100' },
            { role: 'AXStaticText', label: '仅标签' },
            { role: 'AXTextField', subrole: 'AXSecureTextField', label: 'secret', value: 'secret' }
          ],
          observations_truncated: true
        } })
      const listed = await request({ action: 'list' })
      const inspected = await request({ action: 'inspect', windowId: listed.windows[0].windowId })
      expect(inspected).toMatchObject({
        ok: true,
        elements: [{ ref: 1, role: 'AXButton', label: 'Save', value: '' }],
        observations: [{ role: 'AXStaticText', label: '昨日消耗', value: '$100' }, { role: 'AXStaticText', label: '仅标签' }],
        truncated: true
      })
      expect(JSON.stringify(inspected)).not.toContain('secret')
    } finally {
      revokeComputerUseSession(sessionId)
    }
  })
})

it('operates verified Chrome controls during a local turn without an explicit browser keyword', async () => {
  vi.resetAllMocks()
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  const sessionId = 'computer-use-native-chrome'
  await initComputerUseBridge()
  const endpoint = computerUseEnv(sessionId).TOUSHOU_COMPUTER_USE
  beginComputerUseTurn(sessionId, { isDestroyed: () => false } as WebContents)
  const request = (body: object) => boundRequest(endpoint, sessionId, body as Record<string, unknown>)
  const chrome = { pid: 12995, window_id: 80, app_name: 'Google Chrome', title: 'Fixture Chrome window' }
  const observation = { ...chrome, snapshot_id: 's00000001', ui_tree_revision: 1, window_title: 'Fixture' }
  const tab = { role: 'AXRadioButton', subrole: 'AXTabButton', element_index: 5, element_token: 's00000001:5',
    parent_index: 0, enabled: true, selected: false, actions: ['AXPress'], label: 'Fixture tab' }
  const tabState = { ...observation, elements: [{ role: 'AXWindow', element_index: 0, depth: 0 }, tab] }
  const pageState = {
    ...observation, elements: [
      { role: 'AXTextField', label: 'Address and search bar', value: 'example.com/ui', element_index: 3 },
      { role: 'AXButton', label: 'Expand list', actions: ['AXPress', 'AXShowMenu'], element_token: 's00000001:8', in_web_content: true }
    ]
  }
  const changedTab = { ...tabState, snapshot_id: 's00000002', elements: [tabState.elements[0], { ...tab, element_token: 's00000002:5' }] }
  const verified = { ...pageState }
  try {
    mocks.getStatus.mockReturnValue({ readiness: 'ready', accessibilityGranted: true, screenRecordingGranted: true })
    mocks.driverCall.mockResolvedValueOnce({ structuredContent: { windows: [chrome] } })
    const listed = await request({ action: 'list', app: 'Chrome' })
    const windowId = listed.windows[0].windowId
    mocks.driverCall.mockResolvedValueOnce({ structuredContent: tabState })
    const readTabs = await request({ action: 'chrome-tabs', windowId })
    expect(readTabs.tabs).toEqual([{ label: 'Fixture tab', ref: 1, selected: false }])
    mocks.driverCall.mockResolvedValueOnce({ structuredContent: changedTab }).mockResolvedValueOnce({ structuredContent: { ok: true } })
    await expect(request({ action: 'click', windowId, snapshotId: readTabs.snapshotId, ref: 1 })).resolves.toMatchObject({ ok: true })
    expect(mocks.driverCall).toHaveBeenLastCalledWith('click', expect.objectContaining({ element_token: 's00000002:5' }), expect.any(AbortSignal))
    mocks.driverCall.mockResolvedValueOnce({ structuredContent: pageState }).mockResolvedValueOnce({ structuredContent: verified })
    const page = await request({ action: 'inspect', windowId })
    expect(page.controls).toEqual([{ ref: 1, role: 'AXButton', label: 'Expand list', canPress: true, canType: false }])
    const latestPageState = { ...pageState, snapshot_id: 's00000003', elements: [
      pageState.elements[0], { ...pageState.elements[1], element_token: 's00000003:8' }
    ] }
    mocks.driverCall.mockResolvedValueOnce({ structuredContent: pageState })
      .mockResolvedValueOnce({ structuredContent: latestPageState })
      .mockResolvedValueOnce({ structuredContent: { ok: true } })
    await expect(request({ action: 'click', windowId, snapshotId: page.snapshotId, ref: 1 })).resolves.toMatchObject({ ok: true })
    expect(mocks.driverCall).toHaveBeenLastCalledWith('click', expect.objectContaining({ element_token: 's00000003:8' }), expect.any(AbortSignal))

    const protectedPage = { ...pageState, elements: [
      { ...pageState.elements[0], value: 'ads.google.com/aw/overview' },
      { ...pageState.elements[1], label: '暂停广告' },
      { role: 'AXPopUpButton', label: '下载', actions: ['AXPress'], element_token: 's00000001:9', in_web_content: true }
    ] }
    mocks.driverCall.mockResolvedValueOnce({ structuredContent: protectedPage }).mockResolvedValueOnce({ structuredContent: protectedPage })
    const openPage = await request({ action: 'inspect', windowId })
    expect(openPage).toMatchObject({ ok: true })
    expect(openPage.readonly).toBeUndefined()
    expect(openPage.controls.map((control: { label: string }) => control.label)).toEqual(expect.arrayContaining(['暂停广告', '下载']))
    const downloadRef = openPage.controls.find((control: { label: string }) => control.label === '下载').ref
    // A download popup is a menu; soft unconfirmed means dispatched, not failed.
    mocks.driverCall.mockResolvedValueOnce({ structuredContent: protectedPage })
      .mockResolvedValueOnce({ structuredContent: protectedPage })
      .mockResolvedValueOnce({ structuredContent: { ok: false, error: 'action-unconfirmed' } })
    await expect(request({ action: 'click', windowId, snapshotId: openPage.snapshotId, ref: downloadRef }))
      .resolves.toMatchObject({ ok: true, status: 'dispatched', outcome: 'outcome_unknown' })
    // Ref actions clear the snapshot; re-inspect, then a campaign status change must stop.
    mocks.driverCall.mockResolvedValueOnce({ structuredContent: protectedPage }).mockResolvedValueOnce({ structuredContent: protectedPage })
    const again = await request({ action: 'inspect', windowId })
    const pauseRef = again.controls.find((control: { label: string }) => control.label === '暂停广告').ref
    const beforeWrite = mocks.driverCall.mock.calls.length
    mocks.driverCall.mockResolvedValueOnce({ structuredContent: protectedPage })
      .mockResolvedValueOnce({ structuredContent: protectedPage })
    await expect(request({ action: 'click', windowId, snapshotId: again.snapshotId, ref: pauseRef }))
      .resolves.toMatchObject({ ok: false, status: 'needs_user', error: 'confirmation-required' })
    expect(mocks.driverCall.mock.calls.slice(beforeWrite).some(([name]) => name === 'click')).toBe(false)
  } finally {
    revokeComputerUseSession(sessionId)
    Object.defineProperty(process, 'platform', platform)
  }
})
