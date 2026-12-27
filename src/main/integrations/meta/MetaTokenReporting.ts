import { isBoardDate } from '../../../shared/boardWindows'
import type { MetaAdsTokenAccount } from '../../../shared/connections'
import { isMetaAccountId } from '../../../shared/metaReading'
import type { KanbanBoard } from '../../../shared/types'
import { normalizeMetaAccountId, scopeMetaAccounts, type MetaAccountScope, type ScopedMetaAccount } from './CodexMetaAccounts'
import type { MetaReportQuery } from './CodexMetaReporting'
import { MetaTokenError, type MetaAdsTokenConnectionManager } from './MetaAdsTokenConnection'

/**
 * Read-only Meta Marketing API tools backed by the pasted-access-token
 * connection. These mirror the Codex/official readers so the existing agent
 * tools (toushou_meta_accounts / toushou_meta_report / toushou_meta_daily_spend)
 * keep one output contract.
 */

type Obj = Record<string, unknown>
type Level = MetaReportQuery['level']
type Platform = ScopedMetaAccount['platform']
type MatchedBy = ScopedMetaAccount['matchedBy']
type MetricValue = number | string | null | MetricValue[] | { [key: string]: MetricValue }
const MAX_ACCOUNTS = 12
const MAX_REPORT_PAGES = 8
const MAX_REPORT_BYTES = 180_000

type Failure = { status: 'error'; code: string }
const fail = (code: string): Failure => ({ status: 'error', code })

function object(value: unknown): Obj | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : null
}

function graphFailure(error: unknown): Failure {
  if (error instanceof MetaTokenError && (error.code === 'expired' || error.code === 'invalid' || error.code === 'permission')) {
    return fail('connection_unavailable')
  }
  return fail('query_failed')
}

const FALLBACK_ERROR_CODES = new Set(['connection_unavailable', 'account_unavailable', 'query_failed'])

/** Token 未连接、凭据/账户权限失效或传输失败时，回退官方 Codex 连接尝试（参数或报表格式错误不回退）。 */
export function isTokenMetaFallbackError(value: unknown): boolean {
  if (value === undefined || value === null) return true
  const record = value as Record<string, unknown>
  if (record.status === 'error') return typeof record.code === 'string' && FALLBACK_ERROR_CODES.has(record.code)
  if (Array.isArray(record.accounts) && record.status !== 'ok') {
    const errors = record.accounts.flatMap(item => {
      const row = object(item)
      return row && row.status === 'error' ? [String(row.error ?? '')] : []
    })
    return errors.length > 0 && errors.every(code => FALLBACK_ERROR_CODES.has(code))
  }
  return false
}

function toMetaAccounts(accounts: MetaAdsTokenAccount[]) {
  return accounts.map(account => ({
    id: account.id,
    name: account.name,
    businessId: null as string | null,
    currency: account.currency ?? null,
    status: account.status ?? null,
    queryable: true as boolean | null
  }))
}

type ReadAccess = {
  graph: (pathname: string, query?: Record<string, string | undefined>, signal?: AbortSignal) => Promise<Obj>
  graphNext: (next: unknown, signal?: AbortSignal) => Promise<Obj | undefined>
  accounts: MetaAdsTokenAccount[]
}

export async function readTokenMetaAccounts(
  manager: MetaAdsTokenConnectionManager,
  scope: MetaAccountScope,
  boards: readonly KanbanBoard[]
): Promise<{ status: 'ok'; accounts: ScopedMetaAccount[]; partial: boolean } | Failure | undefined> {
  return manager.withReadAccess(async ({ accounts }) => ({
    status: 'ok' as const,
    accounts: scopeMetaAccounts(toMetaAccounts(accounts), scope, boards),
    partial: false
  }))
}

export type MetaTokenSpendResult =
  | { status: 'ok'; accountId: string; date: string; timezone: string | null; currency: string; spend: number }
  | { status: 'no_data'; accountId: string; date: string }
  | Failure

/** Account-level spend for one explicit date (Graph insights, time_increment=1). */
export async function readTokenMetaSpend(
  manager: MetaAdsTokenConnectionManager,
  input: { accountId: string; date: string },
  options: { signal?: AbortSignal } = {}
): Promise<MetaTokenSpendResult | undefined> {
  const { accountId, date } = input
  if (!isMetaAccountId(accountId) || !isBoardDate(date)) return fail('invalid_request')
  return manager.withReadAccess(async ({ accounts, graph }) => {
    const account = accounts.find(item => item.id === accountId)
    if (!account) return fail('account_unavailable')
    let data: Obj
    try {
      data = await graph(`/${accountId}/insights`, {
        fields: 'spend,account_currency,date_start,date_stop',
        level: 'account',
        time_range: JSON.stringify({ since: date, until: date }),
        time_increment: '1'
      }, options.signal)
    } catch (error) { return graphFailure(error) }
    const rows = Array.isArray(data.data) ? data.data : []
    if (!rows.length) return { status: 'no_data' as const, accountId, date }
    const row = object(rows[0])
    const raw = row?.spend
    if (row && (row.date_start !== date || row.date_stop !== date)) return fail('invalid_report')
    if (typeof raw !== 'string' && typeof raw !== 'number') return fail('invalid_report')
    const spend = Number(raw)
    if (!Number.isFinite(spend) || spend < 0 || spend > Number.MAX_SAFE_INTEGER) return fail('invalid_report')
    const currency = typeof row?.account_currency === 'string' && /^[A-Z]{3}$/.test(row.account_currency)
      ? row.account_currency
      : account.currency && /^[A-Z]{3}$/.test(account.currency) ? account.currency : null
    if (!currency) return fail('invalid_report')
    return { status: 'ok' as const, accountId, date, timezone: account.timezoneName ?? null, currency, spend }
  })
}

/* ----------------------------- reporting ----------------------------- */

interface TokenMetricField {
  name: string
  graphField: string
  aliases: string[]
  displayName: string
  type: string
  derived?: 'registrations' | 'purchases'
}

const TOKEN_METRICS: TokenMetricField[] = [
  { name: 'amount_spent', graphField: 'spend', aliases: ['spend', 'cost', 'amountspent'], displayName: 'Amount spent', type: 'currency' },
  { name: 'impressions', graphField: 'impressions', aliases: ['impression'], displayName: 'Impressions', type: 'integer' },
  { name: 'clicks', graphField: 'clicks', aliases: ['click'], displayName: 'Clicks', type: 'integer' },
  { name: 'inline_link_clicks', graphField: 'inline_link_clicks', aliases: ['link_clicks', 'linkclicks', 'inline_link_click'], displayName: 'Link clicks', type: 'integer' },
  { name: 'ctr', graphField: 'ctr', aliases: ['click_through_rate'], displayName: 'CTR', type: 'percent' },
  { name: 'inline_link_click_ctr', graphField: 'inline_link_click_ctr', aliases: ['link_ctr', 'link_ctr_pct'], displayName: 'Link CTR', type: 'percent' },
  { name: 'cpc', graphField: 'cpc', aliases: ['cost_per_click'], displayName: 'CPC', type: 'currency' },
  { name: 'cpm', graphField: 'cpm', aliases: ['cost_per_mille'], displayName: 'CPM', type: 'currency' },
  { name: 'reach', graphField: 'reach', aliases: ['unique_reach'], displayName: 'Reach', type: 'integer' },
  { name: 'frequency', graphField: 'frequency', aliases: [], displayName: 'Frequency', type: 'float' },
  { name: 'unique_clicks', graphField: 'unique_clicks', aliases: [], displayName: 'Unique clicks', type: 'integer' },
  { name: 'outbound_clicks', graphField: 'outbound_clicks', aliases: [], displayName: 'Outbound clicks', type: 'array' },
  { name: 'actions', graphField: 'actions', aliases: [], displayName: 'Actions', type: 'array' },
  { name: 'action_values', graphField: 'action_values', aliases: [], displayName: 'Action values', type: 'array' },
  { name: 'cost_per_action_type', graphField: 'cost_per_action_type', aliases: [], displayName: 'Cost per action', type: 'array' },
  { name: 'website_purchase_roas', graphField: 'website_purchase_roas', aliases: ['roas', 'purchase_roas'], displayName: 'ROAS', type: 'array' },
  { name: 'registrations', graphField: 'actions', aliases: ['registration'], displayName: 'Registrations', type: 'integer', derived: 'registrations' },
  { name: 'purchases', graphField: 'actions', aliases: ['purchase'], displayName: 'Purchases', type: 'integer', derived: 'purchases' }
]

const NUMBER_GRAPH_FIELDS = new Set(['spend', 'impressions', 'clicks', 'inline_link_clicks', 'ctr', 'inline_link_click_ctr', 'cpc', 'cpm', 'reach', 'frequency', 'unique_clicks'])

/** Canonical action-type priority: registration/purchase fields overlap in Meta actions; never sum them. */
const ACTION_PRIORITY: Record<'registrations' | 'purchases', string[]> = {
  registrations: ['omni_complete_registration', 'complete_registration', 'offsite_conversion.fb_pixel_complete_registration', 'onsite_conversion.complete_registration'],
  purchases: ['omni_purchase', 'purchase', 'offsite_conversion.fb_pixel_purchase', 'onsite_conversion.purchase']
}

interface ReportRow {
  id: string
  name: string | null
  startDate: string
  endDate: string
  status: string | null
  metrics: Record<string, MetricValue>
}

interface AccountReport {
  accountId: string
  name: string | null
  platform: Platform
  matchedBy?: MatchedBy
  currency: string | null
  timezone: string | null
  status: 'ok' | 'partial' | 'no_data' | 'no_delivery' | 'error'
  delivery: 'observed' | 'none' | 'unknown'
  error?: string
  rows: ReportRow[]
  missingMetrics: string[]
}

interface AccountRef {
  id: string
  name?: string
  platform?: Platform
  matchedBy?: MatchedBy
  currency?: string | null
  timezone?: string | null
  queryable?: boolean | null
}

function sanitizeValue(value: unknown, depth = 0): MetricValue {
  if (value === null || typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') return value.slice(0, 200)
  if (depth >= 4) return null
  if (Array.isArray(value)) return value.slice(0, 50).map(item => sanitizeValue(item, depth + 1))
  const record = object(value)
  if (!record) return null
  return Object.fromEntries(Object.entries(record).slice(0, 50)
    .filter(([key]) => /^[a-zA-Z0-9_.:-]{1,100}$/.test(key))
    .map(([key, item]) => [key, sanitizeValue(item, depth + 1)]))
}

function numeric(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** Pick one canonical action type for registrations/purchases so overlapping fields are never summed. */
function derivedAction(actions: unknown, kind: 'registrations' | 'purchases'): number | null {
  if (!Array.isArray(actions)) return null
  const values = new Map<string, number>()
  for (const entry of actions) {
    const row = object(entry)
    if (!row || typeof row.action_type !== 'string') continue
    const value = numeric(row.value)
    if (value !== null) values.set(row.action_type, value)
  }
  for (const type of ACTION_PRIORITY[kind]) if (values.has(type)) return values.get(type)!
  return null
}

function selectMetrics(query: MetaReportQuery) {
  const selected: TokenMetricField[] = []
  const unavailable: { requested: string; reason: 'unknown_metric' }[] = []
  if (query.metrics === 'all') {
    selected.push(...TOKEN_METRICS)
  } else {
    for (const requested of query.metrics) {
      const field = TOKEN_METRICS.find(candidate => candidate.name === requested || candidate.aliases.includes(requested))
      if (!field) unavailable.push({ requested, reason: 'unknown_metric' })
      else if (selected.some(item => item.name === field.name)) continue
      else selected.push(field)
    }
  }
  return { selected, unavailable }
}

function levelIdField(level: Level): { id: string; name: string } | null {
  if (level === 'campaign') return { id: 'campaign_id', name: 'campaign_name' }
  if (level === 'adset') return { id: 'adset_id', name: 'adset_name' }
  if (level === 'ad') return { id: 'ad_id', name: 'ad_name' }
  return null
}

function mapRow(raw: Obj, accountId: string, query: MetaReportQuery, selected: TokenMetricField[], currency: string | null): ReportRow | null {
  const total = query.interval === 'total'
  const startDate = raw.date_start
  const endDate = raw.date_stop
  if (typeof startDate !== 'string' || typeof endDate !== 'string') return null
  if (total ? startDate !== query.startDate || endDate !== query.endDate
    : startDate !== endDate || startDate < query.startDate || endDate > query.endDate) return null

  let id: string | null = null
  let name: unknown = null
  if (query.level === 'ad_account') {
    id = normalizeMetaAccountId(raw.account_id ?? raw.id)
    name = raw.account_name
  } else {
    const fields = levelIdField(query.level)
    if (!fields) return null
    const rawId = raw[fields.id]
    id = typeof rawId === 'string' && rawId ? rawId : null
    name = raw[fields.name]
  }
  if (!id || (query.level === 'ad_account' ? id !== accountId : normalizeMetaAccountId(raw.account_id) !== accountId)) return null

  const metrics: Record<string, MetricValue> = {}
  for (const field of selected) {
    if (field.derived) {
      const value = derivedAction(raw.actions, field.derived)
      if (value !== null) metrics[field.name] = value
      continue
    }
    const rawValue = raw[field.graphField]
    if (rawValue === undefined || rawValue === null) continue
    if (field.name === 'amount_spent') {
      const amount = typeof rawValue === 'string' || typeof rawValue === 'number' ? String(rawValue) : null
      if (amount === null) continue
      metrics[field.name] = currency ? { value: amount, unit: currency } : amount
      continue
    }
    if (typeof rawValue === 'string' && NUMBER_GRAPH_FIELDS.has(field.graphField) && /^-?\d+(\.\d+)?$/.test(rawValue)) {
      metrics[field.name] = Number(rawValue)
      continue
    }
    metrics[field.name] = sanitizeValue(rawValue)
  }
  return { id, name: typeof name === 'string' ? name.slice(0, 240) : null, startDate, endDate, status: null, metrics }
}

async function fetchAccountReport(
  access: ReadAccess,
  account: AccountRef,
  query: MetaReportQuery,
  selected: TokenMetricField[],
  byteLimit: number,
  signal?: AbortSignal
): Promise<AccountReport> {
  const result: AccountReport = {
    accountId: account.id, name: account.name ?? null, platform: account.platform ?? null, matchedBy: account.matchedBy,
    currency: account.currency ?? null, timezone: account.timezone ?? null, status: 'no_data', delivery: 'unknown', rows: [], missingMetrics: []
  }
  if (account.queryable === false) return { ...result, status: 'error', error: 'account_unavailable' }
  const accountLevel = query.level === 'ad_account'
  const graphFields = new Set<string>(['date_start', 'date_stop', 'account_currency'])
  if (accountLevel) {
    graphFields.add('account_id')
    graphFields.add('account_name')
  } else {
    graphFields.add('account_id')
    if (query.level === 'campaign') { graphFields.add('campaign_id'); graphFields.add('campaign_name') }
    else if (query.level === 'adset') { graphFields.add('adset_id'); graphFields.add('adset_name') }
    else if (query.level === 'ad') { graphFields.add('ad_id'); graphFields.add('ad_name') }
  }
  for (const field of selected) graphFields.add(field.graphField)
  // Delivery detection and activeOnly need spend/impressions even when the caller only asked for other metrics.
  if (query.activeOnly) { graphFields.add('spend'); graphFields.add('impressions') }
  const params = {
    fields: [...graphFields].join(','),
    level: accountLevel ? 'account' : query.level,
    time_range: JSON.stringify({ since: query.startDate, until: query.endDate }),
    ...(query.interval === 'day' ? { time_increment: '1' } : {}),
    limit: '500'
  }
  const seenRows = new Set<string>()
  let next: unknown = undefined
  let pages = 0
  let bytes = 0
  let error: string | undefined
  let anyDelivery = false
  let completeDelivery = true
  const present = new Set<string>()

  for (;;) {
    let page: Obj | undefined
    try {
      page = next === undefined
        ? await access.graph(`/${account.id}/insights`, params, signal)
        : await access.graphNext(next, signal)
    } catch (cause) {
      const failure = graphFailure(cause)
      error = failure.code
      break
    }
    if (!page) { error = 'invalid_report'; break }
    const rows = Array.isArray(page.data) ? page.data : []
    for (const entry of rows) {
      const raw = object(entry)
      const currency = typeof raw?.account_currency === 'string' && /^[A-Z]{3}$/.test(raw.account_currency) ? raw.account_currency : result.currency
      const row = raw && mapRow(raw, account.id, query, selected, currency)
      if (!raw || !row) { error = 'invalid_report'; break }
      const key = `${row.id}:${row.startDate}`
      if (seenRows.has(key)) { error = 'invalid_report'; break }
      seenRows.add(key)
      bytes += Buffer.byteLength(JSON.stringify(row))
      if (bytes > byteLimit) { error = 'report_limit'; break }
      result.rows.push(row)
      result.name ??= accountLevel ? row.name : null
      if (typeof currency === 'string') result.currency ??= currency
      for (const [name, value] of Object.entries(row.metrics)) if (value !== null) present.add(name)
      const spendValue = numeric(raw.spend)
      const impressionsValue = numeric(raw.impressions)
      anyDelivery ||= (spendValue !== null && spendValue > 0) || (impressionsValue !== null && impressionsValue > 0)
      completeDelivery &&= spendValue !== null && impressionsValue !== null
    }
    if (error) break
    const paging = object(page.paging)
    if (!paging || paging.next === undefined || paging.next === null) break
    if (pages + 1 >= MAX_REPORT_PAGES) { error = 'report_limit'; break }
    pages += 1
    next = paging.next
  }

  result.missingMetrics = selected.filter(field => !present.has(field.name)).map(field => field.name)
  result.delivery = anyDelivery ? 'observed' : !error && completeDelivery ? 'none' : 'unknown'
  if (error) return { ...result, status: result.rows.length ? 'partial' : 'error', error }
  if (query.activeOnly && result.delivery === 'none') return { ...result, status: 'no_delivery', rows: [] }
  return { ...result, status: result.rows.length ? 'ok' : 'no_data' }
}

export async function readTokenMetaReport(
  manager: MetaAdsTokenConnectionManager,
  query: MetaReportQuery,
  boards: readonly KanbanBoard[],
  options: { signal?: AbortSignal } = {}
): Promise<Record<string, unknown> | undefined> {
  return manager.withReadAccess(async (access) => {
    const known = new Map(access.accounts.map(account => [account.id, account]))
    let accounts: AccountRef[] = (query.accountIds ?? []).map(id => {
      const account = known.get(id)
      return { id, name: account?.name, currency: account?.currency ?? null, timezone: account?.timezoneName ?? null, queryable: Boolean(account) }
    })
    let accountListPartial = false
    if (query.product) {
      const scoped = scopeMetaAccounts(toMetaAccounts(access.accounts), query, boards)
      accountListPartial = false
      accounts = scoped.map(account => {
        const source = known.get(account.id)
        return {
          id: account.id, name: account.name ?? undefined, platform: account.platform,
          matchedBy: account.matchedBy, currency: account.currency ?? null,
          timezone: source?.timezoneName ?? null, queryable: account.queryable
        }
      })
      if (!accounts.length || accounts.length > MAX_ACCOUNTS) return {
        status: accounts.length ? 'scope_too_broad' : 'no_accounts_matched',
        accountListPartial, candidates: accounts
      }
    }
    const { selected, unavailable } = selectMetrics(query)
    const metrics = selected.map(field => ({ name: field.name, displayName: field.displayName, type: field.type }))
    if (!selected.length) return { status: 'no_supported_metrics', unavailable }
    const reports: AccountReport[] = []
    const byteLimit = Math.floor(MAX_REPORT_BYTES / accounts.length)
    for (let index = 0; index < accounts.length; index += 2) {
      reports.push(...await Promise.all(accounts.slice(index, index + 2)
        .map(account => fetchAccountReport(access, account, query, selected, byteLimit, options.signal))))
    }
    const unmatchedPlatforms = query.platforms?.filter(platform => !accounts.some(account => account.platform === platform)) ?? []
    const partial = accountListPartial || unmatchedPlatforms.length > 0 || reports.some(result => result.status === 'partial' || result.status === 'error')
    return {
      status: partial ? 'partial' : 'ok',
      startDate: query.startDate, endDate: query.endDate, interval: query.interval, level: query.level,
      metrics, unavailable, accounts: reports, accountListPartial, unmatchedPlatforms
    }
  })
}
