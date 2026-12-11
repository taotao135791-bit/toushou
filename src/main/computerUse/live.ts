import { IPC_CHANNELS } from '../../shared/constants'
import type {
  ComputerUseCursor,
  ComputerUseCursorPhase,
  ComputerUsePhase,
  ComputerUseState,
  ComputerUseTarget
} from '../../shared/types'
import type { WebContents } from 'electron'

/**
 * Live Computer Use coordinator shared by the desktop bridge and the in-app
 * browser bridge.
 *
 * It owns the user-facing side of a run — which verified target the agent is
 * bound to, a throttled JPEG preview loop, the virtual cursor position, and
 * the handed-off state — and pushes bounded state to the owning renderer.
 *
 * Rules enforced here (see the Computer Use contract in docs/computer-use.md):
 * - Frames are for the user's eyes only: nothing in this module feeds the
 *   model, and frames are never written to disk or logs.
 * - Browser previews use `WebContents.capturePage()`; native previews use a
 *   caller-provided `display_only` capture so an observation never consumes
 *   the element tokens or capture ids the agent's next action depends on.
 * - One in-flight capture at most; actions can await `waitIdle()` before they
 *   drive the same driver, so previews never cause action timeouts.
 * - Ended/stopped/handed-off runs can never accept input (`inputAllowed`).
 */

export type LiveCapture =
  | { frame: { data: string; width: number; height: number } }
  | { skip: true }
  | { unavailable: string }

export interface BrowserBinding {
  webContents: WebContents
  title: string
  site?: string
}

interface LiveFrame {
  data: string
  width: number
  height: number
  capturedAt: number
  seq: number
}

interface LiveSession {
  sessionId: string
  owner: WebContents
  epoch: number
  phase: ComputerUsePhase
  target: ComputerUseTarget | null
  detail?: string
  handoff?: ComputerUseState['handoff']
  cursor?: ComputerUseCursor
  seq: number
  frame?: LiveFrame
  unavailable?: string
  timer?: ReturnType<typeof setTimeout>
  capture?: () => Promise<LiveCapture>
  capturing: boolean
  inflight?: Promise<void>
  lastTick: number
  /** Bumped whenever the bound target/capture changes; stale frames are dropped. */
  captureGen: number
  /** Set by the renderer while the preview surface is not visible. */
  paused: boolean
}

const FRAME_INTERVAL_MS = 1_000
const PAUSED_INTERVAL_MS = 4_000
const MAX_FRAME_EDGE = 900
const JPEG_QUALITY = 58
const CURSOR_VISIBLE_MS = 2_400

const sessions = new Map<string, LiveSession>()
/** Owner webContents that currently show a preview surface. */
const activeOwners = new Set<number>()

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

function safeText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : ''
}

function siteOf(raw: string): string | undefined {
  try {
    const url = new URL(raw)
    return url.hostname || undefined
  } catch {
    return undefined
  }
}

function snapshot(session: LiveSession): ComputerUseState {
  const running = session.phase === 'observing' || session.phase === 'acting'
  const preview: ComputerUseState['preview'] = session.frame
    ? {
        data: session.frame.data,
        width: session.frame.width,
        height: session.frame.height,
        capturedAt: session.frame.capturedAt,
        seq: session.frame.seq,
        // A capture failure keeps the last frame visible but it is no longer
        // live: never label a stale image as real-time.
        live: running && !session.unavailable,
        ...(session.unavailable && { unavailable: session.unavailable })
      }
    : { live: false, ...(session.unavailable && { unavailable: session.unavailable }) }
  if (!session.frame && !session.unavailable && running) {
    preview.unavailable = '正在准备画面…'
  }
  return {
    sessionId: session.sessionId,
    runEpoch: session.epoch,
    seq: session.seq,
    phase: session.phase,
    target: session.target,
    ...(session.detail && { detail: session.detail }),
    preview,
    ...(session.cursor && { cursor: session.cursor }),
    ...(session.handoff && { handoff: session.handoff })
  }
}

function emit(session: LiveSession): void {
  const owner = session.owner
  if (!owner || owner.isDestroyed()) {
    stopTimer(session)
    sessions.delete(session.sessionId)
    return
  }
  try {
    session.seq += 1
    owner.send(IPC_CHANNELS.COMPUTER_USE_EVENT, snapshot(session))
  } catch {
    // A destroyed/closing renderer ends the user-facing side; actions are
    // separately refused because the turn owner check fails.
  }
}

function stopTimer(session: LiveSession): void {
  if (session.timer) {
    clearTimeout(session.timer)
    session.timer = undefined
  }
}

function schedule(session: LiveSession): void {
  if (!session.capture || session.timer || session.capturing) return
  if (session.phase !== 'observing' && session.phase !== 'acting') return
  const interval = session.paused ? PAUSED_INTERVAL_MS : FRAME_INTERVAL_MS
  session.timer = setTimeout(() => {
    session.timer = undefined
    void tick(session)
  }, interval)
  session.timer.unref?.()
}

async function tick(session: LiveSession): Promise<void> {
  if (session.phase !== 'observing' && session.phase !== 'acting') return
  if (session.paused) {
    schedule(session)
    return
  }
  const capture = session.capture
  if (!capture) {
    schedule(session)
    return
  }
  if (session.capturing) return
  session.capturing = true
  let task: Promise<void> | undefined
  const generation = session.captureGen
  task = (async () => {
    try {
      const result = await capture()
      // A stale result from a previous run or a previous bound target must
      // never overwrite the current state.
      if (sessions.get(session.sessionId) !== session || session.captureGen !== generation) return
      if ('frame' in result) {
        const { data, width, height } = result.frame
        if (data && width > 0 && height > 0) {
          session.frame = { data, width, height, capturedAt: Date.now(), seq: (session.frame?.seq ?? 0) + 1 }
          session.unavailable = undefined
          emit(session)
        }
      } else if ('unavailable' in result) {
        if (session.unavailable !== result.unavailable) {
          session.unavailable = result.unavailable
          emit(session)
        }
        // Capture-target failures (missing permission, closed window) are
        // terminal for the preview: keep the reason visible, stop polling.
        if (session.phase !== 'observing' && session.phase !== 'acting') return
        if (/权限|permission|关闭|closed|gone|不可用/i.test(result.unavailable)) {
          session.capture = undefined
          return
        }
      }
    } catch {
      // Best-effort; the next tick retries unless the run ended.
    } finally {
      session.capturing = false
      session.lastTick = Date.now()
      if (session.inflight === task) session.inflight = undefined
      // Keep the loop alive even when this result was discarded as stale (a
      // rebind bumps the generation): the new target needs a frame too.
      if (sessions.get(session.sessionId) === session) schedule(session)
    }
  })()
  session.inflight = task
  void task
}

/** Create/reset the user-facing state for a trusted run. */
export function beginRun(sessionId: string, epoch: number, owner: WebContents): void {
  const existing = sessions.get(sessionId)
  if (existing) {
    stopTimer(existing)
    sessions.delete(sessionId)
  }
  if (!owner || owner.isDestroyed()) return
  sessions.set(sessionId, {
    sessionId,
    owner,
    epoch,
    phase: 'observing',
    target: null,
    seq: 0,
    capturing: false,
    lastTick: 0,
    captureGen: 0,
    paused: !activeOwners.has(owner.id)
  })
  emit(sessions.get(sessionId)!)
}

/** Terminal transition: keep the last frame, mark it as no longer live. */
export function endRun(sessionId: string, epoch: number, phase: ComputerUsePhase, detail?: string): void {
  const session = sessions.get(sessionId)
  if (!session || session.epoch !== epoch) return
  stopTimer(session)
  session.captureGen += 1
  session.capture = undefined
  session.phase = phase
  session.detail = detail
  session.handoff = undefined
  session.cursor = undefined
  emit(session)
}

/** User now holds the target: stop capture and refuse automatic input. */
export function handoff(sessionId: string, epoch: number, reason: string, instructions?: string): void {
  const session = sessions.get(sessionId)
  if (!session || session.epoch !== epoch) return
  stopTimer(session)
  session.captureGen += 1
  session.capture = undefined
  session.phase = 'handed_off'
  session.cursor = undefined
  session.handoff = { reason: safeText(reason, 300) || '需要在目标应用中手动完成操作', ...(instructions && { instructions: safeText(instructions, 600) }), canContinue: true }
  session.detail = '已暂停自动输入与预览采集。完成手动操作后点「继续」。'
  emit(session)
}

/** Bind the verified in-app browser surface as the preview target. */
export function bindBrowser(sessionId: string, epoch: number, binding: BrowserBinding): void {
  const session = sessions.get(sessionId)
  if (!session || session.epoch !== epoch) return
  if (session.phase !== 'observing' && session.phase !== 'acting') return
  const target: ComputerUseTarget = {
    kind: 'browser',
    appName: 'TouShou',
    title: safeText(binding.title, 140) || '内置浏览器',
    ...(binding.site && { site: safeText(binding.site, 120) })
  }
  const changed = !session.target || session.target.kind !== target.kind ||
    session.target.appName !== target.appName || session.target.title !== target.title
  session.captureGen += 1
  if (changed) {
    session.frame = undefined
    session.unavailable = undefined
  }
  session.target = target
  session.unavailable = undefined
  session.capture = () => captureBrowser(binding.webContents)
  // First frame immediately (target just became known), then ~1fps.
  if (!session.capturing) void tick(session)
  emit(session)
}

/** Bind a verified native window; `capture` must be a display-only read. */
export function bindWindow(
  sessionId: string,
  epoch: number,
  target: ComputerUseTarget,
  capture: () => Promise<LiveCapture>
): void {
  const session = sessions.get(sessionId)
  if (!session || session.epoch !== epoch) return
  if (session.phase !== 'observing' && session.phase !== 'acting') return
  const next: ComputerUseTarget = {
    kind: 'window',
    appName: safeText(target.appName, 100) || '应用',
    title: safeText(target.title, 140) || '窗口',
    ...(target.site && { site: safeText(target.site, 120) })
  }
  const changed = !session.target || session.target.kind !== next.kind ||
    session.target.appName !== next.appName || session.target.title !== next.title
  session.captureGen += 1
  if (changed) {
    session.frame = undefined
    session.unavailable = undefined
  }
  session.target = next
  session.unavailable = undefined
  session.capture = capture
  // First frame immediately (target just became known), then ~1fps.
  if (!session.capturing) void tick(session)
  emit(session)
}

/** Update the target chip when a bound browser navigates. */
export function updateBrowserTarget(sessionId: string, epoch: number, title: string, url: string): void {
  const session = sessions.get(sessionId)
  if (!session || session.epoch !== epoch || session.target?.kind !== 'browser') return
  if (session.phase !== 'observing' && session.phase !== 'acting') return
  const site = siteOf(url)
  session.target = {
    ...session.target,
    title: safeText(title, 140) || session.target.title,
    ...(site && { site: safeText(site, 120) })
  }
  emit(session)
}

/** Marker for phases around an actual dispatch (preview-paced refresh). */
export function setPhase(sessionId: string, epoch: number, phase: 'observing' | 'acting'): void {
  const session = sessions.get(sessionId)
  if (!session || session.epoch !== epoch) return
  if (session.phase !== 'observing' && session.phase !== 'acting') return
  if (session.phase === phase) return
  session.phase = phase
  emit(session)
}

/**
 * Report an agent action. `base` is the coordinate space of x/y (the capture
 * the action was grounded on); the stored cursor is always mapped into the
 * latest preview frame's pixels. Without a provable position the UI gets an
 * explicit `positionUnavailable` cursor instead of a fabricated point.
 */
export function noteCursor(
  sessionId: string,
  epoch: number,
  cursor: {
    action: string
    phase: ComputerUseCursorPhase
    x?: number
    y?: number
    base?: { width: number; height: number }
  }
): void {
  const session = sessions.get(sessionId)
  if (!session || session.epoch !== epoch) return
  if (session.phase !== 'observing' && session.phase !== 'acting') return
  const action = safeText(cursor.action, 40) || 'action'
  const at = Date.now()
  let x: number | undefined
  let y: number | undefined
  if (typeof cursor.x === 'number' && typeof cursor.y === 'number' && Number.isFinite(cursor.x) && Number.isFinite(cursor.y)) {
    const frame = session.frame
    const base = cursor.base
    if (frame && base && base.width > 0 && base.height > 0) {
      x = Math.min(frame.width, Math.max(0, cursor.x * (frame.width / base.width)))
      y = Math.min(frame.height, Math.max(0, cursor.y * (frame.height / base.height)))
    }
  }
  session.cursor = x !== undefined && y !== undefined
    ? { phase: cursor.phase, action, x, y, at }
    : { phase: cursor.phase === 'dispatched' ? 'unavailable' : cursor.phase, action, positionUnavailable: true, at }
  emit(session)
  // A dispatch is a key moment: refresh the frame right away (bounded).
  if (cursor.phase === 'dispatched') {
    const sessionAlive = sessions.get(sessionId)
    if (sessionAlive === session && !session.capturing) schedule(session)
  }
}

/** Explicit preview unavailability with a precise reason (permission, etc.). */
export function failPreview(sessionId: string, epoch: number, reason: string): void {
  const session = sessions.get(sessionId)
  if (!session || session.epoch !== epoch) return
  if (session.phase !== 'observing' && session.phase !== 'acting') return
  session.unavailable = safeText(reason, 300)
  emit(session)
}

/** Renderer visibility hint: paused previews keep a slow refresh, not zero. */
export function setPreviewVisible(owner: WebContents | null, visible: boolean): void {
  if (!owner || owner.isDestroyed()) return
  if (visible) activeOwners.add(owner.id)
  else activeOwners.delete(owner.id)
  for (const session of sessions.values()) {
    if (session.owner !== owner) continue
    session.paused = !visible
    if (visible) {
      // Coming back into view: refresh immediately, then resume cadence.
      stopTimer(session)
      if (session.capture && (session.phase === 'observing' || session.phase === 'acting')) void tick(session)
    }
  }
}

/**
 * Await the in-flight preview capture before an action uses the same driver.
 * Returns false on timeout so the caller can discard the wedged driver instead
 * of letting the preview make the action fail.
 */
export function waitIdle(sessionId: string, timeoutMs = 3_000): Promise<boolean> {
  const session = sessions.get(sessionId)
  const inflight = session?.inflight
  if (!inflight) return Promise.resolve(true)
  return Promise.race([
    inflight.then(() => true, () => true),
    delay(Math.max(0, timeoutMs)).then(() => false)
  ])
}

/**
 * Automatic input is allowed only while this session's trusted run is
 * observing/acting. Sessions without any live run keep their legacy behavior
 * (the native bridge still requires a Main-owned turn separately).
 */
export function inputAllowed(sessionId: string): boolean {
  const session = sessions.get(sessionId)
  if (!session) return true
  return session.phase === 'observing' || session.phase === 'acting'
}

export function isHandedOff(sessionId: string): boolean {
  return sessions.get(sessionId)?.phase === 'handed_off'
}

/** The session's trusted run epoch, or null when no run is tracked. */
export function currentRunEpoch(sessionId: string): number | null {
  return sessions.get(sessionId)?.epoch ?? null
}

export function isActiveRun(sessionId: string): boolean {
  const session = sessions.get(sessionId)
  return Boolean(session && (session.phase === 'observing' || session.phase === 'acting'))
}

/** Cursor visibility window (renderer mirrors this constant for its fade). */
export const LIVE_CURSOR_VISIBLE_MS = CURSOR_VISIBLE_MS

/** Non-mutating snapshot for state recovery when a renderer re-subscribes. */
export function peekState(sessionId: string, owner?: WebContents): ComputerUseState | null {
  const session = sessions.get(sessionId)
  if (!session || session.owner.isDestroyed() || (owner && session.owner !== owner)) return null
  return snapshot(session)
}

/** Test/diagnostics snapshot without mutating sequence counters. */
export function stateForTest(sessionId: string): ComputerUseState | null {
  return peekState(sessionId)
}

/** Stop every timer (app shutdown / session revocation). */
export function stopSession(sessionId: string): void {
  const session = sessions.get(sessionId)
  if (!session) return
  stopTimer(session)
  sessions.delete(sessionId)
}

async function captureBrowser(wc: WebContents): Promise<LiveCapture> {
  if (wc.isDestroyed()) return { unavailable: '内置浏览器页面已关闭' }
  let image = await wc.capturePage()
  for (let attempt = 0; image.isEmpty() && attempt < 3; attempt += 1) {
    await delay(200)
    if (wc.isDestroyed()) return { unavailable: '内置浏览器页面已关闭' }
    image = await wc.capturePage()
  }
  if (image.isEmpty()) return { unavailable: '暂时无法捕获内置浏览器画面' }
  const size = image.getSize()
  if (!size.width || !size.height) return { unavailable: '暂时无法捕获内置浏览器画面' }
  const scale = Math.min(1, MAX_FRAME_EDGE / Math.max(size.width, size.height))
  const scaled = scale < 1
    ? image.resize({ width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) })
    : image
  const jpeg = scaled.toJPEG(JPEG_QUALITY)
  if (!jpeg.length) return { unavailable: '预览帧编码失败' }
  const finalSize = scaled.getSize()
  return { frame: { data: jpeg.toString('base64'), width: finalSize.width, height: finalSize.height } }
}

/** Called when a session's window closes or the owner is destroyed. */
export function releaseOwner(owner: WebContents): void {
  activeOwners.delete(owner.id)
  for (const session of [...sessions.values()]) {
    if (session.owner === owner) {
      stopTimer(session)
      sessions.delete(session.sessionId)
    }
  }
}
