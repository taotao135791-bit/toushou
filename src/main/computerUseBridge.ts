import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { shell, type WebContents } from 'electron'
import type { ComputerUsePermission, ComputerUseStatus } from '../shared/types'
import { CHATGPT_PLUGINS_URL, META_ADS_MCP_URL, type MetaAdsPluginSetupResult } from '../shared/connections'
import {
  ComputerUseDriver,
  computerUseBinary,
  computerUseHelperApp,
  computerUseHelperArchive,
  computerUseResultData as resultData,
  getComputerUseStatus,
  installComputerUseHelper,
  verifyComputerUseStatus
} from './computerUse/driver'
import { chromeControlAt, focusedChromeControl, inspectChromePage, isCampaignDelete, isCampaignManagementPage, isGoogleChrome, isHighRiskField, isStableChromePage, riskCategory, uniqueChromeControl, validateChromeUrl } from './computerUse/browserTarget'
import type { ChromeControl, RiskCategory } from './computerUse/browserTarget'
import { parseChromeTabs } from './computerUse/chromeTabs'
import {
  beginRun as beginLiveRun,
  bindWindow,
  endRun as endLiveRun,
  failPreview,
  handoff as liveHandoff,
  noteCursor,
  setPhase,
  stopSession as stopLiveSession,
  waitIdle as waitLiveIdle
} from './computerUse/live'
import type { LiveCapture } from './computerUse/live'
import { resetAgentToolCalls, waitAgentToolCall } from './agentToolCalls'

type WindowTarget = { pid: number; nativeId: number; appName: string; title: string; chrome: boolean }
type Frame = { x: number; y: number; w: number; h: number }
type Snapshot = {
  id: string
  windowId: string
  refs: Map<number, string>
  frames: Map<number, Frame>
  labels: Map<number, string>
  focusedLabel?: string
  captureId?: string
  width: number
  height: number
  windowWidth?: number
  windowHeight?: number
  revision?: number
}
type ChromeSnapshot = {
  id: string
  windowId: string
  pageKey?: string
  revision?: number
  controls: Map<number, ChromeControl>
  capture?: { id: string; width: number; height: number; before: ChromeControl[] }
  windowWidth?: number
  windowHeight?: number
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
  epoch: number
  handedOff?: boolean
}
/** Handoff kept after the turn ends so the user's Continue still works. */
type Handoff = { owner: WebContents; epoch: number; risk?: boolean }
type Request = { action: 'list'; app?: string } |
  { action: 'open-chrome'; url: string } |
  { action: 'request-user'; reason?: string; instructions?: string } |
  ({ windowId: string } & (
    { action: 'inspect'; screenshot: boolean } | { action: 'chrome-tabs' } |
    ({ snapshotId: string } & (
      { action: 'click'; ref: number } |
      { action: 'click'; x: number; y: number } |
      { action: 'click'; nx: number; ny: number } |
      { action: 'type'; ref?: number; text: string } |
      { action: 'key'; key: string } |
      { action: 'scroll'; direction: 'up' | 'down' | 'left' | 'right'; amount: number }
    ))
  ))

const tokens = new Map<string, string>()
const turns = new Map<string, Turn>()
const handoffs = new Map<string, Handoff>()
/** One explicit confirmation unlocks budget/bid, launch and pause for this conversation. */
const riskApproved = new Map<string, WebContents>()
/** Monotonic per session; survives turn/handoff cleanup so the renderer's
 * epoch ordering stays meaningful across every run of a conversation. */
const runEpochs = new Map<string, number>()
let port: number | undefined
let bridgeServer: Server | undefined
let ready: Promise<void> | undefined
/** Keep the blocking first-launch helper extraction to one attempt per app run. */
let autoInstallAttempted = false
let activeRequest: Turn | undefined
let pluginSetupActive = false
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
  'chrome-page-unverified': '请选择带标题的 Chrome 窗口，点一下网页内容退出地址栏，页面加载后再试。',
  'chrome-readonly': '该广告页面允许滚动、翻页、截图和下载/导出；不能输入、保存、发布或修改投放。'
}
/** Reads that summary actions never turn into input authority. */
const WRITE_ACTIONS = new Set(['open-chrome', 'chrome-tabs', 'click', 'type', 'key', 'scroll'])
const ELIGIBLE_CALL = /^(?:computer_|browser_)/
/** Preview captures must never abort the driver they share with actions. */
const PREVIEW_SIGNAL = new AbortController().signal

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function string(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : ''
}
/** Chrome exposes some helper windows with zero-width-only titles. */
function visible(value: string): string {
  return value.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '').trim()
}
/** The focused AX row, e.g. `[6] AXTextField "预算"`. */
function focusedLabel(value: unknown): string {
  const raw = typeof value === 'string' ? value : ''
  return /AX(?:TextField|TextArea|ComboBox|SearchField)\s+"([^"]+)"/.exec(raw)?.[1] ?? ''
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
function validCallId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(value)
}
function frameOf(row: Record<string, unknown>): Frame | undefined {
  const raw = row.frame
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const frame = raw as Record<string, unknown>
  return ['x', 'y', 'w', 'h'].every(key => typeof frame[key] === 'number' && Number.isFinite(frame[key]))
    ? { x: Number(frame.x), y: Number(frame.y), w: Number(frame.w), h: Number(frame.h) }
    : undefined
}
const fail = (error: string, hint?: string) => ({ ok: false as const, error, ...(hint && { hint }) })

function riskLabel(category: RiskCategory): string {
  return category === 'budget-bid' ? '修改预算/出价' : category === 'launch' ? '上广告/启用广告' : '暂停广告'
}

/** Campaign tables often expose bare 暂停/启用/修改 menu items. */
function actionRisk(label: string, campaignPage: boolean, context: string): RiskCategory | null {
  const direct = riskCategory(label)
  if (direct) return direct
  if (!campaignPage) return null
  const value = label.trim()
  if (/^(?:暂停|pause)$/i.test(value)) return 'pause'
  if (/^(?:启用|enable)$/i.test(value)) return 'launch'
  if (/^出价策略$|^bid\s+strategy$/i.test(value)) return 'budget-bid'
  if (/^(?:修改|编辑|调整|设置|edit|change|set)$/i.test(value) && /(?:预算|出价|budget|bid)/i.test(context)) {
    return 'budget-bid'
  }
  return null
}

/** Stop before a write and surface the reason in the workspace handoff. */
function requireConfirmation(sessionId: string, turn: Turn, action: string, detail: string) {
  const reason = `高危操作待确认：${action}${detail ? `「${detail}」` : ''}`
  const instructions = '点「继续」即允许 Agent 在本会话中修改预算或出价、启用或暂停广告。也可以点「停止」并自行处理。'
  turn.handedOff = true
  turn.snapshot = undefined
  turn.chromeSnapshot = undefined
  handoffs.set(sessionId, { owner: turn.owner, epoch: turn.epoch, risk: true })
  liveHandoff(sessionId, turn.epoch, reason, instructions)
  return {
    ok: false as const, status: 'needs_user' as const, error: 'confirmation-required',
    hint: `${reason}。请等待用户在投手界面点「继续」。恢复后先重新查看目标页面，再重试。`
  }
}

export function parseComputerUseRequest(raw: unknown): Request | null {
  const body = record(raw)
  const { action, windowId, snapshotId, ref, x, y, nx, ny, text, key, direction, amount } = body
  if (action === 'list') {
    if (body.app === undefined) return { action }
    const appName = string(body.app, 100)
    return appName ? { action, app: appName } : null
  }
  if (action === 'request-user') {
    const reason = body.reason === undefined ? undefined : string(body.reason, 300)
    const instructions = body.instructions === undefined ? undefined : string(body.instructions, 600)
    return { action, ...(reason && { reason }), ...(instructions && { instructions }) }
  }
  if (action === 'open-chrome' && typeof body.url === 'string' && body.url.length <= 2048) return { action, url: body.url }
  if (!validId(windowId)) return null
  if (action === 'inspect') return { action, windowId, screenshot: body.screenshot === true }
  if (action === 'chrome-tabs') return { action, windowId }
  if (!validId(snapshotId)) return null
  const target = { windowId, snapshotId }
  if (action === 'click') {
    if (validRef(ref) && x === undefined && y === undefined && nx === undefined && ny === undefined) {
      return { action, ...target, ref }
    }
    if (ref === undefined && x === undefined && y === undefined &&
        typeof nx === 'number' && typeof ny === 'number' && nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1) {
      return { action, ...target, nx, ny }
    }
    if (ref === undefined && nx === undefined && ny === undefined && coord(x) && coord(y)) {
      return { action, ...target, x, y }
    }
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

/** Start a trusted run for this session. Authority exists even without the
 * native driver (the in-app browser still needs target/preview/IPC state);
 * the HTTP tool surface remains gated on `port` inside `computerUseEnv`. */
export function beginComputerUseTurn(sessionId: string, owner?: WebContents, resumeEpoch?: number): void {
  // Queued prompts can start while the user is signing in or reviewing a
  // change. Only Continue from the owning window can consume that handoff.
  let pending = handoffs.get(sessionId)
  if (pending?.owner.isDestroyed()) {
    endComputerUseTurn(sessionId, 'stopped')
    pending = undefined
  }
  if (pending?.epoch !== resumeEpoch || (pending && pending.owner !== owner)) return
  if (!owner || owner.isDestroyed()) {
    // No local owner: retire any previous run (and its handoff) cleanly.
    endComputerUseTurn(sessionId, 'stopped')
    return
  }
  const previous = turns.get(sessionId)
  const epoch = Math.max(previous?.epoch ?? 0, pending?.epoch ?? 0, runEpochs.get(sessionId) ?? 0) + 1
  runEpochs.set(sessionId, epoch)
  endComputerUseTurn(sessionId, 'stopped', true)
  handoffs.delete(sessionId)
  const approvedOwner = riskApproved.get(sessionId)
  if (approvedOwner && approvedOwner !== owner) riskApproved.delete(sessionId)
  turns.set(sessionId, { owner, windows: new Map(), controller: new AbortController(), busy: false, epoch })
  resetAgentToolCalls(sessionId)
  // Synchronous: the epoch and live state must exist before the first tool
  // event of this run can be recorded.
  beginLiveRun(sessionId, epoch, owner)
}

export function endComputerUseTurn(sessionId: string, phase: 'completed' | 'stopped' = 'completed', quiet = false): void {
  const turn = turns.get(sessionId)
  if (!turn) {
    resetAgentToolCalls(sessionId)
    // A handoff survives its turn, so a later user Stop has no turn to end —
    // it must still clear the handed-off surface and its Continue record.
    if (phase === 'stopped' && !quiet) {
      const handoff = handoffs.get(sessionId)
      handoffs.delete(sessionId)
      if (handoff) endLiveRun(sessionId, handoff.epoch, 'stopped', '已停止电脑控制。')
    }
    return
  }
  const handedOff = Boolean(turn.handedOff)
  turns.delete(sessionId)
  turn.controller.abort()
  turn.driver?.close()
  resetAgentToolCalls(sessionId)
  if (phase === 'stopped') handoffs.delete(sessionId)
  // Quiet replacement happens right before a fresh beginRun overwrites the
  // live state; it must not emit a stop or race the new state's deletion.
  if (quiet) return
  // Keep the original ownership and approval requirement until Continue or Stop.
  if (handedOff && phase === 'completed') return
  endLiveRun(sessionId, turn.epoch, phase, phase === 'stopped' ? '已停止电脑控制。' : undefined)
}

export function revokeComputerUseSession(sessionId: string): void {
  endComputerUseTurn(sessionId, 'stopped')
  stopLiveSession(sessionId)
  riskApproved.delete(sessionId)
  runEpochs.delete(sessionId)
  for (const [token, id] of tokens) if (id === sessionId) tokens.delete(token)
}

/** True while this session holds a Main-owned Computer Use run. */
export function hasComputerUseTurn(sessionId: string): boolean {
  return turns.has(sessionId)
}

export function shutdownComputerUse(): void {
  handoffs.clear()
  riskApproved.clear()
  runEpochs.clear()
  for (const id of [...turns.keys()]) endComputerUseTurn(id, 'stopped')
}

export function computerUseBridgeReady(): boolean {
  return port !== undefined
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

/**
 * Start (or restart) the loopback bridge. Safe to call after a failed startup:
 * a repair that installs the helper later must make the bridge and its tools
 * available without an app restart.
 */
export function initComputerUseBridge(): Promise<void> {
  if (port !== undefined) return Promise.resolve()
  if (ready) return ready
  // First launch prepares the fixed-identity helper so app-wide computer use
  // is available without a manual download step (version+sha pinned by
  // build/pack-computer-use.cjs). One attempt per app run keeps repeated
  // status polls from blocking Main on a broken archive; explicit install
  // and status "check again" still retry.
  if (process.platform === 'darwin' && !computerUseBinary() && computerUseHelperArchive() && !autoInstallAttempted) {
    autoInstallAttempted = true
    installComputerUseHelper()
  }
  if (!computerUseBinary()) return Promise.resolve()
  ready = new Promise<void>((resolve, reject) => {
    const server = createServer((req, res) => void handle(req, res))
    const handleError = (error: Error) => {
      ready = undefined
      port = undefined
      bridgeServer = undefined
      reject(error)
    }
    server.once('error', handleError)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        handleError(new Error('computer-use bridge could not bind'))
        return
      }
      port = address.port
      bridgeServer = server
      server.unref()
      server.on('error', () => {
        port = undefined
        bridgeServer = undefined
        ready = undefined
      })
      resolve()
    })
  })
  return ready
}

/** Close the listener (tests / shutdown). */
export function closeComputerUseBridge(): void {
  bridgeServer?.close()
  bridgeServer = undefined
  port = undefined
  ready = undefined
}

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
  return { ...(await verifyComputerUseStatus()), bridgeReady: computerUseBridgeReady() }
}

/** Installs or repairs the helper after an explicit card action, then makes
 * sure the already-claimed bridge/tool chain is live again. */
export async function installComputerUse(): Promise<ComputerUseStatus> {
  const installed = installComputerUseHelper()
  if (!installed.ok) {
    return {
      ...(await verifyComputerUseStatus()),
      bridgeReady: computerUseBridgeReady(),
      detail: installed.error ?? '电脑控制组件安装失败。'
    }
  }
  await initComputerUseBridge().catch(() => undefined)
  return { ...(await verifyComputerUseStatus()), bridgeReady: computerUseBridgeReady() }
}

export function revealComputerUseHelper(): boolean {
  const app = computerUseHelperApp()
  if (process.platform !== 'darwin' || !existsSync(app)) return false
  shell.showItemInFolder(app)
  return true
}

/**
 * Resume a handed-off run in the same conversation. The user's explicit
 * gesture is the new authorization: a fresh run epoch is minted by the normal
 * sendMessage path, and the old authority is revoked first.
 */
export async function continueComputerUse(
  sessionId: string,
  sender: WebContents,
  runEpoch: number
): Promise<{ ok: boolean; error?: string }> {
  // Load lazily before validating the current handoff. It may have been stopped
  // or replaced while these modules were loading.
  const [runtime, { getStore }] = await Promise.all([import('./omp'), import('./store')])
  const handoff = handoffs.get(sessionId)
  if (!handoff) return { ok: false, error: 'not-handed-off' }
  const { owner } = handoff
  if (owner !== sender) return { ok: false, error: 'owner-mismatch' }
  if (handoff.epoch !== runEpoch) return { ok: false, error: 'stale-handoff' }
  if (owner.isDestroyed()) return { ok: false, error: 'owner-gone' }
  const snapshot = runtime.getSessionRuntimeSnapshot(sessionId)
  if (!snapshot) return { ok: false, error: 'session-gone' }
  if (snapshot.state !== 'idle' || snapshot.pendingWork) return { ok: false, error: 'busy' }
  if (handoff.risk) {
    const access = runtime.getSessionBridgeAccess(sessionId)
    if (!access || access.remoteReadonly || access.mode === 'readonly') return { ok: false, error: 'readonly-session' }
  }
  const language = getStore('language')
  // An accepted prompt starts a new turn synchronously and consumes the
  // handoff. A rejected prompt leaves the user able to retry.
  const accepted = runtime.sendMessage(sessionId, language === 'en' ? 'Continue' : '继续', undefined, undefined, owner, runEpoch)
  if (!accepted) return { ok: false, error: 'send-failed' }
  if (handoff.risk) riskApproved.set(sessionId, owner)
  return { ok: true }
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
  if (!turn && handoffs.has(sessionId)) {
    return send(res, 200, fail('handed-off', '电脑控制已暂停，请等待用户点「继续」。'))
  }
  if (!turn || turn.owner.isDestroyed() || turn.controller.signal.aborted) return send(res, 403, fail('local-turn-required'))
  if (turn.busy || activeRequest || pluginSetupActive) return send(res, 200, fail('computer-busy'))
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
    let payload: Record<string, unknown>
    let tool: Request | null
    try {
      payload = record(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      tool = parseComputerUseRequest(payload)
    } catch { return send(res, 400, fail('bad-request')) }
    if (!tool) return send(res, 400, fail('bad-request'))
    // Bind the HTTP action to the runtime tool call that actually started in
    // THIS run. A missing/unknown id is refused — never guess ownership.
    const callId = payload.toolCallId
    if (!validCallId(callId)) {
      return send(res, 403, fail('call-unbound', '本次电脑操作缺少可信调用身份。请重新发起操作。'))
    }
    const binding = await waitAgentToolCall(sessionId, callId, 3_000)
    const liveTurn = turns.get(sessionId)
    if (!binding || !liveTurn || liveTurn !== turn || !ELIGIBLE_CALL.test(binding.tool)) {
      return send(res, 403, fail('call-unbound', '本次电脑操作未通过运行身份核对。请重新发起操作。'))
    }
    if (binding.epoch !== turn.epoch) {
      return send(res, 403, fail('run-ended', '旧的电脑操作已失效。请重新查看目标后再操作。'))
    }
    // A preview capture shares the turn's driver; let it finish first. If it
    // wedges past the bound, discard that driver so the action starts a fresh
    // one instead of failing behind a UI-only capture.
    const idle = await waitLiveIdle(sessionId, 3_000)
    if (!idle) {
      turn.driver?.close()
      turn.driver = undefined
    }
    req.setTimeout(0)
    const signal = AbortSignal.any([closed.signal, turn.controller.signal, AbortSignal.timeout(40_000)])
    const acting = WRITE_ACTIONS.has(tool.action) || tool.action === 'request-user'
    if (acting) setPhase(sessionId, turn.epoch, 'acting')
    try {
      send(res, 200, await run(sessionId, turn, tool, signal))
    } finally {
      if (acting && !turn.handedOff) setPhase(sessionId, turn.epoch, 'observing')
    }
  } catch {
    turn.driver?.close()
    turn.driver = undefined
    turn.snapshot = undefined
    turn.chromeSnapshot = undefined
    failPreview(sessionId, turn.epoch, '电脑控制组件连接中断，预览已暂停。')
    send(res, 200, fail('driver-unavailable', '本次电脑控制未收到确认结果。请重新查看目标窗口后再决定下一步。'))
  } finally {
    turn.busy = false
    if (activeRequest === turn) activeRequest = undefined
  }
}

function windowTargets(data: Record<string, unknown>, includeChrome = false): WindowTarget[] {
  if (!Array.isArray(data.windows)) return []
  const targets: WindowTarget[] = []
  for (const raw of data.windows) {
    const entry = record(raw)
    const { pid, window_id: nativeId } = entry
    const appName = string(entry.app_name, 100)
    const title = visible(string(entry.title, 140))
    const chrome = isGoogleChrome(appName)
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(nativeId) || Number(pid) < 1 || Number(nativeId) < 1 ||
        pid === process.pid || !appName || (chrome && !includeChrome) ||
        (!chrome && (!title || blockedApps.test(appName.replace(/\.exe$/i, ''))))) continue
    // Empty/short Chrome windows are background utility windows. A visible main
    // window can have a zero-width-only title on some pages; keep it as a
    // generic target instead of losing the only browser window.
    if (!title) {
      const bounds = record(entry.bounds)
      const area = Number(bounds.width) * Number(bounds.height)
      if (!chrome || !Number.isFinite(area) || area < 250_000) continue
    }
    targets.push({ pid: Number(pid), nativeId: Number(nativeId), appName, title: title || 'Chrome 窗口', chrome })
    if (targets.length === 40) break
  }
  return targets
}

function computerUseAppName(): string {
  // The helper app, not TouShou, is the macOS permission subject.
  return '投手电脑控制'
}

function screenshotContent(result: Record<string, unknown>) {
  return Array.isArray(result.content) ? result.content.map(record).find(item => item.type === 'image' &&
    (item.mimeType === 'image/png' || item.mimeType === 'image/jpeg') && typeof item.data === 'string' &&
    item.data.length <= MAX_IMAGE && /^[A-Za-z0-9+/]+={0,2}$/.test(item.data)) : undefined
}

/** Display-only preview read: never advances tokens or consumes capture ids. */
function bindNativePreview(turn: Turn, sessionId: string, target: WindowTarget, screenAvailable: boolean): void {
  const capture = async (): Promise<LiveCapture> => {
    if (turn.busy) return { skip: true }
    if (!screenAvailable) {
      return { unavailable: '预览需要「投手电脑控制」的屏幕录制权限，请在「插件 → 电脑控制」授权后重试。' }
    }
    const driver = turn.driver
    if (!driver || turns.get(sessionId) !== turn || turn.handedOff) return { skip: true }
    try {
      const result = await driver.call('get_window_state', {
        pid: target.pid,
        window_id: target.nativeId,
        include_accessibility_tree: false,
        include_screenshot: true,
        display_only: true,
        screenshot_format: 'jpeg',
        screenshot_quality: 55,
        max_dimension: 900
      }, PREVIEW_SIGNAL)
      if (result.isError === true) return { unavailable: '暂时无法读取目标窗口画面。' }
      const data = resultData(result)
      const image = screenshotContent(result)
      const width = Number(data.screenshot_width) || 0
      const height = Number(data.screenshot_height) || 0
      if (!image || width <= 0 || height <= 0 || typeof image.data !== 'string') return { unavailable: '目标窗口未返回可用的预览画面。' }
      return { frame: { data: image.data, width, height } }
    } catch {
      return { unavailable: '暂时无法读取目标窗口画面。' }
    }
  }
  bindWindow(sessionId, turn.epoch, { kind: 'window', appName: target.appName, title: target.title }, capture)
}

async function readNativeChrome(driver: ComputerUseDriver, target: WindowTarget, signal: AbortSignal,
  live: () => unknown, { tabs = false, screenshot = false, verifyFocus = false, expectedUrl }: { tabs?: boolean; screenshot?: boolean; verifyFocus?: boolean; expectedUrl?: string } = {}) {
  const args = { pid: target.pid, window_id: target.nativeId, include_accessibility_tree: true, include_screenshot: false,
    max_elements: expectedUrl ? 1400 : tabs ? 400 : 320, max_depth: tabs ? 6 : 22, tree_format: 'elements', ...(tabs && { timeout_ms: 15_000 }) }
  const result = await driver.call('get_window_state', args, signal)
  const state = resultData(result)
  if (!live()) return fail('local-turn-required')
  if (result.isError === true || typeof state.snapshot_id !== 'string' || state.pid !== target.pid || state.window_id !== target.nativeId) {
    return fail('chrome-page-unverified', chromeErrors['chrome-page-unverified'])
  }
  if (tabs) return { ok: true as const, state, result, page: undefined, focused: undefined, beforeCapture: undefined }
  const page = inspectChromePage(state)
  if ('error' in page) return fail(page.error, chromeErrors[page.error])
  if (expectedUrl && page.url.href !== expectedUrl) return fail('chrome-page-unverified', chromeErrors['chrome-page-unverified'])
  // Capture between the two page reads so a navigation during capture is
  // checked before the image is returned. Only screenshot-only PNG captures
  // reliably mint a capture_id on the pinned driver.
  const shot = screenshot ? await driver.call('get_window_state', {
    pid: target.pid, window_id: target.nativeId, include_accessibility_tree: false,
    include_screenshot: true, screenshot_format: 'png', max_image_dimension: 1200
  }, signal) : undefined
  if (!live()) return fail('local-turn-required')
  // Stable identity is proven by a SECOND FULL read, not an unchanged-page
  // differential: live counters change constantly, but the committed URL,
  // address control and window identity must still agree. This also keeps the
  // returned observation truthful if a real navigation happened mid-read.
  const verification = await driver.call('get_window_state', args, signal)
  const verified = resultData(verification)
  if (!live()) return fail('local-turn-required')
  if (verification.isError === true || typeof verified.snapshot_id !== 'string' ||
      !isStableChromePage(state, verified, page.addressIndex)) {
    return fail('chrome-page-unverified', chromeErrors['chrome-page-unverified'])
  }
  const verifiedPage = inspectChromePage(verified)
  if ('error' in verifiedPage || chromePageKey(verifiedPage.url) !== chromePageKey(page.url) ||
      verifiedPage.addressIndex !== page.addressIndex || (expectedUrl && verifiedPage.url.href !== expectedUrl)) {
    return fail('chrome-page-unverified', chromeErrors['chrome-page-unverified'])
  }
  let focused: ChromeControl | undefined
  if (verifyFocus) {
    const initial = focusedChromeControl(state, page.controls)
    focused = focusedChromeControl(verified, verifiedPage.controls)
    if (!initial || !focused || initial.identity !== focused.identity ||
        !uniqueChromeControl(page.controls, initial.identity) || !uniqueChromeControl(verifiedPage.controls, focused.identity)) {
      return fail('snapshot-stale', '无法确认当前聚焦的网页输入框。请重新查看并指定输入框的控件编号。')
    }
  }
  const shotData = shot && shot.isError !== true ? resultData(shot) : undefined
  const verifiedShot = shotData?.pid === target.pid && shotData.window_id === target.nativeId
  const beforeCapture = verifiedShot && page.windowSize?.width === verifiedPage.windowSize?.width &&
    page.windowSize?.height === verifiedPage.windowSize?.height ? page.controls : undefined
  const finalState = verifiedShot ? {
    ...verified, capture_id: shotData.capture_id, screenshot_width: shotData.screenshot_width, screenshot_height: shotData.screenshot_height
  } : verified
  return { ok: true as const, state: finalState, result: verifiedShot && shot ? shot : verification, page: verifiedPage, focused, beforeCapture }
}

type PluginPage = Extract<Awaited<ReturnType<typeof readNativeChrome>>, { ok: true }>
const pluginName = 'Meta Ads'
const addPluginLabel = /^(?:Add(?: plugin)?|添加(?:插件)?)$/i
const customMcpLabel = /^(?:Add custom MCP server|添加自定义\s*MCP\s*服务器)$/i
const pluginNameLabel = /^(?:Name|名称|Custom tool|自定义工具)$/i
const pluginUrlLabel = /^(?:Server URL|服务器\s*URL|https:\/\/example\.com\/mcp)$/i
const authLabel = /^(?:Authentication|身份验证|身份认证)$/i
const otherAuthLabel = /^(?:No authentication|OAuth or no authentication|无身份验证|OAuth 或无身份验证)$/i

function pluginControl(page: PluginPage, label: RegExp, capability: 'canPress' | 'canType') {
  const matches = page.page?.controls.filter(control => control[capability] && label.test(control.label))
  return matches?.length === 1 ? matches[0] : undefined
}

function pluginRows(page: PluginPage) {
  return (Array.isArray(page.state.elements) ? page.state.elements.map(record) : [])
    .filter(row => row.in_web_content === true && row.enabled !== false && row.is_password !== true)
}

function pluginFieldValue(page: PluginPage, control: ChromeControl): string | undefined {
  const field = pluginRows(page).find(row => row.element_token === control.token)
  if (!field) return
  if (field.value == null || field.value === field.placeholder) return ''
  return typeof field.value === 'string' ? field.value : undefined
}

/** A fixed-purpose entry point for the Meta card. It never grants OAuth or creates a plugin. */
export async function prepareMetaAdsPluginInChrome(requestSignal: AbortSignal): Promise<MetaAdsPluginSetupResult> {
  if (process.platform !== 'darwin' || requestSignal.aborted || activeRequest || pluginSetupActive) return 'unavailable'
  const binary = computerUseBinary()
  if (!binary) return 'unavailable'
  pluginSetupActive = true
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(20_000)])
  const driver = new ComputerUseDriver(binary)
  try {
    const permissions = await verifyComputerUseStatus()
    if (signal.aborted || !permissions.accessibilityGranted) return 'unavailable'
    await driver.initialize(signal)
    await openBrowser('/usr/bin/open', ['-b', 'com.google.Chrome', CHATGPT_PLUGINS_URL], { signal, timeout: 5_000 })
    let target: WindowTarget | undefined
    const readPage = async (ready: (page: PluginPage) => boolean) => {
      const deadline = Date.now() + 7_000
      while (!signal.aborted && Date.now() < deadline) {
        if (target) {
          const result = await readNativeChrome(driver, target, signal, () => !signal.aborted, { expectedUrl: CHATGPT_PLUGINS_URL })
          if (result.ok && ready(result)) return { page: result, target }
        } else {
          const list = await driver.call('list_windows', { on_screen_only: true }, signal)
          if (list.isError === true) return
          // Window titles may be absent without screen recording. The two AX
          // address reads below identify the exact page before any action.
          const windows = windowTargets(resultData(list), true)
            .filter(window => window.chrome).slice(0, 3)
          const matches: Array<{ page: PluginPage; target: WindowTarget }> = []
          for (const window of windows) {
            const result = await readNativeChrome(driver, window, signal, () => !signal.aborted, { expectedUrl: CHATGPT_PLUGINS_URL })
            if (result.ok) matches.push({ page: result, target: window })
          }
          if (matches.length > 1) return
          const match = matches[0]
          if (match && ready(match.page)) {
            target = match.target
            return match
          }
        }
        await delay(200, undefined, { signal })
      }
    }
    const form = (page: PluginPage) =>
      pluginRows(page).some(row => ['AXHeading', 'AXDialog', 'AXGroup'].includes(String(row.role)) &&
        [row.label, row.title].some(label => typeof label === 'string' && customMcpLabel.test(label.trim()))) &&
      !!pluginControl(page, pluginNameLabel, 'canType') && !!pluginControl(page, pluginUrlLabel, 'canType')
    const act = async ({ page, target }: { page: PluginPage; target: WindowTarget }, token: string, text?: string) => {
      if (signal.aborted || !token.startsWith(`${page.state.snapshot_id}:`)) return false
      const result = await driver.call(text === undefined ? 'click' : 'type_text', {
        target: { kind: 'window', pid: target.pid, window_id: target.nativeId },
        // Chrome's native popup won't open in background mode.
        delivery_mode: 'foreground', ui_tree_revision: page.state.ui_tree_revision, element_token: token,
        ...(text === undefined ? {} : { text })
      }, signal)
      // An unconfirmed action can already have been delivered. Observe again and never replay it.
      const data = resultData(result)
      const unconfirmed = /action-unconfirmed/i.test(JSON.stringify(result))
      return !signal.aborted && (unconfirmed || (result.isError !== true && !data.error))
    }
    let view = await readPage(page => form(page) || !!pluginControl(page, addPluginLabel, 'canPress') ||
      !!pluginControl(page, customMcpLabel, 'canPress'))
    if (!view) return 'needs-user'
    if (!form(view.page)) {
      if (!pluginControl(view.page, customMcpLabel, 'canPress')) {
        const add = pluginControl(view.page, addPluginLabel, 'canPress')
        if (!add || !await act(view, add.token)) return 'needs-user'
        view = await readPage(page => !!pluginControl(page, customMcpLabel, 'canPress'))
      }
      const custom = view && pluginControl(view.page, customMcpLabel, 'canPress')
      if (!view || !custom || !await act(view, custom.token)) return 'needs-user'
      view = await readPage(form)
    }
    const fields = [[pluginNameLabel, pluginName], [pluginUrlLabel, META_ADS_MCP_URL]] as const
    if (!view) return 'needs-user'
    const initialPage = view.page
    if (fields.some(([label, expected]) => {
      const field = pluginControl(initialPage, label, 'canType')
      const current = field && pluginFieldValue(initialPage, field)
      return current !== '' && current !== expected
    })) return 'needs-user'
    for (const [label, value] of fields) {
      const field = view && pluginControl(view.page, label, 'canType')
      if (!view || !field) return 'needs-user'
      const original = pluginFieldValue(view.page, field)
      if (original === value) continue
      if (original !== '') return 'needs-user'
      if (!await act(view, field.token, value)) return 'needs-user'
      view = await readPage(page => {
        const updated = form(page) && pluginControl(page, label, 'canType')
        return !!updated && pluginFieldValue(page, updated) === value
      })
    }
    const oauthSelected = (page: PluginPage) => pluginRows(page).some(row => {
      if (!['AXPopUpButton', 'AXComboBox', 'AXButton'].includes(String(row.role))) return false
      const labels = [row.label, row.title].filter((label): label is string => typeof label === 'string').map(label => label.trim())
      return (labels.some(label => authLabel.test(label)) && row.value === 'OAuth') ||
        labels.some(label => /^OAuth$/i.test(label))
    })
    if (!view) return 'needs-user'
    if (!oauthSelected(view.page)) {
      const authentication = pluginControl(view.page, authLabel, 'canPress') ??
        pluginControl(view.page, otherAuthLabel, 'canPress')
      if (!authentication || !await act(view, authentication.token)) return 'needs-user'
      const oauthOption = (page: PluginPage) => {
        const matches = pluginRows(page).filter(row =>
          ['AXMenuItem', 'AXListBoxOption', 'AXOption', 'AXRadioButton'].includes(String(row.role)) &&
          Array.isArray(row.actions) && row.actions.includes('AXPress') && row.label === 'OAuth' &&
          typeof row.element_token === 'string')
        return matches.length === 1 ? String(matches[0].element_token) : undefined
      }
      view = await readPage(page => !!oauthOption(page))
      const option = view && oauthOption(view.page)
      if (!view || !option || !await act(view, option)) return 'needs-user'
      view = await readPage(page => form(page) && oauthSelected(page))
    }
    if (!view || !form(view.page) || !oauthSelected(view.page)) return 'needs-user'
    const name = pluginControl(view.page, pluginNameLabel, 'canType')
    const url = pluginControl(view.page, pluginUrlLabel, 'canType')
    return name && url && pluginFieldValue(view.page, name) === pluginName &&
      pluginFieldValue(view.page, url) === META_ADS_MCP_URL ? 'ready-for-confirmation' : 'needs-user'
  } catch {
    return requestSignal.aborted ? 'unavailable' : 'needs-user'
  } finally {
    try { driver.close() } finally { pluginSetupActive = false }
  }
}

function chromePageKey(url: URL): string {
  const scope = url.hostname === 'ads.google.com' ? url.searchParams.getAll('ocid') : []
  return JSON.stringify([url.origin, url.pathname, scope])
}

function tabControl(tab: ReturnType<typeof parseChromeTabs>[number], index: number): ChromeControl {
  return { ...tab, ref: index + 1, identity: tab.label, role: 'tab', canPress: true, canType: false, navigation: true }
}

function controlCenter(control: ChromeControl | undefined): { x: number; y: number } | undefined {
  return control?.frame ? { x: control.frame.x + control.frame.w / 2, y: control.frame.y + control.frame.h / 2 } : undefined
}

function windowBase(state: Record<string, unknown>): { width: number; height: number } | undefined {
  const bounds = record(state.window_bounds)
  const width = Number(bounds.width)
  const height = Number(bounds.height)
  return width > 0 && height > 0 ? { width, height } : undefined
}

async function runNativeChrome(driver: ComputerUseDriver, target: WindowTarget, turn: Turn, tool: ChromeRequest,
  sessionId: string, screenAvailable: boolean, signal: AbortSignal, live: () => unknown) {
  if (tool.action === 'inspect' || tool.action === 'chrome-tabs') {
    turn.chromeSnapshot = undefined
    const tabs = tool.action === 'chrome-tabs'
    const screenshot = tool.action === 'inspect' && tool.screenshot && screenAvailable
    const observed = await readNativeChrome(driver, target, signal, live, { tabs, screenshot })
    if (!observed.ok) return observed
    bindNativePreview(turn, sessionId, {
      ...target,
      title: string(observed.state.window_title, 140) || target.title
    }, screenAvailable)
    const id = opaque()
    const bases = observed.page?.windowSize ?? windowBase(observed.state)
    if (tabs) {
      const available = parseChromeTabs(observed.state)
      if (!available.length) return fail('chrome-tabs-unavailable', '标签栏读取不可用；当前 Chrome 版本未暴露标签。无需切换标签页时请直接用 computer_inspect_window 查看当前窗口，或用 computer_open_chrome 打开目标网址。')
      turn.chromeSnapshot = { id, windowId: tool.windowId, controls: new Map(available.map(tabControl).map(control => [control.ref, control])),
        windowWidth: bases?.width, windowHeight: bases?.height }
      return { ok: true, snapshotId: id, tabs: available.map(({ label, selected }, i) => ({ ref: i + 1, label, selected })) }
    }
    const page = observed.page!
    const controls = page.controls
    const image = screenshot ? screenshotContent(observed.result) : undefined
    const { capture_id: captureId, screenshot_width: width, screenshot_height: height } = observed.state
    const capture = image && observed.beforeCapture && typeof captureId === 'string' &&
      typeof width === 'number' && width > 0 && typeof height === 'number' && height > 0
      ? { id: captureId, width, height, before: observed.beforeCapture } : undefined
    turn.chromeSnapshot = { id, windowId: tool.windowId, pageKey: chromePageKey(page.url), revision: Number.isSafeInteger(observed.state.ui_tree_revision) ? Number(observed.state.ui_tree_revision) : undefined, controls: new Map(controls.map(control => [control.ref, control])), capture,
      windowWidth: bases?.width, windowHeight: bases?.height }
    return { ok: true, snapshotId: id, origin: page.url.origin, title: string(observed.state.window_title, 140),
      elements: page.elements,
      controls: controls.slice(0, 120).map(({ ref, role, label, canPress, canType, context }) =>
        ({ ref, role, label, canPress, canType, ...(context && { context }) })),
      ...(capture && { imageWidth: capture.width, imageHeight: capture.height }),
      ...(bases && { windowWidth: bases.width, windowHeight: bases.height }),
      ...(image && { image: { data: image.data, mimeType: image.mimeType, ...(capture && { width: capture.width, height: capture.height }) } }),
      ...(tool.action === 'inspect' && tool.screenshot && !image && {
        screenshotUnavailable: screenAvailable ? '已返回页面控件。' : '截图需要 屏幕录制权限，可在「插件 → 电脑控制」设置。'
      }),
      ...(observed.state.truncated === true && { truncated: true }) }
  }

  const snapshot = turn.chromeSnapshot
  if (!snapshot || snapshot.windowId !== tool.windowId || snapshot.id !== tool.snapshotId) return fail('snapshot-stale')
  const tabs = snapshot.pageKey === undefined
  const ref = 'ref' in tool ? tool.ref : undefined
  const known = ref === undefined ? undefined : snapshot.controls.get(ref)
  if (ref !== undefined && !known) return fail('snapshot-stale')
  const verifyFocus = tool.action === 'type' && ref === undefined
  const observed = await readNativeChrome(driver, target, signal, live, { tabs, verifyFocus })
  if (!observed.ok) return observed
  const page = observed.page
  if (!tabs && (!page || chromePageKey(page.url) !== snapshot.pageKey)) return fail('snapshot-stale')
  if (tabs && (tool.action !== 'click' || !('ref' in tool))) return fail('invalid-element')
  const controls = tabs ? parseChromeTabs(observed.state).map(tabControl) : page?.controls ?? []
  const campaignPage = page ? isCampaignManagementPage(page.url) : false
  const base = page?.windowSize ?? windowBase(observed.state)
  let current = known ? uniqueChromeControl(controls, known.identity) : observed.focused
  if (known && (!current || !uniqueChromeControl(snapshot.controls.values(), known.identity))) {
    return fail('snapshot-stale', '无法确认原控件。请重新查看页面，并指定对应行或面板的控件。')
  }
  let coordinateInput: { x: number; y: number; capture_id: string } | undefined
  if (tool.action === 'click' && !('ref' in tool)) {
    const capture = snapshot.capture
    if (!capture) return fail('invalid-capture', '请先查看窗口截图，再点击截图上的控件。')
    const x = 'nx' in tool ? Math.round(tool.nx * (capture.width - 1)) : tool.x
    const y = 'ny' in tool ? Math.round(tool.ny * (capture.height - 1)) : tool.y
    if (x >= capture.width || y >= capture.height) return fail('invalid-capture', '坐标超出本次截图；请使用截图内像素或 nx/ny（0~1）。')
    if (base && snapshot.windowWidth === base.width && snapshot.windowHeight === base.height) {
      const point = { x: x * base.width / capture.width, y: y * base.height / capture.height }
      const before = chromeControlAt(capture.before, point)
      const candidate = chromeControlAt(snapshot.controls.values(), point)
      const atPoint = chromeControlAt(controls, point)
      if (candidate && before?.identity === candidate.identity && atPoint?.identity === candidate.identity &&
          uniqueChromeControl(capture.before, candidate.identity) && uniqueChromeControl(snapshot.controls.values(), candidate.identity) &&
          uniqueChromeControl(controls, candidate.identity)) current = atPoint
      else if (before || candidate || atPoint) return fail('snapshot-stale', '这个位置上的控件已变化，请重新查看窗口再点。')
    }
    if (!current) {
      if (campaignPage) return fail('chrome-coordinate-not-allowed', '没有在截图这个位置匹配到唯一可点击控件。请重新查看，使用所在行的控件编号。')
      if (snapshot.revision !== undefined && observed.state.ui_tree_revision !== snapshot.revision) {
        return fail('snapshot-stale', '页面或面板已滚动或变化。请重新查看，优先使用控件编号。')
      }
      coordinateInput = { x, y, capture_id: capture.id }
    }
  }
  const actionLabel = current?.label ?? ''
  const currentFocusLabel = verifyFocus || !actionLabel ? focusedLabel(observed.state.focused_element) : ''
  const fieldLabel = isHighRiskField(currentFocusLabel) ? currentFocusLabel : actionLabel
  const clickRisk = tool.action === 'click' && current
    ? actionRisk(actionLabel, campaignPage, current.group ?? '') : null
  const typeRisk = tool.action === 'type' && isHighRiskField(fieldLabel)
  const approved = riskApproved.get(sessionId) === turn.owner
  if (tool.action === 'click' && current) {
    if (isCampaignDelete(actionLabel, campaignPage)) {
      return fail('campaign-delete-forbidden', 'campaign 删除被绝对禁止；请 手动处理，或改为暂停广告。')
    }
    if (clickRisk && !approved) {
      return requireConfirmation(sessionId, turn, riskLabel(clickRisk), actionLabel)
    }
  }
  if (typeRisk && !approved) {
    return requireConfirmation(sessionId, turn, '修改预算/出价', fieldLabel)
  }
  if (tool.action === 'key' && tool.key === 'Delete' && campaignPage) {
    return fail('campaign-delete-forbidden', 'campaign 页面禁止 Delete 键删除；请手动处理。')
  }
  const liveSession = sessionId
  const cursorCenter = controlCenter(current)
  const cursorBase = base ?? (snapshot.windowWidth && snapshot.windowHeight
    ? { width: snapshot.windowWidth, height: snapshot.windowHeight } : undefined)
  if (cursorCenter && liveSession) {
    noteCursor(liveSession, turn.epoch, { action: tool.action, phase: 'locating', x: cursorCenter.x, y: cursorCenter.y, ...(cursorBase && { base: cursorBase }) })
  }
  const args = { target: { kind: 'window', pid: target.pid, window_id: target.nativeId }, delivery_mode: 'background', ui_tree_revision: observed.state.ui_tree_revision }
  let input: object
  if (tool.action === 'click') {
    if (current) {
      if (!current?.canPress || !current.token.startsWith(`${observed.state.snapshot_id}:`)) return fail('invalid-element')
      input = { ...args, element_token: current.token }
    } else {
      if (!coordinateInput) return fail('invalid-element')
      input = { ...args, ...coordinateInput }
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
  // A pointer click consumes its capture. Keep the view binding for keyboard
  // follow-up only, so a second pointer action has to use a fresh observation.
  const keepSnapshot = tool.action === 'key' || tool.action === 'scroll' ||
    (tool.action === 'click' && !('ref' in tool)) || (tool.action === 'type' && !('ref' in tool))
  turn.chromeSnapshot = keepSnapshot ? { ...snapshot, controls: new Map(), capture: undefined } : undefined
  const name = tool.action === 'type' ? 'type_text' : tool.action === 'key' ? 'press_key' : tool.action
  const result = await driver.call(name, input, signal)
  const data = resultData(result)
  // A soft unconfirmed click/type may already have been dispatched. Do not
  // turn it into a hard failure or the agent repeats the action blindly.
  const menuAction = tool.action === 'click' && !!current && current.role === 'AXPopUpButton'
  const softUnconfirmed = data.error === 'action-unconfirmed' || (data.ok === false && !data.error) ||
    /action-unconfirmed/i.test(JSON.stringify(result))
  if (!live() || (result.isError === true && !softUnconfirmed) || (data.ok === false && !softUnconfirmed) ||
      (data.error && !softUnconfirmed)) {
    if (liveSession && cursorCenter) noteCursor(liveSession, turn.epoch, { action: tool.action, phase: 'failed', x: cursorCenter.x, y: cursorCenter.y, ...(cursorBase && { base: cursorBase }) })
    return fail('action-unconfirmed', '请重新查看目标页面后核对。')
  }
  if (softUnconfirmed) {
    if (liveSession && cursorCenter) noteCursor(liveSession, turn.epoch, { action: tool.action, phase: 'dispatched', x: cursorCenter.x, y: cursorCenter.y, ...(cursorBase && { base: cursorBase }) })
    const download = menuAction && /(?:下载|导出|CSV|XLSX?|Excel|PDF|Download|Export|Report)/i.test(current?.label ?? '')
    return { ok: true, status: 'dispatched', outcome: 'outcome_unknown', hint: download
      ? '下载/导出操作已发送；请检查浏览器下载目录，或重新查看窗口确认。'
      : menuAction
        ? '菜单操作已发送；请重新查看当前窗口选择菜单项（如 CSV/Excel）。'
        : '操作已发送但未确认结果；请查看当前窗口/截图核对，不要重复点击。' }
  }
  if (liveSession) {
    if (cursorCenter) noteCursor(liveSession, turn.epoch, { action: tool.action, phase: 'dispatched', x: cursorCenter.x, y: cursorCenter.y, ...(cursorBase && { base: cursorBase }) })
    else noteCursor(liveSession, turn.epoch, { action: tool.action, phase: 'dispatched' })
  }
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
  if (turn.handedOff && (WRITE_ACTIONS.has(tool.action) || tool.action === 'request-user')) {
    return fail('handed-off', '电脑控制已交给用户处理。请等待用户点「继续」后再操作。')
  }
  if (tool.action === 'request-user') {
    turn.handedOff = true
    turn.snapshot = undefined
    turn.chromeSnapshot = undefined
    handoffs.set(sessionId, { owner: turn.owner, epoch: turn.epoch })
    liveHandoff(sessionId, turn.epoch, tool.reason ?? '需要在目标应用中手动完成操作', tool.instructions)
    return {
      ok: true,
      status: 'needs_user',
      hint: '已暂停自动输入。请在目标应用中完成所需操作（例如登录），然后点「继续」，我会先重新查看当前页面再接着做。'
    }
  }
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
  // macOS requires the helper's OS grants. Windows separately checks that
  // the packaged driver can enumerate windows, then checks actual captures.
  let permissions = getComputerUseStatus()
  const windows = process.platform === 'win32'
  if (windows ? permissions.windowsProbe?.windowEnumeration !== 'verified' : permissions.accessibilityGranted === undefined) {
    permissions = await verifyComputerUseStatus()
    if (!live()) return fail('local-turn-required')
  }
  if (windows) {
    if (permissions.windowsProbe?.windowEnumeration !== 'verified') {
      return fail('driver-unavailable', permissions.detail ?? 'Windows 桌面检查未通过。请在「插件 → 电脑控制」重新检测，网页任务可用内置浏览器。')
    }
  } else {
    if (permissions.accessibilityGranted === false) {
      return fail('accessibility-required', `「${computerUseAppName()}」需要 macOS 辅助功能权限。请前往「插件 → 电脑控制」完成授权。`)
    }
    if (permissions.accessibilityGranted !== true) {
      return fail('permission-unknown', permissions.detail ?? `暂时无法确认「${computerUseAppName()}」的系统权限。请在「插件 → 电脑控制」重新检测。`)
    }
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
  if (target?.chrome) return runNativeChrome(driver, target, turn, tool, sessionId, screenRecording, signal, live)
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
    // A screenshot-only PNG read is what mints a capture_id. A combined
    // tree+shot read can come back degraded with no capture handle (verified
    // on 0.67.0), which made every coordinate click fail as invalid-capture.
    let imageContent: ReturnType<typeof screenshotContent>
    let captureId: string | undefined
    let captureWidth = 0
    let captureHeight = 0
    let screenshotFailure: string | undefined
    if (includeScreenshot) {
      const shotResult = await driver.call('get_window_state', {
        ...coords, include_accessibility_tree: false, include_screenshot: true,
        screenshot_format: 'png', max_image_dimension: 1200
      }, signal)
      if (!live()) return fail('local-turn-required')
      if (shotResult.isError === true) {
        screenshotFailure = '本次窗口截图失败，已返回控件信息。'
      } else {
        const shotData = resultData(shotResult)
        imageContent = screenshotContent(shotResult)
        captureId = typeof shotData.capture_id === 'string' ? shotData.capture_id : undefined
        captureWidth = Number(shotData.screenshot_width) || 0
        captureHeight = Number(shotData.screenshot_height) || 0
        if (!imageContent) screenshotFailure = '本次窗口截图未返回可用图像，已返回控件信息。'
        else if (!captureId || captureWidth <= 0 || captureHeight <= 0) {
          screenshotFailure = '截图已返回，但后端未提供可点击的捕获坐标；坐标点击不可用。'
        }
      }
    }
    // Tree read LAST: refs/tokens and ui_tree_revision must describe the final
    // observation; a preceding pixel capture stays usable per the driver
    // contract when the window size did not change.
    const result = await driver.call('get_window_state', {
      ...coords, include_accessibility_tree: true, include_screenshot: false,
      max_elements: 120, max_depth: 18, tree_format: 'elements'
    }, signal)
    if (!live() || result.isError === true) return fail('window-inspection-failed', '请重新列出窗口，确认目标仍然打开。')
    const data = resultData(result)
    bindNativePreview(turn, sessionId, {
      ...target,
      title: string(data.window_title, 140) || target.title
    }, screenRecording)
    const refs = new Map<number, string>()
    const frames = new Map<number, Frame>()
    const labels = new Map<number, string>()
    const elements = (Array.isArray(data.elements) ? data.elements : []).slice(0, 120).map((raw, index) => {
      const row = record(raw)
      const token = row.element_token
      const ref = index + 1
      const frame = frameOf(row)
      const label = string(row.label, 180)
      if (typeof token === 'string' && /^s[0-9a-f]{8}:[0-9]+$/.test(token) && row.is_password !== true) {
        refs.set(ref, token)
        labels.set(ref, label)
        if (frame) frames.set(ref, frame)
      }
      return {
        ...(refs.has(ref) && { ref }), role: string(row.role, 60), label,
        ...(row.is_password !== true && { value: string(row.value, 240) })
      }
    })
    // Static display-only rows (readable text, numbers) are observations, not
    // buttons: they never get a ref, but dropping them hides what the page says.
    const observations = (Array.isArray(data.observations) ? data.observations : []).slice(0, 120).map(raw => {
      const row = record(raw)
      const role = string(row.role, 60)
      const label = string(row.label, 180)
      const value = string(row.value, 240)
      if (row.is_password === true || role === 'AXSecureTextField' || row.subrole === 'AXSecureTextField') return null
      if (!label && !value) return null
      return { role, label, ...(value && value !== label && { value }) }
    }).filter((row): row is { role: string; label: string; value?: string } => row !== null)
    const usableImage = includeScreenshot ? imageContent : undefined
    const snapshotId = opaque()
    const bounds = record(data.window_bounds)
    turn.snapshot = {
      id: snapshotId, windowId: tool.windowId, refs, frames, labels, focusedLabel: focusedLabel(data.focused_element),
      captureId, width: captureWidth, height: captureHeight,
      windowWidth: Number(bounds.width) || undefined, windowHeight: Number(bounds.height) || undefined,
      revision: Number.isSafeInteger(data.ui_tree_revision) ? Number(data.ui_tree_revision) : undefined
    }
    return { ok: true, snapshotId, elements, observations,
      ...(captureWidth > 0 && captureHeight > 0 && { imageWidth: captureWidth, imageHeight: captureHeight }),
      ...(data.degraded === true && { degraded: true }),
      ...(!elements.length && !observations.length && !usableImage && {
        hint: '该窗口没有可读取的控件树或截图。可改用 screenshot:true 查看真实画面，或请用户接手。'
      }),
      ...(data.truncated === true || data.observations_truncated === true ? { truncated: true } : {}),
      ...(usableImage && { image: { data: usableImage.data, mimeType: usableImage.mimeType, width: captureWidth, height: captureHeight } }),
      ...(tool.screenshot && !includeScreenshot && {
        screenshotUnavailable: `截图需要「${computerUseAppName()}」的 macOS 屏幕录制权限。请前往「插件 → 电脑控制」完成授权。`
      }),
      ...(includeScreenshot && screenshotFailure && { screenshotUnavailable: screenshotFailure }) }
  }

  const snapshot = turn.snapshot
  if (!snapshot || snapshot.windowId !== tool.windowId || snapshot.id !== tool.snapshotId) return fail('snapshot-stale')
  const token = 'ref' in tool && tool.ref !== undefined ? snapshot.refs.get(tool.ref) : undefined
  if ('ref' in tool && tool.ref !== undefined && !token) return fail('invalid-element')
  const label = 'ref' in tool && tool.ref !== undefined ? snapshot.labels.get(tool.ref) ?? '' : ''
  const point = 'nx' in tool
    ? { x: Math.round(tool.nx * snapshot.width), y: Math.round(tool.ny * snapshot.height) }
    : 'x' in tool ? { x: tool.x, y: tool.y } : undefined
  if (tool.action === 'click' && 'ref' in tool && isCampaignDelete(label, false)) {
    return fail('campaign-delete-forbidden', 'campaign 删除被绝对禁止；请手动处理，或改为暂停广告。')
  }
  const clickRisk = tool.action === 'click' && 'ref' in tool ? riskCategory(label) : null
  const typeField = label || snapshot.focusedLabel || ''
  const typeRisk = tool.action === 'type' && isHighRiskField(typeField)
  const approved = riskApproved.get(sessionId) === turn.owner
  if (clickRisk && !approved) {
    return requireConfirmation(sessionId, turn, riskLabel(clickRisk), label)
  }
  if (typeRisk && !approved) {
    return requireConfirmation(sessionId, turn, '修改预算/出价', typeField)
  }
  if (tool.action === 'click' && point && (!snapshot.captureId || point.x >= snapshot.width || point.y >= snapshot.height)) {
    return fail('invalid-capture', '坐标超出本次截图；请使用截图内像素或 nx/ny（0~1）。')
  }
  // Ref actions need the revision that issued the token; coordinate, key and
  // no-ref typing flows deliberately omit it so they can run after a resize.
  const input = { target: { kind: 'window', ...coords }, delivery_mode: 'background',
    ...(token && snapshot.revision !== undefined ? { ui_tree_revision: snapshot.revision } : {}) }
  const args = tool.action === 'click'
    ? { ...input, ...(token ? { element_token: token } : point && { x: point.x, y: point.y, capture_id: snapshot.captureId }) }
    : tool.action === 'type' ? { ...input, text: tool.text, ...(token && { element_token: token }) }
    : tool.action === 'key' ? { ...input, key: tool.key }
    : { ...input, direction: tool.direction, amount: tool.amount }
  // Cursor: element frames are window points; coordinate clicks are pixels of
  // the capture the model saw. Both are mapped onto the preview frame by live.
  const refFrame = 'ref' in tool && tool.ref !== undefined ? snapshot.frames.get(tool.ref) : undefined
  const cursor = refFrame && snapshot.windowWidth && snapshot.windowHeight
    ? { x: refFrame.x + refFrame.w / 2, y: refFrame.y + refFrame.h / 2, base: { width: snapshot.windowWidth, height: snapshot.windowHeight } }
    : point && snapshot.width > 0 && snapshot.height > 0
      ? { x: point.x, y: point.y, base: { width: snapshot.width, height: snapshot.height } }
      : undefined
  if (cursor) noteCursor(sessionId, turn.epoch, { action: tool.action, phase: 'locating', x: cursor.x, y: cursor.y, base: cursor.base })
  else noteCursor(sessionId, turn.epoch, { action: tool.action, phase: 'locating' })
  // Re-check the window identity shortly before dispatch. Never replay an input with unknown completion.
  const currentWindows = windowTargets(resultData(await driver.call('list_windows', { pid: target.pid }, signal)))
  if (!live() || !currentWindows.some(current => current.pid === target.pid && current.nativeId === target.nativeId && current.appName === target.appName)) {
    return fail('window-no-longer-available')
  }
  const keepSnapshot = tool.action === 'key' || tool.action === 'scroll' ||
    (tool.action === 'click' && !token) || (tool.action === 'type' && !token)
  turn.snapshot = keepSnapshot ? { ...snapshot, refs: new Map(), frames: new Map(), labels: new Map() } : undefined
  const name = tool.action === 'type' ? 'type_text' : tool.action === 'key' ? 'press_key' : tool.action
  const result = await driver.call(name, args, signal)
  const data = resultData(result)
  const softUnconfirmed = data.error === 'action-unconfirmed' || (data.ok === false && !data.error) ||
    /action-unconfirmed/i.test(JSON.stringify(result))
  if (!live() || (result.isError === true && !softUnconfirmed) || (data.ok === false && !softUnconfirmed) ||
      (data.error && !softUnconfirmed)) {
    noteCursor(sessionId, turn.epoch, cursor
      ? { action: name, phase: 'failed', x: cursor.x, y: cursor.y, base: cursor.base }
      : { action: name, phase: 'failed' })
    return fail('action-unconfirmed', '当前窗口可能不支持后台操作。请重新查看窗口确认状态，再决定是否重试。')
  }
  noteCursor(sessionId, turn.epoch, cursor
    ? { action: name, phase: 'dispatched', x: cursor.x, y: cursor.y, base: cursor.base }
    : { action: name, phase: 'dispatched' })
  if (softUnconfirmed) {
    return { ok: true, status: 'dispatched', outcome: 'outcome_unknown',
      hint: '操作已发送但未确认结果；请查看当前窗口/截图核对，不要重复点击。' }
  }
  return { ok: true, hint: '操作已发送。请重新查看目标窗口核对结果。' }
}
