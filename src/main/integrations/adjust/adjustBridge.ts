import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { serializeBoundedJson } from '../../../shared/boundedJson'
import { adjustConnection, isAdjustReadTool, type AdjustToolRequest } from './adjustConnection'

type Access = { cwd: string; remoteReadonly: boolean }
type Dependencies = {
  access: (id: string) => Access | null
  connection: Pick<typeof adjustConnection, 'query'>
}

const envKey = 'TOUSHOU_ADJUST'
const tokens = new Map<string, string>()
let port: number | undefined
let ready: Promise<void> | undefined

export function initAdjustBridge(): Promise<void> {
  if (ready) return ready
  ready = new Promise<void>((resolve, reject) => {
    const server = createServer({ requestTimeout: 5_000, headersTimeout: 5_000 },
      (request, response) => void handleRequest(request, response))
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('Adjust bridge port unavailable'))
        return
      }
      port = address.port
      server.unref()
      resolve()
    })
  }).catch(error => { ready = undefined; throw error })
  return ready
}

/** The provider token never leaves Main. Each runtime gets a loopback capability. */
export function adjustBridgeEnv(sessionId: string): Record<string, string> {
  if (!port) return {}
  if (tokens.size >= 200) {
    const oldest = tokens.keys().next().value
    if (oldest !== undefined) tokens.delete(oldest)
  }
  const token = randomBytes(32).toString('hex')
  tokens.set(token, sessionId)
  return { [envKey]: JSON.stringify({ url: `http://127.0.0.1:${port}/query`, token }) }
}

function parseQuery(raw: unknown): AdjustToolRequest | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const fields = raw as Record<string, unknown>
  if (fields.action === 'list' && Object.keys(fields).length === 1) return { action: 'list' }
  if (fields.action === 'call' && Object.keys(fields).length === 3 &&
    isAdjustReadTool(fields.name) && fields.arguments && typeof fields.arguments === 'object' && !Array.isArray(fields.arguments)) {
    return { action: 'call', name: fields.name, arguments: fields.arguments as Record<string, unknown> }
  }
}

export async function runAdjustTool(sessionId: string, value: unknown, deps: Dependencies, signal?: AbortSignal) {
  const query = parseQuery(value)
  if (!query) return { ok: false, error: 'invalid-query' }
  const scope = deps.access(sessionId)
  if (!scope || scope.remoteReadonly) return { ok: false, error: 'permission-denied', hint: '请在当前投手桌面对话读取 Adjust 报表。' }
  const result = await deps.connection.query(query, signal)
  const current = deps.access(sessionId)
  return current && !current.remoteReadonly && current.cwd === scope.cwd ? result : { ok: false, error: 'permission-denied' }
}

async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const authorization = request.headers.authorization
  const sessionId = authorization?.startsWith('Bearer ') ? tokens.get(authorization.slice(7)) : undefined
  if (request.method !== 'POST' || request.url !== '/query' || !sessionId) {
    return json(response, 403, { ok: false, error: 'forbidden' })
  }
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      const bytes = chunk as Buffer
      size += bytes.length
      if (size > 24_000) {
        response.setHeader('connection', 'close')
        return json(response, 413, { ok: false, error: 'request-too-large' })
      }
      chunks.push(bytes)
    }
  } catch { return json(response, 400, { ok: false, error: 'incomplete-request' }) }
  let inputs: unknown
  try { inputs = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { return json(response, 400, { ok: false, error: 'bad-json' }) }
  const controller = new AbortController()
  response.once('close', () => { if (!response.writableEnded) controller.abort() })
  try {
    const { getSessionBridgeAccess } = await import('../../omp')
    return json(response, 200, await runAdjustTool(sessionId, inputs, { access: getSessionBridgeAccess, connection: adjustConnection }, controller.signal))
  } catch { return json(response, 200, { ok: false, error: 'adjust-unavailable' }) }
}

function json(response: ServerResponse, status: number, data: unknown): void {
  if (response.destroyed || response.writableEnded) return
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(serializeBoundedJson(data))
}
