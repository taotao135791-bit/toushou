import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnCommand } from '../../command'
import { parseCodexMetaSpend, readCodexMetaSpend } from './CodexMetaSpendReader'
import { readCodexMetaAccounts } from './CodexMetaAccounts'
import { parseMetaReportQuery, readCodexMetaReport } from './CodexMetaReporting'
import type { KanbanBoard } from '../../../shared/types'

vi.mock('../../command', () => ({ spawnCommand: vi.fn() }))
afterEach(() => vi.resetAllMocks())

const input = { accountId: 'act_123456789', date: '2026-11-27' }
const row = {
  id: '123456789',
  date_start: input.date,
  date_stop: input.date,
  amount_spent: { value: '123.45', unit: 'USD' },
  timezone_name: 'Asia/Shanghai'
}
const report = (rows: unknown[], extra = {}) => ({ structuredContent: { ad_entities: JSON.stringify(rows), ...extra } })
const expected = { ...input, status: 'ok', timezone: 'Asia/Shanghai', currency: 'USD', spend: 123.45 }

function fakeCli(reportReply: object | ((params: { tool: string; arguments: Record<string, unknown> }) => object)) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const kill = vi.fn()
  const process = Object.assign(new EventEmitter(), { stdin, stdout, kill })
  const calls: Record<string, unknown>[] = []
  vi.mocked(spawnCommand).mockReturnValue(process as unknown as ReturnType<typeof spawnCommand>)
  stdin.on('data', chunk => {
    const request = JSON.parse(String(chunk))
    calls.push(request)
    if (!request.id || !request.method) return
    const result = request.method === 'thread/start' ? { thread: { id: 'synthetic-thread' } } : {}
    const reply = request.method === 'mcpServer/tool/call'
      ? typeof reportReply === 'function' ? reportReply(request.params) : reportReply
      : { result }
    const frame = JSON.stringify({ id: request.id, ...reply }) + '\r\n'
    queueMicrotask(() => {
      stdout.write(frame.slice(0, 5))
      stdout.write(frame.slice(5))
    })
  })
  return { calls, kill, stdout }
}

describe('Codex Meta spend MVP', () => {
  it('starts an ephemeral thread, calls only the fixed Meta read tool, and returns its report', async () => {
    const { calls, kill } = fakeCli({ result: report([row]) })
    expect(await readCodexMetaSpend(input, { executable: 'codex' })).toEqual(expected)
    expect(calls.map(call => call.method)).toEqual(['initialize', 'initialized', 'thread/start', 'mcpServer/tool/call'])
    expect(calls[2].params).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never', ephemeral: true })
    expect(calls[3].params).toMatchObject({
      threadId: 'synthetic-thread',
      server: 'codex_apps',
      tool: 'meta_ads.ads_get_ad_entities',
      arguments: {
        ad_account_id: '123456789',
        level: 'ad_account',
        time_range: JSON.stringify({ since: input.date, until: input.date }),
        time_increment: '1',
        client_conversation_id: expect.stringMatching(/^[A-Za-z0-9]{20}$/)
      }
    })
    expect(kill).toHaveBeenCalledOnce()
  })

  it('reports a missing tool without leaking the provider error', async () => {
    fakeCli({ error: { code: -32000, message: 'Unknown tool (private detail)' } })
    expect(await readCodexMetaSpend(input, { executable: 'codex' })).toEqual({ status: 'error', code: 'connection_unavailable' })
  })

  it('does not start the CLI for an invalid account or calendar date', async () => {
    expect(await readCodexMetaSpend({ ...input, date: '2026-02-30' })).toEqual({ status: 'error', code: 'invalid_request' })
    expect(await readCodexMetaSpend({ ...input, accountId: 'anything' })).toEqual({ status: 'error', code: 'invalid_request' })
    expect(spawnCommand).not.toHaveBeenCalled()
  })

  it('distinguishes no data, true zero, account denial, and incomplete results', () => {
    const parse = (data: unknown) => parseCodexMetaSpend(data, input.accountId, input.date)
    expect(parse(report([]))).toEqual({ status: 'no_data', ...input })
    expect(parse(report([{ ...row, amount_spent: { value: '0', unit: 'USD' } }]))).toEqual({ ...expected, spend: 0 })
    expect(parse({ structuredContent: { ad_entities: 'Ad account is not accessible' } })).toEqual({ status: 'error', code: 'account_unavailable' })
    expect(parse(report([], { pagination: { next_cursor: 'more' } }))).toEqual({ status: 'error', code: 'invalid_report' })
    expect(parse(report([{ ...row, id: '999' }]))).toEqual({ status: 'error', code: 'invalid_report' })
    expect(parse(report([{ ...row, date_stop: '2026-11-28' }]))).toEqual({ status: 'error', code: 'invalid_report' })
    expect(parse(report([{ ...row, amount_spent: null }]))).toEqual({ status: 'error', code: 'invalid_report' })
    expect(parse({ content: [{ type: 'text', text: '123.45' }] })).toEqual({ status: 'error', code: 'invalid_report' })
  })
})

const syntheticBoard: KanbanBoard = {
  id: 'synthetic', name: '示例产品-Meta看板', createdAt: 0, updatedAt: 0,
  widgets: [{
    id: 'synthetic-meta', title: 'Android', type: 'meta-reading', config: { accountId: 'act_200' },
    layout: { x: 0, y: 0, w: 3, h: 3 }
  }]
}
const account = (id: string, name: string, business = '10') => ({
  ad_account_id: id, ad_account_name: name, business_id: business, currency: 'USD', account_status: 'ACTIVE', is_queryable: true
})
const field = (name: string, aliases: string[] = [], levels = ['ad_account', 'campaign']) => ({
  name, aliases, levels, display_name: name, is_metric: true, type: 'INTEGER'
})
const startDate = '2026-11-23'
const endDate = '2026-11-29'

describe('Codex Meta reporting', () => {
  it('uses an authorized board binding to discover both ends and tests delivery in the selected dates', async () => {
    const calledAccounts: unknown[] = []
    const conversations = new Set<unknown>()
    fakeCli(({ tool, arguments: args }) => {
      conversations.add(args.client_conversation_id)
      if (tool.endsWith('ads_get_ad_accounts')) {
        return { result: { structuredContent: args.cursor
          ? { ad_accounts: [account('300', 'SAMPLE-ADT-IOS-03'), account('400', 'SAMPLE-ADT-IOS-02', '20')] }
          : { ad_accounts: [account('100', 'SAMPLE-ADT-IOS-04'), account('200', 'SAMPLE-ADT-AND-03')], next_cursor: 'opaque-page' } } }
      }
      if (tool.endsWith('ads_get_field_context')) {
        return { result: { structuredContent: { fields: [field('amount_spent', ['spend']), field('impressions'), field('ctr'), field('cost_per_result', [], ['campaign'])] } } }
      }
      calledAccounts.push(args.ad_account_id)
      expect(args).toMatchObject({
        time_range: JSON.stringify({ since: startDate, until: endDate }),
        time_increment: 'all_days',
        fields: ['id', 'name', 'timezone_name', 'amount_spent', 'impressions', 'ctr']
      })
      return { result: report([{
        id: args.ad_account_id, ctr: args.ad_account_id === '300' ? null : '3.25',
        impressions: args.ad_account_id === '300' ? '0' : '100',
        amount_spent: { value: args.ad_account_id === '300' ? '0' : '4.52', unit: 'USD' }
      }]) }
    })
    const query = parseMetaReportQuery({ product: '示例产品', platforms: ['ios', 'android'], startDate, endDate, metrics: ['spend', 'CTR', 'unknown', 'cost_per_result'] })!
    const result = await readCodexMetaReport(query, [syntheticBoard], { executable: 'codex' })
    expect(result).toMatchObject({
      status: 'ok', unmatchedPlatforms: [],
      unavailable: [{ requested: 'unknown', reason: 'unknown_metric' }, { requested: 'cost_per_result', reason: 'unsupported_level' }],
      accounts: [
        { accountId: 'act_100', platform: 'ios', matchedBy: 'board-family', delivery: 'observed', rows: [{ startDate, endDate, metrics: { ctr: '3.25', amount_spent: { unit: 'USD', value: '4.52' } } }] },
        { accountId: 'act_200', platform: 'android', matchedBy: 'board-binding', delivery: 'observed' },
        { accountId: 'act_300', status: 'no_delivery', delivery: 'none', rows: [] }
      ]
    })
    expect(calledAccounts).toEqual(['100', '200', '300'])
    expect(conversations.size).toBe(1)
  })

  it('normalizes account shorthand and keeps missing values distinct from zero', async () => {
    const respond = ({ tool }: { tool: string }) => {
      if (tool.endsWith('ads_get_ad_accounts')) {
        return { result: { structuredContent: { ad_accounts: [account('100', 'SAMPLE-IOS-04'), account('200', 'SAMPLE-AND-03'), account('300', 'SAMPLE-IOS-40')] } } }
      }
      if (tool.endsWith('ads_get_field_context')) {
        return { result: { structuredContent: { fields: [field('amount_spent'), field('ctr'), field('impressions')] } } }
      }
      return { result: report([{ id: '100', date_start: input.date, date_stop: input.date, amount_spent: { value: '0', unit: 'USD' }, ctr: null }]) }
    }
    const options = { executable: 'codex' }
    fakeCli(respond)
    const finding = await readCodexMetaAccounts({ search: 'iOS4' }, [], options)
    expect(finding).toMatchObject({ status: 'ok', accounts: [{ id: 'act_100', platform: 'ios' }] })
    expect('accounts' in finding && finding.accounts).toHaveLength(1)
    const query = parseMetaReportQuery({ accountIds: ['100'], startDate, endDate, interval: 'day', metrics: 'all' })!
    fakeCli(respond)
    expect(await readCodexMetaReport(query, [], options)).toMatchObject({
      status: 'ok',
      accounts: [{ missingMetrics: ['ctr', 'impressions'], rows: [{ metrics: { amount_spent: { value: '0', unit: 'USD' }, ctr: null } }] }]
    })
  })
})

it('declines unrelated MCP forms and accepts a matching Meta OAuth URL only during setup', async () => {
  const { withCodexMetaReader } = await import('./CodexMetaClient')
  const url = 'https://www.facebook.com/dialog/oauth?state=synthetic'
  const authorize = vi.fn(() => true)
  const { stdout, calls } = fakeCli(() => {
    for (const [id, params] of [
      [4, { mode: 'form', requestedSchema: {}, serverName: 'codex_apps', threadId: 'synthetic-thread' }],
      ['wrong-thread', { mode: 'url', url, serverName: 'codex_apps', threadId: 'another-thread' }],
      ['oauth', { mode: 'url', url, serverName: 'codex_apps', threadId: 'synthetic-thread' }]
    ]) stdout.write(JSON.stringify({ id, method: 'mcpServer/elicitation/request', params }) + '\n')
    return { result: { structuredContent: { ad_accounts: [] } } }
  })
  await expect(withCodexMetaReader(call => call('ads_get_ad_accounts', {}), { executable: 'codex', authorize }))
    .resolves.toEqual({ structuredContent: { ad_accounts: [] } })
  expect(authorize).toHaveBeenCalledOnce()
  expect(authorize).toHaveBeenCalledWith(url)
  expect(calls.filter(call => call.result)).toEqual([
    { id: 4, result: { action: 'decline' } },
    { id: 'wrong-thread', result: { action: 'decline' } },
    { id: 'oauth', result: { action: 'accept' } }
  ])
})

it('keeps an account in the result when spend is zero but impressions are missing', async () => {
  fakeCli(({ tool }) => {
    if (tool.endsWith('ads_get_field_context')) {
      return { result: { structuredContent: { fields: [field('amount_spent'), field('impressions')] } } }
    }
    return { result: report([{ id: '100', amount_spent: { value: '0', unit: 'USD' } }]) }
  })
  const query = parseMetaReportQuery({ accountIds: ['100'], startDate, endDate, metrics: ['amount_spent', 'impressions'], activeOnly: true })!
  const result = await readCodexMetaReport(query, [], { executable: 'codex' })
  expect(result).toMatchObject({ accounts: [{ status: 'ok', delivery: 'unknown', missingMetrics: ['impressions'], rows: [{ id: 'act_100' }] }] })
})


it('rejects mixed currencies inside one account report instead of summing by the first currency', async () => {
  fakeCli(({ tool }) => {
    if (tool.endsWith('ads_get_ad_accounts')) {
      return { result: { structuredContent: { ad_accounts: [account('100', 'synthetic')] } } }
    }
    if (tool.endsWith('ads_get_field_context')) {
      return { result: { structuredContent: { fields: [field('amount_spent')] } } }
    }
    return { result: report([
      { id: '100', date_start: '2026-11-27', date_stop: '2026-11-27', amount_spent: { unit: 'USD', value: '10' } },
      { id: '100', date_start: '2026-11-28', date_stop: '2026-11-28', amount_spent: { unit: 'EUR', value: '20' } }
    ]) }
  })
  const query = parseMetaReportQuery({
    accountIds: ['100'], startDate, endDate, level: 'ad_account', interval: 'day', metrics: ['amount_spent'], activeOnly: false
  })!
  const result = await readCodexMetaReport(query, [], { executable: 'codex' })
  expect(result.status).not.toBe('ok')
  expect(JSON.stringify(result)).toContain('invalid_report')
})
