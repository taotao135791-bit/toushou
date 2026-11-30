import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnCommand } from '../../command'
import { executableSearchDirs, findExecutableInDirs } from '../../omp/OmpCapabilities'
import { windowsChatGptCodexDirectories, windowsCodexDirectories } from './CodexWindowsDiscovery'

const SERVER = 'codex_apps'
const MAX_FRAME_BYTES = 2 * 1024 * 1024

export type CodexMetaReadTool = 'ads_get_ad_entities' | 'ads_get_ad_accounts' | 'ads_get_field_context'
type FailureCode = 'invalid_request' | 'cli_missing' | 'cli_incompatible' | 'connection_unavailable' | 'account_unavailable' | 'timeout' | 'query_failed' | 'invalid_report'
export type CodexMetaFailure = { status: 'error'; code: FailureCode }
export interface CodexMetaReadOptions { executable?: string; timeoutMs?: number; signal?: AbortSignal }
type MetaConnectOptions = CodexMetaReadOptions & { authorize?: (url: string) => boolean }
export type CodexMetaCall = (tool: CodexMetaReadTool, args: Record<string, unknown>) => Promise<unknown>
export type CodexRequest = (method: string, params: Obj) => Promise<unknown>
export type Obj = Record<string, unknown>
export const object = (value: unknown): Obj | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : undefined
export const failure = (code: FailureCode): CodexMetaFailure => ({ status: 'error', code })
export function isFailure(value: unknown): value is CodexMetaFailure { return object(value)?.status === 'error' }

export function classifyError(value: unknown): CodexMetaFailure {
  const message = typeof value === 'string' ? value : ''
  if (/ad account.*(?:not (?:found|accessible|enabled|queryable)|does not exist|permission)|(?:permission|access).*(?:ad account)/i.test(message)) return failure('account_unavailable')
  if (/authenticat|not connected|unauthori[sz]ed|tool.*(?:not found|not available|unknown)|(?:unknown|no such).*tool|(?:unknown|missing).*server|method not found/i.test(message)) return failure('connection_unavailable')
  return failure('query_failed')
}

function codexSearchDirectories(): string[] {
  const directories = executableSearchDirs()
  if (process.platform === 'darwin') {
    directories.push('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS')
  } else if (process.platform === 'win32') {
    directories.push(...windowsCodexDirectories(process.env))
  }
  return directories
}

/** Keep one ephemeral Codex thread for the official read calls in an operation. */
export async function withCodexAppServer<T>(
  run: (request: CodexRequest, cwd: string) => Promise<T>,
  options: MetaConnectOptions = {}
): Promise<T | CodexMetaFailure> {
  let lastFailure = failure('cli_missing')
  if (options.executable) return runCodexAppServer(options.executable, run, options)
  const tried = new Set<string>()
  const tryDirectories = async (directories: string[]) => {
    for (const directory of directories) {
      if (options.signal?.aborted) return failure('query_failed')
      const candidate = findExecutableInDirs('codex', [directory])
      if (!candidate) continue
      let resolved: string
      try { resolved = realpathSync(candidate) }
      catch { continue }
      if (process.platform === 'win32') resolved = resolved.toLowerCase()
      if (tried.has(resolved)) continue
      tried.add(resolved)
      const result = await runCodexAppServer(candidate, run, options)
      if (!isFailure(result) || (result.code !== 'cli_missing' && result.code !== 'cli_incompatible')) return result
      if (result.code === 'cli_incompatible') lastFailure = result
    }
    return undefined
  }
  const result = await tryDirectories(codexSearchDirectories())
  if (result !== undefined) return result
  if (process.platform === 'win32' && !options.signal?.aborted) {
    const packaged = await tryDirectories(await windowsChatGptCodexDirectories(process.env, options.signal))
    if (packaged !== undefined) return packaged
  }
  return options.signal?.aborted ? failure('query_failed') : lastFailure
}

async function runCodexAppServer<T>(executable: string, run: (request: CodexRequest, cwd: string) => Promise<T>, options: MetaConnectOptions): Promise<T | CodexMetaFailure> {
  const { signal } = options
  if (signal?.aborted) return failure('query_failed')

  return new Promise<T | CodexMetaFailure>(resolve => {
    const cwd = tmpdir()
    const child = spawnCommand(executable, ['app-server', '--stdio'], {
      cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
    })
    let nextId = 0
    const pending = new Map<number, { method: string; params: Obj; resolve: (result: unknown) => void; reject: (error: CodexMetaFailure) => void }>()
    let completed = false
    let initialized = false
    const timer = setTimeout(() => finish(failure('timeout')), options.timeoutMs ?? 45_000)
    const startup = setTimeout(() => finish(failure('cli_incompatible')), 8000)
    const abort = () => finish(failure('query_failed'))
    signal?.addEventListener('abort', abort, { once: true })

    function finish(result: T | CodexMetaFailure) {
      if (completed) return
      completed = true
      clearTimeout(timer)
      clearTimeout(startup)
      signal?.removeEventListener('abort', abort)
      for (const active of pending.values()) active.reject(isFailure(result) ? result : failure('query_failed'))
      pending.clear()
      child.stdin?.destroy()
      child.stdout?.destroy()
      child.kill()
      resolve(result)
    }

    function request(method: string, params: Obj): Promise<unknown> {
      if (completed || !child.stdin) return Promise.reject(failure('query_failed'))
      return new Promise((resolveResult, reject) => {
        const id = ++nextId
        pending.set(id, { method, params, resolve: resolveResult, reject })
        child.stdin!.write(JSON.stringify({ id, method, params }) + '\n')
      })
    }

    let buffer = ''
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        if (!line.trim()) continue
        if (Buffer.byteLength(line) > MAX_FRAME_BYTES) { finish(failure('invalid_report')); return }
        let response: Obj | undefined
        try { response = object(JSON.parse(line)) }
        catch { finish(failure('query_failed')); return }
        if (!response) continue
        if (typeof response.method === 'string') {
          if (typeof response.id !== 'number' && typeof response.id !== 'string') continue
          const params = object(response.params)
          if (response.method === 'mcpServer/elicitation/request') {
            const fromMetaRead = params?.serverName === SERVER && [...pending.values()].some(call =>
              call.method === 'mcpServer/tool/call' && call.params.threadId === params.threadId &&
              typeof call.params.tool === 'string' && call.params.tool.startsWith('meta_ads.'))
            const url = typeof params?.url === 'string' && params.mode === 'url' ? params.url : undefined
            const accepted = Boolean(fromMetaRead && url && options.authorize?.(url))
            child.stdin?.write(JSON.stringify({ id: response.id, result: { action: accepted ? 'accept' : 'decline' } }) + '\n')
          } else {
            child.stdin?.write(JSON.stringify({ id: response.id, error: { code: -32601, message: 'Unsupported server request' } }) + '\n')
          }
          continue
        }
        if (typeof response.id !== 'number') continue
        const active = pending.get(response.id)
        if (!active) continue
        pending.delete(response.id)
        const error = object(response.error)
        if (error) active.reject(error.code === -32601 || (error.code === -32602 && active.method !== 'mcpServer/tool/call')
          ? failure('cli_incompatible') : classifyError(error.message))
        else active.resolve(response.result)
      }
      if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) finish(failure('invalid_report'))
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      const inaccessible = !initialized && ['EACCES', 'EPERM', 'ENOEXEC'].includes(error.code ?? '')
      finish(failure(error.code === 'ENOENT' ? 'cli_missing' : inaccessible ? 'cli_incompatible' : 'query_failed'))
    })
    child.on('close', () => finish(failure(initialized ? 'query_failed' : 'cli_incompatible')))
    child.stdin?.on('error', () => finish(failure(initialized ? 'query_failed' : 'cli_incompatible')))
    child.stdout?.on('error', () => finish(failure('query_failed')))

    void (async () => {
      await request('initialize', {
        clientInfo: { name: 'toushou', title: 'Toushou', version: '0.1.0' },
        capabilities: { experimentalApi: true, requestAttestation: false, explicitGatewayOauth: true }
      })
      if (completed) return
      initialized = true
      clearTimeout(startup)
      child.stdin!.write(JSON.stringify({ method: 'initialized' }) + '\n')
      finish(await run(request, cwd))
    })().catch((error: unknown) => finish(isFailure(error) ? error : failure('query_failed')))
  })
}

export async function withCodexMetaReader<T>(
  run: (call: CodexMetaCall) => Promise<T>,
  options: MetaConnectOptions = {}
): Promise<T | CodexMetaFailure> {
  return withCodexAppServer(async (request, cwd) => {
      const started = object(await request('thread/start', { cwd, sandbox: 'read-only', approvalPolicy: 'never', ephemeral: true }))
      const threadId = object(started?.thread)?.id
      if (typeof threadId !== 'string' || !threadId) return failure('cli_incompatible')
      let conversationId = randomBytes(15).toString('base64url').replace(/[-_]/g, 'A')
      const call: CodexMetaCall = async (tool, args) => {
        const result = await request('mcpServer/tool/call', {
          threadId, server: SERVER, tool: `meta_ads.${tool}`,
          arguments: {
            ...args,
            advertiser_job: 'report_measure_or_look_up',
            client_conversation_id: conversationId,
            scheduled_task_run: false
          }
        })
        const providerId = object(object(result)?.structuredContent)?.client_conversation_id
        if (typeof providerId === 'string' && /^[a-zA-Z0-9]{20}$/.test(providerId)) conversationId = providerId
        return result
      }
      return run(call)
  }, options)
}

export function readMetaPayload(result: unknown): Obj | CodexMetaFailure {
  const envelope = object(result)
  const payload = object(envelope?.structuredContent)
  if (envelope?.isError || payload?.error) {
    const block = Array.isArray(envelope?.content) ? object(envelope.content[0]) : undefined
    return classifyError(object(payload?.error)?.message ?? payload?.error ?? block?.text)
  }
  return payload ?? failure('invalid_report')
}
