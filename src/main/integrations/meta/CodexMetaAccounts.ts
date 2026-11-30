import type { KanbanBoard } from '../../../shared/types'
import { isMetaAccountId } from '../../../shared/metaReading'
import { failure, isFailure, object, readMetaPayload, withCodexMetaReader, type CodexMetaCall, type CodexMetaFailure, type CodexMetaReadOptions } from './CodexMetaClient'

export type MetaPlatform = 'ios' | 'android'
export interface MetaAccountScope { product?: string; search?: string; platforms?: MetaPlatform[] }
interface MetaAccount {
  id: string
  name: string
  businessId: string | null
  currency: string | null
  status: string | null
  queryable: boolean | null
}
export type ScopedMetaAccount = Omit<MetaAccount, 'businessId'> & {
  platform: MetaPlatform | null
  matchedBy: 'product-name' | 'board-binding' | 'board-family' | 'account-name' | 'authorized'
}
type AccountList = { accounts: MetaAccount[]; partial: boolean }
const MAX_ACCOUNT_PAGES = 10

export function normalizeMetaAccountId(value: unknown): string | null {
  const id = typeof value === 'string' && /^\d{1,30}$/.test(value) ? `act_${value}` : value
  return isMetaAccountId(id) ? id : null
}

export function parseMetaAccountScope(value: Record<string, unknown>): MetaAccountScope | null {
  const { product, search, platforms } = value
  const text = (term: unknown) => typeof term === 'string' && term.length <= 120 && normalizeName(term).length >= 2
  if ((product !== undefined && !text(product)) || (search !== undefined && !text(search))) return null
  if (platforms !== undefined && (!Array.isArray(platforms) || platforms.length === 0 || platforms.length > 2 ||
      new Set(platforms).size !== platforms.length || platforms.some(platform => platform !== 'ios' && platform !== 'android'))) return null
  return { product: product as string | undefined, search: search as string | undefined, platforms: platforms as MetaPlatform[] | undefined }
}

const normalizeName = (name: string) => name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

function accountNaming(name: string): { platform: MetaPlatform; family: string; index: string | null } | null {
  const match = /^(?:(.*?)[\s_./-]+)?(ios|and(?:roid)?)(?:[\s_./-]*(\d+))?(?:$|[\s_./-])/i.exec(name.normalize('NFKC'))
  return match ? {
    platform: match[2].toLowerCase() === 'ios' ? 'ios' : 'android',
    family: normalizeName(match[1] ?? ''),
    index: match[3]?.replace(/^0+(?=\d)/, '') ?? null
  } : null
}

function productBindings(boards: readonly KanbanBoard[], product: string): Set<string> {
  return new Set(boards.filter(board => normalizeName(board.name).includes(product)).flatMap(board =>
    board.widgets.filter(widget => widget.type === 'meta-reading').flatMap(widget => {
      const id = normalizeMetaAccountId(widget.config.accountId)
      return id ? [id] : []
    })
  ))
}

export function scopeMetaAccounts(accounts: MetaAccount[], scope: MetaAccountScope, boards: readonly KanbanBoard[]): ScopedMetaAccount[] {
  const product = scope.product ? normalizeName(scope.product) : ''
  const search = scope.search ? normalizeName(scope.search) : ''
  const alias = scope.search ? accountNaming(scope.search) : null
  const bindings = product ? productBindings(boards, product) : new Set<string>()
  const named = (account: MetaAccount) => product !== '' && normalizeName(account.name).includes(product)
  const familyKeys = new Set(accounts.flatMap(account => {
    const naming = accountNaming(account.name)
    return naming?.family && account.businessId && (bindings.has(account.id) || named(account))
      ? [`${account.businessId}:${naming.family}`] : []
  }))

  return accounts.flatMap(({ businessId, ...account }) => {
    const naming = accountNaming(account.name)
    if (scope.platforms && (!naming || !scope.platforms.includes(naming.platform))) return []
    const matchesSearch = alias && !alias.family && alias.index
      ? naming?.platform === alias.platform && naming.index === alias.index
      : [account.name, account.id].some(name => normalizeName(name).includes(search))
    if (search && !matchesSearch) return []
    let matchedBy: ScopedMetaAccount['matchedBy'] = search ? 'account-name' : 'authorized'
    if (product) {
      if (bindings.has(account.id)) matchedBy = 'board-binding'
      else if (named({ ...account, businessId })) matchedBy = 'product-name'
      else if (naming?.family && familyKeys.has(`${businessId}:${naming.family}`)) matchedBy = 'board-family'
      else return []
    }
    return [{ ...account, platform: naming?.platform ?? null, matchedBy }]
  })
}

export async function fetchCodexMetaAccounts(call: CodexMetaCall): Promise<AccountList | CodexMetaFailure> {
  const accounts = new Map<string, MetaAccount>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < MAX_ACCOUNT_PAGES; page += 1) {
    const payload = readMetaPayload(await call('ads_get_ad_accounts', { limit: 50, ...(cursor ? { cursor } : {}) }))
    if (isFailure(payload) || !Array.isArray(payload.ad_accounts)) {
      if (page > 0) break
      return isFailure(payload) ? payload : failure('invalid_report')
    }
    let valid = true
    for (const entry of payload.ad_accounts) {
      const row = object(entry)
      const id = normalizeMetaAccountId(row?.ad_account_id)
      if (!row || !id || typeof row.ad_account_name !== 'string' || !row.ad_account_name.trim()) { valid = false; continue }
      if (accounts.has(id)) continue
      accounts.set(id, {
        id, name: row.ad_account_name.slice(0, 240),
        businessId: typeof row.business_id === 'string' && /^\d{1,30}$/.test(row.business_id) ? row.business_id : null,
        status: typeof row.account_status === 'string' && /^[A-Z0-9_]{1,40}$/.test(row.account_status) ? row.account_status : null,
        currency: typeof row.currency === 'string' && /^[A-Z]{3}$/.test(row.currency) ? row.currency : null,
        queryable: row.is_ads_mcp_enabled === false || row.is_queryable === false ? false : row.is_queryable === true ? true : null
      })
    }
    if (!valid) return { accounts: [...accounts.values()], partial: true }
    if (!payload.next_cursor) return { accounts: [...accounts.values()], partial: Boolean(payload.partial || payload.truncated) }
    if (typeof payload.next_cursor !== 'string' || payload.next_cursor.length > 4_096 || cursors.has(payload.next_cursor)) break
    cursor = payload.next_cursor
    cursors.add(cursor)
  }
  return { accounts: [...accounts.values()], partial: true }
}

export async function readCodexMetaAccounts(
  scope: MetaAccountScope, boards: readonly KanbanBoard[], options: CodexMetaReadOptions = {}
) {
  return withCodexMetaReader(async call => {
    const result = await fetchCodexMetaAccounts(call)
    if (isFailure(result)) return result
    return { status: 'ok' as const, accounts: scopeMetaAccounts(result.accounts, scope, boards), partial: result.partial }
  }, options)
}
