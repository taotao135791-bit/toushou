import { app, shell } from 'electron'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { TikTokCredentialStore, type TikTokStoredCredentials } from '../tiktok/TikTokCredentialStore'
import { TikTokCredentialStorageError } from '../tiktok/tiktokCredentialStorageError'
import { proxyFetchFor } from '../tiktok/proxyFetch'
import type { ConnectionDefinition, ConnectionStatus } from '../../../shared/connections'

/** Keep-alive renews this early: idle apps never ride a token into expiry. */
const KEEPALIVE_MARGIN_MS = 10 * 60 * 1000
export interface McpOAuthConnectionSnapshot { definition: ConnectionDefinition; status: ConnectionStatus; connected: boolean; lastError?: string; lastConnectedAt?: number; tokenExpiresAt?: number; authorizationUrl?: string }
export interface VerifiedMcpOAuthAuthorization {
  accessToken: string
  scope: string
  isCurrent(): boolean
  reportReadFailure(error: unknown): void
}
export type OAuthFetcher = (url: string, init?: RequestInit) => Promise<Response>
type Credentials = TikTokStoredCredentials
type ToolDescription = Record<string, unknown>
type Store = Pick<TikTokCredentialStore, 'load' | 'save' | 'clear' | 'retry' | 'sharedStorageBlockedEpoch'>
type Flow = { server: Server; state: string; verifier: string; redirectUri: string; clientId: string; clientSecret?: string; tokenEndpoint: string; timeout: ReturnType<typeof setTimeout>; epoch: number | null; exchanging: boolean }
export interface McpOAuthProfile {
  definition: ConnectionDefinition
  origin: string
  resource: string
  scopes: string
  acceptsPublicClient?: boolean
  registrationScope?: boolean
  includeTokenResource?: boolean
  verifyTools: (tools: ToolDescription[]) => boolean
}
export interface McpOAuthOptions {
  credentialStore?: Store
  fetchImpl?: OAuthFetcher
  openExternal?: (url: string) => Promise<void>
  onChange?: (snapshot: McpOAuthConnectionSnapshot) => void
  now?: () => number
  probe: (token: string) => Promise<ToolDescription[]>
  refreshRetryDelaysMs?: number[]
}

class OAuthRequestError extends Error {
  constructor(readonly status: number, readonly code?: string, detail?: string) {
    super(detail ? `request failed: ${detail}` : `request failed (HTTP ${status})`)
  }
}

/** Owns interactive OAuth; tokens never enter renderer, settings, or MCP config. */
export class McpOAuthConnectionManager {
  private readonly store: Store
  private readonly fetcher: OAuthFetcher
  private readonly open: (url: string) => Promise<void>
  private readonly onChange: (snapshot: McpOAuthConnectionSnapshot) => void
  private readonly now: () => number
  private readonly probe: (token: string) => Promise<ToolDescription[]>
  private readonly filePath?: string
  private credentials: Credentials | null = null
  private status: ConnectionStatus = 'disconnected'
  private error?: string
  private connectedAt?: number
  private url?: string
  private flow: Flow | null = null
  private generation = 0
  private readonly datasetScope = randomBytes(16).toString('hex')
  private pendingSave: Promise<void> | null = null
  private pendingRefresh: Promise<boolean> | null = null
  private pendingDisconnect: Promise<McpOAuthConnectionSnapshot> | null = null
  private storageBlocked = false
  private verified = false
  private verifiedToken: string | null = null
  private verifiedTools: ToolDescription[] = []
  private pendingVerification: { token: string; generation: number; promise: Promise<boolean> } | null = null
  /** Background keep-alive: bounded retry cadence after a failed renewal. */
  private refreshRetryTimer: ReturnType<typeof setTimeout> | null = null
  private refreshRetryAttempts = 0
  private refreshRetryExhausted = false
  private refreshRejected = false
  private accessRejected = false
  private readonly refreshRetryDelays: number[]
  constructor(private readonly profile: McpOAuthProfile, options: McpOAuthOptions) {
    if (options.credentialStore) {
      this.store = options.credentialStore
    } else {
      const store = new TikTokCredentialStore({ filePath: path.join(app.getPath('userData'), `${profile.definition.id}-credentials.bin`) })
      this.store = store
      this.filePath = store.filePath
    }
    this.fetcher = options.fetchImpl ?? (async (url, init) => (await proxyFetchFor(url, profile.definition.id))(url, init))
    this.open = options.openExternal ?? ((url) => shell.openExternal(url))
    this.onChange = options.onChange ?? (() => {})
    this.now = options.now ?? Date.now
    this.refreshRetryDelays = options.refreshRetryDelaysMs ?? [60_000, 300_000, 900_000]
    this.probe = options.probe
  }
  getSnapshot(): McpOAuthConnectionSnapshot { return { definition: this.profile.definition, status: this.status, connected: this.status === 'connected', ...(this.error ? { lastError: this.error } : {}), ...(this.connectedAt ? { lastConnectedAt: this.connectedAt } : {}), ...(this.credentials?.expiresAt ? { tokenExpiresAt: this.credentials.expiresAt } : {}), ...(this.status === 'waiting_for_user' && this.url ? { authorizationUrl: this.url } : {}) } }
  private emit(): void { this.onChange(this.getSnapshot()) }
  async initialize(): Promise<void> {
    const generation = this.generation
    try { const c = await this.store.load(); if (generation !== this.generation) return; this.credentials = c; if (!c?.accessToken) { this.status = 'disconnected'; this.emit(); return }; this.status = 'connecting'; this.emit(); const fresh = await this.loadFreshCredentials(); if (generation !== this.generation) return; if (!fresh) { this.status = 'degraded'; this.error = `${this.profile.definition.label} 授权不可用，请重新连接`; this.emit(); return }; if (this.verifiedToken !== fresh.accessToken) await this.checkConnection(fresh.accessToken, generation) }
    catch (error) { if (generation !== this.generation) return; if (error instanceof TikTokCredentialStorageError) { this.storageBlocked = true; this.error = '安全凭据存储不可用，请在连接页重试' } else if (!this.error) this.error = `${this.profile.definition.label} 连接暂不可用，请重试`; this.status = 'degraded'; this.emit() }
  }
  async begin(): Promise<McpOAuthConnectionSnapshot> {
    if (this.flow || this.status === 'connecting') return this.getSnapshot()
    this.clearRefreshRetry()
    const generation = ++this.generation
    const epoch = this.store.sharedStorageBlockedEpoch()
    if (this.pendingDisconnect) await this.pendingDisconnect
    if (this.pendingRefresh) await this.pendingRefresh
    if (this.pendingSave) await this.pendingSave.catch(() => {})
    if (generation !== this.generation) return this.getSnapshot()
    try {
      const recoveringStorage = this.storageBlocked
      if (recoveringStorage) { this.credentials = await this.store.retry(epoch); this.storageBlocked = false }
      else if (!this.credentials) this.credentials = await this.store.load()
      if (generation !== this.generation) return this.getSnapshot()
      this.status = 'connecting'; this.error = undefined; this.emit()
      if (recoveringStorage && this.credentials?.accessToken) {
        const fresh = await this.loadFreshCredentials()
        if (generation !== this.generation) return this.getSnapshot()
        if (fresh && await this.checkConnection(fresh.accessToken, generation)) return this.getSnapshot()
        if (generation !== this.generation) return this.getSnapshot()
      }
      const meta = await this.jsonWithRetry(`${this.profile.origin}/.well-known/oauth-authorization-server`)
      if (generation !== this.generation) return this.getSnapshot()
      if (!this.validEndpoint(meta.authorization_endpoint) || !this.validEndpoint(meta.token_endpoint) || !this.validEndpoint(meta.registration_endpoint)) throw new Error('invalid metadata')
      const listener = await this.listen()
      if (generation !== this.generation) { listener.server.close(); return this.getSnapshot() }
      const redirectUri = `http://127.0.0.1:${listener.port}/callback`
      let registration: Record<string, unknown>
      try { registration = await this.jsonWithRetry(meta.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Toushou', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'client_secret_post', ...(this.profile.registrationScope ? { scope: this.profile.scopes } : {}) }) }) }
      catch (error) { listener.server.close(); throw error }
      if (generation !== this.generation) { listener.server.close(); return this.getSnapshot() }
      const publicClient = this.profile.acceptsPublicClient && registration.token_endpoint_auth_method === 'none'
      const clientSecret = !publicClient && typeof registration.client_secret === 'string' ? registration.client_secret : undefined
      if (typeof registration.client_id !== 'string' || !registration.client_id || (!publicClient && !clientSecret)) { listener.server.close(); throw new Error('invalid registration') }
      const verifier = randomBytes(32).toString('base64url')
      const state = randomBytes(24).toString('base64url')
      const flow: Flow = { server: listener.server, state, verifier, redirectUri, clientId: registration.client_id, clientSecret, tokenEndpoint: meta.token_endpoint, epoch, exchanging: false, timeout: setTimeout(() => { if (this.flow === flow) this.fail('授权超时，请重试') }, 600_000) }
      this.flow = flow
      const url = new URL(meta.authorization_endpoint)
      for (const [key, value] of Object.entries({ response_type: 'code', client_id: flow.clientId, redirect_uri: redirectUri, scope: this.profile.scopes, state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: this.profile.resource })) url.searchParams.set(key, value)
      this.url = url.toString(); this.status = 'waiting_for_user'; this.emit()
      try { await this.open(this.url) } catch { if (this.flow === flow) { this.error = '无法打开浏览器，请手动打开授权链接'; this.emit() } }
    } catch (error) { if (generation === this.generation) { if (error instanceof TikTokCredentialStorageError) this.storageBlocked = true; const detail = error instanceof Error ? error.message : String(error); this.fail(`连接初始化失败：${detail.slice(0, 200) || '请重试或检查安全存储'}`) } }
    return this.getSnapshot()
  }
  cancel(): McpOAuthConnectionSnapshot { ++this.generation; this.closeFlow(); this.clearRefreshRetry(); this.status = this.storageBlocked ? 'degraded' : this.credentials?.accessToken ? (this.verified ? 'connected' : 'degraded') : 'disconnected'; this.error = this.status === 'degraded' ? `${this.profile.definition.label} 连接尚未验证，请重试` : undefined; this.emit(); return this.getSnapshot() }
  async disconnect(): Promise<McpOAuthConnectionSnapshot> {
    ++this.generation; this.closeFlow(); this.clearRefreshRetry(); this.clearVerifiedTools()
    if (this.pendingDisconnect) return this.pendingDisconnect
    const run = (async () => {
      if (this.pendingRefresh) await this.pendingRefresh
      if (this.pendingSave) await this.pendingSave.catch(() => {})
      try {
        await this.store.clear()
        if (this.filePath) {
          try { await lstat(this.filePath); throw new Error('credential still exists') }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        }
      } catch { this.status = 'degraded'; this.error = '无法删除本机凭据，请重试'; this.emit(); return this.getSnapshot() }
      this.credentials = null; this.refreshRejected = false; this.accessRejected = false; this.verified = false; this.storageBlocked = false; this.status = 'disconnected'; this.error = undefined; this.emit(); return this.getSnapshot()
    })()
    this.pendingDisconnect = run
    try { return await run } finally { if (this.pendingDisconnect === run) this.pendingDisconnect = null }
  }
  async openAuthorizationUrl(url: string): Promise<boolean> { if (!this.url || url !== this.url || this.status !== 'waiting_for_user') return false; try { await this.open(url); return true } catch { return false } }
  markReadFailure(error: unknown, token?: string): void {
    if (!this.pendingDisconnect && this.credentials?.accessToken && (!token || this.credentials.accessToken === token) && error instanceof Error && error.message === `${this.profile.definition.id}-authorization-error`) { this.accessRejected = (error as Error & { statusCode?: number }).statusCode === 401; this.clearVerifiedTools(); this.status = 'degraded'; this.error = `${this.profile.definition.label} 授权已失效或权限不足，请重新连接`; this.emit() }
  }
  hasStoredGrant(): boolean { return !!this.credentials?.accessToken || this.storageBlocked }
  isAuthorizationExpired(): boolean {
    return this.refreshRejected || this.accessRejected || (!!this.credentials?.expiresAt && this.credentials.expiresAt <= this.now())
  }
  async verifyNow(): Promise<void> {
    if (this.flow || this.status === 'connecting' || this.pendingDisconnect) return
    if (this.storageBlocked) { await this.initialize(); return }
    const generation = this.generation
    try {
      const credentials = await this.loadFreshCredentials()
      if (credentials && generation === this.generation) await this.checkConnection(credentials.accessToken, generation)
    } catch { /* The failed refresh or storage operation already updated the connection state. */ }
  }
  hasVerifiedTools(): boolean { return !this.pendingDisconnect && this.status === 'connected' && !!this.credentials?.accessToken && this.verifiedToken === this.credentials.accessToken && this.verified }
  /** Diagnostics for the dataset pull's not-connected report (no secrets). */
  verifiedDiag(): Record<string, unknown> {
    return {
      status: this.status,
      pendingDisconnect: !!this.pendingDisconnect,
      hasCredentials: !!this.credentials?.accessToken,
      verifiedTokenMatches: !!this.credentials?.accessToken && this.verifiedToken === this.credentials.accessToken,
      verifiedToolCount: this.verifiedTools.length
    }
  }
  /**
   * The OAuth access token for MAIN-INTERNAL pipelines (the dataset pull),
   * only while the connection is verified. Never crosses to the renderer,
   * the agent runtime, or any config file — the loopback capability token
   * remains the only credential those ever see.
   */
  async getVerifiedAccessToken(): Promise<string | null> {
    if (!this.hasVerifiedTools()) return null
    const generation = this.generation
    let credentials: { accessToken: string } | null
    try { credentials = await this.loadFreshCredentials() } catch { return null }
    if (generation !== this.generation || !credentials || !this.hasVerifiedTools() || this.verifiedToken !== credentials.accessToken) return null
    return credentials.accessToken
  }
  /** A fresh grant check with an opaque scope that survives routine token renewal. */
  async getVerifiedDatasetAuthorization(): Promise<VerifiedMcpOAuthAuthorization | null> {
    const scope = this.datasetScopeAtCurrentGeneration()
    const accessToken = await this.getVerifiedAccessToken()
    const isCurrent = () => this.getVerifiedDatasetScopeIdentity() === scope
    return accessToken && isCurrent() ? {
      accessToken,
      scope,
      isCurrent,
      reportReadFailure: (error) => {
        if (isCurrent()) this.markReadFailure(error, accessToken)
      }
    } : null
  }
  getVerifiedDatasetScopeIdentity(): string | null {
    if (!this.hasVerifiedTools()) return null
    if (this.credentials?.expiresAt && this.credentials.expiresAt <= this.now()) return null
    return this.datasetScopeAtCurrentGeneration()
  }
  private datasetScopeAtCurrentGeneration(): string { return `${this.datasetScope}-${this.generation}` }
  async getVerifiedToolDescriptions(): Promise<ToolDescription[] | null> {
    const credentials = await this.loadFreshCredentials()
    if (!credentials || !this.hasVerifiedTools() || this.verifiedToken !== credentials.accessToken) return null
    return structuredClone(this.verifiedTools)
  }
  async loadFreshCredentials(): Promise<{ accessToken: string } | null> {
    if (this.pendingDisconnect) return null
    if (this.storageBlocked) throw new Error('安全凭据存储不可用')
    const generation = this.generation
    if (!this.credentials) { try { const c = await this.store.load(); if (generation !== this.generation) return null; this.credentials = c } catch { this.storageBlocked = true; this.status = 'degraded'; this.error = '安全凭据存储不可用，请在连接页重试'; this.emit(); throw new Error('安全凭据存储不可用') } }
    const c = this.credentials
    if (!c?.accessToken) return null
    if (this.refreshRejected) return null
    if (c.expiresAt && c.expiresAt <= this.now() + 60_000) {
      if ((this.refreshRetryTimer || this.refreshRetryExhausted) && this.canKeepVerifiedToken(c)) return { accessToken: c.accessToken }
      if (!this.pendingRefresh) { const p = this.refresh(c, generation); this.pendingRefresh = p; void p.finally(() => { if (this.pendingRefresh === p) this.pendingRefresh = null }) }
      if (!(await this.pendingRefresh)) {
        if (generation === this.generation && this.canKeepVerifiedToken(c)) return { accessToken: c.accessToken }
        throw new Error('连接续期失败，请在连接页重试')
      }
      if (generation !== this.generation || this.pendingDisconnect || !this.credentials?.accessToken) return null
      if (this.verifiedToken !== this.credentials.accessToken && !(await this.checkConnection(this.credentials.accessToken, generation))) throw new Error(`${this.profile.definition.label} 只读工具不可用`)
    }
    if (generation !== this.generation || this.pendingDisconnect || !this.credentials?.accessToken) return null
    return { accessToken: this.credentials.accessToken }
  }
  /**
   * Background keep-alive entry (tokenKeepAlive ticks every few minutes):
   * renew proactively while the access token is still inside the keep-alive
   * margin, so an idle app never rides a token into expiry and meets the
   * renewal server only after it is already dead. Pure no-op (true) when
   * there is nothing renewable; never throws into the caller.
   */
  async ensureFreshToken(): Promise<boolean> {
    if (this.pendingDisconnect || this.storageBlocked || this.flow || this.status === 'connecting' || this.refreshRejected || this.refreshRetryTimer || this.refreshRetryExhausted) return false
    const generation = this.generation
    if (!this.credentials) { try { const c = await this.store.load(); if (generation !== this.generation) return false; this.credentials = c } catch { return false } }
    const c = this.credentials
    if (!c?.accessToken || !c.refreshToken || !this.validEndpoint(c.tokenEndpoint)) return false
    if (c.expiresAt && c.expiresAt > this.now() + KEEPALIVE_MARGIN_MS) return true
    if (this.pendingRefresh) return this.pendingRefresh
    const pending = (async () => {
      const ok = await this.refresh(c, generation)
      if (!ok || generation !== this.generation || this.pendingDisconnect || !this.credentials?.accessToken) return false
      // Renewal rotated the token: re-verify read tools so the snapshot
      // recovers to connected on its own instead of lingering degraded.
      if (this.verifiedToken !== this.credentials.accessToken && !(await this.checkConnection(this.credentials.accessToken, generation))) return false
      if (generation !== this.generation) return false
      return !!this.credentials?.accessToken
    })()
    this.pendingRefresh = pending
    void pending.finally(() => { if (this.pendingRefresh === pending) this.pendingRefresh = null })
    return pending
  }
  private clearRefreshRetry(): void {
    if (this.refreshRetryTimer) { clearTimeout(this.refreshRetryTimer); this.refreshRetryTimer = null }
    this.refreshRetryAttempts = 0
    this.refreshRetryExhausted = false
  }
  /** Bounded retry cadence, then stop and stay degraded. */
  private scheduleRefreshRetry(generation: number): void {
    if (this.refreshRetryTimer || this.pendingDisconnect || generation !== this.generation) return
    if (this.refreshRetryAttempts >= this.refreshRetryDelays.length) { this.refreshRetryExhausted = true; return }
    const delay = this.refreshRetryDelays[this.refreshRetryAttempts]
    this.refreshRetryAttempts++
    this.refreshRetryTimer = setTimeout(() => {
      this.refreshRetryTimer = null
      if (generation === this.generation && !this.pendingDisconnect) void this.ensureFreshToken()
    }, delay)
  }
  private canKeepVerifiedToken(credentials: Credentials): boolean {
    return this.credentials?.accessToken === credentials.accessToken &&
      (!credentials.expiresAt || credentials.expiresAt > this.now()) && this.hasVerifiedTools()
  }

  private async refresh(c: Credentials, generation: number): Promise<boolean> {
    if (!c.refreshToken || !this.validEndpoint(c.tokenEndpoint)) { this.clearVerifiedTools(); this.status = 'degraded'; this.error = '连接已过期，请重新授权'; this.emit(); return false }
    try {
      const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: c.refreshToken, client_id: c.clientId, ...(c.clientSecret || !this.profile.acceptsPublicClient ? { client_secret: c.clientSecret ?? '' } : {}) })
      const tokens = await this.token(c.tokenEndpoint, body)
      if (generation !== this.generation) return false
      const next = { ...c, ...tokens, refreshToken: tokens.refreshToken ?? c.refreshToken }
      const saving = this.store.save(next, { beforeCommit: () => generation === this.generation })
      this.pendingSave = saving; try { await saving } finally { if (this.pendingSave === saving) this.pendingSave = null }
      if (generation !== this.generation) return false
      this.credentials = next; this.clearVerifiedTools(); this.clearRefreshRetry(); return true
    } catch (error) {
      if (generation !== this.generation) return false
      if (error instanceof TikTokCredentialStorageError) { this.clearVerifiedTools(); this.clearRefreshRetry(); this.storageBlocked = true; this.status = 'degraded'; this.error = '安全凭据存储不可用，请在连接页重试'; this.emit(); return false }
      const permanent = error instanceof OAuthRequestError && (error.status === 401 || error.status === 403 ||
        (error.status === 400 && ['invalid_grant', 'invalid_client', 'unauthorized_client', 'access_denied'].includes(error.code ?? '')))
      if (permanent) { this.clearRefreshRetry(); this.refreshRejected = true }
      else this.scheduleRefreshRetry(generation)
      // A transient token-endpoint failure does not revoke a verified token
      // that can still serve reads before expiry.
      if (permanent || !this.canKeepVerifiedToken(c)) { this.clearVerifiedTools(); this.status = 'degraded' }
      this.error = permanent ? '连接续期失败，请重新授权'
        : this.refreshRetryTimer ? '连接续期失败，正在自动重试' : '连接续期暂不可用，请在连接页重试'
      this.emit()
      return false
    }
  }
  private validEndpoint(value: unknown): value is string {
    if (typeof value !== 'string') return false
    try { const url = new URL(value); return url.origin === this.profile.origin && !url.username && !url.password && !url.hash }
    catch { return false }
  }
  private async json(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    if (!this.validEndpoint(url)) throw new Error('invalid endpoint')
    const r = await this.fetcher(url, { ...init, signal: AbortSignal.timeout(20_000), redirect: 'error' })
    if (!r.ok) {
      // Surface the OAuth error payload (invalid_grant / expired …) so callers
      // can classify permanent rejections instead of retrying a dead grant.
      const error = await r.json().then((x: unknown) => {
        if (!x || typeof x !== 'object' || Array.isArray(x)) return undefined
        const o = x as Record<string, unknown>
        const code = typeof o.error === 'string' ? o.error : undefined
        const detail = typeof o.error_description === 'string' && o.error_description ? o.error_description : code
        return { code, detail }
      }).catch(() => undefined)
      throw new OAuthRequestError(r.status, error?.code, error?.detail)
    }
    const x = await r.json()
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw new Error('invalid response')
    return x as Record<string, unknown>
  }
  /**
   * Connect-chain fetch with bounded network-level retries (same proxy route,
   * short backoff): the discovery/registration round-trips die on transient
   * proxy hiccups far more often than they fail semantically, and surfacing
   * "连接初始化失败" for those made AF look permanently broken.
   */
  private async jsonWithRetry(url: string, init: RequestInit = {}, attempts = 3): Promise<Record<string, unknown>> {
    let lastError: unknown
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try { return await this.json(url, init) } catch (error) {
        lastError = error
        const message = error instanceof Error ? `${error.message} ${error.name}` : String(error)
        const networkish = error instanceof TypeError || /timeout|abort|network|fetch failed/i.test(message)
        if (!networkish || attempt === attempts) throw error
        await new Promise(resolve => setTimeout(resolve, attempt === 1 ? 500 : 2000))
      }
    }
    throw lastError
  }
  private async token(url: string, body: URLSearchParams): Promise<{ accessToken: string; refreshToken?: string; expiresAt?: number; scope?: string }> { if (this.profile.includeTokenResource) body.set('resource', this.profile.resource); const x = await this.json(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() }); if (typeof x.access_token !== 'string' || !x.access_token) throw new Error('invalid token'); return { accessToken: x.access_token, ...(typeof x.refresh_token === 'string' && x.refresh_token ? { refreshToken: x.refresh_token } : {}), ...(typeof x.expires_in === 'number' && Number.isFinite(x.expires_in) && x.expires_in > 0 ? { expiresAt: this.now() + x.expires_in * 1000 } : {}), ...(typeof x.scope === 'string' ? { scope: x.scope } : {}) } }
  private listen(): Promise<{ server: Server; port: number }> { return new Promise((resolve, reject) => { const server = createServer((req, res) => this.callback(req, res)); server.once('error', reject); server.listen(0, '127.0.0.1', () => { const addr = server.address(); if (!addr || typeof addr === 'string') { server.close(); reject(new Error('listener failed')); return }; resolve({ server, port: addr.port }) }) }) }
  private callback(req: IncomingMessage, res: ServerResponse): void {
    const origin = 'http://127.0.0.1'
    let u: URL
    try {
      u = new URL(req.url ?? '/', origin)
    } catch {
      res.writeHead(400, { 'cache-control': 'no-store' })
      res.end('Invalid authorization callback.')
      return
    }
    if (u.origin !== origin) {
      res.writeHead(400, { 'cache-control': 'no-store' })
      res.end('Invalid authorization callback.')
      return
    }
    if (u.pathname !== '/callback') { res.writeHead(u.pathname === '/favicon.ico' ? 204 : 404); res.end(); return }
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
    const f = this.flow
    const state = u.searchParams.get('state'); const a = Buffer.from(state ?? ''); const b = Buffer.from(f?.state ?? '')
    if (!f || u.searchParams.getAll('state').length !== 1 || !state || a.length !== b.length || !timingSafeEqual(a, b)) { res.writeHead(400); res.end('Authorization callback mismatch.'); return }
    if (f.exchanging) { res.writeHead(202); res.end('Authorization is processing.'); return }
    const codes = u.searchParams.getAll('code')
    if (u.searchParams.has('error') || codes.length !== 1 || !codes[0]) { res.writeHead(400); res.end('Authorization failed.'); this.fail('授权未完成，请重试'); return }
    f.exchanging = true; res.writeHead(200, { 'cache-control': 'no-store' }); res.end('Authorization received. Return to Toushou.'); void this.exchange(f, codes[0])
  }
  private async exchange(f: Flow, code: string): Promise<void> {
    const generation = this.generation
    const current = () => this.generation === generation && this.flow === f
    try {
      const tokens = await this.token(f.tokenEndpoint, new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: f.redirectUri, client_id: f.clientId, ...(f.clientSecret ? { client_secret: f.clientSecret } : {}), code_verifier: f.verifier }))
      if (!current()) return
      const next = { clientId: f.clientId, clientSecret: f.clientSecret, tokenEndpoint: f.tokenEndpoint, ...tokens, savedAt: this.now() }
      let committed = false
      const saving = this.store.save(next, { retryNewAuthorizationEpoch: f.epoch, beforeCommit: current, onCommitted: () => { committed = true; this.credentials = next; this.refreshRejected = false; this.clearRefreshRetry(); this.clearVerifiedTools(); this.closeFlow() } })
      this.pendingSave = saving; try { await saving } finally { if (this.pendingSave === saving) this.pendingSave = null }
      if (generation !== this.generation) return
      if (!committed) throw new Error('not committed')
      this.status = 'connecting'; this.emit(); await this.checkConnection(next.accessToken, generation)
    } catch (error) { if (generation === this.generation && this.flow === f) { if (error instanceof TikTokCredentialStorageError) this.storageBlocked = true; this.fail('授权连接失败，请重试') } }
  }
  private closeFlow(): void { if (!this.flow) return; clearTimeout(this.flow.timeout); this.flow.server.close(); this.flow = null; this.url = undefined }
  private async checkConnection(token: string, generation: number): Promise<boolean> {
    if (this.pendingVerification?.token === token && this.pendingVerification.generation === generation) return this.pendingVerification.promise
    const promise = this.performConnectionCheck(token, generation)
    this.pendingVerification = { token, generation, promise }
    try { return await promise } finally { if (this.pendingVerification?.promise === promise) this.pendingVerification = null }
  }
  private async performConnectionCheck(token: string, generation: number): Promise<boolean> {
    let tools: ToolDescription[] = []
    let statusCode: number | undefined
    let networkError = false
    try { tools = await this.probe(token) } catch (error) {
      // Don't surface provider response bodies, which can contain private data.
      if (error instanceof Error) {
        statusCode = (error as Error & { statusCode?: number }).statusCode
        networkError = error.message === `${this.profile.definition.id}-network-error`
      }
    }
    if (generation !== this.generation || this.credentials?.accessToken !== token) return false
    const ok = this.profile.verifyTools(tools)
    this.verifiedTools = ok ? structuredClone(tools) : []
    this.verifiedToken = ok ? token : null
    this.verified = ok
    this.accessRejected = !ok && statusCode === 401
    this.status = ok ? 'connected' : 'degraded'
    this.error = ok ? undefined : networkError ? 'network error' : `${this.profile.definition.label} 已授权，但只读工具暂不可用，请检查权限或重试`
    if (ok) this.connectedAt = this.now()
    this.emit(); return ok
  }
  private clearVerifiedTools(): void { this.verified = false; this.verifiedToken = null; this.verifiedTools = [] }
  private fail(message: string): void { this.closeFlow(); this.status = this.credentials?.accessToken ? 'degraded' : 'failed'; this.error = message; this.emit() }
}
