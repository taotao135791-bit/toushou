import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// No real network, no real keychain, no windows — fetch/openExternal are
// injected fakes and electron is stubbed with temp dirs.
const paths = vi.hoisted(() => ({ documents: '', userData: '' }))
const proxyFixture = vi.hoisted(() => ({
  sessions: new Map<string, { setProxy: ReturnType<typeof vi.fn>; fetch: ReturnType<typeof vi.fn>; resolveProxy: ReturnType<typeof vi.fn> }>(),
  failNext: false,
  systemRoute: 'DIRECT',
  fetchImpl: undefined as TikTokFetch | undefined
}))

vi.mock('electron', () => ({
  app: { getPath: (key: string) => paths[key as keyof typeof paths] ?? '/tmp/toushou-tiktok-fallback' },
  BrowserWindow: { getAllWindows: () => [] },
  session: { fromPartition: (partition: string) => {
    let existing = proxyFixture.sessions.get(partition)
    if (!existing) {
      existing = {
        setProxy: vi.fn(async () => { if (proxyFixture.failNext) { proxyFixture.failNext = false; throw new Error('proxy setup failed') } }),
        fetch: vi.fn((url: string, init?: RequestInit) => proxyFixture.fetchImpl?.(url, init) ?? Promise.resolve(new Response('ok'))),
        resolveProxy: vi.fn(async () => proxyFixture.systemRoute)
      }
      proxyFixture.sessions.set(partition, existing)
    }
    return existing
  } },
  shell: { openExternal: vi.fn() }
}))

import { TikTokAdsConnectionManager, TikTokFetch } from './TikTokAdsConnectionManager'
import { TikTokCredentialStore } from './TikTokCredentialStore'
import { TIKTOK_ADS_SKILL_FILE_NAME, TIKTOK_ADS_SKILL_MARKDOWN } from './tiktokAdsSkill'
import { SecureStorageCoordinator } from '../secureStorageCoordinator'

const ISSUER = 'https://business-api.tiktok.com/open_mcp/tt-ads-mcp-layer/oauth'
const OFFICIAL_MCP = 'https://business-api.tiktok.com/open_mcp/tt-ads-mcp-layer'

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

interface FetchLogEntry {
  url: string
  init?: RequestInit
}

function makeFetch(plan: {
  register?: () => Response
  token?: (body: string) => Response
  discoveryFail?: boolean
}): { fetch: TikTokFetch; log: FetchLogEntry[] } {
  const log: FetchLogEntry[] = []
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    log.push({ url, init })
    if (plan.discoveryFail && url.includes('.well-known/oauth-protected-resource')) {
      return jsonResponse({ error: 'not_found' }, 404)
    }
    if (url.includes('.well-known/oauth-protected-resource')) {
      return jsonResponse({ authorization_servers: [ISSUER], scopes_supported: ['mcp:tt4b'] })
    }
    if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
      return jsonResponse({
        issuer: ISSUER,
        authorization_endpoint: 'https://business-api.tiktok.com/portal/mcp-tt4b-authorize',
        token_endpoint: `${ISSUER}/token`,
        registration_endpoint: `${ISSUER}/register`,
        scopes_supported: ['mcp:tt4b'],
        grant_types_supported: ['authorization_code', 'refresh_token']
      })
    }
    if (url === `${ISSUER}/register`) {
      return plan.register ? plan.register() : jsonResponse({ client_id: 'client-1' })
    }
    if (url === `${ISSUER}/token`) {
      return plan.token
        ? plan.token(String(init?.body ?? ''))
        : jsonResponse({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, scope: 'mcp:tt4b' })
    }
    return jsonResponse({ error: 'unexpected' }, 500)
  }
  return { fetch, log }
}

async function driveCallback(authorizeUrl: string, overrides: { state?: string } = {}): Promise<Response> {
  const url = new URL(authorizeUrl)
  const port = Number(new URL(url.searchParams.get('redirect_uri') ?? '').port)
  const state = overrides.state ?? url.searchParams.get('state') ?? ''
  const query = new URLSearchParams({ code: 'auth-code-1', state })
  return fetch(`http://127.0.0.1:${port}/callback?${query.toString()}`)
}

let tempDirs: string[] = []

beforeEach(async () => {
  proxyFixture.sessions.clear()
  proxyFixture.failNext = false
  proxyFixture.systemRoute = 'DIRECT'
  proxyFixture.fetchImpl = undefined
  paths.documents = await mkdtemp(path.join(os.tmpdir(), 'toushou-tt-docs-'))
  paths.userData = await mkdtemp(path.join(os.tmpdir(), 'toushou-tt-user-'))
  tempDirs = [paths.documents, paths.userData]
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
  tempDirs = []
})

function makeManager(options: {
  fetch?: TikTokFetch
  now?: () => number
}): { manager: TikTokAdsConnectionManager; openedUrls: string[] } {
  const openedUrls: string[] = []
  const manager = new TikTokAdsConnectionManager({
    credentialStore: new TikTokCredentialStore({
      filePath: path.join(paths.userData, 'tiktok-creds.bin'),
      backend: fakeBackend()
    }),
    mcpPaths: {
      mcpJson: path.join(paths.userData, 'mcp.json'),
      registry: path.join(paths.userData, 'mcp-registry.json')
    },
    fetchImpl: options.fetch,
    openExternal: async (url) => {
      openedUrls.push(url)
    },
    now: options.now ?? Date.now
  })
  return { manager, openedUrls }
}

function fakeBackend() {
  let envelope = ''
  return {
    isAvailable: () => true,
    encrypt: (value: string) => {
      envelope = `enc:${Buffer.from(value).toString('base64')}`
      return Buffer.from(envelope)
    },
    decrypt: (value: Buffer) => Buffer.from(value.toString('utf-8').replace(/^enc:/, ''), 'base64').toString('utf-8')
  }
}

function makeMacCredentialStore(filePath: string): TikTokCredentialStore {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  try {
    return new TikTokCredentialStore({ filePath })
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
}

describe('TikTokAdsConnectionManager connect flow', () => {
  it('saves a first user OAuth grant when another store had locked shared secure storage', async () => {
    const coordinator = new SecureStorageCoordinator()
    const backend = fakeBackend()
    expect(() => coordinator.decrypt({ ...backend, decrypt: () => { throw new Error('locked') } }, Buffer.from('fake'))).toThrow()
    const store = new TikTokCredentialStore({ filePath: path.join(paths.userData, 'fresh.bin'), backend, coordinator })
    const { fetch } = makeFetch({})
    let opened = ''
    const manager = new TikTokAdsConnectionManager({ credentialStore: store, fetchImpl: fetch, openExternal: async (url) => { opened = url }, mcpPaths: { mcpJson: path.join(paths.userData, 'mcp.json'), registry: path.join(paths.userData, 'mcp-registry.json') } })
    expect((await manager.begin()).status).toBe('waiting_for_user')
    await driveCallback(opened)
    await vi.waitFor(() => expect(manager.getSnapshot().status).toBe('connected'))
    expect(coordinator.isBlocked()).toBe(false)
    expect((await store.load())?.accessToken).toBe('at-1')
    await manager.disconnect()
  })

  it('does not retry a new failure after the original shared failure was resolved', async () => {
    const coordinator = new SecureStorageCoordinator()
    const base = fakeBackend()
    const backend = { ...base, encrypt: vi.fn(base.encrypt) }
    const failBackend = { ...backend, decrypt: () => { throw new Error('native failure') } }
    expect(() => coordinator.decrypt(failBackend, Buffer.from('fake'))).toThrow()
    const initialEpoch = coordinator.blockedEpoch()
    const store = new TikTokCredentialStore({ filePath: path.join(paths.userData, 'fresh.bin'), backend, coordinator })
    const { fetch } = makeFetch({})
    let opened = ''
    const manager = new TikTokAdsConnectionManager({ credentialStore: store, fetchImpl: fetch, openExternal: async (url) => { opened = url }, mcpPaths: { mcpJson: path.join(paths.userData, 'mcp.json'), registry: path.join(paths.userData, 'mcp-registry.json') } })
    expect((await manager.begin()).status).toBe('waiting_for_user')
    coordinator.encrypt(backend, 'recovery', { retry: true, retryEpoch: initialEpoch })
    backend.encrypt.mockClear()
    expect(() => coordinator.decrypt(failBackend, Buffer.from('fake'))).toThrow()
    expect(coordinator.blockedEpoch()).not.toBe(initialEpoch)
    await driveCallback(opened)
    await vi.waitFor(() => expect(manager.getSnapshot().status).toBe('degraded'))
    expect(backend.encrypt).not.toHaveBeenCalled()
    await expect(readFile(path.join(paths.userData, 'fresh.bin'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not retry a shared failure that happened after first authorization started', async () => {
    const coordinator = new SecureStorageCoordinator()
    const base = fakeBackend()
    const backend = { ...base, encrypt: vi.fn(base.encrypt) }
    const store = new TikTokCredentialStore({ filePath: path.join(paths.userData, 'fresh.bin'), backend, coordinator })
    const { fetch } = makeFetch({})
    let opened = ''
    const manager = new TikTokAdsConnectionManager({ credentialStore: store, fetchImpl: fetch, openExternal: async (url) => { opened = url }, mcpPaths: { mcpJson: path.join(paths.userData, 'mcp.json'), registry: path.join(paths.userData, 'mcp-registry.json') } })
    expect((await manager.begin()).status).toBe('waiting_for_user')
    expect(() => coordinator.decrypt({ ...backend, decrypt: () => { throw new Error('locked later') } }, Buffer.from('fake'))).toThrow()
    await driveCallback(opened)
    await vi.waitFor(() => expect(manager.getSnapshot().status).toBe('degraded'))
    expect(backend.encrypt).not.toHaveBeenCalled()
    expect(coordinator.isBlocked()).toBe(true)
    await expect(readFile(path.join(paths.userData, 'fresh.bin'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps an inaccessible envelope, reports degraded and retries Keychain only on user action', async () => {
    const file = path.join(paths.userData, 'locked.bin')
    const existing = Buffer.from(JSON.stringify({ clientId: 'old', accessToken: 'old-token' })).toString('base64')
    await writeFile(file, existing)
    let unlocked = false
    const isAvailable = vi.fn(() => unlocked)
    const backend = { isAvailable, encrypt: (value: string) => Buffer.from(value), decrypt: (value: Buffer) => value.toString('utf8') }
    const { fetch, log } = makeFetch({})
    const manager = new TikTokAdsConnectionManager({ credentialStore: new TikTokCredentialStore({ filePath: file, backend }), fetchImpl: fetch, openExternal: async () => {}, mcpPaths: { mcpJson: path.join(paths.userData, 'mcp.json'), registry: path.join(paths.userData, 'mcp-registry.json') } })
    await manager.initialize()
    expect(manager.getSnapshot()).toMatchObject({ status: 'degraded', connected: false })
    expect(manager.getSnapshot().lastError).toContain('原凭据已保留')
    await expect(manager.loadFreshCredentials()).rejects.toThrow('原凭据已保留')
    await expect(manager.loadFreshCredentials()).rejects.toThrow('原凭据已保留')
    expect(isAvailable).toHaveBeenCalledTimes(1)
    expect(log).toHaveLength(0)
    expect(await readFile(file, 'utf8')).toBe(existing)
    expect((await manager.begin()).status).toBe('degraded')
    expect(isAvailable).toHaveBeenCalledTimes(2)
    expect(log).toHaveLength(0)
    unlocked = true
    expect((await manager.begin()).status).toBe('connected')
    expect(isAvailable).toHaveBeenCalledTimes(3)
    expect(log).toHaveLength(0)
    expect(await readFile(file, 'utf8')).toBe(existing)
  })

  it('does not recreate credentials when disconnect races a pending refresh', async () => {
    const file = path.join(paths.userData, 'refresh-race.bin')
    const store = new TikTokCredentialStore({ filePath: file, backend: fakeBackend() })
    await store.save({ clientId: 'client-1', accessToken: 'old', refreshToken: 'refresh', tokenEndpoint: `${ISSUER}/token`, expiresAt: 2_000_000 })
    let now = 0, release!: () => void, entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started = new Promise<void>((resolve) => { entered = resolve })
    const manager = new TikTokAdsConnectionManager({ credentialStore: store, fetchImpl: async () => { entered(); await gate; return jsonResponse({ access_token: 'new', refresh_token: 'new-refresh', expires_in: 3600 }) }, now: () => now, openExternal: async () => {}, mcpPaths: { mcpJson: path.join(paths.userData, 'mcp.json'), registry: path.join(paths.userData, 'mcp-registry.json') } })
    await manager.initialize()
    now = 1_900_000
    const reading = manager.loadFreshCredentials()
    await started
    const disconnect = manager.disconnect()
    release()
    await disconnect
    await reading
    expect(manager.getSnapshot().status).toBe('disconnected')
    await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not restore state when disconnect occurs while refreshed credentials are being saved', async () => {
    const file = path.join(paths.userData, 'save-race.bin')
    const store = new TikTokCredentialStore({ filePath: file, backend: fakeBackend() })
    await store.save({ clientId: 'client-1', accessToken: 'old', refreshToken: 'refresh', tokenEndpoint: `${ISSUER}/token`, expiresAt: 2_000_000 })
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started = new Promise<void>((resolve) => { entered = resolve })
    const realSave = store.save.bind(store)
    vi.spyOn(store, 'save').mockImplementation(async (credentials) => { entered(); await gate; await realSave(credentials) })
    let now = 0
    const manager = new TikTokAdsConnectionManager({ credentialStore: store, fetchImpl: async () => jsonResponse({ access_token: 'new', refresh_token: 'new-refresh', expires_in: 3600 }), now: () => now, openExternal: async () => {}, mcpPaths: { mcpJson: path.join(paths.userData, 'mcp.json'), registry: path.join(paths.userData, 'mcp-registry.json') } })
    await manager.initialize()
    now = 1_900_000
    const reading = manager.loadFreshCredentials()
    await started
    const disconnect = manager.disconnect()
    release()
    await disconnect
    expect(await reading).toBeNull()
    expect(manager.getSnapshot().status).toBe('disconnected')
    await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    const mcp = JSON.parse(await readFile(path.join(paths.userData, 'mcp.json'), 'utf8')) as { mcpServers: Record<string, unknown> }
    expect(mcp.mcpServers['tiktok-ads']).toBeUndefined()
  })

  it('waits for a pending refresh to commit before starting a new authorization', async () => {
    const file = path.join(paths.userData, 'refresh-before-reconnect.bin')
    const mcpJson = path.join(paths.userData, 'mcp.json')
    const store = new TikTokCredentialStore({ filePath: file, backend: fakeBackend() })
    await store.save({ clientId: 'client-1', accessToken: 'old', refreshToken: 'refresh', tokenEndpoint: `${ISSUER}/token`, expiresAt: 2_000_000 })
    let now = 0, release!: () => void, entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started = new Promise<void>((resolve) => { entered = resolve })
    const fixture = makeFetch({})
    const manager = new TikTokAdsConnectionManager({
      credentialStore: store,
      fetchImpl: async (url, init) => {
        if (url === `${ISSUER}/token` && new URLSearchParams(String(init?.body)).get('grant_type') === 'refresh_token') {
          entered()
          await gate
          return jsonResponse({ access_token: 'rotated', refresh_token: 'new-refresh', expires_in: 3600 })
        }
        return fixture.fetch(url, init)
      },
      now: () => now,
      openExternal: async () => {},
      mcpPaths: { mcpJson, registry: path.join(paths.userData, 'mcp-registry.json') }
    })
    await manager.initialize()
    now = 1_900_000
    const refresh = manager.ensureFreshToken()
    await started
    const begin = manager.begin()
    expect(fixture.log).toHaveLength(0)
    release()
    expect(await refresh).toBe(true)
    expect((await begin).status).toBe('waiting_for_user')
    expect((await manager.cancel()).status).toBe('connected')
    expect((await store.load())?.refreshToken).toBe('new-refresh')
    const mcp = JSON.parse(await readFile(mcpJson, 'utf8')) as { mcpServers: Record<string, { headers: { Authorization: string } }> }
    expect(mcp.mcpServers['tiktok-ads'].headers.Authorization).toBe('Bearer rotated')
    await manager.disconnect()
  })

  it('stops repeated refresh attempts when saving renewed credentials fails', async () => {    const file = path.join(paths.userData, 'refresh.bin')
    let available = true
    const backend = { isAvailable: vi.fn(() => available), encrypt: (value: string) => Buffer.from(value), decrypt: (value: Buffer) => value.toString('utf8') }
    const store = new TikTokCredentialStore({ filePath: file, backend })
    await store.save({ clientId: 'client-1', accessToken: 'old-token', refreshToken: 'old-refresh', tokenEndpoint: `${ISSUER}/token`, expiresAt: 2_000_000 })
    const original = await readFile(file, 'utf8')
    let now = 0
    const { fetch, log } = makeFetch({ token: () => { available = false; return jsonResponse({ access_token: 'new-token', refresh_token: 'new-refresh', expires_in: 3600 }) } })
    const manager = new TikTokAdsConnectionManager({ credentialStore: store, fetchImpl: fetch, now: () => now, openExternal: async () => {}, mcpPaths: { mcpJson: path.join(paths.userData, 'mcp.json'), registry: path.join(paths.userData, 'mcp-registry.json') } })
    await manager.initialize()
    now = 1_900_000
    const concurrent = await Promise.allSettled([manager.loadFreshCredentials(), manager.loadFreshCredentials()])
    expect(concurrent.every((result) => result.status === 'rejected')).toBe(true)
    await expect(manager.loadFreshCredentials()).rejects.toThrow('原凭据已保留')
    expect(log.filter((entry) => entry.url === `${ISSUER}/token`)).toHaveLength(1)
    expect(manager.getSnapshot().status).toBe('degraded')
    expect(await readFile(file, 'utf8')).toBe(original)
    await manager.disconnect()
  })

  it('retries a transient renewal failure on a bounded cadence and recovers (background keep-alive)', async () => {
    const file = path.join(paths.userData, 'refresh-retry.bin')
    const store = new TikTokCredentialStore({ filePath: file, backend: fakeBackend() })
    await store.save({ clientId: 'client-1', accessToken: 'old', refreshToken: 'refresh', tokenEndpoint: `${ISSUER}/token`, expiresAt: 2_000_000 })
    let now = 0, tokenCalls = 0
    const manager = new TikTokAdsConnectionManager({
      credentialStore: store,
      fetchImpl: async (url: string) => {
        if (url === `${ISSUER}/token`) {
          tokenCalls++
          if (tokenCalls === 1) throw new TypeError('fetch failed')
          return jsonResponse({ access_token: 'new', refresh_token: 'new-refresh', expires_in: 3600 })
        }
        throw new Error('unexpected')
      },
      now: () => now,
      openExternal: async () => {},
      mcpPaths: { mcpJson: path.join(paths.userData, 'mcp.json'), registry: path.join(paths.userData, 'mcp-registry.json') },
      refreshRetryDelaysMs: [10]
    })
    await manager.initialize()
    now = 1_900_000
    expect(await manager.ensureFreshToken()).toBe(false)
    expect(manager.getSnapshot().lastError).toContain('自动重试')
    for (let i = 0; i < 100 && manager.getSnapshot().status !== 'connected'; i++) await new Promise(r => setTimeout(r, 5))
    expect(manager.getSnapshot().status).toBe('connected')
    expect(tokenCalls).toBe(2)
    await manager.disconnect()
  })

  it('clears an explicitly rejected grant on cancel, then reconnects with a new grant', async () => {
    const file = path.join(paths.userData, 'refresh-permanent.bin')
    const store = new TikTokCredentialStore({ filePath: file, backend: fakeBackend() })
    await store.save({ clientId: 'client-1', accessToken: 'old', refreshToken: 'refresh', tokenEndpoint: `${ISSUER}/token`, expiresAt: 2_000_000 })
    let now = 0, renewalCalls = 0
    const fixture = makeFetch({})
    const openedUrls: string[] = []
    const mcpJson = path.join(paths.userData, 'mcp.json')
    const manager = new TikTokAdsConnectionManager({
      credentialStore: store,
      fetchImpl: async (url, init) => {
        if (url === `${ISSUER}/token` && new URLSearchParams(String(init?.body)).get('grant_type') === 'refresh_token') {
          renewalCalls++
          return jsonResponse({ error: 'invalid_grant', error_description: 'sensitive provider text' }, 400)
        }
        return fixture.fetch(url, init)
      },
      now: () => now,
      openExternal: async (url) => { openedUrls.push(url) },
      mcpPaths: { mcpJson, registry: path.join(paths.userData, 'mcp-registry.json') },
      refreshRetryDelaysMs: [10]
    })
    await manager.initialize()
    now = 1_900_000
    expect(await manager.ensureFreshToken()).toBe(false)
    expect(manager.getSnapshot().lastError).toContain('请重新授权')
    expect(manager.getSnapshot().lastError).toContain('invalid_grant')
    expect(manager.getSnapshot().lastError).not.toContain('sensitive provider text')
    expect(await manager.keepAliveToken()).toBe(false)
    expect((await manager.loadFreshCredentials())?.accessToken).toBe('old')
    now = 2_000_000
    expect(await manager.loadFreshCredentials()).toBeNull()
    await new Promise(r => setTimeout(r, 30))
    expect(renewalCalls).toBe(1)

    let release!: () => void
    const clearing = new Promise<void>((resolve) => { release = resolve })
    const clear = store.clear.bind(store)
    const clearSpy = vi.spyOn(store, 'clear').mockRejectedValueOnce(new Error('write denied'))
    expect(await manager.cancel()).toMatchObject({ status: 'degraded', lastError: expect.stringContaining('无法移除本地 TikTok 授权') })
    expect((await store.load())?.accessToken).toBe('old')
    clearSpy.mockImplementationOnce(async () => { await clearing; await clear() })
    const cancel = manager.cancel()
    const reconnect = manager.begin()
    expect(await manager.loadFreshCredentials()).toBeNull()
    expect(openedUrls).toEqual([])
    release()
    expect(await cancel).toMatchObject({ status: 'disconnected', lastError: undefined })
    expect(await store.load()).toBeNull()
    const mcp = JSON.parse(await readFile(mcpJson, 'utf8')) as { mcpServers: Record<string, unknown> }
    expect(mcp.mcpServers['tiktok-ads']).toBeUndefined()

    expect(await reconnect).toMatchObject({ status: 'waiting_for_user' })
    await driveCallback(openedUrls[0])
    await vi.waitFor(() => expect(manager.getSnapshot().status).toBe('connected'))
    expect((await manager.loadFreshCredentials())?.accessToken).toBe('at-1')
    await manager.disconnect()
  })

  it.each([false, true])('a rate limit retries and preserves the grant (access token expired: %s)', async expired => {
    const file = path.join(paths.userData, 'refresh-429.bin')
    const store = new TikTokCredentialStore({ filePath: file, backend: fakeBackend() })
    await store.save({ clientId: 'client-1', accessToken: 'old', refreshToken: 'refresh', tokenEndpoint: `${ISSUER}/token`, expiresAt: 2_000_000 })
    let now = 0, tokenCalls = 0
    const manager = new TikTokAdsConnectionManager({
      credentialStore: store,
      fetchImpl: async (url: string) => {
        if (url === `${ISSUER}/token`) {
          tokenCalls++
          // HTTP 429 stays transient even when the provider's body is misleading.
          if (tokenCalls === 1) return jsonResponse({ error: 'invalid_grant' }, 429)
          return jsonResponse({ access_token: 'new', refresh_token: 'new-refresh', expires_in: 3600 })
        }
        throw new Error('unexpected')
      },
      now: () => now,
      openExternal: async () => {},
      mcpPaths: { mcpJson: path.join(paths.userData, 'mcp.json'), registry: path.join(paths.userData, 'mcp-registry.json') },
      refreshRetryDelaysMs: [10]
    })
    await manager.initialize()
    now = expired ? 2_000_000 : 1_900_000
    expect(await manager.ensureFreshToken()).toBe(false)
    // Rate-limiting must read as "retrying", never as a dead grant demanding
    // a browser re-auth.
    expect(manager.getSnapshot().lastError).toContain('自动重试')
    expect((await manager.cancel()).status).toBe(expired ? 'degraded' : 'connected')
    expect((await store.load())?.accessToken).toBe('old')
    await vi.waitFor(async () => expect((await store.load())?.accessToken).toBe('new'))
    expect(tokenCalls).toBe(2)
    await manager.disconnect()
  })

  it('walks discovery → registration → PKCE authorize → callback → connected, writing mcp + skill', async () => {
    const { fetch, log } = makeFetch({})
    const { manager, openedUrls } = makeManager({ fetch })

    const snapshot = await manager.begin()
    expect(snapshot.status).toBe('waiting_for_user')
    expect(manager.hasOAuthCredentials()).toBe(false)
    expect(openedUrls).toHaveLength(1)

    const authorize = new URL(openedUrls[0])
    expect(authorize.searchParams.get('response_type')).toBe('code')
    expect(authorize.searchParams.get('client_id')).toBe('client-1')
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256')
    expect(authorize.searchParams.get('code_challenge') ?? '').toMatch(/^[A-Za-z0-9_-]{40,}$/)
    expect(authorize.searchParams.get('scope')).toBe('mcp:tt4b')
    expect(authorize.searchParams.get('resource')).toBe('https://business-api.tiktok.com/open_mcp/tt-ads-mcp-layer')

    const callbackResponse = await driveCallback(openedUrls[0])
    expect(callbackResponse.status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 50))

    const connected = manager.getSnapshot()
    expect(connected.connected).toBe(true)
    expect(manager.hasOAuthCredentials()).toBe(true)
    expect(connected.tokenExpiresAt).toBeGreaterThan(0)

    // Token exchange carried the verifier + redirect_uri + client_id.
    const tokenCall = log.find((entry) => entry.url === `${ISSUER}/token`)
    expect(tokenCall).toBeDefined()
    const body = new URLSearchParams(String(tokenCall?.init?.body))
    expect(body.get('grant_type')).toBe('authorization_code')
    expect(body.get('code')).toBe('auth-code-1')
    expect(body.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{40,}$/)

    // The runtime entry owns exactly this server with the minted bearer.
    const mcpFile = JSON.parse(await readFile(path.join(paths.userData, 'mcp.json'), 'utf-8')) as {
      mcpServers: Record<string, Record<string, unknown>>
    }
    expect(mcpFile.mcpServers['tiktok-ads']).toEqual({
      type: 'http',
      url: 'https://business-api.tiktok.com/open_mcp/tt-ads-mcp-layer',
      timeout: 120000,
      headers: { Authorization: 'Bearer at-1' }
    })
    const registry = JSON.parse(await readFile(path.join(paths.userData, 'mcp-registry.json'), 'utf-8')) as { managed: string[] }
    expect(registry.managed).toContain('tiktok-ads')

    // The bundled skill landed in the flat library folder.
    const skill = await readFile(path.join(paths.userData, 'skills', TIKTOK_ADS_SKILL_FILE_NAME), 'utf-8')
    expect(skill).toBe(TIKTOK_ADS_SKILL_MARKDOWN)

    // Credentials persist only as an encrypted envelope (base64 ciphertext —
    // the plaintext token never touches the file).
    const raw = await readFile(path.join(paths.userData, 'tiktok-creds.bin'), 'utf-8')
    expect(raw).toMatch(/^[A-Za-z0-9+/=\r\n]+$/)
    expect(raw).not.toContain('at-1')
    expect(raw).not.toContain('rt-1')
  })

  it('rejects mismatched state without cancelling the valid pending authorization', async () => {
    const { fetch, log } = makeFetch({})
    const { manager, openedUrls } = makeManager({ fetch })
    await manager.begin()

    const response = await driveCallback(openedUrls[0], { state: 'tampered-state' })
    expect(response.status).toBe(400)
    expect(manager.getSnapshot().status).toBe('waiting_for_user')
    expect(log.some((entry) => entry.url === `${ISSUER}/token`)).toBe(false)
    expect((await driveCallback(openedUrls[0])).status).toBe(200)
    await vi.waitFor(() => expect(manager.getSnapshot().connected).toBe(true))
    await manager.disconnect()
    expect(manager.hasOAuthCredentials()).toBe(false)
  })

  it('ignores favicon, unrelated paths and invalid methods before the real callback', async () => {
    const fixture = makeFetch({})
    const { manager, openedUrls } = makeManager({ fetch: fixture.fetch })
    await manager.begin()
    const redirect = new URL(new URL(openedUrls[0]).searchParams.get('redirect_uri')!)
    expect((await fetch(`${redirect.origin}/favicon.ico`)).status).toBe(204)
    expect((await fetch(`${redirect.origin}/`)).status).toBe(404)
    expect((await fetch(redirect, { method: 'POST', body: 'unrelated' })).status).toBe(405)
    expect((await fetch(redirect)).status).toBe(400)
    expect(manager.getSnapshot().status).toBe('waiting_for_user')
    expect(fixture.log.some(entry => entry.url === `${ISSUER}/token`)).toBe(false)
    expect((await driveCallback(openedUrls[0])).status).toBe(200)
    await vi.waitFor(() => expect(manager.getSnapshot().connected).toBe(true))
    await manager.disconnect()
  })

  it('does not consume a flow on duplicate state parameters or a stale denial', async () => {
    const fixture = makeFetch({})
    const { manager, openedUrls } = makeManager({ fetch: fixture.fetch })
    await manager.begin()
    const authorize = new URL(openedUrls[0])
    const redirect = new URL(authorize.searchParams.get('redirect_uri')!)
    redirect.search = new URLSearchParams({ code: 'valid-code', state: authorize.searchParams.get('state')! }).toString()
    redirect.searchParams.append('state', 'stale-state')
    expect((await fetch(redirect)).status).toBe(400)
    redirect.search = new URLSearchParams({ error: 'access_denied', state: 'stale-state' }).toString()
    expect((await fetch(redirect)).status).toBe(400)
    expect(manager.getSnapshot().status).toBe('waiting_for_user')
    expect(fixture.log.some(entry => entry.url === `${ISSUER}/token`)).toBe(false)
    await driveCallback(openedUrls[0])
    await vi.waitFor(() => expect(manager.getSnapshot().connected).toBe(true))
    await manager.disconnect()
  })

  it('exchanges a valid callback only once while a duplicate arrives in flight', async () => {
    const fixture = makeFetch({})
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let exchanges = 0
    const { manager, openedUrls } = makeManager({ fetch: async (url, init) => {
      if (url === `${ISSUER}/token`) { exchanges++; await gate }
      return fixture.fetch(url, init)
    } })
    await manager.begin()
    expect((await driveCallback(openedUrls[0])).status).toBe(200)
    expect((await driveCallback(openedUrls[0])).status).toBe(202)
    expect(exchanges).toBe(1)
    release()
    await vi.waitFor(() => expect(manager.getSnapshot().connected).toBe(true))
    await manager.disconnect()
  })

  it.each(['cancel', 'disconnect'] as const)('does not commit an in-flight OAuth save after %s', async action => {
    const file = path.join(paths.userData, 'oauth-save-race.bin')
    const store = new TikTokCredentialStore({ filePath: file, backend: fakeBackend() })
    await store.save({ clientId: 'old', accessToken: 'old-token' })
    const original = await readFile(file, 'utf8')
    const fixture = makeFetch({})
    const openedUrls: string[] = []
    const manager = new TikTokAdsConnectionManager({ credentialStore: store, fetchImpl: fixture.fetch, openExternal: async url => { openedUrls.push(url) }, mcpPaths: { mcpJson: path.join(paths.userData, 'mcp.json'), registry: path.join(paths.userData, 'mcp-registry.json') } })
    await manager.initialize()
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    const realSave = store.save.bind(store)
    const save = vi.spyOn(store, 'save').mockImplementation(async (credentials, options) => { entered(); await gate; return realSave(credentials, options) })
    await manager.begin()
    await driveCallback(openedUrls[0])
    await started
    const stopping = action === 'disconnect' ? manager.disconnect() : Promise.resolve(manager.cancel())
    release()
    await stopping
    await expect(save.mock.results[0].value).rejects.toThrow('authorization-cancelled')
    if (action === 'disconnect') {
      expect(manager.getSnapshot().status).toBe('disconnected')
      await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      const mcp = JSON.parse(await readFile(path.join(paths.userData, 'mcp.json'), 'utf8')) as { mcpServers: Record<string, unknown> }
      expect(mcp.mcpServers['tiktok-ads']).toBeUndefined()
    } else {
      expect(manager.getSnapshot().status).toBe('connected')
      expect(await readFile(file, 'utf8')).toBe(original)
      expect((await store.load())?.accessToken).toBe('old-token')
      await manager.disconnect()
    }
  })

  it('waits for the entire disconnect before starting a new authorization', async () => {
    const file = path.join(paths.userData, 'disconnect-reconnect.bin')
    const store = new TikTokCredentialStore({ filePath: file, backend: fakeBackend() })
    await store.save({ clientId: 'old', accessToken: 'old-token' })
    const fixture = makeFetch({})
    const openedUrls: string[] = []
    const manager = new TikTokAdsConnectionManager({ credentialStore: store, fetchImpl: fixture.fetch, openExternal: async url => { openedUrls.push(url) }, mcpPaths: { mcpJson: path.join(paths.userData, 'mcp.json'), registry: path.join(paths.userData, 'mcp-registry.json') } })
    await manager.initialize()
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    const realClear = store.clear.bind(store)
    vi.spyOn(store, 'clear').mockImplementationOnce(async () => { entered(); await gate; await realClear() })
    const stopping = manager.disconnect()
    await started
    const beginning = manager.begin()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(fixture.log).toHaveLength(0)
    expect(openedUrls).toHaveLength(0)
    release()
    expect((await stopping).status).toBe('disconnected')
    expect((await beginning).status).toBe('waiting_for_user')
    await driveCallback(openedUrls[0])
    await vi.waitFor(() => expect(manager.getSnapshot().connected).toBe(true))
    expect((await store.load())?.accessToken).toBe('at-1')
    const mcp = JSON.parse(await readFile(path.join(paths.userData, 'mcp.json'), 'utf8')) as { mcpServers: Record<string, unknown> }
    expect(mcp.mcpServers['tiktok-ads']).toBeDefined()
    await manager.disconnect()
  })

  it('ignores a cancelled token exchange rejection after a newer authorization begins', async () => {
    const fixture = makeFetch({})
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    let requests = 0
    const { manager, openedUrls } = makeManager({ fetch: async (url, init) => {
      if (url === `${ISSUER}/token` && ++requests === 1) { entered(); await gate; throw new Error('old exchange failed') }
      return fixture.fetch(url, init)
    } })
    await manager.begin()
    await driveCallback(openedUrls[0])
    await started
    manager.cancel()
    expect((await manager.begin()).status).toBe('waiting_for_user')
    release()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(manager.getSnapshot().status).toBe('waiting_for_user')
    await driveCallback(openedUrls[1])
    await vi.waitFor(() => expect(manager.getSnapshot().connected).toBe(true))
    await manager.disconnect()
  })

  it('does not reopen a cancelled flow when discovery finishes late', async () => {
    const fixture = makeFetch({})
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    const { manager, openedUrls } = makeManager({ fetch: async (url, init) => {
      if (url.includes('oauth-protected-resource')) { entered(); await gate }
      return fixture.fetch(url, init)
    } })
    const beginning = manager.begin()
    await started
    manager.cancel()
    release()
    expect((await beginning).status).toBe('disconnected')
    expect(openedUrls).toEqual([])
    expect(fixture.log.some(entry => entry.url === `${ISSUER}/register`)).toBe(false)
  })

  it('surfaces a discovery failure instead of hanging', async () => {
    const { fetch } = makeFetch({ discoveryFail: true })
    const { manager } = makeManager({ fetch })
    const snapshot = await manager.begin()
    expect(snapshot.status).toBe('failed')
    expect(snapshot.lastError ?? '').toContain('OAuth')
    expect(await manager.cancel()).toMatchObject({ status: 'disconnected', lastError: undefined })
  })

  it.each(['invalid_redirect_uri', 'invalid_client_metadata'])('tries both loopback redirect shapes after %s', async error => {
    let calls = 0
    const { fetch, log } = makeFetch({
      register: () => {
        calls += 1
        return calls === 1
          ? jsonResponse({ error, error_description: 'The redirection URI is not allowed' }, 400)
          : jsonResponse({ client_id: 'client-2' })
      }
    })
    const { manager, openedUrls } = makeManager({ fetch })
    const snapshot = await manager.begin()
    expect(snapshot.status).toBe('waiting_for_user')
    expect(calls).toBe(2)
    const registerBodies = log
      .filter((entry) => entry.url === `${ISSUER}/register`)
      .map((entry) => JSON.parse(String(entry.init?.body)))
    expect(registerBodies[0].redirect_uris[0]).toBe('http://127.0.0.1/callback')
    expect(registerBodies[1].redirect_uris[0]).toBe('http://localhost/callback')
    expect(new URL(openedUrls[0]).searchParams.get('client_id')).toBe('client-2')
    await manager.cancel()
  })

  it.each([
    [400, 'invalid_client_metadata', 'client name is too long'],
    [429, 'rate_limit', 'please retry later'],
    [500, 'server_error', 'request state unknown']
  ])('does not replay client registration after HTTP %d', async (status, error, error_description) => {
    const register = vi.fn(() => jsonResponse({ error, error_description }, status))
    const { fetch } = makeFetch({ register })
    const { manager } = makeManager({ fetch })
    expect((await manager.begin()).status).toBe('failed')
    expect(register).toHaveBeenCalledTimes(1)
  })
})

describe('TikTokAdsConnectionManager lifecycle', () => {
  it.skipIf(process.platform === 'win32')('removes the old managed bearer on macOS and regenerates it after reauthorization', async () => {
    const legacy = path.join(paths.userData, 'tiktok-ads-credentials.bin')
    const mcpJson = path.join(paths.userData, 'mcp.json')
    const registry = path.join(paths.userData, 'mcp-registry.json')
    const other = { type: 'http', url: 'https://example.com/mcp' }
    const oldEnvelope = 'synthetic legacy envelope'
    await writeFile(legacy, oldEnvelope)
    await writeFile(mcpJson, JSON.stringify({
      mcpServers: {
        'tiktok-ads': { type: 'http', url: OFFICIAL_MCP, timeout: 120_000, headers: { Authorization: 'Bearer fixture-legacy' } },
        other
      },
      disabledServers: ['other']
    }))
    await writeFile(registry, JSON.stringify({ managed: ['tiktok-ads', 'other'] }))
    const { fetch, log } = makeFetch({})
    const opened: string[] = []
    const manager = new TikTokAdsConnectionManager({
      credentialStore: makeMacCredentialStore(legacy), mcpPaths: { mcpJson, registry }, fetchImpl: fetch,
      openExternal: async url => { opened.push(url) }
    })
    try {
      await manager.initialize()
      expect(manager.getSnapshot().status).toBe('disconnected')
      expect(log).toHaveLength(0)
      expect(JSON.parse(await readFile(mcpJson, 'utf8'))).toMatchObject({ mcpServers: { other }, disabledServers: ['other'] })
      expect(JSON.parse(await readFile(mcpJson, 'utf8')).mcpServers).not.toHaveProperty('tiktok-ads')
      expect(JSON.parse(await readFile(registry, 'utf8')).managed).toEqual(['other'])
      expect(await readFile(legacy, 'utf8')).toBe(oldEnvelope)

      expect((await manager.begin()).status).toBe('waiting_for_user')
      await driveCallback(opened[0])
      await vi.waitFor(() => expect(manager.getSnapshot().status).toBe('connected'))
      expect(JSON.parse(await readFile(mcpJson, 'utf8')).mcpServers['tiktok-ads']).toMatchObject({
        type: 'http', url: OFFICIAL_MCP, headers: { Authorization: 'Bearer at-1' }
      })
      expect(await readFile(legacy, 'utf8')).toBe(oldEnvelope)
      await manager.initialize()
      expect(manager.getSnapshot().status).toBe('connected')
      expect(JSON.parse(await readFile(mcpJson, 'utf8')).mcpServers).toHaveProperty('tiktok-ads')
    } finally {
      await manager.disconnect()
    }
  })

  it.each([
    { label: 'an unmanaged official entry', managed: false, legacy: true, url: OFFICIAL_MCP, timeout: 120_000 },
    { label: 'a managed external entry', managed: true, legacy: true, url: 'https://example.com/mcp', timeout: 120_000 },
    { label: 'a manually edited entry', managed: true, legacy: true, url: OFFICIAL_MCP, timeout: 30_000 },
    { label: 'an entry without evidence of legacy credentials', managed: true, legacy: false, url: OFFICIAL_MCP, timeout: 120_000 }
  ])('keeps $label when the new local credential is absent', async ({ managed, legacy, url, timeout }) => {
    const filePath = path.join(paths.userData, 'tiktok-ads-credentials.bin')
    const mcpJson = path.join(paths.userData, 'mcp.json')
    const registry = path.join(paths.userData, 'mcp-registry.json')
    if (legacy) await writeFile(filePath, 'synthetic legacy envelope')
    const config = JSON.stringify({
      mcpServers: { 'tiktok-ads': { type: 'http', url, timeout, headers: { Authorization: 'Bearer fixture-token' } } }
    })
    const registryContents = JSON.stringify({ managed: managed ? ['tiktok-ads'] : [] })
    await writeFile(mcpJson, config)
    await writeFile(registry, registryContents)
    const { fetch, log } = makeFetch({})
    const manager = new TikTokAdsConnectionManager({
      credentialStore: makeMacCredentialStore(filePath), mcpPaths: { mcpJson, registry }, fetchImpl: fetch
    })
    await manager.initialize()
    expect(manager.getSnapshot().status).toBe('disconnected')
    expect(log).toHaveLength(0)
    expect(await readFile(mcpJson, 'utf8')).toBe(config)
    expect(await readFile(registry, 'utf8')).toBe(registryContents)
  })

  it('initialize restores a stored connection and self-heals the mcp entry', async () => {
    const { fetch } = makeFetch({})
    const mcpJson = path.join(paths.userData, 'mcp.json')
    const registry = path.join(paths.userData, 'mcp-registry.json')
    await mkdir(path.dirname(mcpJson), { recursive: true })
    await writeFile(mcpJson, JSON.stringify({ mcpServers: { other: { type: 'http', url: 'https://example.com' } } }))
    await writeFile(registry, JSON.stringify({ managed: [] }))

    // Store credentials directly through the store the manager will load.
    const store = new TikTokCredentialStore({
      filePath: path.join(paths.userData, 'tiktok-creds.bin'),
      backend: fakeBackend()
    })
    await store.save({
      clientId: 'client-1',
      tokenEndpoint: `${ISSUER}/token`,
      accessToken: 'restored-token',
      refreshToken: 'rt-1',
      expiresAt: Date.now() + 3_600_000,
      scope: 'mcp:tt4b'
    })

    const manager = new TikTokAdsConnectionManager({
      credentialStore: store,
      mcpPaths: { mcpJson, registry },
      fetchImpl: fetch,
      openExternal: async () => undefined
    })
    await manager.initialize()

    const snapshot = manager.getSnapshot()
    expect(snapshot.connected).toBe(true)
    const file = JSON.parse(await readFile(mcpJson, 'utf-8')) as { mcpServers: Record<string, unknown> }
    // Self-heal adds tiktok-ads without touching the foreign entry.
    expect(file.mcpServers.other).toEqual({ type: 'http', url: 'https://example.com' })
    expect((file.mcpServers['tiktok-ads'] as { headers: { Authorization: string } }).headers.Authorization).toBe('Bearer restored-token')
  })

  it('refreshes an expiring token via the persisted endpoint and rewrites the entry', async () => {
    let nowMs = 1_000_000
    const { fetch, log } = makeFetch({
      token: (body) =>
        body.includes('grant_type=refresh_token')
          ? jsonResponse({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 7200 })
          : jsonResponse({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 1 })
    })
    const { manager, openedUrls } = makeManager({ fetch, now: () => nowMs })
    await manager.begin()
    await driveCallback(openedUrls[0])
    await new Promise((resolve) => setTimeout(resolve, 50))
    // Exchange issued expires_in=1s.
    // Advance past the margin: refresh must run.
    nowMs += 10_000

    const refreshed = await manager.ensureFreshToken()
    expect(refreshed).toBe(true)
    const refreshCall = log.find((entry) => entry.url === `${ISSUER}/token` && String(entry.init?.body).includes('refresh_token'))
    expect(refreshCall).toBeDefined()
    const body = new URLSearchParams(String(refreshCall?.init?.body))
    expect(body.get('refresh_token')).toBe('rt-1')
    expect(body.get('client_id')).toBe('client-1')

    const mcpFile = JSON.parse(await readFile(path.join(paths.userData, 'mcp.json'), 'utf-8')) as {
      mcpServers: Record<string, { headers: { Authorization: string } }>
    }
    expect(mcpFile.mcpServers['tiktok-ads'].headers.Authorization).toBe('Bearer at-2')
    expect(manager.getSnapshot().connected).toBe(true)
  })

  it('persists token-response advertiser ids and keeps them across refreshes', async () => {
    let nowMs = 1_000_000
    const { fetch } = makeFetch({
      token: (body) =>
        body.includes('grant_type=refresh_token')
          ? // Refresh response carries NO advertiser_ids — the stored grant
            // must survive the merge.
            jsonResponse({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 7200 })
          : // Exchange response echoes the granted advertisers (mixed shapes,
            // one junk entry — parse keeps positive integers only). Long
            // expiry so the first loadFreshCredentials() does NOT refresh.
            jsonResponse({
              access_token: 'at-1',
              refresh_token: 'rt-1',
              expires_in: 7200,
              advertiser_ids: ['7300001', 7300002, 'bad']
            })
    })
    const { manager, openedUrls } = makeManager({ fetch, now: () => nowMs })
    await manager.begin()
    await driveCallback(openedUrls[0])
    await new Promise((resolve) => setTimeout(resolve, 50))

    const afterExchange = await manager.loadFreshCredentials()
    expect(afterExchange?.accessToken).toBe('at-1')
    expect(afterExchange?.advertiserIds).toEqual(['7300001', '7300002'])

    // Advance past the 10-minute refresh margin.
    nowMs += 7_000_000
    expect(await manager.ensureFreshToken()).toBe(true)
    const afterRefresh = await manager.loadFreshCredentials()
    expect(afterRefresh?.accessToken).toBe('at-2')
    expect(afterRefresh?.advertiserIds).toEqual(['7300001', '7300002'])
  })

  it('a far-from-expiry token schedules instead of fetching', async () => {    const { fetch, log } = makeFetch({})
    const { manager, openedUrls } = makeManager({ fetch })
    await manager.begin()
    await driveCallback(openedUrls[0])
    await new Promise((resolve) => setTimeout(resolve, 50))
    const before = log.length
    const ok = await manager.ensureFreshToken()
    expect(ok).toBe(true)
    expect(log.length).toBe(before)
    expect(manager.getSnapshot().connected).toBe(true)
  })

  it('a failed refresh degrades loudly', async () => {
    let nowMs = 1_000_000
    const { fetch } = makeFetch({
      token: (body) =>
        body.includes('grant_type=refresh_token')
          ? jsonResponse({ error: 'invalid_grant' }, 400)
          : jsonResponse({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 1 })
    })
    const { manager, openedUrls } = makeManager({ fetch, now: () => nowMs })
    await manager.begin()
    await driveCallback(openedUrls[0])
    await new Promise((resolve) => setTimeout(resolve, 50))
    nowMs += 10_000
    const ok = await manager.ensureFreshToken()
    expect(ok).toBe(false)
    const snapshot = manager.getSnapshot()
    expect(snapshot.status).toBe('degraded')
    expect(snapshot.lastError ?? '').toContain('令牌刷新失败')
  })

  it('disconnect removes the mcp entry and clears credentials', async () => {
    const { fetch } = makeFetch({})
    const { manager, openedUrls } = makeManager({ fetch })
    await manager.begin()
    await driveCallback(openedUrls[0])
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(manager.getSnapshot().connected).toBe(true)

    const snapshot = await manager.disconnect()
    expect(snapshot.connected).toBe(false)
    const mcpFile = JSON.parse(await readFile(path.join(paths.userData, 'mcp.json'), 'utf-8')) as {
      mcpServers: Record<string, unknown>
    }
    expect(mcpFile.mcpServers['tiktok-ads']).toBeUndefined()
    const raw = await readFile(path.join(paths.userData, 'tiktok-creds.bin'), 'utf-8').catch(() => '')
    expect(raw).toBe('')
  })
})


describe('TikTok connection proxy sessions', () => {
  function proxyFetch(manager: TikTokAdsConnectionManager, url: string): Promise<Response> {
    return (manager as unknown as { fetchImpl: TikTokFetch }).fetchImpl(url)
  }

  it('isolates concurrent direct, system and fixed-proxy requests and reuses configurations', async () => {
    vi.stubEnv('HTTPS_PROXY', 'https://proxy.example:443')
    vi.stubEnv('HTTP_PROXY', '')
    vi.stubEnv('http_proxy', '')
    vi.stubEnv('NO_PROXY', 'direct.example')
    proxyFixture.systemRoute = 'PROXY pac.example:8080; DIRECT'
    const manager = new TikTokAdsConnectionManager()
    await Promise.all([
      proxyFetch(manager, 'https://direct.example/a'),
      proxyFetch(manager, 'http://system.example/a'),
      proxyFetch(manager, 'https://through.example/a'),
      proxyFetch(manager, 'https://through.example/b')
    ])
    const sessions = [...proxyFixture.sessions.values()]
    expect(sessions).toHaveLength(4)
    expect(sessions.map((s) => s.setProxy.mock.calls[0][0])).toEqual(expect.arrayContaining([
      { mode: 'direct' },
      { mode: 'system' },
      { mode: 'fixed_servers', proxyRules: 'https://proxy.example:443', proxyBypassRules: '<-loopback>' },
      { mode: 'fixed_servers', proxyRules: 'http://pac.example:8080', proxyBypassRules: '<-loopback>' }
    ]))
    expect(sessions.map((s) => s.fetch.mock.calls.length).sort()).toEqual([0, 1, 1, 2])
    expect(sessions.every((s) => s.setProxy.mock.calls.length === 1)).toBe(true)
  })

  it('retries proxy setup after a transient failure', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example:8080')
    vi.stubEnv('NO_PROXY', '')
    const manager = new TikTokAdsConnectionManager()
    proxyFixture.failNext = true
    await expect(proxyFetch(manager, 'https://through.example/a')).rejects.toThrow('proxy setup failed')
    await expect(proxyFetch(manager, 'https://through.example/a')).resolves.toBeInstanceOf(Response)
    const [ses] = [...proxyFixture.sessions.values()]
    expect(ses.setProxy).toHaveBeenCalledTimes(2)
    expect(ses.fetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['discovery', 'oauth-protected-resource', 'OAuth 发现失败'],
    ['registration', '/register', 'OAuth 客户端注册失败'],
    ['exchange', '/token', '授权码交换失败']
  ])('keeps %s on the selected proxy and reports the failing step', async (stage, endpoint, label) => {
    vi.stubEnv('HTTPS_PROXY', `http://${stage}.proxy.example:8080`)
    vi.stubEnv('NO_PROXY', '')
    const fixture = makeFetch({})
    proxyFixture.fetchImpl = async (url, init) => {
      if (url.includes(endpoint)) throw new Error('net::ERR_CONNECTION_CLOSED')
      return fixture.fetch(url, init)
    }
    const { manager, openedUrls } = makeManager({})
    await manager.begin()
    if (stage === 'exchange') {
      await driveCallback(openedUrls[0])
      await vi.waitFor(() => expect(manager.getSnapshot().status).toBe('failed'))
    }
    expect(manager.getSnapshot()).toMatchObject({ status: 'failed', connected: false })
    expect(manager.getSnapshot().lastError).toContain(label)
    expect(manager.getSnapshot().lastError).toContain('ERR_CONNECTION_CLOSED')
    const [proxy] = [...proxyFixture.sessions.values()]
    expect(proxyFixture.sessions.size).toBe(1)
    expect(proxy.setProxy).toHaveBeenCalledWith({
      mode: 'fixed_servers',
      proxyRules: `${stage}.proxy.example:8080`,
      proxyBypassRules: '<-loopback>'
    })
    const failed = proxy.fetch.mock.calls.filter(([url]) => typeof url === 'string' && url.includes(endpoint))
    expect(failed).toHaveLength(1)
    if (stage !== 'discovery') expect(failed[0][1].method).toBe('POST')
  })
})
