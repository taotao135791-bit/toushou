import { isBoardDate } from '../../../shared/boardWindows'
import { isMetaAccountId } from '../../../shared/metaReading'
import { classifyError, failure, isFailure, object, readMetaPayload, withCodexMetaReader, type CodexMetaFailure, type CodexMetaReadOptions } from './CodexMetaClient'

export type CodexMetaSpendResult =
  | { status: 'ok'; accountId: string; date: string; timezone: string | null; currency: string; spend: number }
  | { status: 'no_data'; accountId: string; date: string }
  | CodexMetaFailure

/** Parse the provider's structured tool result, never the model's final text. */
export function parseCodexMetaSpend(result: unknown, accountId: string, date: string): CodexMetaSpendResult {
  const payload = readMetaPayload(result)
  if (isFailure(payload)) return payload
  const raw = payload.ad_entities
  const pagination = object(payload.pagination)
  if (payload.next_cursor || pagination?.next_cursor || pagination?.has_more === true || payload.partial || payload.truncated) return failure('invalid_report')
  let rows: unknown = raw
  if (typeof raw === 'string') {
    try { rows = JSON.parse(raw) }
    catch { return classifyError(raw) }
  }
  if (!Array.isArray(rows)) return failure('invalid_report')
  if (rows.length === 0) return { status: 'no_data', accountId, date }
  const row = object(rows[0])
  if (rows.length !== 1 || !row || typeof row.id !== 'string' ||
      row.id.replace(/^act_/, '') !== accountId.slice(4) || row.date_start !== date || row.date_stop !== date) return failure('invalid_report')

  const amount = object(row.amount_spent)
  const currency = amount?.unit
  const value = amount?.value
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) || typeof value !== 'string' || !/^\d+(\.\d+)?$/.test(value)) return failure('invalid_report')
  const spend = Number(value)
  if (!Number.isFinite(spend) || spend > Number.MAX_SAFE_INTEGER) return failure('invalid_report')
  const timezone = row.timezone_name
  if (timezone !== undefined && timezone !== null) {
    if (typeof timezone !== 'string' || !timezone) return failure('invalid_report')
    try { new Intl.DateTimeFormat('en', { timeZone: timezone }) }
    catch { return failure('invalid_report') }
  }
  return { status: 'ok', accountId, date, timezone: timezone ?? null, currency, spend }
}

export async function readCodexMetaSpend(
  input: { accountId: string; date: string },
  options: CodexMetaReadOptions = {}
): Promise<CodexMetaSpendResult> {
  const { accountId, date } = input
  if (!isMetaAccountId(accountId) || !isBoardDate(date)) return failure('invalid_request')
  return withCodexMetaReader(async call => parseCodexMetaSpend(await call('ads_get_ad_entities', {
    ad_account_id: accountId.slice(4),
    level: 'ad_account',
    fields: ['id', 'amount_spent', 'timezone_name'],
    time_range: JSON.stringify({ since: date, until: date }),
    time_increment: '1',
    include_additional_context: false
  }), accountId, date), options)
}
