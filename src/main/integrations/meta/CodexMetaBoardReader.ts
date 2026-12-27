import { isBoardDate } from '../../../shared/boardWindows'
import { boardReadingRangeDates } from '../../../shared/fbReading'
import { isMetaAccountId, isMetaReadingRange, type MetaReadingAccount, type MetaReadingResult, type MetaReadingSummary } from '../../../shared/metaReading'
import { readCodexMetaAccounts } from './CodexMetaAccounts'
import { readCodexMetaReport } from './CodexMetaReporting'
import { object } from './CodexMetaClient'
import { withCodexMetaReadAccess } from './CodexMetaConnection'
import { isTokenMetaFallbackError, readTokenMetaAccounts, readTokenMetaReport } from './MetaTokenReporting'
import { metaAdsTokenConnection } from '../../metaTokenConnection'

type BoardReport = NonNullable<Awaited<ReturnType<typeof readCodexMetaReport>>>

let active = 0
function metric(raw: unknown): number | null {
  const value = object(raw)?.value ?? raw
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(\.\d+)?$/.test(value))) return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

export async function readCodexMetaBoard(input: unknown): Promise<MetaReadingResult<MetaReadingSummary | { accounts: MetaReadingAccount[]; partial: boolean }>> {
  const query = object(input)
  const action = query?.action
  if (!query || (action !== 'accounts' && action !== 'summary') ||
      Object.keys(query).some(key => !(action === 'accounts' ? ['action'] : ['action', 'accountId', 'range', 'window']).includes(key))) return { ok: false, error: 'Meta 读取参数无效。' }
  if (active >= 4) return { ok: false, error: 'Meta 正在读取，请稍后重试。' }
  active++
  try {
    if (action === 'accounts') {
      const tokenAccounts = await readTokenMetaAccounts(metaAdsTokenConnection(), {}, [])
      if (tokenAccounts && tokenAccounts.status === 'ok') {
        return { ok: true, data: { partial: tokenAccounts.partial, accounts: tokenAccounts.accounts.filter(row => row.queryable === true).map(({ id, name, currency }) => ({ id, name, currency, timezone: null })) } }
      }
      const result = await withCodexMetaReadAccess(signal => readCodexMetaAccounts({}, [], { signal }))
      if (!result) return { ok: false, error: '请先在连接页连接 Meta Ads。' }
      if (result.status !== 'ok') return { ok: false, error: '无法读取 Meta 账户，请在连接页检查授权。' }
      return { ok: true, data: { partial: result.partial, accounts: result.accounts.filter(row => row.queryable === true).map(({ id, name, currency }) => ({ id, name, currency, timezone: null })) } }
    }
    const { accountId, range } = query
    if (!isMetaAccountId(accountId) || !isMetaReadingRange(range)) return { ok: false, error: '请选择有效的 Meta 广告账户和日期范围。' }
    const window = query.window === undefined ? boardReadingRangeDates(range) : object(query.window)
    if (!window || Object.keys(window).some(key => key !== 'start' && key !== 'end') || !isBoardDate(window.start) || !isBoardDate(window.end) ||
        window.start > window.end || Date.parse(window.end) - Date.parse(window.start) > 29 * 86_400_000) return { ok: false, error: '请选择有效的 Meta 日期范围（最多30天）。' }
    const { start, end } = window
    const reportQuery = {
      accountIds: [accountId], startDate: start, endDate: end, level: 'ad_account' as const, interval: 'day' as const,
      metrics: ['amount_spent', 'impressions', 'clicks'], activeOnly: false
    }
    // Prefer the pasted Access Token connection when connected; fall back to official/Codex Meta when token read fails on auth/scope/transport.
    const tokenResult = await readTokenMetaReport(metaAdsTokenConnection(), reportQuery, [])
    let result: BoardReport | undefined = tokenResult && !isTokenMetaFallbackError(tokenResult)
      ? tokenResult as unknown as BoardReport
      : undefined
    if (!result) {
      const codexResult = await withCodexMetaReadAccess(signal => readCodexMetaReport(reportQuery, [], { signal }))
      if (codexResult) result = codexResult
      else if (tokenResult) result = tokenResult as unknown as BoardReport
    }
    if (!result) return { ok: false, error: '请先在连接页连接 Meta Ads。' }
    if (result.status !== 'ok' || !('accounts' in result) || result.unavailable.length) return { ok: false, error: 'Meta 每日读数未完成，请检查连接和账户权限后重试。' }
    const account = result.accounts[0]
    if (!account || (account.status !== 'ok' && account.status !== 'no_data')) return { ok: false, error: 'Meta 每日读数未完成，请稍后重试。' }
    return { ok: true, data: {
      account: { id: accountId, name: account.name ?? accountId, currency: account.currency, timezone: account.timezone },
      range, start, end, readAt: Date.now(),
      rows: account.rows.map(row => ({ date: row.startDate, spend: metric(row.metrics.amount_spent), impressions: metric(row.metrics.impressions), clicks: metric(row.metrics.clicks) }))
    } }
  } catch {
    return { ok: false, error: 'Meta 读取未完成，请在连接页检查授权后重试。' }
  } finally { active-- }
}
