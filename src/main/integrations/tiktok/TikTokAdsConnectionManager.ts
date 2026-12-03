import { createServer, IncomingMessage, ServerResponse } from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { BrowserWindow, app, shell } from 'electron'
import { IPC_CHANNELS } from '../../../shared/constants'
import { ConnectionDefinition, ConnectionStatus, TikTokAdsConnectionSnapshot } from '../../../shared/connections'
import { normalizeTikTokAdvertiserIds } from '../../../shared/tiktokReport'
import { McpStorePaths, defaultMcpStorePaths, removeMcpConnection, upsertManagedServer } from '../mcp/McpConnectionStore'
import { TikTokCredentialStore, TikTokStoredCredentials } from './TikTokCredentialStore'
import { TikTokCredentialStorageError } from './tiktokCredentialStorageError'
import { proxyFetchFor } from './proxyFetch'
import { TIKTOK_ADS_SKILL_FILE_NAME, TIKTOK_ADS_SKILL_MARKDOWN } from './tiktokAdsSkill'

/**
 * TikTok Ads MCP first-party connector.
 *
 * The official server (business-api.tiktok.com/open_mcp/tt-ads-mcp-layer) is
 * a Streamable-HTTP MCP endpoint protected by OAuth 2.1 with dynamic client
 * registration — per the official "How to connect" docs, no developer app or
 * API key is needed. The runtime (OMP) can declare `auth: {type:'oauth'}` in
 * mcp.json but cannot complete a browser authorization from its RPC mode, so
 * the server would be silently skipped. 投手 therefore owns the flow:
 *
 *   discover → register (RFC 7591) → PKCE + loopback redirect → browser auth
 *   → token exchange → encrypted envelope → mcp.json entry with a bearer
 *   header → bundled skill installed into the library.
 *
 * Tokens live ONLY in the encrypted envelope; the mcp.json entry is the one
 * place a bearer reaches disk (same trust level as a pasted MCP token). The
 * renderer receives snapshots without any secret material.
 */

const MCP_SERVER_NAME = 'tiktok-ads'
const MCP_ENDPOINT = 'https://business-api.tiktok.com/open_mcp/tt-ads-mcp-layer'
const MCP_TIMEOUT_MS = 120_000
const PROTECTED_RESOURCE_WELL_KNOWN =
  'https://business-api.tiktok.com/.well-known/oauth-protected-resource/open_mcp/tt-ads-mcp-layer'
const DEFAULT_SCOPE = 'mcp:tt4b'
/** Refresh this long before expiry so a spawned session never sees a stale bearer. */
const REFRESH_MARGIN_MS = 10 * 60 * 1000
const FLOW_TIMEOUT_MS = 10 * 60 * 1000

/** Match only the legacy OAuth recipe, never manually edited or foreign entries. */
function matchesManagedTikTokOAuth(entry: Record<string, unknown>): boolean {
  if (Object.keys(entry).length !== 4 || entry.type !== 'http' ||
      entry.url !== MCP_ENDPOINT || entry.timeout !== MCP_TIMEOUT_MS) return false
  const headers = entry.headers
  if (!headers || typeof headers !== 'object' || Array.isArray(headers) || Object.keys(headers).length !== 1) return false
  const authorization = (headers as Record<string, unknown>).Authorization
  return typeof authorization === 'string' && /^Bearer \S+$/.test(authorization)
}

const TIKTOK_DEFINITION: ConnectionDefinition = {
  id: 'tiktok-ads',
  kind: 'oauth',
  label: 'TikTok Ads',
  description: '把投手接入 TikTok 广告的官方 MCP：查账户报表、管 Smart+ 广告、诊断投放。',
  capabilities: ['mcp']
}

interface OAuthEndpoints {
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint: string
  scope: string
}

interface PendingFlow {
  endpoints: OAuthEndpoints
  clientId: string
  clientSecret?: string
  codeVerifier: string
  retryNewAuthorizationEpoch: number | null
  state: string
  redirectUri: string
  server: ReturnType<typeof createServer>
  timeout: ReturnType<typeof setTimeout>
  exchanging?: boolean
}

export interface TikTokFetch {
  (url: string, init?: RequestInit): Promise<Response>
}

class TikTokTokenResponseError extends Error {
  constructor(readonly status: number, readonly oauthCode?: string) {
    super(oauthCode ? `HTTP ${status}: ${oauthCode}` : `HTTP ${status}`)
  }

  get rejectedGrant(): boolean {
    return (this.status === 400 || this.status === 401) && this.oauthCode === 'invalid_grant'
  }
}

export class TikTokAdsConnectionManager {
  private readonly credentialStore: TikTokCredentialStore
  private readonly mcpPaths: McpStorePaths
  private readonly fetchImpl: TikTokFetch
  private readonly openExternal: (url: string) => Promise<void>
  private readonly now: () => number
  private credentials: TikTokStoredCredentials | null = null
  private storageBlocked = false
  private flow: PendingFlow | null = null
  private refreshTimer: ReturnType<typeof setTimeout> | null = null
  private refreshPending: Promise<boolean> | null = null
  /** Bounded auto-retry after a failed renewal (transient network only). */
  private refreshRetryTimer: ReturnType<typeof setTimeout> | null = null
  private refreshRetryAttempts = 0
  private automaticRefreshBlocked = false
  private refreshGrantRejected = false
  private readonly refreshRetryDelays: number[]
  private authorizationSavePending: Promise<void> | null = null
  private disconnectPending: Promise<TikTokAdsConnectionSnapshot> | null = null
  private authorizationGeneration = 0
  private credentialGeneration = 0
  private state: 'idle' | 'discovering' | 'waiting_for_user' | 'connected' | 'degraded' | 'failed' = 'idle'
  private lastError: string | undefined
  private lastConnectedAt: number | undefined
  /** Authorize URL while waiting for the browser round-trip (renderer shows a manual-open link). */
  private authorizationUrl: string | undefined

  constructor(options: {
    credentialStore?: TikTokCredentialStore
    mcpPaths?: McpStorePaths
    fetchImpl?: TikTokFetch
    openExternal?: (url: string) => Promise<void>
    now?: () => number
    /** Test seam: renewal-retry cadence (default 1min/5min/15min). */
    refreshRetryDelaysMs?: number[]
  } = {}) {
    this.credentialStore = options.credentialStore ?? new TikTokCredentialStore()
    this.mcpPaths = options.mcpPaths ?? defaultMcpStorePaths()
    this.fetchImpl = options.fetchImpl ?? (async (url, init) => {
      // OAuth uses the configured TikTok route. A transport failure can occur
      // after the provider consumes a code or rotates a token.
      const fetch = await proxyFetchFor(url, 'tiktok-oauth')
      return fetch(url, init)
    })
    this.openExternal = options.openExternal ?? ((url) => shell.openExternal(url))
    this.now = options.now ?? Date.now
    this.refreshRetryDelays = options.refreshRetryDelaysMs ?? [60_000, 300_000, 900_000]
  }

  /** App-start hook: restore a stored connection (self-healing the mcp entry). */
  async initialize(): Promise<void> {
    // Retire the old bearer before the first window can start an OMP session.
    if (this.credentialStore.hasUnmigratedKeychainEnvelope()) {
      this.credentials = null
      const removal = removeMcpConnection(MCP_SERVER_NAME, this.mcpPaths, matchesManagedTikTokOAuth)
      this.state = removal.ok ? 'idle' : 'degraded'
      this.lastError = removal.ok ? undefined : '无法清理旧版 TikTok MCP 授权，请检查 MCP 配置权限后重新连接。'
      this.emitState()
      return
    }
    const generation = this.credentialGeneration
    const authorizationGeneration = this.authorizationGeneration
    const isCurrent = () => generation === this.credentialGeneration && authorizationGeneration === this.authorizationGeneration
    try {
      const credentials = await this.credentialStore.load()
      if (!isCurrent()) return
      this.credentials = credentials
    }
    catch (error) {
      if (!isCurrent()) return
      if (!(error instanceof TikTokCredentialStorageError)) throw error
      this.markStorageBlocked(error)
      return
    }
    if (!this.credentials) return
    this.state = 'connected'
    this.lastConnectedAt = this.now()
    if (!(await this.applyMcpEntry())) return
    if (!isCurrent()) return
    void this.ensureFreshToken()
    this.emitState()
  }

  getSnapshot(): TikTokAdsConnectionSnapshot {
    return {
      definition: TIKTOK_DEFINITION,
      status: this.snapshotStatus(),
      connected: this.state === 'connected',
      lastError: this.lastError,
      lastConnectedAt: this.lastConnectedAt,
      tokenExpiresAt: this.credentials?.expiresAt,
      ...(this.state === 'waiting_for_user' && this.authorizationUrl ? { authorizationUrl: this.authorizationUrl } : {})
    }
  }

  /** Configuration evidence only: never decrypt or refresh just to query status. */
  hasOAuthCredentials(): boolean {
    return Boolean(this.credentials?.accessToken)
  }

  private snapshotStatus(): ConnectionStatus {
    switch (this.state) {
      case 'idle':
        return 'disconnected'
      case 'discovering':
        return 'connecting'
      case 'waiting_for_user':
        return 'waiting_for_user'
      case 'connected':
        return 'connected'
      case 'degraded':
        return 'degraded'
      case 'failed':
        return 'failed'
    }
  }

  /** Begin the browser authorization flow. Errors surface via the snapshot. */
  async begin(): Promise<TikTokAdsConnectionSnapshot> {
    if (this.flow || (this.state === 'discovering' && !this.disconnectPending)) return this.getSnapshot()
    const generation = ++this.authorizationGeneration
    const retryNewAuthorizationEpoch = this.credentialStore.sharedStorageBlockedEpoch()
    const recoveringStorage = this.storageBlocked
    if (this.disconnectPending) await this.disconnectPending
    if (generation !== this.authorizationGeneration) return this.getSnapshot()
    if (this.refreshPending) await this.refreshPending
    if (this.authorizationSavePending) await this.authorizationSavePending.catch(() => {})
    if (generation !== this.authorizationGeneration) return this.getSnapshot()
    if (this.storageBlocked && !recoveringStorage) return this.getSnapshot()
    try {
      if (this.storageBlocked || !this.credentials) {
        const credentials = this.storageBlocked ? await this.credentialStore.retry(retryNewAuthorizationEpoch) : await this.credentialStore.load()
        if (generation !== this.authorizationGeneration) return this.getSnapshot()
        this.credentials = credentials
        this.storageBlocked = false
      }
    } catch (error) {
      if (generation !== this.authorizationGeneration) return this.getSnapshot()
      if (!(error instanceof TikTokCredentialStorageError)) throw error
      this.markStorageBlocked(error)
      return this.getSnapshot()
    }
    // A user retry after Keychain recovery should first reuse the saved grant.
    if (recoveringStorage && this.credentials?.accessToken &&
        (!this.credentials.expiresAt || this.credentials.expiresAt > this.now() || this.credentials.refreshToken)) {
      if (this.credentials.refreshToken && (!this.credentials.expiresAt || this.credentials.expiresAt - this.now() <= REFRESH_MARGIN_MS)) {
        if (!(await this.ensureFreshToken())) return this.getSnapshot()
        if (generation !== this.authorizationGeneration) return this.getSnapshot()
      }
      this.state = 'connected'
      this.lastError = undefined
      this.lastConnectedAt = this.now()
      await this.applyMcpEntry()
      if (generation !== this.authorizationGeneration) return this.getSnapshot()
      if (this.state === 'connected') this.scheduleNextRefresh()
      this.emitState()
      return this.getSnapshot()
    }
    this.state = 'discovering'
    this.lastError = undefined
    this.emitState()
    let startedFlow: PendingFlow | null = null
    try {
      const endpoints = await this.discover()
      if (generation !== this.authorizationGeneration) return this.getSnapshot()
      const registration = await this.registerClient(endpoints)
      if (generation !== this.authorizationGeneration) return this.getSnapshot()
      const { verifier, challenge } = pkcePair()
      const state = base64url(randomBytes(24))
      const loopback = await this.listenForCallback()
      if (generation !== this.authorizationGeneration) { loopback.server.close(); return this.getSnapshot() }
      const redirectUri = `http://127.0.0.1:${loopback.port}/callback`
      const url = new URL(endpoints.authorizationEndpoint)
      url.searchParams.set('response_type', 'code')
      url.searchParams.set('client_id', registration.clientId)
      url.searchParams.set('redirect_uri', redirectUri)
      url.searchParams.set('scope', endpoints.scope)
      url.searchParams.set('state', state)
      url.searchParams.set('code_challenge', challenge)
      url.searchParams.set('code_challenge_method', 'S256')
      url.searchParams.set('resource', MCP_ENDPOINT)
      this.flow = {
        endpoints,
        clientId: registration.clientId,
        clientSecret: registration.clientSecret,
        codeVerifier: verifier,
        retryNewAuthorizationEpoch,
        state,
        redirectUri,
        server: loopback.server,
        timeout: setTimeout(() => void this.failFlow('授权超时，请重试'), FLOW_TIMEOUT_MS)
      }
      startedFlow = this.flow
      this.authorizationUrl = url.toString()
      this.state = 'waiting_for_user'
      this.emitState()
      await this.openExternal(this.authorizationUrl)
    } catch (error) {
      if (generation !== this.authorizationGeneration || (startedFlow && this.flow !== startedFlow)) return this.getSnapshot()
      this.failFlowFlowSafe(error)
    }
    return this.getSnapshot()
  }

  async cancel(): Promise<TikTokAdsConnectionSnapshot> {
    if (this.disconnectPending) return this.disconnectPending
    // The provider explicitly rejected the stored grant. Reuse disconnect
    // so its encrypted envelope and managed MCP entry are removed together.
    if (this.refreshGrantRejected) return this.disconnect()
    ++this.authorizationGeneration
    this.closeFlow()
    const expiresAt = this.credentials?.expiresAt
    if (this.storageBlocked) {
      this.state = 'degraded'
    } else if (expiresAt !== undefined && expiresAt <= this.now()) {
      this.state = 'degraded'
      this.lastError ??= 'TikTok 访问令牌已过期，请重试。'
    } else {
      this.state = this.credentials ? 'connected' : 'idle'
      this.lastError = undefined
    }
    this.emitState()
    return this.getSnapshot()
  }

  async disconnect(): Promise<TikTokAdsConnectionSnapshot> {
    ++this.authorizationGeneration
    ++this.credentialGeneration
    this.closeFlow()
    if (this.disconnectPending) return this.disconnectPending
    const pending = this.finishDisconnect()
    this.disconnectPending = pending
    try { return await pending } finally { if (this.disconnectPending === pending) this.disconnectPending = null }
  }

  private async finishDisconnect(): Promise<TikTokAdsConnectionSnapshot> {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = null
    }
    this.clearRefreshRetry()
    if (this.refreshPending) await this.refreshPending
    if (this.authorizationSavePending) await this.authorizationSavePending.catch(() => {})
    try {
      await this.credentialStore.clear()
    } catch {
      this.state = 'degraded'
      this.lastError = '无法移除本地 TikTok 授权，请检查应用数据目录权限后重试。'
      this.emitState()
      return this.getSnapshot()
    }
    this.credentials = null
    this.refreshGrantRejected = false
    this.storageBlocked = false
    this.lastError = undefined
    removeMcpConnection(MCP_SERVER_NAME, this.mcpPaths)
    // The installed skill stays: it documents tools the user may re-connect.
    this.state = 'idle'
    this.emitState()
    return this.getSnapshot()
  }

  /** Renderer-initiated manual open of the authorize page (validated https). */
  async openAuthorizationUrl(url: string): Promise<boolean> {
    if (this.state !== 'waiting_for_user' || url !== this.authorizationUrl) return false
    try {
      await this.openExternal(url)
      return true
    } catch {
      return false
    }
  }

  /**
   * Refresh the access token when it is inside the margin; reschedules
   * itself and rewrites the mcp entry. A failed refresh degrades the
   * connection loudly instead of letting the runtime silently drop the
   * server behind an expired bearer.
   */
  async ensureFreshToken(): Promise<boolean> {
    if (this.storageBlocked || this.refreshGrantRejected || this.disconnectPending || this.flow || this.state === 'discovering') return false
    if (this.refreshPending) return this.refreshPending
    const pending = this.refreshTokenOnce()
    this.refreshPending = pending
    try { return await pending } finally { if (this.refreshPending === pending) this.refreshPending = null }
  }

  /** The app-wide heartbeat leaves a manager's retry cadence in charge. */
  async keepAliveToken(): Promise<boolean> {
    if (this.disconnectPending || this.flow || this.automaticRefreshBlocked || this.refreshRetryTimer) return false
    return this.ensureFreshToken()
  }

  private async refreshTokenOnce(): Promise<boolean> {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = null
    }
    const credentials = this.credentials
    const generation = this.credentialGeneration
    if (!credentials?.refreshToken) return false
    const expiresAt = credentials.expiresAt ?? 0
    const remaining = expiresAt - this.now()
    if (remaining > REFRESH_MARGIN_MS) {
      this.refreshTimer = setTimeout(() => void this.ensureFreshToken(), remaining - REFRESH_MARGIN_MS)
      return true
    }
    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: credentials.refreshToken,
        client_id: credentials.clientId
      })
      if (credentials.clientSecret) body.set('client_secret', credentials.clientSecret)
      const tokens = await this.tokenRequest(this.refreshTokenEndpoint(credentials), body)
      if (generation !== this.credentialGeneration) return false
      // A refresh response without advertiser ids keeps the stored ones —
      // an absent claim must never wipe the persisted grant.
      const nextCredentials = {
        ...credentials,
        ...tokens,
        refreshToken: tokens.refreshToken ?? credentials.refreshToken,
        ...(tokens.advertiserIds ? {} : { advertiserIds: credentials.advertiserIds }),
        savedAt: 0
      }
      // The server may rotate the refresh token on every grant: persist the
      // new material before anything else — a single failed write would
      // orphan the rotated token and force a full browser re-auth.
      await this.saveWithRetry(nextCredentials, generation)
      if (generation !== this.credentialGeneration) return false
      this.credentials = nextCredentials
      if (!(await this.applyMcpEntry())) return false
      if (generation !== this.credentialGeneration) return false
      this.state = 'connected'
      this.lastError = undefined
      this.clearRefreshRetry()
      this.scheduleNextRefresh()
      this.emitState()
      return true
    } catch (error) {
      if (generation !== this.credentialGeneration) return false
      if (error instanceof TikTokCredentialStorageError) { this.markStorageBlocked(error); return false }
      const message = error instanceof Error ? error.message : String(error)
      // Permanent OAuth rejections (invalid/expired grant) never retry — the
      // stored grant is dead and only a browser re-auth helps. Transient
      // network failures retry on a bounded cadence so one proxy hiccup no
      // longer reads as "授权掉了". 408/429 are transient by nature (same
      // exemption as the ads-copy circuit breaker): rate-limiting a token
      // endpoint must not kill the grant.
      const transient = /HTTP 40[89]|HTTP 429|rate.?limit|too many requests|timeout|timed?\s*out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|network|fetch failed/i.test(message)
      const permanent = !transient && /invalid|expired|unauthorized|forbidden|denied|revoked|HTTP 4\d\d/i.test(message)
      if (permanent) this.clearRefreshRetry()
      else this.scheduleRefreshRetry(generation)
      this.refreshGrantRejected = error instanceof TikTokTokenResponseError && error.rejectedGrant
      this.automaticRefreshBlocked = permanent || !this.refreshRetryTimer
      this.state = 'degraded'
      // Network and rate-limit failures can recover without discarding a grant.
      this.lastError = permanent
        ? `令牌刷新失败：${friendlyError(error)}（请重新授权）`
        : `令牌刷新失败：${friendlyError(error)}（${this.refreshRetryTimer ? '正在自动重试' : '请检查网络后重试'}）`
      this.emitState()
      return false
    }
  }

  /** Persist rotated OAuth material with bounded retries — see refreshTokenOnce. */
  private async saveWithRetry(credentials: TikTokStoredCredentials, generation: number, attempts = 3): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try { return await this.credentialStore.save(credentials) } catch (error) {
        if (error instanceof TikTokCredentialStorageError || attempt >= attempts || generation !== this.credentialGeneration) throw error
        await new Promise(resolve => setTimeout(resolve, attempt === 1 ? 300 : 1500))
      }
    }
  }

  private clearRefreshRetry(): void {
    if (this.refreshRetryTimer) { clearTimeout(this.refreshRetryTimer); this.refreshRetryTimer = null }
    this.refreshRetryAttempts = 0
    this.automaticRefreshBlocked = false
  }

  /** Bounded retry cadence, then stop and stay degraded. */
  private scheduleRefreshRetry(generation: number): void {
    if (this.refreshRetryTimer || generation !== this.credentialGeneration) return
    if (this.refreshRetryAttempts >= this.refreshRetryDelays.length) return
    const delay = this.refreshRetryDelays[this.refreshRetryAttempts]
    this.refreshRetryAttempts++
    this.refreshRetryTimer = setTimeout(() => {
      this.refreshRetryTimer = null
      if (generation === this.credentialGeneration) void this.ensureFreshToken()
    }, delay)
  }

  /**
   * Reading-path credential access (TT 读数 board module, the report
   * auto-refresh service): ensure the stored access token is refreshed when
   * it is inside the margin, then hand back a copy of the stored material —
   * including the advertiser ids the grant covers. A failed refresh keeps
   * the last stored token while the connection reports `degraded`. Once an
   * explicitly rejected grant expires, callers must obtain a fresh grant.
   */
  async loadFreshCredentials(): Promise<TikTokStoredCredentials | null> {
    const generation = this.credentialGeneration
    if (this.disconnectPending) return null
    if (this.storageBlocked) throw new TikTokCredentialStorageError()
    if (!this.credentials) {
      try {
        const credentials = await this.credentialStore.load()
        if (generation !== this.credentialGeneration) return null
        this.credentials = credentials
      }
      catch (error) {
        if (error instanceof TikTokCredentialStorageError) this.markStorageBlocked(error)
        throw error
      }
    }
    if (!this.credentials?.accessToken) return null
    if (this.credentials.refreshToken) await this.ensureFreshToken()
    if (generation !== this.credentialGeneration) return null
    if (this.storageBlocked) throw new TikTokCredentialStorageError()
    if (!this.credentials || (this.refreshGrantRejected && (this.credentials.expiresAt ?? 0) <= this.now())) return null
    return { ...this.credentials }
  }

  private markStorageBlocked(error: TikTokCredentialStorageError): void {
    this.storageBlocked = true
    if (this.refreshTimer) clearTimeout(this.refreshTimer)
    this.refreshTimer = null
    this.state = 'degraded'
    this.lastError = error.message
    this.emitState()
  }

  /** Install the bundled skill into the flat library folder (idempotent). */
  installSkill(): { ok: boolean; error?: string } {    try {
      const dir = path.join(app.getPath('userData'), 'skills')
      mkdirSync(dir, { recursive: true })
      const file = path.join(dir, TIKTOK_ADS_SKILL_FILE_NAME)
      let current: string | null = null
      try {
        current = readFileSync(file, 'utf-8')
      } catch {
        current = null
      }
      if (current !== TIKTOK_ADS_SKILL_MARKDOWN) writeFileSync(file, TIKTOK_ADS_SKILL_MARKDOWN, 'utf-8')
      return { ok: true }
    } catch (error) {
      return { ok: false, error: friendlyError(error) }
    }
  }

  // ------------------------------------------------------------------ oauth plumbing

  private async discover(): Promise<OAuthEndpoints> {
    const resource = await this.fetchJson(PROTECTED_RESOURCE_WELL_KNOWN).catch((error) => {
      throw new Error(`TikTok OAuth 发现失败（${friendlyError(error)}）`)
    })
    const servers = Array.isArray(resource.authorization_servers) ? resource.authorization_servers : []
    const issuer = typeof servers[0] === 'string' ? servers[0] : ''
    if (!/^https:\/\//.test(issuer)) throw new Error('TikTok OAuth 发现失败（authorization_servers 缺失）')
    const metadata = await this.fetchJson(`${issuer}/.well-known/oauth-authorization-server`).catch((error) => {
      throw new Error(`TikTok OAuth 授权服务器发现失败（${friendlyError(error)}）`)
    })
    const authorizationEndpoint = typeof metadata.authorization_endpoint === 'string' ? metadata.authorization_endpoint : ''
    const tokenEndpoint = typeof metadata.token_endpoint === 'string' ? metadata.token_endpoint : ''
    const registrationEndpoint = typeof metadata.registration_endpoint === 'string' ? metadata.registration_endpoint : ''
    if (!/^https:\/\//.test(authorizationEndpoint) || !/^https:\/\//.test(tokenEndpoint)) {
      throw new Error('TikTok OAuth 端点元数据不完整')
    }
    const scopes = Array.isArray(resource.scopes_supported) ? resource.scopes_supported : []
    return {
      authorizationEndpoint,
      tokenEndpoint,
      registrationEndpoint,
      scope: typeof scopes[0] === 'string' && scopes[0] ? scopes[0] : DEFAULT_SCOPE
    }
  }

  /**
   * Dynamic client registration (RFC 7591). Loopback redirect URIs are tried
   * most-specific first; RFC 8252 permits port variance for 127.0.0.1, so a
   * port-less registration still authorizes an exact-port redirect_uri.
   */
  private async registerClient(endpoints: OAuthEndpoints): Promise<{ clientId: string; clientSecret?: string }> {
    if (!endpoints.registrationEndpoint) {
      throw new Error('TikTok 未提供动态注册端点，无法自动创建客户端')
    }
    const attempts = [
      'http://127.0.0.1/callback',
      'http://localhost/callback'
    ]
    let lastError = '动态客户端注册失败'
    for (const redirectUri of attempts) {
      const response = await this.fetchImpl(endpoints.registrationEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          client_name: 'Toushou (投手)',
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none'
        }),
        signal: AbortSignal.timeout(15_000)
      }).catch((error) => {
        throw new Error(`TikTok OAuth 客户端注册失败（${friendlyError(error)}）`)
      })
      const payload = await response.json().catch(() => null) as Record<string, unknown> | null
      if (response.ok && typeof payload?.client_id === 'string' && payload.client_id) {
        return {
          clientId: payload.client_id,
          clientSecret: typeof payload.client_secret === 'string' && payload.client_secret ? payload.client_secret : undefined
        }
      }
      lastError = typeof payload?.error_description === 'string'
        ? payload.error_description
        : typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`
      // A second redirect shape is only meaningful after explicit rejection.
      const redirectRejected = payload?.error === 'invalid_redirect_uri'
        || (payload?.error === 'invalid_client_metadata' && /\bredirect(?:ion)?[ _-]?ur[il]s?\b/i.test(lastError))
      if (response.status !== 400 || !redirectRejected) break
    }
    throw new Error(`动态客户端注册失败：${lastError}`)
  }

  private listenForCallback(): Promise<{ server: ReturnType<typeof createServer>; port: number }> {
    return new Promise((resolve, reject) => {
      const server = createServer((request, response) => void this.handleCallback(request, response))
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (!address || typeof address === 'string') {
          server.close()
          reject(new Error('loopback 回调端口分配失败'))
          return
        }
        resolve({ server, port: address.port })
      })
    })
  }

  private handleCallback(request: IncomingMessage, response: ServerResponse): void {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    // Browsers may request a favicon or preflight the loopback listener.
    // Such requests must not consume or cancel a pending authorization.
    if (url.pathname !== '/callback') {
      response.writeHead(url.pathname === '/favicon.ico' ? 204 : 404)
      response.end()
      return
    }
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET' })
      response.end()
      return
    }
    const flow = this.flow
    if (!flow) {
      response.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
      response.end('<h3>没有进行中的 TikTok 授权流程</h3>')
      return
    }
    const error = url.searchParams.get('error')
    const code = url.searchParams.get('code')
    const state = url.searchParams.get('state')
    const stateMatches = url.searchParams.getAll('state').length === 1 && !!state && safeEqual(state, flow.state)
    // A stale tab, unrelated local request or mismatched callback cannot
    // invalidate the current flow. State verification remains mandatory.
    if (!stateMatches) {
      response.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      response.end('<h3>授权回调不匹配</h3><p>请使用投手本次打开的授权页面。当前连接仍在等待，不需要重复授权。</p>')
      return
    }
    if (flow.exchanging) {
      response.writeHead(202, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      response.end('<h3>正在完成连接</h3><p>请回到投手查看连接结果。</p>')
      return
    }
    if (error || !code || url.searchParams.getAll('code').length !== 1) {
      response.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
      response.end('<h3>授权失败</h3><p>请回到投手重新发起连接。</p>')
      this.failFlow(error ? 'TikTok 未完成本次授权，请重试' : '本次授权回调缺少唯一授权码，请重试')
      return
    }
    flow.exchanging = true
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end('<h3>已收到授权回调</h3><p>正在完成连接，请回到投手查看最终结果。</p>')
    void this.exchangeCode(code)
  }

  private async exchangeCode(code: string): Promise<void> {
    const flow = this.flow
    if (!flow) return
    const generation = this.authorizationGeneration
    const isCurrent = () => this.flow === flow && this.authorizationGeneration === generation
    let committed = false
    try {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: flow.redirectUri,
        client_id: flow.clientId,
        code_verifier: flow.codeVerifier
      })
      if (flow.clientSecret) body.set('client_secret', flow.clientSecret)
      const tokens = await this.tokenRequest(flow.endpoints.tokenEndpoint, body)
      if (!isCurrent()) return
      const nextCredentials = {
        clientId: flow.clientId,
        clientSecret: flow.clientSecret,
        tokenEndpoint: flow.endpoints.tokenEndpoint,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        scope: tokens.scope,
        ...(tokens.advertiserIds ? { advertiserIds: tokens.advertiserIds } : {}),
        savedAt: 0
      }
      const saving = this.credentialStore.save(nextCredentials, {
        retryNewAuthorizationEpoch: flow.retryNewAuthorizationEpoch,
        beforeCommit: isCurrent,
        onCommitted: () => {
          committed = true
          this.credentials = nextCredentials
          this.refreshGrantRejected = false
          ++this.credentialGeneration
          this.closeFlow()
        }
      })
      this.authorizationSavePending = saving
      try { await saving } finally { if (this.authorizationSavePending === saving) this.authorizationSavePending = null }
      if (generation !== this.authorizationGeneration) return
      if (!(await this.applyMcpEntry())) return
      if (generation !== this.authorizationGeneration) return
      this.installSkill()
      this.state = 'connected'
      this.lastError = undefined
      this.lastConnectedAt = this.now()
      this.clearRefreshRetry()
      this.scheduleNextRefresh()
      this.emitState()
    } catch (error) {
      if (generation !== this.authorizationGeneration || (!committed && this.flow !== flow)) return
      if (error instanceof TikTokCredentialStorageError) { this.closeFlow(); this.markStorageBlocked(error); return }
      this.failFlow(`授权码交换失败：${friendlyError(error)}`)
    }
  }

  private async tokenRequest(
    tokenEndpoint: string,
    body: URLSearchParams
  ): Promise<{
    accessToken?: string
    refreshToken?: string
    expiresAt?: number
    scope?: string
    advertiserIds?: string[]
  }> {
    const response = await this.fetchImpl(tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000)
    })
    const payload = await response.json().catch(() => null) as Record<string, unknown> | null
    if (!response.ok || typeof payload?.access_token !== 'string' || !payload.access_token) {
      const code = typeof payload?.error === 'string' && /^[a-z][a-z0-9_.-]{0,63}$/i.test(payload.error) ? payload.error : undefined
      throw new TikTokTokenResponseError(response.status, code)
    }
    const expiresIn = typeof payload.expires_in === 'number' ? payload.expires_in : undefined
    // TikTok echoes the granted advertiser ids back on the token response;
    // keep them when present so the reading modules can scope their queries.
    const advertiserIds = normalizeTikTokAdvertiserIds(payload.advertiser_ids)
    return {
      accessToken: payload.access_token,
      refreshToken: typeof payload.refresh_token === 'string' ? payload.refresh_token : undefined,
      expiresAt: expiresIn ? this.now() + expiresIn * 1000 : undefined,
      scope: typeof payload.scope === 'string' ? payload.scope : undefined,
      ...(advertiserIds.length > 0 ? { advertiserIds } : {})
    }
  }

  private async fetchJson(url: string): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15_000)
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.json() as Record<string, unknown>
  }

  /** Refresh endpoint: the one persisted at connect time, else the documented issuer default. */
  private refreshTokenEndpoint(credentials: TikTokStoredCredentials): string {
    return credentials.tokenEndpoint ?? 'https://business-api.tiktok.com/open_mcp/tt-ads-mcp-layer/oauth/token'
  }

  private async applyMcpEntry(): Promise<boolean> {
    const token = this.credentials?.accessToken
    if (!token) return false
    const result = upsertManagedServer(
      MCP_SERVER_NAME,
      {
        type: 'http',
        url: MCP_ENDPOINT,
        timeout: MCP_TIMEOUT_MS,
        headers: { Authorization: `Bearer ${token}` }
      },
      this.mcpPaths
    )
    if (!result.ok) {
      this.state = 'degraded'
      this.lastError = `写入 mcp.json 失败：${result.error}`
      this.emitState()
      return false
    }
    return true
  }

  private scheduleNextRefresh(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer)
    const expiresAt = this.credentials?.expiresAt
    if (!expiresAt || !this.credentials?.refreshToken) return
    const delay = Math.max(expiresAt - REFRESH_MARGIN_MS - this.now(), 60_000)
    this.refreshTimer = setTimeout(() => void this.ensureFreshToken(), delay)
  }

  private closeFlow(): void {
    if (!this.flow) return
    clearTimeout(this.flow.timeout)
    try {
      this.flow.server.close()
    } catch {
      // already closed — fine
    }
    this.flow = null
    this.authorizationUrl = undefined
  }

  private failFlow(message: string): void {
    this.closeFlow()
    this.state = this.credentials ? 'degraded' : 'failed'
    this.lastError = message
    this.emitState()
  }

  private failFlowFlowSafe(error: unknown): void {
    this.failFlow(friendlyError(error))
  }

  private emitState(): void {
    const snapshot = this.getSnapshot()
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IPC_CHANNELS.TIKTOK_STATUS, snapshot)
    }
  }
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge }
}

function base64url(buffer: Buffer): string {
  return buffer.toString('base64url')
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function friendlyError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (message === 'tiktok-route-unavailable') return '无法识别 TikTok 网络线路，请检查系统代理设置。'
  const chromiumCode = /^net::(ERR_[A-Z0-9_]+)$/.exec(message)?.[1]
  if (chromiumCode) return `${chromiumCode}，请检查当前网络或代理设置。`
  return message.slice(0, 200)
}
