import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TikTokStoredCredentials } from '../tiktok/TikTokCredentialStore'
import { TikTokCredentialStorageError } from '../tiktok/tiktokCredentialStorageError'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/synthetic-meta-token-test' } }))

import { META_GRAPH_ORIGIN, META_GRAPH_VERSION, MetaAdsTokenConnectionManager } from './MetaAdsTokenConnection'

const ROOT = `${META_GRAPH_ORIGIN}/${META_GRAPH_VERSION}`
const BASE_PATH = `/${META_GRAPH_VERSION}`
const roots: string[] = []

afterEach(() => {
  while (roots.length) {
    const dir = roots.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function fixture(handler: (url: URL, auth: string | null) => Response | undefined, storedToken?: string, selectedAccountId?: string) {
  const dir = mkdtempSync(path.join(tmpdir(), 'meta-token-'))
  roots.push(dir)
  let credentials: TikTokStoredCredentials | null = storedToken
    ? { clientId: 'meta-marketing-api-token', accessToken: storedToken, scope: 'ads_read', savedAt: 1 }
    : null
  const store = {
    load: vi.fn(async () => credentials),
    save: vi.fn(async (value: Omit<TikTokStoredCredentials, 'savedAt'>) => { credentials = { ...value, savedAt: 1 } }),
    clear: vi.fn(async () => { credentials = null }),
    retry: vi.fn(async () => credentials),
    sharedStorageBlockedEpoch: () => null
  }
  const settingsFile = path.join(dir, 'settings.json')
  if (selectedAccountId) writeFileSync(settingsFile, JSON.stringify({ selectedAccountId }))
  const calls: Array<{ url: URL; auth: string | null }> = []
  const fetcher = async (url: string, init?: RequestInit) => {
    const parsed = new URL(url)
    const auth = new Headers(init?.headers).get('authorization')
    calls.push({ url: parsed, auth })
    const response = handler(parsed, auth)
    if (!response) throw new Error('unexpected URL ' + parsed.pathname)
    return response
  }
  const manager = new MetaAdsTokenConnectionManager({
    credentialStore: store,
    settingsFile,
    fetcherFor: async () => fetcher,
    now: () => 1_700_000_000_000
  })
  return { manager, store, calls, settingsFile, saved: () => credentials }
}

function defaultHandler(overrides: { permissions?: unknown; accounts?: unknown[]; fail?: Response } = {}) {
  return (url: URL, auth: string | null): Response | undefined => {
    if (auth !== 'Bearer synthetic-token') return json({ error: { code: 190, message: 'Invalid OAuth access token.' } }, 401)
    if (url.pathname === `${BASE_PATH}/me`) return json({ id: 'synthetic-user', name: 'Synthetic User' })
    if (url.pathname === `${BASE_PATH}/me/permissions`) return json(overrides.permissions ?? { data: [{ permission: 'ads_read', status: 'granted' }] })
    if (url.pathname === `${BASE_PATH}/me/adaccounts`) {
      return json({ data: overrides.accounts ?? [
        { id: 'act_200', name: 'Disabled Account', account_status: 2, currency: 'USD', timezone_name: 'Asia/Manila' },
        { id: 'act_100', name: 'Main Account', account_status: 1, currency: 'USD', timezone_name: 'Asia/Manila' }
      ] })
    }
    if (/^\/v27\.0\/act_\d+\/insights$/.test(url.pathname)) return json({ data: [{ spend: '12.34' }] })
    return undefined
  }
}

describe('MetaAdsTokenConnectionManager', () => {
  it('validates the pasted token, discovers accounts and keeps the token out of the snapshot', async () => {
    const f = fixture(defaultHandler())
    const snapshot = await f.manager.connect('  synthetic-token  ')
    expect(snapshot).toMatchObject({
      status: 'connected',
      connected: true,
      accountCount: 2,
      selectedAccountId: 'act_100',
      lastConnectedAt: 1_700_000_000_000,
      source: 'api-token'
    })
    expect(snapshot.accounts.map(account => account.id)).toEqual(['act_100', 'act_200'])
    expect(snapshot.accounts[0]).toMatchObject({ name: 'Main Account', status: 'ACTIVE', currency: 'USD', timezoneName: 'Asia/Manila' })
    expect(f.saved()?.accessToken).toBe('synthetic-token')
    expect(f.store.save).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(snapshot)).not.toContain('synthetic-token')
    expect(f.calls.map(call => call.url.pathname)).toContain(`${BASE_PATH}/act_100/insights`)
    expect(f.calls.every(call => call.auth === 'Bearer synthetic-token')).toBe(true)
    expect(JSON.parse(readFileSync(f.settingsFile, 'utf8'))).toEqual({ selectedAccountId: 'act_100' })
  })

  it('reports an expired or invalid token without saving it', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-token-'))
    roots.push(dir)
    const store = {
      load: vi.fn(async () => null), save: vi.fn(async () => undefined), clear: vi.fn(async () => undefined),
      retry: vi.fn(async () => null), sharedStorageBlockedEpoch: () => null
    }
    const manager = new MetaAdsTokenConnectionManager({
      credentialStore: store,
      settingsFile: path.join(dir, 'settings.json'),
      fetcherFor: async () => async () => json({ error: { code: 190, error_subcode: 463, message: 'Error validating access token: Session has expired.' } }, 401)
    })
    const snapshot = await manager.connect('expired-token')
    expect(snapshot.connected).toBe(false)
    expect(snapshot.status).toBe('failed')
    expect(snapshot.lastError).toContain('过期')
    expect(store.save).not.toHaveBeenCalled()
    // The failed state survives a later status read instead of reverting to a blank disconnected form.
    expect(await manager.getSnapshot()).toMatchObject({ status: 'failed', connected: false })
  })

  it('marks a connected token failed in memory when a later Graph read reports expiry, keeping stored credentials', async () => {
    let expired = false
    const f = fixture((url, auth) => {
      if (expired) return json({ error: { code: 190, error_subcode: 463, message: 'Session has expired.' } }, 401)
      return defaultHandler()(url, auth)
    }, 'synthetic-token')
    await f.manager.connect('synthetic-token')
    expect((await f.manager.getSnapshot()).connected).toBe(true)
    expired = true
    await expect(f.manager.withReadAccess(async ({ graph }) => graph('/act_100/insights', {}))).rejects.toMatchObject({ code: 'expired' })
    expect(await f.manager.getSnapshot()).toMatchObject({ connected: false, status: 'failed' })
    expect(f.saved()?.accessToken).toBe('synthetic-token')
  })

  it('requires ads_read and refuses tokens without accessible ad accounts', async () => {
    const noPermission = fixture(defaultHandler({ permissions: { data: [{ permission: 'public_profile', status: 'granted' }] } }))
    expect((await noPermission.manager.connect('synthetic-token')).lastError).toContain('ads_read')

    const noAccounts = fixture(defaultHandler({ accounts: [] }))
    expect((await noAccounts.manager.connect('synthetic-token')).lastError).toContain('没有可访问的广告账户')
  })

  it('follows pagination on the Graph origin and strips access_token from next URLs', async () => {
    let page = 0
    const base = defaultHandler()
    const f = fixture((url, auth) => {
      if (url.pathname === `${BASE_PATH}/me/adaccounts`) {
        page++
        if (page === 1) return json({
          data: [{ id: 'act_100', name: 'Main Account', account_status: 1 }],
          paging: { next: `${ROOT}/me/adaccounts?fields=id,name,account_status&limit=100&after=page2&access_token=leaked-token` }
        })
        return json({ data: [{ id: 'act_300', name: 'Second Page', account_status: 1 }] })
      }
      return base(url, auth)
    })
    const snapshot = await f.manager.connect('synthetic-token')
    expect(snapshot.accounts.map(account => account.id)).toEqual(['act_100', 'act_300'])
    const paged = f.calls.filter(call => call.url.pathname === `${BASE_PATH}/me/adaccounts`)
    expect(paged).toHaveLength(2)
    expect(paged[1].url.searchParams.get('after')).toBe('page2')
    expect(paged[1].url.searchParams.get('access_token')).toBeNull()
    expect(paged[1].auth).toBe('Bearer synthetic-token')
  })

  it('ignores paging links that leave the default Graph origin', async () => {
    let pages = 0
    const base = defaultHandler()
    const f = fixture((url, auth) => {
      if (url.pathname === `${BASE_PATH}/me/adaccounts`) {
        pages += 1
        return json({
          data: [{ id: 'act_100', name: 'Main Account', account_status: 1 }],
          paging: { next: 'https://graph.facebook.com:8443/v27.0/me/adaccounts?after=page2' }
        })
      }
      return base(url, auth)
    })
    const snapshot = await f.manager.connect('synthetic-token')
    expect(snapshot.accounts.map(account => account.id)).toEqual(['act_100'])
    expect(pages).toBe(1)
    expect(f.calls.some(call => call.url.port !== '')).toBe(false)
  })

  it('accepts tokens whose /me/permissions is empty or unsupported when the account probe succeeds', async () => {
    const empty = fixture(defaultHandler({ permissions: { data: [] } }))
    expect((await empty.manager.connect('synthetic-token')).connected).toBe(true)

    const base = defaultHandler()
    const unsupported = fixture((url, auth) => {
      if (url.pathname === `${BASE_PATH}/me/permissions`) return json({ error: { code: 100, message: 'Unsupported get request.' } }, 400)
      return base(url, auth)
    })
    expect((await unsupported.manager.connect('synthetic-token')).connected).toBe(true)
  })

  it('keeps probing other accounts when one account cannot read insights', async () => {
    const base = defaultHandler({
      accounts: [
        { id: 'act_100', name: 'A Blocked', account_status: 1 },
        { id: 'act_150', name: 'B Readable', account_status: 1 }
      ]
    })
    const f = fixture((url, auth) => {
      if (url.pathname === `${BASE_PATH}/act_100/insights`) return json({ error: { code: 200, message: '(#200) Requires ads_read permission' } }, 403)
      return base(url, auth)
    })
    const snapshot = await f.manager.connect('synthetic-token')
    expect(snapshot.connected).toBe(true)
    expect(snapshot.selectedAccountId).toBe('act_150')
  })

  it('treats a non-JSON success response as a network error instead of empty data', async () => {
    const f = fixture(() => new Response('<html>captive portal</html>', { status: 200, headers: { 'content-type': 'text/html' } }))
    const snapshot = await f.manager.connect('synthetic-token')
    expect(snapshot.connected).toBe(false)
    expect(snapshot.lastError).toContain('无法识别')
  })

  it('retries once past a latched credential storage failure on explicit connect', async () => {
    const f = fixture(defaultHandler())
    f.store.save.mockRejectedValueOnce(new TikTokCredentialStorageError())
    const snapshot = await f.manager.connect('synthetic-token')
    expect(snapshot.connected).toBe(true)
    expect(f.store.retry).toHaveBeenCalledTimes(1)
    expect(f.store.save).toHaveBeenCalledTimes(2)
  })

  it('does not report disconnected while the stored token still exists', async () => {
    const f = fixture(defaultHandler(), 'synthetic-token')
    await f.manager.getSnapshot()
    f.store.clear.mockRejectedValueOnce(new Error('locked'))
    const result = await f.manager.disconnect()
    expect(result.connected).toBe(true)
    expect(result.lastError).toContain('无法移除')
    expect(f.saved()?.accessToken).toBe('synthetic-token')
  })

  it('restores a stored token on startup and supports changing the default account and disconnect', async () => {
    const f = fixture(defaultHandler(), 'synthetic-token', 'act_200')
    const restored = await f.manager.getSnapshot()
    expect(restored).toMatchObject({ connected: true, selectedAccountId: 'act_200', accountCount: 2 })
    const selected = await f.manager.selectAccount('act_100')
    expect(selected.selectedAccountId).toBe('act_100')
    expect(JSON.parse(readFileSync(f.settingsFile, 'utf8'))).toEqual({ selectedAccountId: 'act_100' })
    const disconnected = await f.manager.disconnect()
    expect(disconnected).toMatchObject({ connected: false, status: 'disconnected', accounts: [], accountCount: 0 })
    expect(f.store.clear).toHaveBeenCalledTimes(1)
    expect(f.saved()).toBeNull()
  })
})
