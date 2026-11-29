import type { AdjustConnectionSnapshot, AdjustError } from '../../../shared/adjustConnection'
import { McpOAuthConnectionManager, type McpOAuthConnectionSnapshot, type McpOAuthOptions } from '../mcp/McpOAuthConnectionManager'
import { ReadOnlyMcpClient } from '../mcp/ReadOnlyMcpClient'
import { proxyFetchFor } from '../tiktok/proxyFetch'

const origin = 'https://mcp.adjust.com'
const id = 'adjust-mcp'
const toolNames = ['reporting_tool', 'filters_tool', 'dimensions_tool', 'metrics_tool', 'events_tool'] as const
type AdjustToolName = typeof toolNames[number]
type ToolArguments = Record<string, unknown>
export type AdjustToolRequest = { action: 'list' } | { action: 'call'; name: AdjustToolName; arguments: ToolArguments }
const transportProfile = { id, url: origin + '/mcpo', toolNames, clientName: 'toushou-adjust' }

export function isAdjustReadTool(value: unknown): value is AdjustToolName {
  return toolNames.some(name => value === name)
}
function errorCode(message: string): AdjustError {
  if (/钥匙串|存储|凭据/i.test(message)) return 'storage'
  if (/浏览器/i.test(message)) return 'browser'
  if (/超时/i.test(message)) return 'timeout'
  if (/network|fetch failed|abort|HTTP (?:429|5\d\d)/i.test(message)) return 'network'
  if (/只读工具/i.test(message)) return 'account-access'
  if (/授权|续期/i.test(message) && !/初始化/i.test(message)) return 'authorization'
  return 'setup'
}

export function createAdjustConnection(options: Omit<McpOAuthOptions, 'probe'> = {}) {
  const fetcher = options.fetchImpl ?? (async (url, init) => (await proxyFetchFor(url, 'adjust'))(url, init))
  const manager = new McpOAuthConnectionManager({
    definition: { id, kind: 'oauth', label: 'Adjust', description: 'Read authorized aggregated reports via Adjust MCP.', capabilities: ['mcp'] },
    origin,
    resource: origin + '/',
    scopes: 'mcp-adjust-service:access offline_access',
    acceptsPublicClient: true,
    registrationScope: true,
    includeTokenResource: true,
    verifyTools: tools => tools.some(tool => isAdjustReadTool(tool.name) && tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema))
  }, {
    ...options,
    fetchImpl: fetcher,
    probe: async token => {
      const client = new ReadOnlyMcpClient(transportProfile, token, fetcher)
      await client.initialize()
      return client.toolDescriptions()
    }
  })
  let ready: Promise<void> | undefined
  const initialize = () => ready ??= manager.initialize()
  const snapshot = (raw: McpOAuthConnectionSnapshot = manager.getSnapshot()): AdjustConnectionSnapshot => {
    const expired = raw.status === 'degraded' && manager.isAuthorizationExpired()
    return {
      status: raw.status === 'degraded' || raw.status === 'needs_attention' ? expired ? 'expired' : 'failed' : raw.status,
      canDisconnect: manager.hasStoredGrant(),
      ...(raw.lastConnectedAt ? { checkedAt: raw.lastConnectedAt } : {}),
      ...(raw.lastError ? { error: expired ? 'authorization' : errorCode(raw.lastError) } : {})
    }
  }
  return {
    async status() { await initialize(); return snapshot() },
    async connect() { await initialize(); return snapshot(await manager.begin()) },
    async cancel() { return snapshot(manager.cancel()) },
    async check() { await initialize(); await manager.verifyNow(); return snapshot() },
    async disconnect() { await initialize(); return snapshot(await manager.disconnect()) },
    async query(request: AdjustToolRequest, signal?: AbortSignal) {
      await initialize()
      const authorization = await manager.getVerifiedDatasetAuthorization()
      if (!authorization) return { ok: false, error: 'not-connected', hint: '请在「连接 → Adjust」完成授权或检查连接。' }
      if (request.action === 'list') {
        const tools = await manager.getVerifiedToolDescriptions()
        if (!tools || !authorization.isCurrent()) return { ok: false, error: 'not-connected' }
        return { ok: true, source: 'Adjust MCP', tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) }
      }
      if (!isAdjustReadTool(request.name)) return { ok: false, error: 'unknown-tool' }
      const client = new ReadOnlyMcpClient(transportProfile, authorization.accessToken, fetcher, signal)
      try {
        await client.initialize()
        if (!authorization.isCurrent()) return { ok: false, error: 'not-connected' }
        const result = await client.call(request.name, request.arguments)
        if (!authorization.isCurrent()) return { ok: false, error: 'not-connected' }
        const content = Array.isArray(result.content) ? result.content.flatMap(block => {
          if (!block || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') return []
          return [block.text]
        }) : []
        return { ok: result.isError !== true, source: 'Adjust MCP', content, data: result.structuredContent }
      } catch (error) {
        authorization.reportReadFailure(error)
        return { ok: false, error: error instanceof Error && error.message === id + '-tool-unavailable' ? 'unknown-tool' : 'adjust-request-failed' }
      }
    }
  }
}

let connection: ReturnType<typeof createAdjustConnection> | undefined
const current = () => connection ??= createAdjustConnection()
export const adjustConnection = {
  status: () => current().status(),
  connect: () => current().connect(),
  cancel: () => current().cancel(),
  check: () => current().check(),
  disconnect: () => current().disconnect(),
  query: (request: AdjustToolRequest, signal?: AbortSignal) => current().query(request, signal)
}
