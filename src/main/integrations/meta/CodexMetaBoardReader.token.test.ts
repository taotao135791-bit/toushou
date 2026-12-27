import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/toushou-meta-board-token-unused' } }))

const mocks = vi.hoisted(() => ({
  state: { connected: true, failAuth: false, calls: [] as string[] },
  accounts: [{ id: 'act_1000000000000001', name: 'Synthetic Product', status: 'ACTIVE', currency: 'USD', timezoneName: 'Asia/Shanghai' }]
}))

vi.mock('../../metaTokenConnection', () => ({
  metaAdsTokenConnection: () => ({
    withReadAccess: async (read: (access: Record<string, unknown>) => Promise<unknown>) => {
      if (!mocks.state.connected) return undefined
      return read({
        token: 'synthetic-token',
        accounts: mocks.accounts,
        selectedAccountId: mocks.accounts[0].id,
        graph: async (pathname: string) => {
          mocks.state.calls.push(pathname)
          if (mocks.state.failAuth) {
            const { MetaTokenError } = await import('./MetaAdsTokenConnection')
            throw new MetaTokenError('expired', 'Token expired')
          }
          return {
            data: [
              { account_id: '1000000000000001', account_name: 'Synthetic Product', date_start: '2026-12-20', date_stop: '2026-12-20', account_currency: 'USD', spend: '12.5', impressions: '100', clicks: '5' },
              { account_id: '1000000000000001', date_start: '2026-12-21', date_stop: '2026-12-21', account_currency: 'USD', spend: '7.5', impressions: '50', clicks: '2' }
            ]
          }
        },
        graphNext: async () => undefined
      })
    }
  })
}))

import { readCodexMetaBoard } from './CodexMetaBoardReader'

describe('Meta board reader with the API token connection', () => {
  it('lists token accounts without the official Codex connection', async () => {
    const result = await readCodexMetaBoard({ action: 'accounts' })
    expect(result).toEqual({
      ok: true,
      data: { partial: false, accounts: [{ id: 'act_1000000000000001', name: 'Synthetic Product', currency: 'USD', timezone: null }] }
    })
  })

  it('reads a daily summary through the token Graph connection', async () => {
    const result = await readCodexMetaBoard({
      action: 'summary', accountId: 'act_1000000000000001', range: 'last7',
      window: { start: '2026-12-20', end: '2026-12-21' }
    })
    expect(mocks.state.calls).toEqual(['/act_1000000000000001/insights'])
    expect(result.ok).toBe(true)
    if (!result.ok || !('rows' in result.data)) throw new Error('expected summary rows')
    expect(result.data.rows).toEqual([
      { date: '2026-12-20', spend: 12.5, impressions: 100, clicks: 5 },
      { date: '2026-12-21', spend: 7.5, impressions: 50, clicks: 2 }
    ])
    expect(result.data.account).toMatchObject({ id: 'act_1000000000000001', name: 'Synthetic Product', currency: 'USD', timezone: 'Asia/Shanghai' })
  })

  it('falls back to Codex for board summary and accounts when the token fails auth', async () => {
    mocks.state.failAuth = true
    mocks.state.calls.length = 0
    const codexConn = await import('./CodexMetaConnection')
    const codexReport = await import('./CodexMetaReporting')
    const codexAccounts = await import('./CodexMetaAccounts')
    const reportSpy = vi.spyOn(codexReport, 'readCodexMetaReport').mockResolvedValue({
      status: 'ok',
      startDate: '2026-12-20', endDate: '2026-12-21', interval: 'day', level: 'ad_account',
      metrics: [], unavailable: [], accountListPartial: false, unmatchedPlatforms: [],
      accounts: [{
        accountId: 'act_1000000000000001', name: 'Codex Account', platform: null, currency: 'USD', timezone: 'Asia/Shanghai',
        status: 'ok', delivery: 'observed', missingMetrics: [],
        rows: [{ id: 'act_1000000000000001', name: 'Codex Account', startDate: '2026-12-21', endDate: '2026-12-21', status: null, metrics: { amount_spent: '3.5', impressions: '10', clicks: '1' } }]
      }]
    } as never)
    const accessSpy = vi.spyOn(codexConn, 'withCodexMetaReadAccess').mockImplementation((call, signal) => call(signal ?? new AbortController().signal))
    try {
      const summary = await readCodexMetaBoard({
        action: 'summary', accountId: 'act_1000000000000001', range: 'last7',
        window: { start: '2026-12-20', end: '2026-12-21' }
      })
      expect(summary.ok).toBe(true)
      if (!summary.ok || !('rows' in summary.data)) throw new Error('expected summary rows')
      expect(summary.data.rows).toEqual([{ date: '2026-12-21', spend: 3.5, impressions: 10, clicks: 1 }])
      expect(reportSpy).toHaveBeenCalledTimes(1)

      mocks.state.connected = false
      const accountsSpy = vi.spyOn(codexAccounts, 'readCodexMetaAccounts').mockResolvedValue({
        status: 'ok', partial: false, accounts: []
      } as never)
      const accounts = await readCodexMetaBoard({ action: 'accounts' })
      expect(accounts.ok).toBe(true)
      expect(accountsSpy).toHaveBeenCalledTimes(1)
      accountsSpy.mockRestore()
    } finally {
      mocks.state.connected = true
      mocks.state.failAuth = false
      reportSpy.mockRestore()
      accessSpy.mockRestore()
    }
  })
})
