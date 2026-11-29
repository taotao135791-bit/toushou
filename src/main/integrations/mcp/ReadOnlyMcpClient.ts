type Fetcher = (url: string, init?: RequestInit) => Promise<Response>
type Obj = Record<string, unknown>
const obj = (value: unknown): Obj | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : null

/** One authenticated Streamable HTTP session with a fixed destination and tool allowlist. */
export class ReadOnlyMcpClient {
  private session?: string
  private version = '2025-03-26'
  private nextId = 0
  private tools = new Map<string, Obj>()
  constructor(
    private readonly profile: { id: string; url: string; toolNames: readonly string[]; clientName: string },
    private readonly accessToken: string,
    private readonly fetcher: Fetcher,
    private readonly signal?: AbortSignal
  ) {}
  private async send(method: string, params: Obj, notification = false): Promise<Obj> {
    const id = ++this.nextId
    const headers: Record<string, string> = { authorization: `Bearer ${this.accessToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    if (this.session) headers['Mcp-Session-Id'] = this.session
    if (method !== 'initialize') headers['MCP-Protocol-Version'] = this.version
    const timeout = AbortSignal.timeout(30_000)
    const signal = this.signal ? AbortSignal.any([this.signal, timeout]) : timeout
    let r: Response
    try { r = await this.fetcher(this.profile.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id }), method, params }), signal, redirect: 'error' }) } catch { throw this.error('network-error') }
    if (!r.ok) {
      // The message stays exactly 'appsflyer-authorization-error' / '…-request-error'
      // (callers match on it); status + a bounded body snippet ride as properties.
      const base = r.status === 401 || r.status === 403 ? this.error('authorization-error').message : this.error('request-error').message
      const detail = await r.text().then((t) => t.slice(0, 200)).catch(() => '')
      const error = new Error(base) as Error & { statusCode?: number; detail?: string }
      error.statusCode = r.status
      error.detail = detail
      throw error
    }
    this.session = r.headers.get('mcp-session-id') ?? this.session
    if (notification) {
      void r.body?.cancel().catch(() => {})
      return {}
    }
    const payload = await this.readReply(r, id)
    const p = obj(payload)
    if (!p || p.jsonrpc !== '2.0' || p.id !== id || p.error || !obj(p.result)) throw this.error('invalid-response')
    return obj(p.result)!
  }
  async initialize(): Promise<void> {
    const result = await this.send('initialize', { protocolVersion: this.version, capabilities: {}, clientInfo: { name: this.profile.clientName, version: '1.0.0' } })
    if (typeof result.protocolVersion !== 'string' || !result.protocolVersion) throw this.error('protocol-error')
    this.version = result.protocolVersion; await this.send('notifications/initialized', {}, true)
    let cursor: string | undefined; const seen = new Set<string>()
    for (let i = 0; i < 20; i++) {
      const p = await this.send('tools/list', cursor ? { cursor } : {})
      if (!Array.isArray(p.tools)) throw this.error('invalid-tools')
      for (const v of p.tools) { const t = obj(v); if (t && typeof t.name === 'string' && this.profile.toolNames.includes(t.name)) this.tools.set(t.name, t) }
      if (!p.nextCursor) return
      if (typeof p.nextCursor !== 'string' || seen.has(p.nextCursor)) throw this.error('invalid-tools')
      cursor = p.nextCursor; seen.add(cursor)
    }
    throw this.error('tool-limit')
  }
  toolDescriptions(): Obj[] { return this.profile.toolNames.flatMap(name => { const tool = this.tools.get(name); return tool ? [tool] : [] }) }
  async call(name: string, args: Obj): Promise<Obj> {
    if (!this.tools.has(name)) throw this.error('tool-unavailable')
    return this.send('tools/call', { name, arguments: args })
  }

  private error(code: string): Error { return new Error(`${this.profile.id}-${code}`) }

  private async readReply(response: Response, id: number): Promise<unknown> {
    const reader = response.body?.getReader()
    if (!reader) throw this.error('invalid-response')
    const events = response.headers.get('content-type')?.includes('text/event-stream')
    const decoder = new TextDecoder()
    let text = ''
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        size += value?.byteLength ?? 0
        if (size > 5_000_000) throw this.error('response-too-large')
        text += decoder.decode(value, { stream: !done })
        if (events) {
          const frames = text.split(/\r?\n\r?\n/)
          text = frames.pop() ?? ''
          if (done && text) frames.push(text)
          for (const frame of frames) {
            const message = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line =>
              line.slice(5).replace(/^ /, '')).join('\n')
            if (!message) continue
            const payload = obj(JSON.parse(message))
            if (payload?.id === id) return payload
          }
          if (done) throw this.error('invalid-response')
        } else if (done) {
          return JSON.parse(text)
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message === this.error('response-too-large').message) throw error
      throw this.error('invalid-response')
    } finally {
      // Servers may leave an SSE connection open after sending the RPC reply.
      void reader.cancel().catch(() => {})
    }
  }
}
