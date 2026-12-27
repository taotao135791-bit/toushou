import { app } from 'electron'
import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import path from 'node:path'
import type { MetaAdsTokenAccount, MetaAdsTokenSnapshot } from '../../../shared/connections'
import { TikTokCredentialStore } from '../tiktok/TikTokCredentialStore'
import { TikTokCredentialStorageError } from '../tiktok/tiktokCredentialStorageError'
import { proxyFetchFor } from '../tiktok/proxyFetch'

/**
 * Meta Marketing API 直连（自带 Access Token，只读）。
 *
 * - Token 只经过 Main，并加密保存在本地凭据文件；渲染进程只拿到账户列表与状态。
 * - 只发 GET 到 graph.facebook.com；没有创建/修改/暂停接口。
 * - 不需要环境变量 / Python / 代理前置设置：Token 在应用内粘贴，网络沿用用户
 *   手动管理的线路（设了 HTTP(S)_PROXY 用环境变量代理，否则用系统代理；失败不自动切换）。
 * - 账户不写死：连接时用 /me/adaccounts 发现 Token 可访问的广告账户。
 */

export const META_GRAPH_VERSION = 'v27.0'
export const META_GRAPH_ORIGIN = 'https://graph.facebook.com'
const GRAPH_ROOT = `${META_GRAPH_ORIGIN}/${META_GRAPH_VERSION}`
const REQUEST_TIMEOUT_MS = 20_000
const MAX_ACCOUNT_PAGES = 10
const MAX_ACCOUNTS = 500
const TOKEN_MAX_LENGTH = 4096
const CREDENTIAL_CLIENT_ID = 'meta-marketing-api-token'
const ADS_READ_MESSAGE = 'Access Token 缺少 ads_read 权限，请在生成 Token 时勾选 ads_read。'

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>
type CredentialStore = Pick<TikTokCredentialStore, 'load' | 'save' | 'clear' | 'retry' | 'sharedStorageBlockedEpoch'>

export type MetaTokenErrorCode = 'expired' | 'invalid' | 'permission' | 'network' | 'empty' | 'api' | 'storage'

export class MetaTokenError extends Error {
  constructor(readonly code: MetaTokenErrorCode, message: string) {
    super(message)
    this.name = 'MetaTokenError'
  }
}

const ACCOUNT_STATUS_LABELS: Record<string, string> = {
  '1': 'ACTIVE',
  '2': 'DISABLED',
  '3': 'UNSETTLED',
  '4': 'PENDING_RISK_REVIEW',
  '5': 'PENDING_SETTLEMENT',
  '6': 'IN_GRACE_PERIOD',
  '7': 'PENDING_CLOSURE',
  '8': 'CLOSED',
  '9': 'PENDING_REVIEW',
  '100': 'PENDING_ARCHIVE',
  '101': 'PENDING_DELETION',
  '102': 'PENDING_OPENING'
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/** Only follow pagination that stays on the Graph API origin and never carries a token in the URL. */
function safeNextPage(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 8192) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'graph.facebook.com' || url.port !== ''
      || url.username !== '' || url.password !== '' || !url.pathname.startsWith(`/${META_GRAPH_VERSION}/`)) return null
    url.searchParams.delete('access_token')
    return url.href
  } catch { return null }
}

function toAccount(raw: unknown): MetaAdsTokenAccount | null {
  const row = object(raw)
  if (!row || typeof row.id !== 'string' || !/^act_\d+$/.test(row.id)) return null
  const statusCode = row.account_status === undefined ? '' : String(row.account_status)
  return {
    id: row.id,
    name: typeof row.name === 'string' && row.name ? row.name : row.id,
    ...(statusCode ? { status: ACCOUNT_STATUS_LABELS[statusCode] ?? statusCode } : {}),
    ...(typeof row.currency === 'string' && row.currency ? { currency: row.currency } : {}),
    ...(typeof row.timezone_name === 'string' && row.timezone_name ? { timezoneName: row.timezone_name } : {})
  }
}

function classifyGraphError(status: number, raw: unknown): MetaTokenError {
  const error = object(raw) ?? {}
  const code = Number(error.code ?? 0)
  const subcode = Number(error.error_subcode ?? 0)
  const message = typeof error.message === 'string' ? error.message : ''
  const expired = subcode === 463 || /session has expired|has expired/i.test(message)
  if (status === 401 || code === 190 || expired) {
    return new MetaTokenError(expired ? 'expired' : 'invalid', expired
      ? 'Access Token 已过期，请重新生成后再试。'
      : 'Access Token 无效，请检查是否复制完整。')
  }
  if (code === 10 || code === 200 || code === 294 || /ads_read|permission/i.test(message)) {
    return new MetaTokenError('permission', ADS_READ_MESSAGE)
  }
  return new MetaTokenError('api', `Meta API 请求失败（HTTP ${status || 500}），请稍后重试。`)
}

export class MetaAdsTokenConnectionManager {
  private readonly store: CredentialStore
  private readonly settingsFile: string
  private readonly now: () => number
  private readonly fetcherFor: (url: string) => Promise<Fetcher>
  private snapshot: MetaAdsTokenSnapshot = this.emptySnapshot()
  private initialized = false
  private initializing: Promise<void> | null = null
  private generation = 0
  private selectedAccountId?: string

  constructor(options: {
    credentialStore?: CredentialStore
    settingsFile?: string
    now?: () => number
    fetcherFor?: (url: string) => Promise<Fetcher>
  } = {}) {
    this.now = options.now ?? Date.now
    this.fetcherFor = options.fetcherFor ?? ((url) => proxyFetchFor(url, 'meta-ads-token'))
    if (options.credentialStore) {
      this.store = options.credentialStore
    } else {
      this.store = new TikTokCredentialStore({ filePath: path.join(app.getPath('userData'), 'meta-ads-token-credentials.bin') })
    }
    this.settingsFile = options.settingsFile ?? path.join(app.getPath('userData'), 'meta-ads-token-settings.json')
  }

  private emptySnapshot(status: MetaAdsTokenSnapshot['status'] = 'disconnected', error?: string): MetaAdsTokenSnapshot {
    return {
      status,
      connected: false,
      ...(error ? { lastError: error } : {}),
      accountCount: 0,
      accounts: [],
      source: 'api-token'
    }
  }

  private readSelection(): string | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.settingsFile, 'utf8'))
      const row = object(parsed)
      return row && typeof row.selectedAccountId === 'string' && /^act_\d+$/.test(row.selectedAccountId) ? row.selectedAccountId : undefined
    } catch { return undefined }
  }

  private writeSelection(accountId: string | undefined): void {
    try {
      if (!accountId) { rmSync(this.settingsFile, { force: true }); return }
      mkdirSync(path.dirname(this.settingsFile), { recursive: true })
      const temp = `${this.settingsFile}.tmp`
      writeFileSync(temp, JSON.stringify({ selectedAccountId: accountId }), { mode: 0o600 })
      renameSync(temp, this.settingsFile)
    } catch { /* selection is a convenience; never block connection on it */ }
  }

  private async request(url: string, token: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    const init: RequestInit = {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: combined
    }
    let response: Response
    try {
      const fetcher = await this.fetcherFor(url)
      response = await fetcher(url, init)
    } catch {
      throw new MetaTokenError('network', '无法连接 Meta Graph API，请检查网络或代理后重试。')
    }
    let text = ''
    try { text = await response.text() } catch { /* ignore body errors */ }
    let parsed: unknown
    let parsedOk = false
    try { parsed = JSON.parse(text); parsedOk = true } catch { /* non-JSON response */ }
    const payload = object(parsed) ?? {}
    if (!response.ok || payload.error !== undefined) throw classifyGraphError(response.status, payload.error)
    if (!parsedOk || !object(parsed)) {
      throw new MetaTokenError('network', 'Meta API 返回了无法识别的内容，请检查网络或代理后重试。')
    }
    return payload
  }

  private buildUrl(pathname: string, query: Record<string, string | undefined> = {}): string {
    const url = new URL(`${GRAPH_ROOT}${pathname}`)
    for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, value)
    return url.href
  }

  /**
   * Narrow read-only capability for Main-side Meta query tools. The token stays
   * inside Main; callers can only issue GETs to graph.facebook.com/v27.0.
   */
  async withReadAccess<T>(read: (access: {
    token: string
    accounts: MetaAdsTokenAccount[]
    selectedAccountId?: string
    graph: (pathname: string, query?: Record<string, string | undefined>, signal?: AbortSignal) => Promise<Record<string, unknown>>
    graphNext: (next: unknown, signal?: AbortSignal) => Promise<Record<string, unknown> | undefined>
  }) => Promise<T>): Promise<T | undefined> {
    await this.initialize()
    if (!this.snapshot.connected) return undefined
    let token: string | null
    try { token = await this.storedToken() } catch { return undefined }
    if (!token) return undefined
    const activeToken = token
    const accounts = this.snapshot.accounts
    const markAuthFailure = async (error: unknown): Promise<never> => {
      if (error instanceof MetaTokenError && (error.code === 'expired' || error.code === 'invalid')) {
        const current = await this.storedToken().catch(() => null)
        if (current === activeToken && this.snapshot.connected) {
          this.snapshot = this.emptySnapshot('failed', error.message)
        }
      }
      throw error
    }
    const graph = (pathname: string, query: Record<string, string | undefined> = {}, signal?: AbortSignal) =>
      this.request(this.buildUrl(pathname, query), activeToken, signal).catch(markAuthFailure)
    const graphNext = async (next: unknown, signal?: AbortSignal) => {
      const url = safeNextPage(next)
      if (!url) return undefined
      return this.request(url, activeToken, signal).catch(markAuthFailure)
    }
    return read({ token, accounts, selectedAccountId: this.snapshot.selectedAccountId, graph, graphNext })
  }

  private async listAccounts(token: string): Promise<MetaAdsTokenAccount[]> {
    const seen = new Map<string, MetaAdsTokenAccount>()
    let next: string | null = `${GRAPH_ROOT}/me/adaccounts?fields=id,name,account_status,currency,timezone_name&limit=100`
    for (let page = 0; page < MAX_ACCOUNT_PAGES && next && seen.size < MAX_ACCOUNTS; page++) {
      const data = await this.request(next, token)
      for (const row of Array.isArray(data.data) ? data.data : []) {
        const account = toAccount(row)
        if (account && !seen.has(account.id)) seen.set(account.id, account)
        if (seen.size >= MAX_ACCOUNTS) break
      }
      next = safeNextPage(object(data.paging)?.next)
    }
    return [...seen.values()]
  }

  private async verify(token: string, preferredAccountId?: string): Promise<{ accounts: MetaAdsTokenAccount[]; selectedAccountId: string }> {
    await this.request(`${GRAPH_ROOT}/me?fields=id,name`, token)
    // Business System User tokens (the recommended kind) may not expose /me/permissions;
    // only reject early when the endpoint answers with a non-empty list lacking ads_read.
    const granted = new Set<string>()
    try {
      const permissions = await this.request(`${GRAPH_ROOT}/me/permissions`, token)
      for (const row of Array.isArray(permissions.data) ? permissions.data : []) {
        const item = object(row)
        if (item && item.status === 'granted' && typeof item.permission === 'string') granted.add(item.permission)
      }
    } catch (error) {
      if (error instanceof MetaTokenError && (error.code === 'expired' || error.code === 'invalid' || error.code === 'network')) throw error
    }
    if (granted.size > 0 && !granted.has('ads_read') && !granted.has('ads_management')) {
      throw new MetaTokenError('permission', ADS_READ_MESSAGE)
    }
    const accounts = await this.listAccounts(token)
    if (!accounts.length) {
      throw new MetaTokenError('empty', 'Token 有效，但没有可访问的广告账户。请确认该 Token 对广告账户有 ads_read 权限。')
    }
    const activeFirst = [...accounts].sort((a, b) => Number(b.status === 'ACTIVE') - Number(a.status === 'ACTIVE') || a.name.localeCompare(b.name))
    const preferred = preferredAccountId ? activeFirst.find(account => account.id === preferredAccountId) : undefined
    const candidates = preferred ? [preferred, ...activeFirst.filter(account => account.id !== preferred.id)] : activeFirst
    let lastError: MetaTokenError | undefined
    for (const account of candidates.slice(0, 5)) {
      try {
        // Real read check: confirms ads_read can actually query insights for this account.
        await this.request(`${GRAPH_ROOT}/${account.id}/insights?fields=spend&date_preset=last_7d&limit=1`, token)
        return { accounts: activeFirst, selectedAccountId: account.id }
      } catch (error) {
        const failure = error instanceof MetaTokenError ? error : new MetaTokenError('api', '读取广告投放数据失败，请稍后重试。')
        if (failure.code === 'expired' || failure.code === 'invalid' || failure.code === 'network') throw failure
        lastError = failure
      }
    }
    throw lastError ?? new MetaTokenError('api', '无法读取该 Token 下广告账户的投放数据。')
  }

  private connectedSnapshot(accounts: MetaAdsTokenAccount[], selectedAccountId: string): MetaAdsTokenSnapshot {
    return {
      status: 'connected',
      connected: true,
      lastConnectedAt: this.now(),
      accountCount: accounts.length,
      accounts,
      selectedAccountId,
      source: 'api-token'
    }
  }

  private async storedToken(retryOnFailure = false): Promise<string | null> {
    try {
      const credentials = await this.store.load()
      return credentials?.accessToken || null
    } catch (error) {
      if (retryOnFailure && error instanceof TikTokCredentialStorageError) {
        // Explicit user action (Verify again): clear the store's latched failure and retry once.
        try { return (await this.store.retry())?.accessToken || null } catch { /* reported below */ }
      }
      if (error instanceof TikTokCredentialStorageError) throw new MetaTokenError('storage', '安全凭据存储不可用，请重试。')
      throw error
    }
  }

  /** Save after an explicit user connect; retries once past a transiently latched storage failure. */
  private async saveCredentials(token: string): Promise<void> {
    const credentials = { clientId: CREDENTIAL_CLIENT_ID, accessToken: token, scope: 'ads_read' }
    try {
      await this.store.save(credentials)
    } catch (error) {
      if (!(error instanceof TikTokCredentialStorageError)) throw error
      const epoch = this.store.sharedStorageBlockedEpoch()
      try { await this.store.retry(epoch) } catch { /* the save below reports the failure */ }
      await this.store.save(credentials, { retryNewAuthorizationEpoch: epoch })
    }
  }

  private async initialize(): Promise<void> {
    if (this.initialized) return
    if (this.initializing) return this.initializing
    const pending = (async () => {
      const startGeneration = this.generation
      try {
        const token = await this.storedToken()
        if (startGeneration !== this.generation) return
        if (!token) { this.snapshot = this.emptySnapshot(); this.initialized = true; return }
        this.snapshot = { ...this.emptySnapshot('connecting'), accounts: [] }
        try {
          const result = await this.verify(token, this.readSelection())
          if (startGeneration === this.generation) {
            this.selectedAccountId = result.selectedAccountId
            this.snapshot = this.connectedSnapshot(result.accounts, result.selectedAccountId)
          }
        } catch (error) {
          if (startGeneration === this.generation) {
            const message = error instanceof MetaTokenError ? error.message : 'Token 验证失败，请重新连接。'
            this.snapshot = this.emptySnapshot('failed', message)
            this.selectedAccountId = undefined
          }
        }
        this.initialized = true
      } catch (error) {
        if (startGeneration === this.generation) {
          this.snapshot = this.emptySnapshot('failed', error instanceof MetaTokenError ? error.message : '无法读取本地凭据，请重试。')
          this.initialized = true
        }
      }
    })()
    this.initializing = pending
    try { await pending } finally { if (this.initializing === pending) this.initializing = null }
  }

  async getSnapshot(): Promise<MetaAdsTokenSnapshot> {
    await this.initialize()
    return this.snapshot
  }

  /** Paste-token connect: validates against Graph API, then stores the token encrypted. */
  async connect(rawToken: unknown): Promise<MetaAdsTokenSnapshot> {
    const token = typeof rawToken === 'string' ? rawToken.trim() : ''
    if (!token) return { ...this.snapshot, lastError: '请粘贴 Meta Access Token。' }
    if (token.length > TOKEN_MAX_LENGTH) return { ...this.snapshot, lastError: 'Access Token 过长，请确认复制的是完整 Token。' }
    const generation = ++this.generation
    this.initialized = true
    this.snapshot = { ...this.snapshot, status: 'connecting', connected: false, lastError: undefined }
    try {
      const result = await this.verify(token, this.selectedAccountId ?? this.readSelection())
      if (generation !== this.generation) return this.snapshot
      try {
        await this.saveCredentials(token)
      } catch (error) {
        const message = error instanceof TikTokCredentialStorageError ? '安全凭据存储不可用，请重试。' : '无法保存凭据，请检查本机存储权限后重试。'
        this.snapshot = this.emptySnapshot('failed', message)
        return this.snapshot
      }
      this.selectedAccountId = result.selectedAccountId
      this.writeSelection(result.selectedAccountId)
      this.initialized = true
      this.snapshot = this.connectedSnapshot(result.accounts, result.selectedAccountId)
      return this.snapshot
    } catch (error) {
      if (generation !== this.generation) return this.snapshot
      const message = error instanceof MetaTokenError ? error.message : 'Token 验证失败，请检查后重试。'
      this.snapshot = this.emptySnapshot('failed', message)
      return this.snapshot
    }
  }

  async refresh(): Promise<MetaAdsTokenSnapshot> {
    const generation = ++this.generation
    this.initialized = true
    try {
      const token = await this.storedToken(true)
      if (!token) { this.snapshot = this.emptySnapshot(); this.initialized = true; return this.snapshot }
      this.snapshot = { ...this.emptySnapshot('connecting'), accounts: [] }
      const result = await this.verify(token, this.selectedAccountId ?? this.readSelection())
      if (generation !== this.generation) return this.snapshot
      this.selectedAccountId = result.selectedAccountId
      this.writeSelection(result.selectedAccountId)
      this.snapshot = this.connectedSnapshot(result.accounts, result.selectedAccountId)
      this.initialized = true
      return this.snapshot
    } catch (error) {
      if (generation !== this.generation) return this.snapshot
      const message = error instanceof MetaTokenError ? error.message : 'Token 验证失败，请重新连接。'
      this.snapshot = this.emptySnapshot('failed', message)
      this.initialized = true
      return this.snapshot
    }
  }

  async disconnect(): Promise<MetaAdsTokenSnapshot> {
    ++this.generation
    try {
      await this.store.clear()
    } catch {
      // Never report disconnected while the token still sits on disk; it would reconnect on next launch.
      return { ...this.snapshot, lastError: '无法移除本地保存的 Token，请重试。' }
    }
    this.selectedAccountId = undefined
    this.writeSelection(undefined)
    this.snapshot = this.emptySnapshot()
    this.initialized = true
    return this.snapshot
  }

  async selectAccount(rawAccountId: unknown): Promise<MetaAdsTokenSnapshot> {
    const accountId = typeof rawAccountId === 'string' ? rawAccountId : ''
    if (!this.snapshot.connected || !this.snapshot.accounts.some(account => account.id === accountId)) {
      return { ...this.snapshot, lastError: '请选择已连接 Token 下的广告账户。' }
    }
    this.selectedAccountId = accountId
    this.writeSelection(accountId)
    this.snapshot = { ...this.snapshot, selectedAccountId: accountId, lastError: undefined }
    return this.snapshot
  }
}
