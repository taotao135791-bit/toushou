import { app, BrowserWindow, shell } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { IPC_CHANNELS } from '../../../shared/constants'
import type { MetaAdsConnectionSnapshot } from '../../../shared/connections'
import { fetchCodexMetaAccounts } from './CodexMetaAccounts'
import { failure, isFailure, object, readMetaPayload, withCodexAppServer, withCodexMetaReader } from './CodexMetaClient'
import { invalidateBoardRefreshSource } from '../../boardRefresh'

const META_ADS_DEFINITION = { id: 'meta-ads', kind: 'oauth' as const, label: 'Meta Ads', description: '通过 Meta 官方 Ads MCP 只读查询广告账户和表现。', capabilities: ['mcp'] }
const META_SETUP = 'https://www.facebook.com/business/help/1456422242197840'
const CLI_SETUP = 'https://developers.openai.com/codex/cli'
const marker = () => path.join(app.getPath('userData'), 'codex-meta-link')
const initial = (): MetaAdsConnectionSnapshot => ({ definition: META_ADS_DEFINITION, connected: false, status: 'disconnected', source: 'codex' })
let snapshot = initial()
let operation: { controller: AbortController; promise: Promise<MetaAdsConnectionSnapshot> } | undefined
let checkedAt = 0
const STATUS_RECHECK_INTERVAL = 5 * 60_000

function linkage(): string | null {
  try { return readFileSync(marker(), 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export function isCodexMetaDisabled(): boolean { return linkage() === 'disabled' }

function publish(value: Partial<MetaAdsConnectionSnapshot>) {
  snapshot = { ...initial(), ...value }
  for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send(IPC_CHANNELS.META_ADS_STATUS, snapshot)
  return snapshot
}

function setupFailure(setup: 'install' | 'update', navigate: boolean) {
  if (navigate) void shell.openExternal(CLI_SETUP).catch(() => {})
  let lastError = setup === 'install' ? '请先安装 Codex CLI，安装后回到投手再点连接。' : '当前 Codex CLI 不支持 Meta 读数接口。请更新后重试。'
  if (process.platform === 'win32') lastError = setup === 'install'
    ? '未找到投手可用的连接组件。请按官方指引安装 Windows 版 Codex CLI，再回到投手重试。'
    : '检测到的组件无法完成 Meta 连接。请更新 ChatGPT 桌面版，或安装兼容的 Windows 版 Codex CLI 后重试。'
  return publish({ status: 'needs_attention', setup, lastError })
}

function authorizationUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 16_384) return null
  try {
    const url = new URL(value)
    return url.origin === 'https://auth.openai.com' && !url.username && !url.password ? url.href : null
  } catch { return null }
}

async function ensureChatGptSession(signal: AbortSignal, interactive: boolean) {
  return withCodexAppServer(async request => {
    const authenticated = async () => object(object(await request('account/read', { refreshToken: false }))?.account)?.type === 'chatgpt'
    if (await authenticated()) return 'ready' as const
    if (!interactive) return 'sign_in' as const
    const login = object(await request('account/login/start', { type: 'chatgpt' }))
    const url = authorizationUrl(login?.authUrl)
    if (!url) return failure('cli_incompatible')
    if (signal.aborted) return failure('query_failed')
    publish({ status: 'waiting_for_user', setup: 'chatgpt', authorizationUrl: url })
    await shell.openExternal(url)
    while (!signal.aborted) {
      await sleep(2000, undefined, { signal })
      if (await authenticated()) return 'ready' as const
    }
    return failure('query_failed')
  }, { signal, timeoutMs: interactive ? 180_000 : 12_000 })
}

function verify(interactive: boolean) {
  if (operation) return operation.promise
  const controller = new AbortController()
  const { signal } = controller
  const waitingForMeta = snapshot.setup === 'meta'
  if (interactive || !snapshot.connected) publish({ status: 'connecting' })
  const promise = (async () => {
    const login = await ensureChatGptSession(signal, interactive)
    if (signal.aborted) return snapshot
    if (isFailure(login)) {
      if (login.code === 'cli_missing' || login.code === 'cli_incompatible') return setupFailure(login.code === 'cli_missing' ? 'install' : 'update', interactive)
      return publish({ status: 'needs_attention', lastError: login.code === 'timeout' ? '登录验证超时，请重试。' : '无法检查 ChatGPT 登录，请重试。' })
    }
    if (login === 'sign_in') return publish({ status: 'needs_attention', setup: 'chatgpt', lastError: '请点击连接并登录 ChatGPT。' })
    const result = await withCodexMetaReader(async call => {
      const list = await fetchCodexMetaAccounts(call)
      if (isFailure(list)) return list
      const fields = readMetaPayload(await call('ads_get_field_context', { field_names: ['amount_spent', 'ctr'] }))
      if (isFailure(fields)) return fields
      if (!Array.isArray(fields.fields) || !fields.fields.length) return failure('cli_incompatible')
      return list
    }, { signal })
    if (signal.aborted) return snapshot
    if (isFailure(result)) {
      if (result.code === 'cli_missing' || result.code === 'cli_incompatible') return setupFailure(result.code === 'cli_missing' ? 'install' : 'update', interactive)
      if (result.code === 'connection_unavailable' || waitingForMeta) {
        const value = publish({ status: 'waiting_for_user', setup: 'meta', authorizationUrl: META_SETUP,
          lastError: '请按官方页面完成 Meta Ads 授权，然后回到投手点击重新检查。' })
        if (interactive && !waitingForMeta) void shell.openExternal(META_SETUP).catch(() => {})
        return value
      }
      return publish({ status: 'needs_attention', lastError: '暂时无法验证 Meta 账户，请检查网络和授权后重试。' })
    }
    const accountCount = result.accounts.filter(account => account.queryable === true).length
    if (!accountCount) return publish({ status: 'needs_attention', lastError: '已连接 Meta，当前没有可查询的广告账户。请确认广告账户访问权限。' })
    writeFileSync(marker(), 'connected', { mode: 0o600 })
    checkedAt = Date.now()
    return publish({ connected: true, status: 'connected', accountCount, lastConnectedAt: checkedAt })
  })().catch(() => signal.aborted ? snapshot : publish({ status: 'needs_attention', lastError: '连接检查未完成，请重试。' }))
    .finally(() => {
      if (operation?.controller !== controller) return
      checkedAt = Date.now()
      operation = undefined
    })
  operation = { controller, promise }
  return promise
}

export function getCodexMetaConnectionStatus() {
  if (operation) return snapshot.connected ? Promise.resolve(snapshot) : operation.promise
  if (snapshot.setup === 'meta') return verify(false)
  if (linkage() === 'connected' && Date.now() - checkedAt >= STATUS_RECHECK_INTERVAL) {
    const previous = snapshot
    const result = verify(false)
    return previous.connected ? Promise.resolve(previous) : result
  }
  return Promise.resolve(snapshot)
}

export function beginCodexMetaConnection() { return verify(true) }

export function cancelCodexMetaConnection() {
  operation?.controller.abort()
  operation = undefined
  return publish({})
}

export function disconnectCodexMetaConnection() {
  writeFileSync(marker(), 'disabled', { mode: 0o600 })
  invalidateBoardRefreshSource('meta')
  return cancelCodexMetaConnection()
}

export async function openCodexMetaAuthorizationUrl(url: string) {
  if (snapshot.authorizationUrl !== url || (url !== META_SETUP && !authorizationUrl(url))) return false
  await shell.openExternal(url)
  return true
}
