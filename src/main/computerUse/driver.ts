import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, rm } from 'node:fs'
import { release } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app, systemPreferences } from 'electron'
import type { ComputerUseStatus } from '../../shared/types'

const MAX_FRAME_BYTES = 2 * 1024 * 1024
const PROTOCOL_VERSION = '2025-06-18'
const CURSOR_SESSION = 'TouShou'
const STATUS_PROBE_TIMEOUT_MS = 6_000
const STATUS_PROBE_CACHE_MS = 10_000
type ToolName = 'list_windows' | 'get_window_state' | 'click' | 'type_text' | 'press_key' | 'scroll'
type Reply = { id?: number; result?: unknown; error?: unknown }
type ProbeResult = 'ready' | 'ax-only' | 'unavailable'
let statusProbe: {
  binary: string
  readiness: 'ready' | 'screen-permission-required'
  expiresAt: number
  result: Promise<ProbeResult>
} | undefined

export function computerUseBinary(): string | null {
  if (process.platform === 'darwin') {
    if (!['arm64', 'x64'].includes(process.arch) || parseInt(release(), 10) < 22) return null
  } else if (process.platform !== 'win32' || !['arm64', 'x64'].includes(process.arch)) {
    return null
  }
  const override = !app.isPackaged && process.env.TOUSHOU_COMPUTER_USE_BINARY
  const binary = typeof override === 'string' && path.isAbsolute(override)
    ? override
    : path.join(process.resourcesPath, 'computer-use', process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver')
  try {
    accessSync(binary, constants.X_OK)
    return binary
  } catch {
    return null
  }
}

export function getComputerUseStatus(): ComputerUseStatus {
  return statusForBinary(computerUseBinary())
}

function statusForBinary(binary: string | null): ComputerUseStatus {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return { readiness: 'unsupported-platform' }
  if (process.platform === 'darwin' && parseInt(release(), 10) < 22) return { readiness: 'unsupported-platform' }
  if (!binary) return { readiness: 'not-available' }
  if (process.platform === 'darwin') {
    if (!systemPreferences.isTrustedAccessibilityClient(false)) return { readiness: 'permission-required' }
    if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') return { readiness: 'screen-permission-required' }
  }
  return { readiness: 'ready' }
}

/** The Plugins page verifies the actual runtime without opening or inspecting any windows. */
export async function verifyComputerUseStatus(): Promise<ComputerUseStatus> {
  const binary = computerUseBinary()
  const status = statusForBinary(binary)
  const { readiness } = status
  if (!binary || (readiness !== 'ready' && readiness !== 'screen-permission-required')) {
    statusProbe = undefined
    return status
  }

  if (statusProbe?.binary !== binary || statusProbe.readiness !== readiness || Date.now() >= statusProbe.expiresAt) {
    const driver = new ComputerUseDriver(binary)
    const probe = {
      binary,
      readiness,
      expiresAt: Infinity,
      result: driver.probeReadiness(AbortSignal.timeout(STATUS_PROBE_TIMEOUT_MS))
    }
    statusProbe = probe
    void probe.result.then(result => {
      if (statusProbe !== probe) return
      if (result === 'ready' || (result === 'ax-only' && readiness === 'screen-permission-required')) {
        probe.expiresAt = Date.now() + STATUS_PROBE_CACHE_MS
      }
      else statusProbe = undefined
    })
  }

  const result = await statusProbe.result
  const current = getComputerUseStatus()
  if (current.readiness !== 'ready' && current.readiness !== 'screen-permission-required') return current
  if (result === 'ready' || (result === 'ax-only' && current.readiness === 'screen-permission-required')) return current
  return { readiness: 'driver-unavailable' }
}

/** Main is the only MCP client. The session receives a narrow HTTP tool surface. */
export class ComputerUseDriver {
  private child?: ChildProcessWithoutNullStreams
  private daemon?: ChildProcessWithoutNullStreams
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
    const socketDirectory = mkdtempSync('/tmp/toushou-cu-')
    const socket = path.join(socketDirectory, 'driver.sock')
    const channel = process.env.TOUSHOU_RELEASE_CHANNEL
    const host = channel === 'beta' ? 'com.toushou.desktop.beta'
      : channel === 'local-preview' ? 'com.toushou.desktop.dev' : 'com.toushou.desktop'
    const removeSocketDirectory = () => rm(socketDirectory, { recursive: true, force: true }, () => {})
    const routingArgs = ['--embedded', '--socket', socket, '--host-bundle-id', host]
    let daemon: ChildProcessWithoutNullStreams
    try {
      daemon = this.spawnDriver(['serve', ...routingArgs, '--parent-liveness-stdio', '--no-permissions-gate', '--permission-mode', 'standard'])
    } catch (error) {
      removeSocketDirectory()
      throw error
    }
    this.daemon = daemon
    daemon.stdin.on('error', () => this.close())
    daemon.stdout.resume()
    daemon.stderr.resume()
    daemon.once('error', () => this.close())
    daemon.once('close', () => {
      removeSocketDirectory()
      this.close()
    })

    // The embedded proxy requires an already listening, host-owned daemon.
    const deadline = Date.now() + 10_000
    while (!this.closed && !signal.aborted && Date.now() < deadline) {
      if (lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) return routingArgs
      await delay(25, undefined, { signal })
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

  async initialize(signal: AbortSignal): Promise<void> {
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
    } catch (error) {
      this.close()
      throw error
    }
  }

  async probeReadiness(signal: AbortSignal): Promise<ProbeResult> {
    try {
      await this.initialize(signal)
      if (process.platform === 'darwin') {
        const reply = await this.request('tools/call', { name: 'check_permissions', arguments: { prompt: false } }, signal)
        const permissions = reply.structuredContent as {
          accessibility?: boolean
          screen_recording?: boolean
          source?: { attribution?: string; embedded?: boolean }
        } | undefined
        if (reply.isError === true || permissions?.accessibility !== true ||
          permissions.source?.attribution !== 'host' || permissions.source.embedded !== true) return 'unavailable'
        return permissions.screen_recording === true ? 'ready' : 'ax-only'
      }
      const reply = await this.request('tools/list', {}, signal)
      return Array.isArray(reply.tools) && reply.tools.some(tool => tool?.name === 'list_windows') ? 'ready' : 'unavailable'
    } catch {
      return 'unavailable'
    } finally {
      this.close()
    }
  }

  async call(name: ToolName, args: object, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (!this.daemon) return this.request('tools/call', { name, arguments: args }, signal)
    if (!this.cursorSessionStarted && name !== 'list_windows' && name !== 'get_window_state') {
      const started = await this.request('tools/call', { name: 'start_session', arguments: { session: CURSOR_SESSION } }, signal)
      if (started.isError === true) throw new Error('driver-unavailable')
      this.cursorSessionStarted = true
    }
    return this.request('tools/call', { name, arguments: { ...args, session: CURSOR_SESSION } }, signal)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.pending?.finish()
    this.child?.stdin.end()
    this.child?.kill()
    const daemon = this.daemon
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      // EOF cleans up sessions and the overlay. Bound even a racy or stuck startup.
      daemon.stdin.end()
      const kill = setTimeout(() => daemon.kill(), 3_000)
      kill.unref()
      daemon.once('exit', () => clearTimeout(kill))
    }
  }
}
