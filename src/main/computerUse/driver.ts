import { execFile, execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { release, tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app } from 'electron'
import type { ComputerUseStatus } from '../../shared/types'

const MAX_FRAME_BYTES = 2 * 1024 * 1024
const PROTOCOL_VERSION = '2025-06-18'
const CURSOR_SESSION = 'TouShou'
const STATUS_PROBE_TIMEOUT_MS = 15_000
const ROUTING_TIMEOUT_MS = 15_000
const READY_CACHE_MS = 10_000
const FAILED_CACHE_MS = 2_500
const HELPER_BUNDLE_ID = 'com.toushou.desktop.computeruse'
const HELPER_APP_NAME = '投手电脑控制.app'
const HELPER_EXECUTABLE = 'cua-driver'
const HELPER_ARCHIVE = '投手电脑控制.zip'
type ToolName = 'list_windows' | 'get_window_state' | 'click' | 'type_text' | 'press_key' | 'scroll'
type Reply = { id?: number; result?: unknown; error?: unknown }
type WindowsProbe = NonNullable<ComputerUseStatus['windowsProbe']>
type ProbeResult =
  | { ok: true; accessibility: boolean; screenRecording: boolean; version?: string }
  | { ok: true; windowsProbe: WindowsProbe; version?: string }
  | { ok: false; error: string; windowsProbe?: WindowsProbe; version?: string }
type CachedProbe = ProbeResult & { binary: string; expiresAt: number }
let statusProbe: CachedProbe | undefined

function supportedPlatform(): boolean {
  if (process.platform === 'darwin') return ['arm64', 'x64'].includes(process.arch) && parseInt(release(), 10) >= 22
  return process.platform === 'win32' && ['arm64', 'x64'].includes(process.arch)
}

/** Per-user install root: the helper keeps its TCC grant when the app is rebuilt. */
export function computerUseHelperRoot(): string {
  return path.join(app.getPath('userData'), 'computer-use')
}

export function computerUseHelperApp(): string {
  return path.join(computerUseHelperRoot(), HELPER_APP_NAME)
}

function bundledComputerUseDirectory(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'computer-use')
    : path.join(app.getAppPath(), 'resources', 'computer-use')
}

/** The archive is shipped instead of a nested .app so app signing never touches the helper. */
export function computerUseHelperArchive(): string | null {
  if (process.platform !== 'darwin') return null
  const archive = path.join(bundledComputerUseDirectory(), HELPER_ARCHIVE)
  return existsSync(archive) ? archive : null
}

function readVersion(directory: string): string | undefined {
  try {
    const version = readFileSync(path.join(directory, 'version.txt'), 'utf8').trim()
    return version || undefined
  } catch {
    return undefined
  }
}

export function computerUseDriverVersion(): string | undefined {
  return readVersion(computerUseHelperRoot())
}

export function computerUseLatestVersion(): string | undefined {
  return readVersion(bundledComputerUseDirectory())
}

/** Installs or repairs the fixed-identity helper. Never throws. */
export function installComputerUseHelper(): { ok: boolean; error?: string } {
  if (process.platform !== 'darwin') return { ok: false, error: '电脑控制组件只安装在 macOS 上。' }
  const archive = computerUseHelperArchive()
  if (!archive) return { ok: false, error: '安装包里缺少电脑控制组件，请重新安装投手。' }
  const root = computerUseHelperRoot()
  const target = computerUseHelperApp()
  try {
    rmSync(target, { recursive: true, force: true })
    mkdirSync(root, { recursive: true, mode: 0o700 })
    execFileSync('ditto', ['-x', '-k', archive, root], { stdio: 'ignore' })
    accessSync(path.join(target, 'Contents', 'MacOS', HELPER_EXECUTABLE), constants.X_OK)
    // Re-sign in place: ad-hoc signing is deterministic, so the cdhash only
    // changes when the bundled driver version changes.
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', target], { stdio: 'ignore' })
    copyFileSync(path.join(path.dirname(archive), 'version.txt'), path.join(root, 'version.txt'))
    // A replaced helper has a new cdhash; never reuse the previous verdict.
    statusProbe = undefined
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export function computerUseBinary(): string | null {
  if (!supportedPlatform()) return null
  const binary = process.platform === 'win32'
    ? path.join(process.resourcesPath, 'computer-use', 'cua-driver.exe')
    : path.join(computerUseHelperApp(), 'Contents', 'MacOS', HELPER_EXECUTABLE)
  try {
    accessSync(binary, constants.X_OK)
    return binary
  } catch {
    return null
  }
}

export function getComputerUseStatus(): ComputerUseStatus {
  if (!supportedPlatform()) return { readiness: 'unsupported-platform' }
  const binary = computerUseBinary()
  const latestVersion = computerUseLatestVersion()
  const probe = statusProbe?.binary === binary ? statusProbe : undefined
  const version = process.platform === 'win32' ? probe?.version : computerUseDriverVersion()
  if (!binary) {
    return {
      readiness: 'not-available',
      helperInstalled: false,
      version,
      latestVersion,
      detail: computerUseHelperArchive()
        ? '电脑控制组件尚未安装到本机。'
        : '当前安装包不包含电脑控制组件。'
    }
  }
  const base = { helperInstalled: true, version, latestVersion }
  if (!probe || Date.now() >= probe.expiresAt) {
    return { ...base, readiness: 'driver-unavailable', detail: '正在检测电脑控制组件。' }
  }
  if (!probe.ok) {
    // Unknown ≠ denied: keep the grant flags undefined and preserve the error.
    return {
      ...base,
      readiness: 'driver-unavailable',
      ...(probe.windowsProbe ? { windowsProbe: probe.windowsProbe } : { permissionProbeFailed: true }),
      detail: probe.error
    }
  }
  if ('windowsProbe' in probe) {
    return { ...base, readiness: 'observation-ready', windowsProbe: probe.windowsProbe }
  }
  const permissions = {
    ...base,
    accessibilityGranted: probe.accessibility,
    screenRecordingGranted: probe.screenRecording
  }
  if (!probe.accessibility) return { ...permissions, readiness: 'permission-required' }
  if (!probe.screenRecording) return { ...permissions, readiness: 'screen-permission-required' }
  return { ...permissions, readiness: 'ready' }
}

/** Check startup and platform readiness without capturing screen or window contents. */
export async function verifyComputerUseStatus(): Promise<ComputerUseStatus> {
  const binary = computerUseBinary()
  if (!binary) return getComputerUseStatus()
  if (statusProbe?.binary === binary && Date.now() < statusProbe.expiresAt) return getComputerUseStatus()

  const driver = new ComputerUseDriver(binary)
  const result = await driver.probeReadiness(AbortSignal.timeout(STATUS_PROBE_TIMEOUT_MS))
  const ready = result.ok && ('windowsProbe' in result || (result.accessibility && result.screenRecording))
  statusProbe = {
    ...result,
    binary,
    expiresAt: Date.now() + (ready ? READY_CACHE_MS : FAILED_CACHE_MS)
  }
  return getComputerUseStatus()
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Cua Driver versions return tool data as structured content or a JSON text part. */
export function computerUseResultData(result: Record<string, unknown>): Record<string, unknown> {
  const structured = record(result.structuredContent)
  if (Object.keys(structured).length) return structured
  for (const item of Array.isArray(result.content) ? result.content : []) {
    const part = record(item)
    if (part.type !== 'text' || typeof part.text !== 'string') continue
    try { return record(JSON.parse(part.text)) } catch { /* Human-readable errors are projected by the bridge. */ }
  }
  return {}
}

/** Main is the only MCP client. The session receives a narrow HTTP tool surface. */
export class ComputerUseDriver {
  private child?: ChildProcessWithoutNullStreams
  private daemonSocket?: string
  private cursorSessionStarted = false
  private nextId = 0
  private buffer = Buffer.alloc(0)
  private closed = false
  private pending?: { id: number; finish: (reply?: Reply) => void }

  constructor(private readonly binary: string) {}

  private spawnDriver(args: string[]): ChildProcessWithoutNullStreams {
    const data = path.join(app.getPath('userData'), 'computer-use')
    mkdirSync(data, { recursive: true, mode: 0o700 })
    return spawn(this.binary, args, {
      stdio: 'pipe',
      windowsHide: true,
      cwd: path.dirname(this.binary),
      env: {
        ...process.env,
        DO_NOT_TRACK: '1',
        CUA_DRIVER_RS_UPDATE_CHECK: 'false',
        CUA_HOME: data,
        CUA_DRIVER_RS_HOME: data,
        CUA_DRIVER_TELEMETRY_HOME: data,
        ...(process.platform === 'darwin' && { CUA_DRIVER_EMBEDDED: '1' })
      }
    })
  }

  private async startMacDaemon(signal: AbortSignal): Promise<string[]> {
    // Keep the private socket below the macOS Unix-socket path length limit.
    const socketDirectory = mkdtempSync(path.join(tmpdir(), 'toushou-cu-'))
    const socket = path.join(socketDirectory, 'driver.sock')
    this.daemonSocket = socket
    const routingArgs = ['--embedded', '--socket', socket, '--host-bundle-id', HELPER_BUNDLE_ID]
    // LaunchServices gives the helper its own TCC subject. Anything spawned
    // directly by TouShou would inherit TouShou's permission identity instead.
    await new Promise<void>((resolve, reject) => {
      execFile('open', ['-n', '-a', computerUseHelperApp(), '--args', 'serve', ...routingArgs,
        '--no-permissions-gate', '--permission-mode', 'standard'], error => error ? reject(error) : resolve())
    })

    // The embedded proxy requires an already listening, host-owned daemon.
    const deadline = Date.now() + ROUTING_TIMEOUT_MS
    while (!this.closed && !signal.aborted && Date.now() < deadline) {
      if (lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) return routingArgs
      await delay(50, undefined, { signal })
    }
    throw new Error('driver-unavailable')
  }

  private receive(chunk: Buffer): void {
    if (this.closed) return
    if (this.buffer.length + chunk.length > MAX_FRAME_BYTES) {
      this.close()
      return
    }
    this.buffer = Buffer.concat([this.buffer, chunk])
    for (let end = this.buffer.indexOf(10); end >= 0; end = this.buffer.indexOf(10)) {
      const line = this.buffer.subarray(0, end).toString('utf8')
      this.buffer = this.buffer.subarray(end + 1)
      try {
        const reply = JSON.parse(line) as Reply
        if (this.pending && reply?.id === this.pending.id) this.pending.finish(reply)
      } catch { /* stdout carries line-delimited JSON-RPC */ }
    }
  }

  private async request(method: string, params: object, signal: AbortSignal): Promise<Record<string, unknown>> {
    const child = this.child
    if (!child || this.closed || this.pending || signal.aborted) throw new Error('driver-unavailable')
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const abort = () => this.close()
      const timeout = setTimeout(abort, 15_000)
      this.pending = {
        id,
        finish: reply => {
          signal.removeEventListener('abort', abort)
          clearTimeout(timeout)
          this.pending = undefined
          if (!reply?.result || typeof reply.result !== 'object' || reply.error) return reject(new Error('driver-unavailable'))
          resolve(reply.result as Record<string, unknown>)
        }
      }
      signal.addEventListener('abort', abort, { once: true })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  async initialize(signal: AbortSignal): Promise<string | undefined> {
    if (this.closed || signal.aborted) throw new Error('driver-unavailable')
    try {
      const routingArgs = process.platform === 'darwin' ? await this.startMacDaemon(signal) : []
      if (this.closed || signal.aborted) throw new Error('driver-unavailable')
      const child = this.spawnDriver(['mcp', ...routingArgs])
      this.child = child
      child.stdin.on('error', () => this.close())
      child.stdout.on('data', (chunk: Buffer) => this.receive(chunk))
      child.stderr.resume()
      child.once('error', () => this.close())
      child.once('close', () => this.close())

      const result = await this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'TouShou', version: '1.0' }
      }, signal)
      if (result.protocolVersion !== PROTOCOL_VERSION) throw new Error('driver-protocol')
      child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
      const info = result.serverInfo as { version?: unknown } | undefined
      return typeof info?.version === 'string' ? info.version : undefined
    } catch (error) {
      // A failed start must not leave the helper daemon running.
      this.close(true)
      throw error
    }
  }

  async probeReadiness(signal: AbortSignal): Promise<ProbeResult> {
    const windowsProbe: WindowsProbe | undefined = process.platform === 'win32'
      ? { driverResponding: false, windowEnumeration: 'unknown' }
      : undefined
    let version: string | undefined
    try {
      version = await this.initialize(signal)
      if (process.platform === 'darwin') {
        const reply = await this.request('tools/call', {
          name: 'check_permissions',
          // Never raise the Tahoe direct-capture consent from an ordinary
          // status check; only an explicit setup flow may prompt.
          arguments: { prompt: false, probe_direct_capture: false }
        }, signal)
        const permissions = reply.structuredContent as {
          accessibility?: boolean
          screen_recording?: boolean
          source?: { attribution?: string; embedded?: boolean; responsible_bundle_id?: string }
        } | undefined
        if (reply.isError === true || !permissions || permissions.source?.embedded !== true) {
          return { ok: false, error: '电脑控制组件没有返回有效的权限状态。' }
        }
        const subject = permissions.source?.responsible_bundle_id
        if (subject && subject !== HELPER_BUNDLE_ID) {
          return { ok: false, error: '电脑控制组件未以独立身份运行，请重新安装组件后再试。' }
        }
        return {
          ok: true,
          accessibility: permissions.accessibility === true,
          screenRecording: permissions.screen_recording === true,
          version
        }
      }
      if (!windowsProbe) return { ok: false, error: '当前平台不支持桌面控制。' }
      windowsProbe.driverResponding = true
      const reply = await this.request('tools/list', {}, signal)
      const names = new Set(Array.isArray(reply.tools) ? reply.tools.map(tool => record(tool).name) : [])
      if (!names.has('list_windows') || !names.has('get_window_state')) {
        windowsProbe.windowEnumeration = 'failed'
        return { ok: false, windowsProbe, version, error: '电脑控制组件缺少窗口观察工具。' }
      }
      // Probe only TouShou's process and retain no titles, contents or images.
      // The presence of a tool, or a successful listing, cannot prove capture.
      const listing = await this.call('list_windows', { pid: process.pid }, signal)
      if (listing.isError === true || !Array.isArray(computerUseResultData(listing).windows)) {
        windowsProbe.windowEnumeration = 'failed'
        return { ok: false, windowsProbe, version, error: '电脑控制组件未能枚举投手窗口。' }
      }
      windowsProbe.windowEnumeration = 'verified'
      return { ok: true, windowsProbe, version }
    } catch (error) {
      const driverUnavailable = error instanceof Error && error.message === 'driver-unavailable'
      return {
        ok: false,
        ...(windowsProbe && { windowsProbe, version }),
        error: driverUnavailable
          ? (windowsProbe
            ? '未收到电脑控制组件的检测结果，请重新检测。'
            : '电脑控制组件未能启动，请重新检测或重新安装组件。')
          : (error instanceof Error ? error.message : '电脑控制组件未能通过检测。')
      }
    } finally {
      this.close(true)
    }
  }

  async call(name: ToolName, args: object, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (!this.daemonSocket) return this.request('tools/call', { name, arguments: args }, signal)
    if (!this.cursorSessionStarted && name !== 'list_windows' && name !== 'get_window_state') {
      const started = await this.request('tools/call', { name: 'start_session', arguments: { session: CURSOR_SESSION } }, signal)
      if (started.isError === true) throw new Error('driver-unavailable')
      this.cursorSessionStarted = true
    }
    return this.request('tools/call', { name, arguments: { ...args, session: CURSOR_SESSION } }, signal)
  }

  close(stopDaemon = true): void {
    if (this.closed) return
    this.closed = true
    this.pending?.finish()
    this.child?.stdin.end()
    this.child?.kill()
    const socket = this.daemonSocket
    this.daemonSocket = undefined
    if (!stopDaemon || !socket) return
    // The helper owns the daemon, so ask it to exit instead of signalling it.
    const clean = () => rmSync(path.dirname(socket), { recursive: true, force: true })
    const stop = spawn(this.binary, ['stop', '--socket', socket], { stdio: 'ignore', detached: true })
    stop.unref()
    stop.once('exit', clean)
    stop.once('error', clean)
    // Bound cleanup even when the daemon is wedged.
    const timer = setTimeout(clean, 5_000)
    timer.unref()
  }
}
