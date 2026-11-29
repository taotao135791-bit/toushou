import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { TikTokStoredCredentials } from '../tiktok/TikTokCredentialStore'
import { createAdjustConnection } from './adjustConnection'

vi.mock('electron', () => ({ app: {}, net: {}, shell: {}, safeStorage: {} }))

const origin = 'https://mcp.adjust.com'
const reportTool = { name: 'reporting_tool', inputSchema: { type: 'object', properties: { date_period: { type: 'string' } } } }

function fixture(options: { initial?: TikTokStoredCredentials; forbidden?: boolean; renewalError?: boolean; wrongOrigin?: boolean } = {}) {
  let stored: TikTokStoredCredentials | null = options.initial ?? null
  const credentialStore = {
    load: vi.fn(async () => stored), retry: vi.fn(async () => stored),
    clear: vi.fn(async () => { stored = null }),
    sharedStorageBlockedEpoch: () => null,
    async save(c: Omit<TikTokStoredCredentials, 'savedAt'>, operation?: { beforeCommit?: () => boolean; onCommitted?: () => void }) {
      if (operation?.beforeCommit && !operation.beforeCommit()) throw new Error('cancelled')
      stored = { ...c, savedAt: 1 }
      operation?.onCommitted?.()
    }
  }
  const openExternal = vi.fn(async (_: string) => {})
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === origin + '/.well-known/oauth-authorization-server') return Response.json({
      authorization_endpoint: options.wrongOrigin ? 'https://example.test/authorize' : origin + '/authorize',
      registration_endpoint: origin + '/register', token_endpoint: origin + '/token'
    })
    if (url === origin + '/register') return Response.json({ client_id: 'public-client-id', token_endpoint_auth_method: 'none' }, { status: 201 })
    if (url === origin + '/token') return options.renewalError
      ? Response.json({ error: 'invalid_grant' }, { status: 400 })
      : Response.json({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 3600 })
    expect(url).toBe(origin + '/mcpo')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-access')
    expect(init?.redirect).toBe('error')
    if (options.forbidden) return new Response(null, { status: 403 })
    const call = JSON.parse(String(init?.body))
    if (call.method === 'notifications/initialized') return new Response(null, { status: 202 })
    const result = call.method === 'initialize' ? { protocolVersion: '2025-03-26' }
      : call.method === 'tools/list' ? { tools: [reportTool, { name: 'delete_report', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: "day,installs\n2026-11-20,42" }] }
    const payload = { jsonrpc: '2.0', id: call.id, result }
    if (call.method !== 'initialize') return Response.json(payload)
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('event: message\ndata: ' + JSON.stringify(payload) + '\n\n')) }
    }), { headers: { 'content-type': 'text/event-stream', 'Mcp-Session-Id': 'anonymous-synthetic-mcp' } })
  })
  const connection = createAdjustConnection({ credentialStore, fetchImpl, openExternal, now: () => 100_000 })
  return { connection, credentialStore, fetchImpl, openExternal, stored: () => stored }
}

function callback(uri: URL, state = uri.searchParams.get('state')!) {
  const local = new URL(uri.searchParams.get('redirect_uri')!)
  local.searchParams.set('state', state)
  local.searchParams.set('code', 'test-code')
  return fetch(local)
}

const expired = { clientId: 'public-client-id', tokenEndpoint: origin + '/token', accessToken: 'old-token', refreshToken: 'old-refresh', expiresAt: 90_000, savedAt: 1 }

describe('Adjust browser OAuth and MCP', () => {
  it('opens the official authorize URL, validates callback and discovers only permitted report tools', async () => {
    const f = fixture()
    expect((await f.connection.status()).status).toBe('disconnected')
    const pending = await f.connection.connect()
    expect(pending).toEqual({ status: 'waiting_for_user', canDisconnect: false })
    const auth = new URL(f.openExternal.mock.calls[0][0])
    expect(auth.origin + auth.pathname).toBe(origin + '/authorize')
    expect(auth.searchParams.get('resource')).toBe(origin + '/')
    expect(auth.searchParams.get('scope')).toBe('mcp-adjust-service:access offline_access')
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256')
    const localOrigin = new URL(auth.searchParams.get('redirect_uri')!).origin
    expect((await fetch(localOrigin + '/health')).status).toBe(404)
    expect((await callback(auth, 'other-state')).status).toBe(400)
    expect((await f.connection.status()).status).toBe('waiting_for_user')
    expect((await callback(auth)).status).toBe(200)
    await vi.waitFor(async () => expect(await f.connection.status()).toEqual({ status: 'connected', canDisconnect: true, checkedAt: 100_000 }))
    const codeExchange = new URLSearchParams(String(f.fetchImpl.mock.calls.find(([url]) => url.endsWith('/token'))?.[1]?.body))
    expect(codeExchange.get('grant_type')).toBe('authorization_code')
    expect(codeExchange.get('resource')).toBe(origin + '/')
    expect(codeExchange.has('client_secret')).toBe(false)
    expect(createHash('sha256').update(codeExchange.get('code_verifier')!).digest('base64url')).toBe(auth.searchParams.get('code_challenge'))
    expect(f.stored()).toMatchObject({ accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh' })
    const list = await f.connection.query({ action: 'list' })
    expect(list).toMatchObject({ ok: true, tools: [reportTool] })
    expect(JSON.stringify(list)).not.toContain('synthetic-access')
    expect(await f.connection.query({ action: 'call', name: 'reporting_tool', arguments: { date_period: '2026-11-20:2026-11-20' } })).toMatchObject({
      ok: true, source: 'Adjust MCP', content: ["day,installs\n2026-11-20,42"]
    })
    expect((await f.connection.disconnect()).status).toBe('disconnected')
    expect(f.stored()).toBeNull()
  })

  it('cancels the flow with no credentials saved and rejects off-origin discovery', async () => {
    const f = fixture()
    await f.connection.connect()
    const auth = new URL(f.openExternal.mock.calls[0][0])
    expect((await f.connection.cancel()).status).toBe('disconnected')
    await expect(callback(auth)).rejects.toThrow()
    expect(f.stored()).toBeNull()
    const other = fixture({ wrongOrigin: true })
    expect(await other.connection.connect()).toMatchObject({ status: 'failed', error: 'setup' })
    expect(other.openExternal).not.toHaveBeenCalled()
  })

  it('renews a public-client grant without a secret and projects expiration or account denial', async () => {
    const f = fixture({ initial: expired })
    expect(await f.connection.status()).toMatchObject({ status: 'connected' })
    const refresh = new URLSearchParams(String(f.fetchImpl.mock.calls.find(([url]) => url.endsWith('/token'))?.[1]?.body))
    expect(refresh.get('grant_type')).toBe('refresh_token')
    expect(refresh.has('client_secret')).toBe(false)
    expect((await fixture({ initial: expired, renewalError: true }).connection.status())).toMatchObject({ status: 'expired', canDisconnect: true })
    expect((await fixture({ initial: expired, forbidden: true }).connection.status())).toMatchObject({ status: 'failed', error: 'account-access', canDisconnect: true })
    await f.connection.disconnect()
  })
})
