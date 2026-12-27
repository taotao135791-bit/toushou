import { describe, expect, it } from 'vitest'
import { parseMetaReportQuery } from './CodexMetaReporting'
import type { MetaAdsTokenConnectionManager } from './MetaAdsTokenConnection'
import { readTokenMetaAccounts, readTokenMetaReport, readTokenMetaSpend } from './MetaTokenReporting'
import type { MetaAdsTokenAccount } from '../../../shared/connections'

const ACCOUNT: MetaAdsTokenAccount = { id: 'act_1000000000000001', name: 'Synthetic Product - Main', status: 'ACTIVE', currency: 'USD', timezoneName: 'Asia/Shanghai' }

type Graph = (pathname: string, query?: Record<string, string | undefined>, signal?: AbortSignal) => Promise<Record<string, unknown>>
type GraphNext = (next: unknown, signal?: AbortSignal) => Promise<Record<string, unknown> | undefined>

function manager(accounts: MetaAdsTokenAccount[], graph: Graph, graphNext?: GraphNext): MetaAdsTokenConnectionManager {
  return {
    withReadAccess: async (read: (access: {
      token: string; accounts: MetaAdsTokenAccount[]; selectedAccountId?: string; graph: Graph; graphNext: GraphNext
    }) => Promise<unknown>) => read({
      token: 'synthetic-token',
      accounts,
      selectedAccountId: accounts[0]?.id,
      graph,
      graphNext: graphNext ?? (async () => undefined)
    })
  } as unknown as MetaAdsTokenConnectionManager
}

describe('Meta token read-only tools', () => {
  it('scopes accounts by product name using the discovered account list', async () => {
    const result = await readTokenMetaAccounts(
      manager([ACCOUNT, { id: 'act_1', name: 'Other Account', status: 'ACTIVE' }], async () => ({})),
      { product: 'Synthetic Product' },
      []
    )
    expect(result).toMatchObject({ status: 'ok', partial: false })
    expect(result && 'accounts' in result ? result.accounts.map(account => account.id) : []).toEqual(['act_1000000000000001'])
  })

  it('reads one-day account spend and reports missing data as no_data', async () => {
    const calls: string[] = []
    const ok = await readTokenMetaSpend(manager([ACCOUNT], async (pathname, query) => {
      calls.push(pathname)
      expect(query).toMatchObject({ level: 'account', time_increment: '1' })
      return { data: [{ date_start: '2026-12-21', date_stop: '2026-12-21', spend: '12.34', account_currency: 'USD' }] }
    }), { accountId: ACCOUNT.id, date: '2026-12-21' })
    expect(calls).toEqual([`/${ACCOUNT.id}/insights`])
    expect(ok).toEqual({ status: 'ok', accountId: ACCOUNT.id, date: '2026-12-21', timezone: 'Asia/Shanghai', currency: 'USD', spend: 12.34 })

    const empty = await readTokenMetaSpend(manager([ACCOUNT], async () => ({ data: [] })), { accountId: ACCOUNT.id, date: '2026-12-21' })
    expect(empty).toEqual({ status: 'no_data', accountId: ACCOUNT.id, date: '2026-12-21' })

    const unknown = await readTokenMetaSpend(manager([ACCOUNT], async () => ({ data: [] })), { accountId: 'act_999', date: '2026-12-21' })
    expect(unknown).toEqual({ status: 'error', code: 'account_unavailable' })
  })

  it('never guesses USD when currency is missing and rejects unsafe spend numbers', async () => {
    const noCurrencyAccount: MetaAdsTokenAccount = { ...ACCOUNT, currency: undefined }
    const missingCurrency = await readTokenMetaSpend(manager([noCurrencyAccount], async () => ({
      data: [{ date_start: '2026-12-21', date_stop: '2026-12-21', spend: '12.34' }]
    })), { accountId: ACCOUNT.id, date: '2026-12-21' })
    expect(missingCurrency).toEqual({ status: 'error', code: 'invalid_report' })

    const fromAccount = await readTokenMetaSpend(manager([ACCOUNT], async () => ({
      data: [{ date_start: '2026-12-21', date_stop: '2026-12-21', spend: '12.34' }]
    })), { accountId: ACCOUNT.id, date: '2026-12-21' })
    expect(fromAccount).toMatchObject({ status: 'ok', currency: 'USD' })

    const huge = await readTokenMetaSpend(manager([ACCOUNT], async () => ({
      data: [{ date_start: '2026-12-21', date_stop: '2026-12-21', spend: String(Number.MAX_SAFE_INTEGER + 1), account_currency: 'USD' }]
    })), { accountId: ACCOUNT.id, date: '2026-12-21' })
    expect(huge).toEqual({ status: 'error', code: 'invalid_report' })
  })

  it('maps account-level insights and picks one canonical registration/purchase action instead of summing overlaps', async () => {
    const query = parseMetaReportQuery({
      accountIds: [ACCOUNT.id], startDate: '2026-12-21', endDate: '2026-12-21',
      metrics: ['amount_spent', 'impressions', 'clicks', 'ctr', 'registrations', 'purchases']
    })
    expect(query).not.toBeNull()
    let requestedFields = ''
    const result = await readTokenMetaReport(manager([ACCOUNT], async (_pathname, params) => {
      requestedFields = params?.fields ?? ''
      return {
        data: [{
          account_id: '1000000000000001', account_name: 'Synthetic Product - Main',
          date_start: '2026-12-21', date_stop: '2026-12-21', account_currency: 'USD',
          spend: '123.45', impressions: '10000', clicks: '200', ctr: '2',
          actions: [
            { action_type: 'complete_registration', value: '3' },
            { action_type: 'omni_complete_registration', value: '5' },
            { action_type: 'purchase', value: '2' }
          ]
        }]
      }
    }), query!, [])
    expect(resulted(result)).toBe(true)
    expect(requestedFields).toContain('spend')
    expect(requestedFields).toContain('actions')
    const report = result as { accounts: Array<{ rows: Array<{ id: string; name: string; metrics: Record<string, unknown> }>; status: string }> }
    expect(report.accounts[0].status).toBe('ok')
    expect(report.accounts[0].rows[0]).toMatchObject({
      id: ACCOUNT.id, name: 'Synthetic Product - Main',
      metrics: { amount_spent: { value: '123.45', unit: 'USD' }, impressions: 10000, clicks: 200, ctr: 2, registrations: 5, purchases: 2 }
    })
  })

  it('supports daily rows, pagination and activeOnly filtering', async () => {
    const query = parseMetaReportQuery({ accountIds: [ACCOUNT.id], startDate: '2026-12-20', endDate: '2026-12-21', interval: 'day' })
    expect(query).not.toBeNull()
    const pages: unknown[] = [
      {
        data: [{ account_id: '1000000000000001', date_start: '2026-12-20', date_stop: '2026-12-20', spend: '10', impressions: '100', clicks: '5', ctr: '5' }],
        paging: { next: 'https://graph.facebook.com/v27.0/act_1000000000000001/insights?after=page2' }
      },
      { data: [{ account_id: '1000000000000001', date_start: '2026-12-21', date_stop: '2026-12-21', spend: '20', impressions: '200', clicks: '8', ctr: '4' }] }
    ]
    let nextCalls = 0
    const daily = await readTokenMetaReport(manager([ACCOUNT], async (_pathname, params) => {
      expect(params?.time_increment).toBe('1')
      return pages[0] as Record<string, unknown>
    }, async next => {
      expect(String(next)).toContain('after=page2')
      nextCalls += 1
      return pages[1] as Record<string, unknown>
    }), query!, [])
    expect(nextCalls).toBe(1)
    const report = daily as { accounts: Array<{ rows: Array<{ startDate: string }>; status: string }> }
    expect(report.accounts[0].status).toBe('ok')
    expect(report.accounts[0].rows.map(row => row.startDate)).toEqual(['2026-12-20', '2026-12-21'])

    const activeQuery = parseMetaReportQuery({ accountIds: [ACCOUNT.id], startDate: '2026-12-21', endDate: '2026-12-21', activeOnly: true })
    const idle = await readTokenMetaReport(manager([ACCOUNT], async () => ({
      data: [{ account_id: '1000000000000001', date_start: '2026-12-21', date_stop: '2026-12-21', spend: '0', impressions: '0', clicks: '0', ctr: '0' }]
    })), activeQuery!, [])
    expect(idle).toMatchObject({ status: 'ok', accounts: [{ status: 'no_delivery', rows: [], delivery: 'none' }] })
  })

  it('requests spend and impressions for activeOnly even when only other metrics are selected', async () => {
    const query = parseMetaReportQuery({ accountIds: [ACCOUNT.id], startDate: '2026-12-21', endDate: '2026-12-21', metrics: ['clicks'], activeOnly: true })
    expect(query).not.toBeNull()
    let requestedFields = ''
    const result = await readTokenMetaReport(manager([ACCOUNT], async (_pathname, params) => {
      requestedFields = params?.fields ?? ''
      return { data: [{ account_id: '1000000000000001', date_start: '2026-12-21', date_stop: '2026-12-21', clicks: '0', spend: '0', impressions: '0' }] }
    }), query!, [])
    expect(requestedFields).toContain('spend')
    expect(requestedFields).toContain('impressions')
    expect(result).toMatchObject({ status: 'ok', accounts: [{ status: 'no_delivery', rows: [], delivery: 'none' }] })
  })

  it('returns undefined when the token connection is not connected so callers can fall back', async () => {
    const disconnected = { withReadAccess: async () => undefined } as unknown as MetaAdsTokenConnectionManager
    expect(await readTokenMetaAccounts(disconnected, {}, [])).toBeUndefined()
    expect(await readTokenMetaSpend(disconnected, { accountId: ACCOUNT.id, date: '2026-12-21' })).toBeUndefined()
  })
})

function resulted(result: Record<string, unknown> | undefined): boolean {
  return Boolean(result && result.status === 'ok')
}
