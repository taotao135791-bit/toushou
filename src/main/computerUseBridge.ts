import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { shell, type WebContents } from 'electron'
import type { ComputerUsePermission, ComputerUseStatus } from '../shared/types'
import {
  ComputerUseDriver,
  computerUseBinary,
  computerUseHelperApp,
  computerUseHelperArchive,
  getComputerUseStatus,
  installComputerUseHelper,
  verifyComputerUseStatus
} from './computerUse/driver'
import { inspectChromePage, isGoogleChrome, isStableChromePage, validateChromeUrl } from './computerUse/browserTarget'
import { parseChromeTabs } from './computerUse/chromeTabs'

type WindowTarget = { pid: number; nativeId: number; appName: string; title: string; chrome: boolean }
type Snapshot = {
  id: string
  windowId: string
  refs: Map<number, string>
  captureId?: string
  width: number
  height: number
  revision?: number
}
type ChromeControl = { label: string; role: string; token: string; canPress: boolean; canType: boolean; navigation: boolean }
type ChromeSnapshot = {
  id: string
  windowId: string
  pageUrl?: string
  controls: Map<number, ChromeControl>
  capture?: { id: string; width: number; height: number }
}
type ChromeRequest = Extract<Request, { windowId: string }>
type Turn = {
  owner: WebContents
  windows: Map<string, WindowTarget>
  controller: AbortController
  scope?: string
  snapshot?: Snapshot
  chromeSnapshot?: ChromeSnapshot
  driver?: ComputerUseDriver
  busy: boolean
}
type Request = { action: 'list'; app?: string } |
  { action: 'open-chrome'; url: string } |
  ({ windowId: string } & (
    { action: 'inspect'; screenshot: boolean } | { action: 'chrome-tabs' } |
    ({ snapshotId: string } & (
      { action: 'click'; ref: number } |
      { action: 'click'; x: number; y: number } |
      { action: 'type'; ref?: number; text: string } |
      { action: 'key'; key: string } |
      { action: 'scroll'; direction: 'up' | 'down' | 'left' | 'right'; amount: number }
    ))
  ))

const tokens = new Map<string, string>()
const turns = new Map<string, Turn>()
let port: number | undefined
let ready: Promise<void> | undefined
let activeRequest: Turn | undefined
const MAX_BODY = 32 * 1024
const MAX_IMAGE = 1_300_000
const openBrowser = promisify(execFile)
const allowedKeys = new Set(['Tab', 'Enter', 'Return', 'Escape', 'Backspace', 'Delete', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End'])
const blockedApps = /^(?:投手|TouShou|System Settings|System Preferences|系统设置|SystemUIServer|Control Center|SecurityAgent|Keychain Access|钥匙串访问|Terminal|终端|iTerm(?:2)?|Windows Terminal|PowerShell|Command Prompt|Registry Editor|Chromium|Safari|Microsoft Edge|msedge|Firefox|Brave(?: Browser)?|Opera|Vivaldi|Arc|Zen(?: Browser)?)$/i
const chromeErrors: Record<string, string> = {
  'invalid-chrome-url': '请使用公开网站的 HTTPS 链接，或在 Chrome 打开目标网页后重试。',
  'protected-meta-page': 'Meta 广告数据请通过已授权的 Meta Ads 连接读取。',
  'protected-tiktok-page': 'TikTok 广告数据请通过已授权的 TikTok Ads 连接读取。',
  'chrome-sign-in-page': '请在 Chrome 中自行登录，打开要查看的页面后再继续。',
  'chrome-page-unverified': '请切换到要查看的 Chrome 标签页，点一下网页内容退出地址栏，页面加载后再试。',
  'chrome-readonly': '该广告页面只支持读取和导航。'
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function string(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : ''
}
function opaque(): string {
  return randomBytes(16).toString('hex')
}
function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
}
function validRef(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= 120
}
function coord(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1500
}
const fail = (error: string, hint?: string) => ({ ok: false as const, error, ...(hint && { hint }) })

export function parseComputerUseRequest(raw: unknown): Request | null {
  const body = record(raw)
  const { action, windowId, snapshotId, ref, x, y, text, key, direction, amount } = body
  if (action === 'list') {
    if (body.app === undefined) return { action }
    const appName = string(body.app, 100)
    return appName ? { action, app: appName } : null
  }
  if (action === 'open-chrome' && typeof body.url === 'string' && body.url.length <= 2048) return { action, url: body.url }
  if (!validId(windowId)) return null
  if (action === 'inspect') return { action, windowId, screenshot: body.screenshot === true }
  if (action === 'chrome-tabs') return { action, windowId }
  if (!validId(snapshotId)) return null
  const target = { windowId, snapshotId }
  if (action === 'click') {
    if (validRef(ref) && x === undefined && y === undefined) return { action, ...target, ref }
    if (ref === undefined && coord(x) && coord(y)) return { action, ...target, x, y }
  }
  if (action === 'type' && (ref === undefined || validRef(ref)) &&
      typeof text === 'string' && text.length > 0 && text.length <= 4000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) {
    return { action, ...target, text, ...(ref !== undefined && { ref }) }
  }
  if (action === 'key' && typeof key === 'string' && allowedKeys.has(key)) return { action, ...target, key }
  if (action === 'scroll' && (direction === 'up' || direction === 'down' || direction === 'left' || direction === 'right') &&
      (amount === undefined || (Number.isSafeInteger(amount) && Number(amount) >= 1 && Number(amount) <= 10))) {
    return { action, ...target, direction, amount: amount === undefined ? 3 : Number(amount) }
  }
  return null
}

export function beginComputerUseTurn(sessionId: string, owner?: WebContents): void {
  endComputerUseTurn(sessionId)
  if (!port || !owner || owner.isDestroyed()) return
  turns.set(sessionId, { owner, windows: new Map(), controller: new AbortController(), busy: false })
}

export function endComputerUseTurn(sessionId: string): void {
  const turn = turns.get(sessionId)
  if (!turn) return
  turns.delete(sessionId)
  turn.controller.abort()
  turn.driver?.close()
}

export function revokeComputerUseSession(sessionId: string): void {
  endComputerUseTurn(sessionId)
  for (const [token, id] of tokens) if (id === sessionId) tokens.delete(token)
}

export function shutdownComputerUse(): void {
  for (const id of turns.keys()) endComputerUseTurn(id)
}

export function computerUseEnv(sessionId: string): Record<string, string> {
  if (!port || !computerUseBinary()) return {}
  const token = opaque()
  tokens.set(token, sessionId)
  if (tokens.size > 512) {
    const oldest = tokens.keys().next().value
    if (oldest) tokens.delete(oldest)
  }
  return { TOUSHOU_COMPUTER_USE: `http://127.0.0.1:${port}/${token}` }
}

export function initComputerUseBridge(): Promise<void> {
  if (ready) return ready
  // First launch installs the fixed-identity helper so the permission flow is
  // ready without an explicit download step.
  if (process.platform === 'darwin' && !computerUseBinary() && computerUseHelperArchive()) installComputerUseHelper()
  if (!computerUseBinary()) return Promise.resolve()
  ready = new Promise((resolve, reject) => {
    const server = createServer((req, res) => void handle(req, res))
    const handleError = (error: Error) => { ready = undefined; port = undefined; reject(error) }
    server.once('error', handleError)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') { server.close(); handleError(new Error('computer-use bridge could not bind')); return }
      port = address.port
      server.unref()
      resolve()
    })
  })
  return ready
}

function send(res: ServerResponse, status: number, value: unknown): void {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const sessionId = tokens.get((req.url ?? '').slice(1))
  if (req.method !== 'POST' || !sessionId || req.headers['content-type'] !== 'application/json') return send(res, 403, fail('forbidden'))
  const turn = turns.get(sessionId)
  if (!turn || turn.owner.isDestroyed() || turn.controller.signal.aborted) return send(res, 403, fail('local-turn-required'))
  if (turn.busy || activeRequest) return send(res, 200, fail('computer-busy'))
  req.setTimeout(5000, () => req.destroy())
  turn.busy = true
  activeRequest = turn
  const closed = new AbortController()
  res.once('close', () => closed.abort())
  try {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > MAX_BODY) { res.setHeader('connection', 'close'); return send(res, 413, fail('request-too-large')) }
      chunks.push(chunk)
    }
    let tool: Request | null
    try { tool = parseComputerUseRequest(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
    catch { return send(res, 400, fail('bad-request')) }
    if (!tool) return send(res, 400, fail('bad-request'))
    req.setTimeout(0)
    const signal = AbortSignal.any([closed.signal, turn.controller.signal, AbortSignal.timeout(40_000)])
    send(res, 200, await run(sessionId, turn, tool, signal))
  } catch {
    turn.driver?.close()
    turn.driver = undefined
    turn.snapshot = undefined
    turn.chromeSnapshot = undefined
    send(res, 200, fail('driver-unavailable', '本次电脑控制未收到确认结果。请重新查看目标窗口后再决定下一步。'))
  } finally {
    turn.busy = false
    if (activeRequest === turn) activeRequest = undefined
  }
}

function resultData(result: Record<string, unknown>): Record<string, unknown> {
  const structured = record(result.structuredContent)
  if (Object.keys(structured).length) return structured
  for (const item of Array.isArray(result.content) ? result.content : []) {
    const part = record(item)
    if (part.type !== 'text' || typeof part.text !== 'string') continue
    try { return record(JSON.parse(part.text)) } catch { /* Human-readable errors are projected by the bridge. */ }
  }
  return {}
}

function windowTargets(data: Record<string, unknown>, includeChrome = false): WindowTarget[] {
  if (!Array.isArray(data.windows)) return []
  const targets: WindowTarget[] = []
  for (const raw of data.windows) {
    const entry = record(raw)
    const { pid, window_id: nativeId } = entry
    const appName = string(entry.app_name, 100)
    const title = string(entry.title, 140)
    const chrome = isGoogleChrome(appName)
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(nativeId) || Number(pid) < 1 || Number(nativeId) < 1 ||
        pid === process.pid || !appName || (chrome ? !includeChrome : !title || blockedApps.test(appName.replace(/\.exe$/i, '')))) continue
    targets.push({ pid: Number(pid), nativeId: Number(nativeId), appName, title: chrome ? 'Chrome 标签页' : title, chrome })
    if (targets.length === 40) break
  }
  return targets
}

function computerUseAppName(): string {
  // The helper app, not TouShou, is the macOS permission subject.
  return '投手电脑控制'
}

/** Called only by the explicit setup action on the Computer Use plugin card. */
export async function setupComputerUsePermission(permission: ComputerUsePermission): Promise<ComputerUseStatus> {
  if (process.platform === 'darwin') {
    const status = await verifyComputerUseStatus()
    if (status.readiness !== 'unsupported-platform' && status.readiness !== 'not-available') {
      if (permission === 'accessibility' && status.accessibilityGranted !== true) {
        await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility')
      }
      if (permission === 'screen' && status.screenRecordingGranted !== true) {
        await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
      }
    }
  }
  return await verifyComputerUseStatus()
}

/** Installs or repairs the helper after an explicit card action. */
export async function installComputerUse(): Promise<ComputerUseStatus> {
  const installed = installComputerUseHelper()
  if (!installed.ok) {
    return { ...(await verifyComputerUseStatus()), detail: installed.error ?? '电脑控制组件安装失败。' }
  }
  return await verifyComputerUseStatus()
}

/** Reveals the helper so the user can drag it into the Accessibility list. */
export function revealComputerUseHelper(): boolean {
  const app = computerUseHelperApp()
  if (process.platform !== 'darwin' || !existsSync(app)) return false
  shell.showItemInFolder(app)
  return true
}

function screenshotContent(result: Record<string, unknown>) {
  return Array.isArray(result.content) ? result.content.map(record).find(item => item.type === 'image' &&
    (item.mimeType === 'image/png' || item.mimeType === 'image/jpeg') && typeof item.data === 'string' &&
    item.data.length <= MAX_IMAGE && /^[A-Za-z0-9+/]+={0,2}$/.test(item.data)) : undefined
}

async function readNativeChrome(driver: ComputerUseDriver, target: WindowTarget, signal: AbortSignal,
  live: () => unknown, { tabs = false, screenshot = false, freshControls = false } = {}) {
  const args = { pid: target.pid, window_id: target.nativeId, include_accessibility_tree: true, include_screenshot: false,
    max_elements: 320, max_depth: tabs ? 6 : 22, tree_format: 'elements',
    ...(screenshot && { include_screenshot: true, max_image_dimension: 1200 }) }
  const result = await driver.call('get_window_state', args, signal)
  const state = resultData(result)
  if (!live()) return fail('local-turn-required')
  if (result.isError === true || typeof state.snapshot_id !== 'string' || state.pid !== target.pid || state.window_id !== target.nativeId) {
    return fail('chrome-page-unverified', chromeErrors['chrome-page-unverified'])
  }
  if (tabs) return { ok: true as const, state, result, page: undefined }
  const page = inspectChromePage(state)
  if ('error' in page) return fail(page.error, chromeErrors[page.error])
  const verification = await driver.call('get_window_state', { ...args, include_screenshot: false, since: state.snapshot_id }, signal)
  if (!live()) return fail('local-turn-required')
  if (verification.isError === true || !isStableChromePage(state, resultData(verification), page.addressIndex)) {
    return fail('chrome-page-unverified', chromeErrors['chrome-page-unverified'])
  }
  if (freshControls) {
    // Cua advances its token registry even for an unchanged differential read.
    // Dispatch only with tokens issued by the final full observation.
    const latestResult = await driver.call('get_window_state', args, signal)
    const latest = resultData(latestResult)
    if (!live()) return fail('local-turn-required')
    if (latestResult.isError === true || typeof latest.snapshot_id !== 'string' || latest.pid !== target.pid ||
        latest.window_id !== target.nativeId || latest.window_title !== state.window_title) return fail('snapshot-stale')
    const latestPage = inspectChromePage(latest)
    if ('error' in latestPage) return fail(latestPage.error, chromeErrors[latestPage.error])
    if (latestPage.url.href !== page.url.href || latestPage.addressIndex !== page.addressIndex) return fail('snapshot-stale')
    return { ok: true as const, state: latest, result: latestResult, page: latestPage }
  }
  return { ok: true as const, state, result, page }
}

function isReadOnlyAdsPage(url: URL): boolean {
  return ['ads.google.com', 'hq1.appsflyer.com', 'suite.adjust.com'].includes(url.hostname)
}

function tabControl(tab: ReturnType<typeof parseChromeTabs>[number]): ChromeControl {
  return { ...tab, role: 'tab', canPress: true, canType: false, navigation: true }
}

async function runNativeChrome(driver: ComputerUseDriver, target: WindowTarget, turn: Turn, tool: ChromeRequest,
  screenAvailable: boolean, signal: AbortSignal, live: () => unknown) {
  if (tool.action === 'inspect' || tool.action === 'chrome-tabs') {
    turn.chromeSnapshot = undefined
    const tabs = tool.action === 'chrome-tabs'
    const screenshot = tool.action === 'inspect' && tool.screenshot && screenAvailable
    let observed = await readNativeChrome(driver, target, signal, live, { tabs })
    if (!observed.ok) return observed
    if (screenshot && observed.page && !isReadOnlyAdsPage(observed.page.url)) {
      const url = observed.page.url.href
      observed = await readNativeChrome(driver, target, signal, live, { screenshot: true })
      if (!observed.ok) return observed
      if (observed.page?.url.href !== url) return fail('snapshot-stale')
    }
    const id = opaque()
    if (tabs) {
      const available = parseChromeTabs(observed.state)
      if (!available.length) return fail('chrome-tabs-unavailable', '未能读取标签栏。请确认 Chrome 窗口已打开，或切换到目标标签页后重试。')
      turn.chromeSnapshot = { id, windowId: tool.windowId, controls: new Map(available.map((tab, i) => [i + 1, tabControl(tab)])) }
      return { ok: true, snapshotId: id, tabs: available.map(({ label, selected }, i) => ({ ref: i + 1, label, selected })) }
    }
    const page = observed.page!
    const readonly = isReadOnlyAdsPage(page.url)
    const controls = readonly ? page.controls.filter(control => control.navigation) : page.controls
    const image = screenshot && !readonly ? screenshotContent(observed.result) : undefined
    const { capture_id: captureId, screenshot_width: width, screenshot_height: height } = observed.state
    const capture = image && typeof captureId === 'string' && typeof width === 'number' && typeof height === 'number' ? { id: captureId, width, height } : undefined
    turn.chromeSnapshot = { id, windowId: tool.windowId, pageUrl: page.url.href, controls: new Map(controls.map(control => [control.ref, control])), capture }
    return { ok: true, snapshotId: id, origin: page.url.origin, elements: page.elements, readonly,
      controls: controls.map(({ ref, role, label, canPress, canType }) => ({ ref, role, label, canPress, canType })),
      ...(image && { image: { data: image.data, mimeType: image.mimeType } }),
      ...(tool.action === 'inspect' && tool.screenshot && !image && {
        screenshotUnavailable: screenAvailable ? '已返回页面控件。' : '截图需要屏幕录制权限，可在「插件 → 电脑控制」设置。'
      }),
      ...(observed.state.truncated === true && { truncated: true }) }
  }

  const snapshot = turn.chromeSnapshot
  if (!snapshot || snapshot.windowId !== tool.windowId || snapshot.id !== tool.snapshotId) return fail('snapshot-stale')
  const tabs = snapshot.pageUrl === undefined
  const ref = 'ref' in tool ? tool.ref : undefined
  const known = ref === undefined ? undefined : snapshot.controls.get(ref)
  if (ref !== undefined && !known) return fail('snapshot-stale')
  const observed = await readNativeChrome(driver, target, signal, live, { tabs, freshControls: !!known })
  if (!observed.ok) return observed
  const page = observed.page
  if (!tabs && page?.url.href !== snapshot.pageUrl) return fail('snapshot-stale')
  const readonly = page ? isReadOnlyAdsPage(page.url) : false
  if (tabs && (tool.action !== 'click' || !('ref' in tool))) return fail('invalid-element')
  if (readonly && tool.action !== 'click' && tool.action !== 'scroll') return fail('chrome-readonly', chromeErrors['chrome-readonly'])
  const current = ref !== undefined
    ? tabs ? parseChromeTabs(observed.state).map(tabControl)[ref - 1] : page?.controls.find(control => control.ref === ref)
    : undefined
  if (known && (!current || current.label !== known.label || current.role !== known.role)) return fail('snapshot-stale')
  const args = { target: { kind: 'window', pid: target.pid, window_id: target.nativeId }, delivery_mode: 'background', ui_tree_revision: observed.state.ui_tree_revision }
  let input: object
  if (tool.action === 'click') {
    if ('ref' in tool) {
      if (!current?.canPress || !current.token.startsWith(`${observed.state.snapshot_id}:`) ||
          (readonly && !current.navigation)) return fail('invalid-element')
      input = { ...args, element_token: current.token }
    } else {
      const capture = snapshot.capture
      if (readonly || !capture || tool.x >= capture.width || tool.y >= capture.height) return fail('invalid-capture')
      input = { ...args, x: tool.x, y: tool.y, capture_id: capture.id }
    }
  } else if (tool.action === 'type') {
    if (!current?.canType || !current.token.startsWith(`${observed.state.snapshot_id}:`)) {
      return fail('invalid-element', '请指定页面输入框的控件编号。')
    }
    input = { ...args, text: tool.text, element_token: current.token }
  } else if (tool.action === 'key') {
    input = { ...args, key: tool.key }
  } else {
    input = { ...args, direction: tool.direction, amount: tool.amount }
  }
  if (!live()) return fail('local-turn-required')
  turn.chromeSnapshot = undefined
  const name = tool.action === 'type' ? 'type_text' : tool.action === 'key' ? 'press_key' : tool.action
  const result = await driver.call(name, input, signal)
  const data = resultData(result)
  if (!live() || result.isError === true || data.ok === false || data.error) return fail('action-unconfirmed', '请重新查看目标页面后核对。')
  return { ok: true, hint: '操作已发送。请重新查看标签页或页面，确认操作结果。' }
}

async function run(sessionId: string, turn: Turn, tool: Request, signal: AbortSignal) {
  const { getSession, getSessionBridgeAccess } = await import('./omp')
  const session = getSession(sessionId)
  const startingAccess = getSessionBridgeAccess(sessionId)
  const live = () => {
    const access = getSessionBridgeAccess(sessionId)
    return !signal.aborted && turns.get(sessionId) === turn && !turn.owner.isDestroyed() &&
      session && !session.origin && session === getSession(sessionId) && access && !access.remoteReadonly &&
      startingAccess?.mode === access.mode && startingAccess.cwd === access.cwd ? access : null
  }
  if (!live()) return fail('local-turn-required')
  const write = tool.action !== 'list' && tool.action !== 'inspect' && tool.action !== 'chrome-tabs'
  if (write && startingAccess?.mode === 'readonly') return fail('readonly-session')
  const chromeList = tool.action === 'list' && !!tool.app && isGoogleChrome(tool.app)
  if (tool.action === 'open-chrome') {
    if (process.platform !== 'darwin') return fail('chrome-open-unsupported', '请自行在 Chrome 中打开目标地址。')
    const requested = validateChromeUrl(tool.url, 'open')
    if ('error' in requested) return fail(requested.error, chromeErrors[requested.error])
    turn.chromeSnapshot = undefined
    try {
      await openBrowser('/usr/bin/open', ['-b', 'com.google.Chrome', requested.url.href], { signal, timeout: 10_000 })
    } catch {
      return fail('chrome-open-failed', '无法通过系统打开 Chrome，请确认已安装 Google Chrome。')
    }
    if (!live()) return fail('local-turn-required')
    return { ok: true, origin: requested.url.origin, hint: '已向 Chrome 发送打开请求。请重新列出 Chrome 窗口并读取页面来验证。' }
  }
  if (chromeList && process.platform !== 'darwin') {
    return fail('chrome-inspect-unsupported', '当前平台的外部 Chrome 页面读取暂不可用。网页任务可使用投手内置浏览器。')
  }
  const target = tool.action === 'list' ? undefined : turn.windows.get(tool.windowId)
  if (tool.action !== 'list' && !target) return fail('window-not-listed')
  if (tool.action === 'chrome-tabs' && !target?.chrome) return fail('not-a-chrome-window')
  const binary = computerUseBinary()
  if (!binary) return fail('driver-unavailable')
  const permissions = getComputerUseStatus()
  if (permissions.accessibilityGranted === false) {
    return fail('accessibility-required', `「${computerUseAppName()}」需要 macOS 辅助功能权限。请前往「插件 → 电脑控制」完成授权。`)
  }
  const screenRecording = permissions.screenRecordingGranted !== false
  if (!live()) return fail('local-turn-required')
  let driver = turn.driver
  if (!driver) {
    driver = new ComputerUseDriver(binary)
    turn.driver = driver
    await driver.initialize(signal)
  }
  if (tool.action === 'list') {
    const app = chromeList ? 'com.google.Chrome' : tool.app
    const result = await driver.call('list_windows', { ...(!app && { on_screen_only: true }), ...(app && { app }) }, signal)
    if (!live() || result.isError === true) return fail('window-list-unavailable')
    const windows = windowTargets(resultData(result), process.platform === 'darwin').filter(window => !chromeList || window.chrome)
    for (const [id, previous] of turn.windows) {
      if (!app &&
          !windows.some(candidate => candidate.pid === previous.pid && candidate.nativeId === previous.nativeId && candidate.appName === previous.appName)) {
        turn.windows.delete(id)
      }
    }
    return { ok: true, windows: windows.map(window => {
      const windowId = Array.from(turn.windows).find(([, previous]) => previous.pid === window.pid && previous.nativeId === window.nativeId && previous.appName === window.appName)?.[0] ?? opaque()
      turn.windows.set(windowId, window)
      return { windowId, appName: window.appName, title: window.title }
    }), ...(!windows.length && { hint: '未找到目标窗口。请确认应用已打开，或使用明确的应用名重新查找。' }) }
  }
  if (target?.chrome) return runNativeChrome(driver, target, turn, tool, screenRecording, signal, live)
  if (!target) return fail('window-not-listed')
  if (tool.action === 'chrome-tabs') return fail('not-a-chrome-window')
  // OMP supplies the existing tool approval UI. Main owns the exact window
  // and snapshot authorization and denies writes from read-only sessions.
  if (!live()) return fail('local-turn-required')
  if (turn.scope !== tool.windowId) turn.snapshot = undefined
  turn.scope = tool.windowId
  const coords = { pid: target.pid, window_id: target.nativeId }
  if (tool.action === 'inspect') {
    const includeScreenshot = tool.screenshot && screenRecording
    turn.snapshot = undefined
    const result = await driver.call('get_window_state', {
      ...coords, include_accessibility_tree: true, include_screenshot: includeScreenshot,
      max_elements: 120, max_depth: 18, tree_format: 'elements', max_image_dimension: 1200
    }, signal)
    if (!live() || result.isError === true) return fail('window-inspection-failed', '请重新列出窗口，确认目标仍然打开。')
    const data = resultData(result)
    const refs = new Map<number, string>()
    const elements = (Array.isArray(data.elements) ? data.elements : []).slice(0, 120).map((raw, index) => {
      const row = record(raw)
      const token = row.element_token
      const ref = index + 1
      if (typeof token === 'string' && /^s[0-9a-f]{8}:[0-9]+$/.test(token) && row.is_password !== true) refs.set(ref, token)
      return {
        ...(refs.has(ref) && { ref }), role: string(row.role, 60), label: string(row.label, 180),
        ...(row.is_password !== true && { value: string(row.value, 240) })
      }
    })
    const imageContent = includeScreenshot ? screenshotContent(result) : undefined
    const snapshotId = opaque()
    turn.snapshot = {
      id: snapshotId, windowId: tool.windowId, refs,
      captureId: imageContent && typeof data.capture_id === 'string' ? data.capture_id : undefined,
      width: Number(data.screenshot_width) || 0, height: Number(data.screenshot_height) || 0,
      revision: Number.isSafeInteger(data.ui_tree_revision) ? Number(data.ui_tree_revision) : undefined
    }
    return { ok: true, snapshotId, elements, ...(data.truncated === true && { truncated: true }),
      ...(imageContent && { image: { data: imageContent.data, mimeType: imageContent.mimeType } }),
      ...(tool.screenshot && !includeScreenshot && {
        screenshotUnavailable: `截图需要「${computerUseAppName()}」的 macOS 屏幕录制权限。请前往「插件 → 电脑控制」完成授权。`
      }) }
  }

  const snapshot = turn.snapshot
  if (!snapshot || snapshot.windowId !== tool.windowId || snapshot.id !== tool.snapshotId) return fail('snapshot-stale')
  const token = 'ref' in tool && tool.ref !== undefined ? snapshot.refs.get(tool.ref) : undefined
  if ('ref' in tool && tool.ref !== undefined && !token) return fail('invalid-element')
  if ('x' in tool && (!snapshot.captureId || tool.x >= snapshot.width || tool.y >= snapshot.height)) return fail('invalid-capture')
  const input = { target: { kind: 'window', ...coords }, delivery_mode: 'background', ui_tree_revision: snapshot.revision }
  const args = tool.action === 'click'
    ? { ...input, ...(token ? { element_token: token } : 'x' in tool && { x: tool.x, y: tool.y, capture_id: snapshot.captureId }) }
    : tool.action === 'type' ? { ...input, text: tool.text, element_token: token }
    : tool.action === 'key' ? { ...input, key: tool.key }
    : { ...input, direction: tool.direction, amount: tool.amount }
  // Re-check the window identity shortly before dispatch. Never replay an input with unknown completion.
  const currentWindows = windowTargets(resultData(await driver.call('list_windows', { pid: target.pid }, signal)))
  if (!live() || !currentWindows.some(current => current.pid === target.pid && current.nativeId === target.nativeId && current.appName === target.appName)) {
    return fail('window-no-longer-available')
  }
  turn.snapshot = undefined
  const name = tool.action === 'type' ? 'type_text' : tool.action === 'key' ? 'press_key' : tool.action
  const result = await driver.call(name, args, signal)
  const data = resultData(result)
  if (!live() || result.isError === true || data.ok === false || data.error) {
    return fail('action-unconfirmed', '当前窗口可能不支持后台操作。请重新查看窗口确认状态，再决定是否重试。')
  }
  return { ok: true, hint: '操作已发送。请重新查看目标窗口核对结果。' }
}
