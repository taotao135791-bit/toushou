import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import type {
  ConnectionDefinition,
  ConnectionStatus,
  FeishuDirectConnectionError,
  FeishuDirectConnectionResult,
  FeishuDirectConnectionSnapshot,
  FeishuDirectConnectionState
} from '../../../shared/connections'
import {
  defaultFeishuDirectPaths,
  feishuDirectCliEnv,
  feishuDirectSkillInstalled,
  findNodeRuntime,
  installFeishuDirectSkill,
  parseFlsJson,
  uninstallFeishuDirectSkill,
  type FeishuDirectPaths,
  type NodeRuntime
} from './feishuDirectRuntime'

const DEFINITION: ConnectionDefinition = {
  id: 'feishu-direct',
  kind: 'channel',
  label: '飞书直连',
  description: '免建飞书应用：用本人飞书账号扫码登录后，直接读写消息、文档、表格、多维表格、云盘、日历和任务。',
  capabilities: ['messages', 'docs', 'sheets', 'bitable', 'drive', 'calendar', 'tasks']
}

const STATUS_BY_STATE: Record<FeishuDirectConnectionState, ConnectionStatus> = {
  idle: 'disconnected',
  checking: 'connecting',
  authorizing: 'waiting_for_user',
  connected: 'connected',
  error: 'failed'
}

const LOGIN_TIMEOUT_MS = 330_000
const REFRESH_TIMEOUT_MS = 70_000
const QUERY_TIMEOUT_MS = 25_000
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024

interface ProcessResult {
  exitCode: number
  stdout: string
  stderr: string
}

type RunProcess = (
  executable: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal: AbortSignal }
) => Promise<ProcessResult>

interface ManagerOptions {
  paths?: FeishuDirectPaths
  run?: RunProcess
  findNode?: () => NodeRuntime | null
  install?: (paths: FeishuDirectPaths, node: NodeRuntime) => { ok: true } | { ok: false; error: string }
  now?: () => number
}

class ProcessAbort extends Error {
  constructor(readonly kind: 'cancelled' | 'timeout') {
    super(kind)
    this.name = 'ProcessAbort'
  }
}

function killTree(pid: number | undefined): void {
  if (!pid) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true, timeout: 5000 })
      return
    } catch { /* fall through */ }
  }
  try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
}

const runProcess: RunProcess = (executable, args, options) => new Promise((resolve, reject) => {
  if (options.signal.aborted) {
    reject(new ProcessAbort('cancelled'))
    return
  }
  const child = spawn(executable, args, {
    cwd: options.cwd,
    env: options.env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  let size = 0
  let failure: ProcessAbort | null = null
  const stop = (kind: 'cancelled' | 'timeout') => {
    failure ??= new ProcessAbort(kind)
    killTree(child.pid)
  }
  const onAbort = () => stop('cancelled')
  options.signal.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => stop('timeout'), options.timeoutMs)
  const capture = (destination: Buffer[]) => (chunk: Buffer) => {
    size += chunk.length
    if (size > MAX_OUTPUT_BYTES) {
      stop('timeout')
      return
    }
    destination.push(chunk)
  }
  child.stdout?.on('data', capture(stdout))
  child.stderr?.on('data', capture(stderr))
  child.on('error', () => {
    clearTimeout(timer)
    options.signal.removeEventListener('abort', onAbort)
    reject(new ProcessAbort('cancelled'))
  })
  child.once('close', (code) => {
    clearTimeout(timer)
    options.signal.removeEventListener('abort', onAbort)
    if (failure) {
      reject(failure)
      return
    }
    resolve({
      exitCode: code ?? -1,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8')
    })
  })
})

function cleanText(value: unknown, max = 120): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/[\x00-\x1f\x7f-\x9f‪-‮⁦-⁩]/g, '').trim().slice(0, max)
  return text || undefined
}

function errorFromResult(parsed: Record<string, unknown> | null, context: 'login' | 'refresh' | 'query'): FeishuDirectConnectionError {
  const code = typeof parsed?.error === 'string' ? parsed.error : ''
  if (code === 'NODE_VERSION_TOO_OLD') return 'node-too-old'
  if (code === 'NO_BROWSER' || code === 'BROWSER_SPAWN_FAIL' || code === 'BROWSER_EXITED' || code === 'BROWSER_DEVTOOLS_TIMEOUT') return 'browser-unavailable'
  if (code === 'LOGIN_TIMEOUT_OR_INCOMPLETE' || code === 'LOGIN_HARD_TIMEOUT' || code === 'LOGIN_FAILED') return context === 'login' ? 'login-timeout' : 'login-failed'
  if (code === 'NO_SESSION' || code === 'AUTH_EXPIRED' || code === 'SESSION_CORRUPT' || code === 'HEADLESS_REFRESH_FAILED') return 'not-authorized'
  return context === 'login' ? 'login-failed' : context === 'refresh' ? 'not-authorized' : 'connection-failed'
}

export class FeishuDirectConnectionManager {
  private readonly paths: FeishuDirectPaths
  private readonly run: RunProcess
  private readonly findNode: () => NodeRuntime | null
  private readonly install: (paths: FeishuDirectPaths, node: NodeRuntime) => { ok: true } | { ok: false; error: string }
  private readonly now: () => number
  private state: FeishuDirectConnectionState = 'idle'
  private accountName?: string
  private tenantName?: string
  private lastConnectedAt?: number
  private lastError?: FeishuDirectConnectionError
  private nodeVersion?: string
  private listener?: (snapshot: FeishuDirectConnectionSnapshot) => void
  private initialized?: Promise<void>
  private stopped = false
  private operation?: { kind: 'connect' | 'reconnect' | 'probe'; controller: AbortController; promise: Promise<FeishuDirectConnectionResult> }

  constructor(options: ManagerOptions = {}) {
    this.paths = options.paths ?? defaultFeishuDirectPaths()
    this.run = options.run ?? runProcess
    this.findNode = options.findNode ?? (() => findNodeRuntime())
    this.install = options.install ?? ((paths, node) => installFeishuDirectSkill(paths, node))
    this.now = options.now ?? Date.now
  }

  getSnapshot(): FeishuDirectConnectionSnapshot {
    return {
      definition: DEFINITION,
      state: this.state,
      status: STATUS_BY_STATE[this.state],
      connected: this.state === 'connected',
      configured: existsSync(this.paths.sessionFile),
      accountName: this.accountName,
      tenantName: this.tenantName,
      lastConnectedAt: this.lastConnectedAt,
      lastError: this.lastError,
      nodeVersion: this.nodeVersion,
      skillInstalled: feishuDirectSkillInstalled(this.paths)
    }
  }

  setStatusListener(listener: (snapshot: FeishuDirectConnectionSnapshot) => void): void {
    this.listener = listener
  }

  private emit(): void {
    this.listener?.(this.getSnapshot())
  }

  private result(error?: FeishuDirectConnectionError, ok = !error): FeishuDirectConnectionResult {
    const snapshot = this.getSnapshot()
    return error ? { ok: false, error, snapshot } : { ok, snapshot }
  }

  initialize(): Promise<void> {
    this.initialized ??= Promise.resolve().then(() => {
      if (this.stopped || !existsSync(this.paths.sessionFile)) {
        if (!existsSync(this.paths.sessionFile)) uninstallFeishuDirectSkill(this.paths)
        this.emit()
        return
      }
      return this.probe().then(() => undefined)
    })
    return this.initialized
  }

  probe(): Promise<FeishuDirectConnectionResult> {
    return this.start('probe', signal => this.doProbe(signal))
  }

  connect(): Promise<FeishuDirectConnectionResult> {
    if (this.operation?.kind === 'connect' || this.operation?.kind === 'reconnect') return this.operation.promise
    return this.start('connect', signal => this.doLogin(signal, false))
  }

  reconnect(): Promise<FeishuDirectConnectionResult> {
    if (this.operation?.kind === 'connect' || this.operation?.kind === 'reconnect') return this.operation.promise
    return this.start('reconnect', signal => this.doLogin(signal, true))
  }

  cancel(): FeishuDirectConnectionResult {
    const current = this.operation
    if (!current || current.kind === 'probe') return this.result(undefined, true)
    current.controller.abort()
    this.operation = undefined
    if (!existsSync(this.paths.sessionFile)) uninstallFeishuDirectSkill(this.paths)
    this.state = 'idle'
    this.lastError = undefined
    this.emit()
    return this.result(undefined, true)
  }

  async disconnect(): Promise<FeishuDirectConnectionResult> {
    this.operation?.controller.abort()
    this.operation = undefined
    this.removeLocalState()
    uninstallFeishuDirectSkill(this.paths)
    this.state = 'idle'
    this.accountName = undefined
    this.tenantName = undefined
    this.lastConnectedAt = undefined
    this.lastError = undefined
    this.emit()
    return this.result(undefined, true)
  }

  shutdown(): void {
    this.stopped = true
    this.operation?.controller.abort()
    this.operation = undefined
  }

  private removeLocalState(): void {
    try { rmSync(this.paths.sessionFile, { force: true }) } catch { /* best effort */ }
    try { rmSync(`${this.paths.sessionFile}.lock`, { force: true }) } catch { /* best effort */ }
    try {
      const base = path.basename(this.paths.sessionFile)
      for (const name of readdirSync(this.paths.userRoot)) {
        if (name.startsWith(`${base}.`) && (name.endsWith('.tmp') || name.endsWith('.lock'))) {
          try { unlinkSync(path.join(this.paths.userRoot, name)) } catch { /* best effort */ }
        }
      }
    } catch { /* absent directory */ }
    for (const dir of this.paths.loginProfileDirs) {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }

  private start(
    kind: 'connect' | 'reconnect' | 'probe',
    run: (signal: AbortSignal) => Promise<FeishuDirectConnectionResult>
  ): Promise<FeishuDirectConnectionResult> {
    if (this.stopped) return Promise.resolve(this.result('connection-failed'))
    if (this.operation) {
      if (kind === 'probe') return this.operation.promise
      this.operation.controller.abort()
    }
    const controller = new AbortController()
    const promise = run(controller.signal)
      .catch(() => this.result('connection-failed'))
      .finally(() => {
        if (this.operation?.controller === controller) this.operation = undefined
      })
    this.operation = { kind, controller, promise }
    return promise
  }

  private ensureNode(): NodeRuntime | null {
    const node = this.findNode()
    if (node) this.nodeVersion = node.version
    return node
  }

  private async safeRunFls(node: NodeRuntime, args: string[], timeoutMs: number, signal: AbortSignal): Promise<{ parsed: Record<string, unknown> | null; abort?: 'cancelled' | 'timeout' }> {
    const flsMjs = path.join(this.paths.skillRoot, 'scripts', 'fls.mjs')
    if (!existsSync(flsMjs)) return { parsed: null }
    mkdirSync(this.paths.userRoot, { recursive: true })
    try {
      const result = await this.run(node.path, [flsMjs, ...args], {
        cwd: this.paths.skillRoot,
        env: feishuDirectCliEnv(this.paths),
        timeoutMs,
        signal
      })
      const parsed = parseFlsJson(result.stdout) ?? parseFlsJson(result.stderr)
      return { parsed }
    } catch (error) {
      if (error instanceof ProcessAbort) return { parsed: null, abort: error.kind }
      return { parsed: null }
    }
  }

  private async whoami(node: NodeRuntime, signal: AbortSignal): Promise<{ ok: true; name?: string; tenantName?: string } | { ok: false; error: FeishuDirectConnectionError }> {
    const { parsed, abort } = await this.safeRunFls(node, ['whoami'], QUERY_TIMEOUT_MS, signal)
    if (abort === 'cancelled') return { ok: false, error: 'connection-failed' }
    if (abort === 'timeout') return { ok: false, error: 'connection-failed' }
    if (!parsed) return { ok: false, error: 'connection-failed' }
    if (parsed.ok !== true) return { ok: false, error: errorFromResult(parsed, 'query') }
    const user = parsed.user && typeof parsed.user === 'object' ? parsed.user as Record<string, unknown> : {}
    return { ok: true, name: cleanText(user.name), tenantName: cleanText(user.tenantName) }
  }

  private fail(error: FeishuDirectConnectionError): FeishuDirectConnectionResult {
    uninstallFeishuDirectSkill(this.paths)
    this.state = 'error'
    this.lastError = error
    this.emit()
    return this.result(error)
  }

  private async doProbe(signal: AbortSignal): Promise<FeishuDirectConnectionResult> {
    const node = this.ensureNode()
    if (!node) return this.fail('node-unavailable')
    if (!node.supported) return this.fail('node-too-old')
    if (!existsSync(this.paths.sessionFile)) {
      this.state = 'idle'
      this.lastError = undefined
      this.emit()
      return this.result(undefined, true)
    }
    this.state = 'checking'
    this.lastError = undefined
    this.emit()
    const checked = await this.whoami(node, signal)
    if (signal.aborted || this.operation?.controller.signal !== signal) return this.result(undefined, true)
    if (checked.ok) {
      if (!feishuDirectSkillInstalled(this.paths)) this.install(this.paths, node)
      this.state = 'connected'
      this.accountName = checked.name
      this.tenantName = checked.tenantName
      this.lastConnectedAt ??= this.now()
      this.lastError = undefined
      this.emit()
      return this.result(undefined, true)
    }
    return this.fail(checked.error)
  }

  private async doLogin(signal: AbortSignal, headless: boolean): Promise<FeishuDirectConnectionResult> {
    if (headless && !existsSync(this.paths.sessionFile)) return this.fail('not-authorized')
    const node = this.ensureNode()
    if (!node) return this.fail('node-unavailable')
    if (!node.supported) return this.fail('node-too-old')
    const installed = this.install(this.paths, node)
    if (!installed.ok) return this.fail('skill-install-failed')
    this.state = headless ? 'checking' : 'authorizing'
    this.lastError = undefined
    this.emit()
    const args = headless
      ? ['login', '--headless', '--timeout', '45', '--session-file', this.paths.sessionFile]
      : ['login', '--timeout', '300', '--session-file', this.paths.sessionFile]
    const timeoutMs = headless ? REFRESH_TIMEOUT_MS : LOGIN_TIMEOUT_MS
    const { parsed, abort } = await this.safeRunFls(node, args, timeoutMs, signal)
    if (signal.aborted || this.operation?.controller.signal !== signal) {
      return this.result(undefined, true)
    }
    if (abort === 'timeout') return this.fail(headless ? 'not-authorized' : 'login-timeout')
    if (!parsed) return this.fail('connection-failed')
    if (parsed.ok !== true) return this.fail(errorFromResult(parsed, headless ? 'refresh' : 'login'))
    const who = await this.whoami(node, signal)
    if (signal.aborted || this.operation?.controller.signal !== signal) return this.result(undefined, true)
    if (!who.ok) {
      // The login itself succeeded and saved the session; a network hiccup on
      // whoami must not drop the fresh credentials. Report connected without names.
      if (who.error === 'not-authorized') return this.fail(who.error)
      this.state = 'connected'
      this.accountName = undefined
      this.tenantName = undefined
      this.lastConnectedAt = this.now()
      this.lastError = undefined
      this.emit()
      return this.result(undefined, true)
    }
    this.state = 'connected'
    this.accountName = who.name
    this.tenantName = who.tenantName
    this.lastConnectedAt = this.now()
    this.lastError = undefined
    this.emit()
    return this.result(undefined, true)
  }
}

export const feishuDirectConnectionManager = new FeishuDirectConnectionManager()
