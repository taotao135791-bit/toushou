import { isBoardDate } from '../../../shared/boardWindows'
import type { KanbanBoard } from '../../../shared/types'
import { fetchCodexMetaAccounts, normalizeMetaAccountId, parseMetaAccountScope, scopeMetaAccounts, type MetaAccountScope, type ScopedMetaAccount } from './CodexMetaAccounts'
import { classifyError, failure, isFailure, object, readMetaPayload, withCodexMetaReader, type CodexMetaCall, type CodexMetaFailure, type CodexMetaReadOptions, type Obj } from './CodexMetaClient'

const LEVELS = ['ad_account', 'campaign', 'adset', 'ad'] as const
type Level = typeof LEVELS[number]
const DEFAULT_METRICS = ['amount_spent', 'impressions', 'clicks', 'ctr']
const MAX_ACCOUNTS = 12
const MAX_REPORT_PAGES = 8
const MAX_REPORT_BYTES = 180_000
const FIELD_NAME = /^[a-z0-9][a-z0-9_]{0,99}$/
type MetricValue = number | string | null | MetricValue[] | { [key: string]: MetricValue }

export interface MetaReportQuery extends Omit<MetaAccountScope, 'search'> {
  accountIds?: string[]
  startDate: string
  endDate: string
  level: Level
  interval: 'total' | 'day'
  metrics: string[] | 'all'
  activeOnly: boolean
}

interface MetaField {
  name: string
  aliases: string[]
  displayName: string
  type: string
  levels: Level[]
  isMetric: boolean
}
interface MetaReportRow {
  id: string
  name: string | null
  startDate: string
  endDate: string
  status: string | null
  metrics: Record<string, MetricValue>
}
interface AccountRef { id: string; name?: string; platform?: ScopedMetaAccount['platform']; matchedBy?: ScopedMetaAccount['matchedBy']; currency?: string | null; queryable?: boolean | null }
interface AccountReport {
  accountId: string
  name: string | null
  platform: ScopedMetaAccount['platform']
  matchedBy?: ScopedMetaAccount['matchedBy']
  currency: string | null
  timezone: string | null
  status: 'ok' | 'partial' | 'no_data' | 'no_delivery' | 'error'
  delivery: 'observed' | 'none' | 'unknown'
  error?: CodexMetaFailure['code'] | 'report_limit'
  rows: MetaReportRow[]
  missingMetrics: string[]
}

export function parseMetaReportQuery(value: Obj): MetaReportQuery | null {
  const { startDate, endDate, level = 'ad_account', interval = 'total', metrics = DEFAULT_METRICS, activeOnly, accountIds } = value
  if (Object.keys(value).some(key => !['action', 'accountIds', 'product', 'platforms', 'startDate', 'endDate', 'level', 'interval', 'metrics', 'activeOnly'].includes(key))) return null
  const scope = parseMetaAccountScope(value)
  if (!scope || (accountIds === undefined) === (scope.product === undefined) || (accountIds !== undefined && scope.platforms)) return null
  if (!isBoardDate(startDate) || !isBoardDate(endDate) || startDate > endDate || (interval !== 'total' && interval !== 'day')) return null
  const days = (Date.parse(endDate) - Date.parse(startDate)) / 86_400_000 + 1
  if (days > (interval === 'day' ? 90 : 366) || !LEVELS.includes(level as Level)) return null
  if (metrics !== 'all' && (!Array.isArray(metrics) || metrics.length === 0 || metrics.length > 100 ||
      metrics.some(metric => typeof metric !== 'string' || !FIELD_NAME.test(metric.toLowerCase())))) return null
  if (activeOnly !== undefined && typeof activeOnly !== 'boolean') return null
  let ids: string[] | undefined
  if (accountIds !== undefined) {
    if (!Array.isArray(accountIds) || accountIds.length === 0 || accountIds.length > MAX_ACCOUNTS) return null
    const normalized = accountIds.map(normalizeMetaAccountId)
    if (normalized.some(id => !id)) return null
    ids = [...new Set(normalized as string[])]
  }
  return {
    product: scope.product, platforms: scope.platforms, accountIds: ids,
    startDate, endDate, level: level as Level, interval,
    metrics: metrics === 'all' ? metrics : [...new Set((metrics as string[]).map(metric => metric.toLowerCase()))],
    activeOnly: activeOnly ?? (scope.product !== undefined)
  }
}

async function getMetricFields(call: CodexMetaCall, query: MetaReportQuery) {
  const payload = readMetaPayload(await call('ads_get_field_context', query.metrics === 'all' ? {} : {
    field_names: [...new Set([...query.metrics, ...(query.activeOnly ? ['amount_spent', 'impressions'] : [])])]
  }))
  if (isFailure(payload)) return payload
  if (!Array.isArray(payload.fields)) return failure('invalid_report')
  const fields: MetaField[] = payload.fields.flatMap(entry => {
    const field = object(entry)
    if (!field || typeof field.name !== 'string' || !FIELD_NAME.test(field.name) || !Array.isArray(field.levels)) return []
    return [{
      name: field.name, displayName: (typeof field.display_name === 'string' ? field.display_name : field.name).slice(0, 120),
      aliases: Array.isArray(field.aliases) ? field.aliases.filter((alias): alias is string => typeof alias === 'string' && FIELD_NAME.test(alias)) : [],
      type: (typeof field.type === 'string' ? field.type : '').slice(0, 40),
      levels: field.levels.filter((level): level is Level => LEVELS.includes(level)),
      isMetric: field.is_metric === true
    }]
  })
  const selected = new Map<string, MetaField>()
  const unavailable: { requested: string; reason: 'unknown_metric' | 'unsupported_level' }[] = []
  if (query.metrics === 'all') {
    for (const field of fields) if (field.isMetric && field.levels.includes(query.level)) selected.set(field.name, field)
  } else {
    for (const requested of query.metrics) {
      const field = fields.find(candidate => candidate.name === requested || candidate.aliases.includes(requested))
      if (!field) unavailable.push({ requested, reason: 'unknown_metric' })
      else if (!field.levels.includes(query.level)) unavailable.push({ requested, reason: 'unsupported_level' })
      else selected.set(field.name, field)
    }
  }
  return { selected: [...selected.values()], unavailable }
}

function reportRows(raw: unknown): unknown[] | CodexMetaFailure {
  let rows = raw
  if (typeof raw === 'string') {
    try { rows = JSON.parse(raw) }
    catch { return classifyError(raw) }
  }
  return Array.isArray(rows) ? rows : failure('invalid_report')
}

function metricValue(value: unknown, depth = 0): MetricValue {
  if (value === null || typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') return value.slice(0, 200)
  if (depth >= 4) return null
  if (Array.isArray(value)) return value.slice(0, 50).map(item => metricValue(item, depth + 1))
  const record = object(value)
  if (!record) return null
  return Object.fromEntries(Object.entries(record).slice(0, 50)
    .filter(([key]) => /^[a-zA-Z0-9_.:-]{1,100}$/.test(key))
    .map(([key, item]) => [key, metricValue(item, depth + 1)]))
}

function deliveryValue(value: unknown): number | null {
  const raw = object(value)?.value ?? value
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^\d+(\.\d+)?$/.test(raw))) return null
  const amount = Number(raw)
  return Number.isFinite(amount) && amount >= 0 ? amount : null
}

function normalizeRow(row: Obj, id: string, query: MetaReportQuery, fields: MetaField[]): MetaReportRow | null {
  const total = query.interval === 'total'
  const startDate = row.date_start ?? (total ? query.startDate : null)
  const endDate = row.date_stop ?? (total ? query.endDate : null)
  if (!isBoardDate(startDate) || !isBoardDate(endDate) || (total
    ? startDate !== query.startDate || endDate !== query.endDate
    : startDate !== endDate || startDate < query.startDate || endDate > query.endDate)) return null
  const rowId = query.level === 'ad_account' ? normalizeMetaAccountId(row.id) : row.id
  if (query.level === 'ad_account' ? rowId !== id : normalizeMetaAccountId(row.account_id) !== id) return null
  if (typeof rowId !== 'string' || !/^(act_)?\d{1,30}$/.test(rowId)) return null
  const metrics: Record<string, MetricValue> = {}
  for (const field of fields) {
    const names = [field.name, ...field.aliases]
    const match = names.find(name => Object.hasOwn(row, name))
    const variants = Object.fromEntries(Object.entries(row).flatMap(([key, value]) => {
      const prefix = names.find(name => key.startsWith(`${name}:`))
      return prefix ? [[key.slice(prefix.length + 1, prefix.length + 101), metricValue(value)]] : []
    }))
    if (Object.keys(variants).length) metrics[field.name] = { ...(match ? { value: metricValue(row[match]) } : {}), ...variants }
    else if (match) metrics[field.name] = metricValue(row[match])
  }
  return {
    id: rowId, startDate, endDate, metrics,
    name: typeof row.name === 'string' ? row.name.slice(0, 240) : null,
    status: typeof row.effective_status === 'string' && /^[A-Z0-9_]{1,40}$/.test(row.effective_status) ? row.effective_status : null
  }
}

function accountResult(account: AccountRef): AccountReport {
  return {
    accountId: account.id, name: account.name ?? null, platform: account.platform ?? null,
    matchedBy: account.matchedBy, currency: account.currency ?? null, timezone: null,
    status: 'no_data', delivery: 'unknown', rows: [], missingMetrics: []
  }
}

async function fetchAccountReport(call: CodexMetaCall, account: AccountRef, query: MetaReportQuery, fields: MetaField[], byteLimit: number): Promise<AccountReport> {
  const result = accountResult(account)
  if (account.queryable === false) return { ...result, status: 'error', error: 'account_unavailable' }
  const seenRows = new Set<string>()
  const seenCursors = new Set<string>()
  const present = new Set<string>()
  const accountLevel = query.level === 'ad_account'
  const args = {
    ad_account_id: account.id.slice(4), level: query.level,
    fields: [...new Set(['id', 'name', ...(accountLevel ? ['timezone_name'] : ['account_id', 'effective_status']),
      ...(query.activeOnly ? ['amount_spent', 'impressions'] : []), ...fields.map(field => field.name)])],
    time_range: JSON.stringify({ since: query.startDate, until: query.endDate }),
    time_increment: query.interval === 'day' ? '1' : 'all_days',
    reporting_purpose: ['metric_lookup'], include_additional_context: false
  }
  let anyDelivery = false
  let completeDeliveryData = true
  let bytes = 0
  let cursor: string | undefined
  let error: AccountReport['error']
  for (let page = 0; page < MAX_REPORT_PAGES; page += 1) {
    let payload: ReturnType<typeof readMetaPayload>
    try { payload = readMetaPayload(await call('ads_get_ad_entities', { ...args, ...(cursor ? { cursor } : {}) })) }
    catch (e) { payload = isFailure(e) ? e : failure('query_failed') }
    if (isFailure(payload)) { error = payload.code; break }
    const rows = reportRows(payload.ad_entities)
    if (isFailure(rows)) { error = rows.code; break }
    for (const entry of rows) {
      const raw = object(entry)
      const row = raw && normalizeRow(raw, account.id, query, fields)
      if (!raw || !row) { error = 'invalid_report'; break }
      const unit = object(raw.amount_spent)?.unit
      if (result.currency && typeof unit === 'string' && /^[A-Z]{3}$/.test(unit) && unit !== result.currency) {
        error = 'invalid_report'
        break
      }
      const key = `${row.id}:${row.startDate}`
      if (seenRows.has(key)) { error = 'invalid_report'; break }
      seenRows.add(key)
      bytes += Buffer.byteLength(JSON.stringify(row))
      if (bytes > byteLimit) { error = 'report_limit'; break }
      result.rows.push(row)
      for (const [name, value] of Object.entries(row.metrics)) if (value !== null) present.add(name)
      const spend = deliveryValue(raw.amount_spent)
      const impressions = deliveryValue(raw.impressions)
      anyDelivery ||= (spend !== null && spend > 0) || (impressions !== null && impressions > 0)
      completeDeliveryData &&= spend !== null && impressions !== null
      result.name ??= accountLevel ? row.name : null
      const currency = object(raw.amount_spent)?.unit
      if (typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)) result.currency ??= currency
      if (typeof raw.timezone_name === 'string' && raw.timezone_name.length <= 80) {
        try { new Intl.DateTimeFormat('en', { timeZone: raw.timezone_name }); result.timezone ??= raw.timezone_name } catch { /* unknown timezone */ }
      }
    }
    if (error) break
    const paging = object(payload.pagination)
    const next = paging?.next_cursor ?? payload.next_cursor
    if (!next) {
      if (payload.partial || payload.truncated || paging?.has_more === true) error = 'report_limit'
      break
    }
    if (typeof next !== 'string' || next.length > 4_096 || seenCursors.has(next)) { error = 'invalid_report'; break }
    if (page === MAX_REPORT_PAGES - 1) { error = 'report_limit'; break }
    cursor = next
    seenCursors.add(cursor)
  }
  result.missingMetrics = fields.filter(field => !present.has(field.name)).map(field => field.name)
  result.delivery = anyDelivery ? 'observed' : !error && completeDeliveryData ? 'none' : 'unknown'
  if (error) return { ...result, status: result.rows.length ? 'partial' : 'error', error }
  if (query.activeOnly && result.delivery === 'none') return { ...result, status: 'no_delivery', rows: [] }
  return { ...result, status: result.rows.length ? 'ok' : 'no_data' }
}

export async function readCodexMetaReport(query: MetaReportQuery, boards: readonly KanbanBoard[], options: CodexMetaReadOptions = {}) {
  return withCodexMetaReader(async call => {
    let accountListPartial = false
    let accounts: AccountRef[] = (query.accountIds ?? []).map(id => ({ id }))
    if (query.product) {
      const list = await fetchCodexMetaAccounts(call)
      if (isFailure(list)) return list
      accountListPartial = list.partial
      accounts = scopeMetaAccounts(list.accounts, query, boards)
      if (!accounts.length || accounts.length > MAX_ACCOUNTS) return {
        status: accounts.length ? 'scope_too_broad' as const : 'no_accounts_matched' as const,
        accountListPartial, candidates: accounts
      }
    }
    const selection = await getMetricFields(call, query)
    if (isFailure(selection)) return selection
    const { selected, unavailable } = selection
    const metrics = selected.map(({ name, displayName, type }) => ({ name, displayName, type }))
    if (!selected.length) return { status: 'no_supported_metrics' as const, unavailable }
    const reports: AccountReport[] = []
    const byteLimit = Math.floor(MAX_REPORT_BYTES / accounts.length)
    for (let index = 0; index < accounts.length; index += 2) {
      reports.push(...await Promise.all(accounts.slice(index, index + 2).map(account => fetchAccountReport(call, account, query, selected, byteLimit))))
    }
    const unmatchedPlatforms = query.platforms?.filter(platform => !accounts.some(account => account.platform === platform)) ?? []
    const partial = accountListPartial || unmatchedPlatforms.length > 0 || reports.some(result => result.status === 'partial' || result.status === 'error')
    return {
      status: partial ? 'partial' as const : 'ok' as const,
      startDate: query.startDate, endDate: query.endDate, interval: query.interval, level: query.level,
      metrics, unavailable, accounts: reports, accountListPartial, unmatchedPlatforms
    }
  }, { timeoutMs: 120_000, ...options })
}
