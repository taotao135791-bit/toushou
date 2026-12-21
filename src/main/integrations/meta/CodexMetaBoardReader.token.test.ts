import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/toushou-meta-board-token-unused' } }))

const mocks = vi.hoisted(() => ({
  state: { connected: true, calls: [] as string[] },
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
})
