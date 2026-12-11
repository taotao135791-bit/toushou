import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { failure, withCodexAppServer, withCodexMetaReader } from './CodexMetaClient'
import { readCodexMetaReport } from './CodexMetaReporting'

let dir: string
const open = vi.hoisted(() => vi.fn(async (_url: string) => {}))
vi.mock('electron', () => ({ app: { getPath: () => dir }, BrowserWindow: { getAllWindows: () => [] }, shell: { openExternal: open } }))
vi.mock('./CodexMetaClient', async original => ({ ...await original<typeof import('./CodexMetaClient')>(), withCodexAppServer: vi.fn(), withCodexMetaReader: vi.fn() }))
vi.mock('./CodexMetaReporting', () => ({ readCodexMetaReport: vi.fn() }))
const guide = vi.hoisted(() => vi.fn())
vi.mock('../../computerUseBridge', () => ({ prepareMetaAdsPluginInChrome: guide }))
vi.mock('../../boardRefresh', () => ({ invalidateBoardRefreshSource: vi.fn() }))

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  dir = mkdtempSync(path.join(tmpdir(), 'meta-connection-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function mockConnectedCodex() {
  vi.mocked(withCodexAppServer).mockImplementation(run => run(async () => ({ account: { type: 'chatgpt' } }), dir))
  vi.mocked(withCodexMetaReader).mockImplementation(run => run(async tool => ({
    structuredContent: tool === 'ads_get_ad_accounts'
      ? { ad_accounts: [{ ad_account_id: '123', ad_account_name: 'Example iOS', is_queryable: true, currency: 'USD' }] }
      : { fields: [{ name: 'amount_spent' }, { name: 'ctr' }] }
  })))
}

it('only marks the Codex connection ready after verifying ads accounts and fields', async () => {
  const m = await import('./CodexMetaConnection')
  mockConnectedCodex()
  expect(await m.getCodexMetaConnectionStatus()).toMatchObject({ connected: false })
  const connected = await m.beginCodexMetaConnection()
  expect(connected).toMatchObject({ connected: true, accountCount: 1 })
  expect(open).not.toHaveBeenCalled()
  const now = vi.spyOn(Date, 'now').mockReturnValue(connected.lastConnectedAt! + 60_001)
  try {
    expect(await m.getCodexMetaConnectionStatus()).toMatchObject({ status: 'connected' })
    expect(withCodexMetaReader).toHaveBeenCalledTimes(1)
    now.mockReturnValue(connected.lastConnectedAt! + 300_001)
    vi.mocked(withCodexMetaReader).mockResolvedValueOnce(failure('query_failed'))
    expect(await m.getCodexMetaConnectionStatus()).toMatchObject({ status: 'connected' })
    await vi.waitFor(async () => {
      expect(await m.getCodexMetaConnectionStatus()).toMatchObject({ status: 'needs_attention' })
    })
    expect(withCodexMetaReader).toHaveBeenCalledTimes(2)
  } finally { now.mockRestore() }
  expect(m.disconnectCodexMetaConnection()).toMatchObject({ connected: false })
  const read = vi.fn(async () => true)
  expect(await m.withCodexMetaReadAccess(read)).toBeUndefined()
  expect(read).not.toHaveBeenCalled()
})

it('guides missing components and requires a successful recheck after Meta authorization', async () => {
  const m = await import('./CodexMetaConnection')
  vi.mocked(withCodexAppServer).mockResolvedValueOnce(failure('cli_incompatible'))
  expect(await m.beginCodexMetaConnection()).toMatchObject({ connected: false, setup: 'update' })
  vi.mocked(withCodexAppServer).mockImplementation(run => run(async () => ({ account: { type: 'chatgpt' } }), dir))
  vi.mocked(withCodexMetaReader).mockResolvedValueOnce(failure('connection_unavailable'))
  expect(await m.beginCodexMetaConnection()).toMatchObject({ connected: false, setup: 'meta_settings', status: 'waiting_for_user' })
  expect(open).toHaveBeenCalledTimes(2) // CLI update, then the existing official Apps fallback.
  expect(await m.openCodexMetaAuthorizationUrl('https://example.com')).toBe(false)
  expect(await m.openCodexMetaAuthorizationUrl('https://chatgpt.com/#settings/Apps')).toBe(true)
  expect(open).toHaveBeenLastCalledWith('https://chatgpt.com/#settings/Apps')
  expect(guide).not.toHaveBeenCalled()
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...original, value: 'darwin' })
  try {
    guide.mockImplementationOnce((signal: AbortSignal) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve('unavailable'), { once: true })
    }))
    const setup = m.prepareCodexMetaPlugin(new AbortController().signal)
    expect(m.prepareCodexMetaPlugin(new AbortController().signal)).toBe(setup)
    expect(guide).toHaveBeenCalledWith(expect.any(AbortSignal))
    expect(await m.getCodexMetaConnectionStatus()).toMatchObject({ status: 'waiting_for_user', connected: false })
    m.cancelCodexMetaConnection()
    await expect(setup).resolves.toBe('cancelled')
    expect(guide).toHaveBeenCalledOnce()

    guide.mockResolvedValueOnce('ready-for-confirmation')
    await expect(m.prepareCodexMetaPlugin(new AbortController().signal)).resolves.toBe('ready-for-confirmation')
    mockConnectedCodex()
    expect(await m.getCodexMetaConnectionStatus()).toMatchObject({ status: 'connected', accountCount: 1 })
    await expect(m.prepareCodexMetaPlugin(new AbortController().signal)).resolves.toBe('unavailable')
    expect(guide).toHaveBeenCalledTimes(2)
  } finally {
    Object.defineProperty(process, 'platform', original)
  }
})

it('uses the same daily Codex report for native board refresh and preserves missing values', async () => {
  const m = await import('./CodexMetaConnection')
  const { readCodexMetaBoard } = await import('./CodexMetaBoardReader')
  expect(await readCodexMetaBoard({ action: 'summary', accountId: 'act_123', range: 'last7' })).toMatchObject({ ok: false })
  expect(readCodexMetaReport).not.toHaveBeenCalled()
  mockConnectedCodex()
  expect(await m.beginCodexMetaConnection()).toMatchObject({ status: 'connected' })
  vi.mocked(readCodexMetaReport).mockResolvedValueOnce({
    status: 'ok', metrics: [], unavailable: [], interval: 'day', level: 'ad_account', accountListPartial: false, unmatchedPlatforms: [],
    startDate: '2026-11-27', endDate: '2026-11-27',
    accounts: [{ accountId: 'act_123', name: 'Example iOS', platform: 'ios', currency: 'USD', timezone: 'Asia/Shanghai',
      status: 'ok', delivery: 'observed', missingMetrics: ['clicks'], rows: [
        { id: 'act_123', name: 'Example iOS', startDate: '2026-11-27', endDate: '2026-11-27', status: null,
          metrics: { amount_spent: { value: '10.5', unit: 'USD' }, impressions: '100', clicks: null } }
      ] }]
  })
  expect(await readCodexMetaBoard({ action: 'summary', accountId: 'act_123', range: 'last7', window: { start: '2026-11-27', end: '2026-11-27' } }))
    .toMatchObject({ ok: true, data: { rows: [{ date: '2026-11-27', spend: 10.5, impressions: 100, clicks: null }] } })
  expect(readCodexMetaReport).toHaveBeenCalledWith(expect.objectContaining({ accountIds: ['act_123'], interval: 'day' }), [], { signal: expect.any(AbortSignal) })
})

it('opens the Meta authorization supplied by the connector and rechecks on return', async () => {
  const m = await import('./CodexMetaConnection')
  mockConnectedCodex()
  const url = 'https://www.facebook.com/dialog/oauth?state=synthetic'
  vi.mocked(withCodexMetaReader).mockImplementationOnce(async (_run, options) => {
    expect(options?.authorize?.('https://example.test/dialog/oauth')).toBe(false)
    expect(options?.authorize?.(url)).toBe(true)
    return failure('connection_unavailable')
  })
  expect(await m.beginCodexMetaConnection()).toMatchObject({ status: 'waiting_for_user', setup: 'meta', authorizationUrl: url })
  expect(open).toHaveBeenCalledOnce()
  expect(open).toHaveBeenCalledWith(url)
  await expect(m.prepareCodexMetaPlugin(new AbortController().signal)).resolves.toBe('unavailable')
  expect(guide).not.toHaveBeenCalled()
  expect(await m.getCodexMetaConnectionStatus()).toMatchObject({ status: 'connected' })
})

it('opens the official Meta app when the connector provides an install link', async () => {
  const m = await import('./CodexMetaConnection')
  mockConnectedCodex()
  const url = 'https://chatgpt.com/apps/synthetic-meta'
  vi.mocked(withCodexAppServer).mockImplementation(run => run(async method => method === 'app/list'
    ? { data: [{ name: 'Meta Ads', appMetadata: { developer: 'Third party' }, installUrl: 'https://chatgpt.com/apps/wrong' },
      { name: 'Meta Ads', appMetadata: { developer: 'Meta' }, installUrl: url }] }
    : { account: { type: 'chatgpt' } }, dir))
  vi.mocked(withCodexMetaReader).mockResolvedValueOnce(failure('connection_unavailable'))
  expect(await m.beginCodexMetaConnection()).toMatchObject({ status: 'waiting_for_user', setup: 'meta', authorizationUrl: url })
  expect(open).toHaveBeenCalledOnce()
  expect(open).toHaveBeenCalledWith(url)
})

it('cancels in-flight reads and discards their results even after reconnecting', async () => {
  const m = await import('./CodexMetaConnection')
  mockConnectedCodex()
  await m.beginCodexMetaConnection()
  let resolveRead!: (value: string) => void
  const read = vi.fn((_signal: AbortSignal) => new Promise<string>(resolve => { resolveRead = resolve }))
  const pending = m.withCodexMetaReadAccess(read)
  await vi.waitFor(() => expect(read).toHaveBeenCalled())
  m.disconnectCodexMetaConnection()
  expect(read.mock.calls[0][0].aborted).toBe(true)
  await m.beginCodexMetaConnection()
  resolveRead('old results')
  expect(await pending).toBeUndefined()
})
