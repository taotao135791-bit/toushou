import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import {
  FB_READING_ACCOUNT_MAX,
  FbReadingAccountEntry,
  FbReadingAccountRef,
  isValidFbReadingAct,
  isValidFbReadingBusinessId
} from '../shared/fbReading'

/**
 * Local FB-reading account registry (userData/fb-reading-accounts.json).
 * Colleagues manage their own ad accounts here; nothing leaves the machine.
 * It starts empty and holds only what the user added: an emptied list stays
 * empty.
 */
export type { FbReadingAccountEntry }

export const FB_READING_ACCOUNT_LIMITS = {
  maxAccounts: FB_READING_ACCOUNT_MAX,
  maxAliasLength: 40
} as const

/** Pure parse+validate for the persisted document (test-friendly). */
export function parseFbReadingAccounts(json: string): FbReadingAccountEntry[] {
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return []
  }
  return validatedAccounts(raw)
}

function validatedAccounts(raw: unknown): FbReadingAccountEntry[] {
  if (!Array.isArray(raw)) return []
  const entries: FbReadingAccountEntry[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const candidate = item as Record<string, unknown>
    const alias = typeof candidate.alias === 'string' ? candidate.alias.trim() : ''
    if (!alias || alias.length > FB_READING_ACCOUNT_LIMITS.maxAliasLength) continue
    if (!isValidFbReadingAct(candidate.act)) continue
    if (!isValidFbReadingBusinessId(candidate.businessId ?? null)) continue
    if (typeof candidate.id !== 'string' || candidate.id.length === 0 || candidate.id.length > 64) continue
    if (typeof candidate.createdAt !== 'number' || !Number.isFinite(candidate.createdAt)) continue
    if (entries.some((entry) => entry.act === candidate.act || entry.id === candidate.id)) continue
    entries.push({
      id: candidate.id,
      alias,
      act: candidate.act,
      businessId: (candidate.businessId as string | null) ?? null,
      createdAt: candidate.createdAt
    })
  }
  return entries.slice(0, FB_READING_ACCOUNT_LIMITS.maxAccounts)
}

/** Pure merge that dedupes by act; returns the next list and the added refs. */
export function mergeFbReadingAccounts(
  prev: FbReadingAccountEntry[],
  refs: FbReadingAccountRef[],
  now: number = Date.now()
): { accounts: FbReadingAccountEntry[]; added: FbReadingAccountRef[] } {
  const next = [...prev]
  const added: FbReadingAccountRef[] = []
  for (const ref of refs) {
    if (next.length >= FB_READING_ACCOUNT_LIMITS.maxAccounts) break
    const alias = ref.alias.trim()
    if (!alias || alias.length > FB_READING_ACCOUNT_LIMITS.maxAliasLength) continue
    if (!isValidFbReadingAct(ref.act)) continue
    if (!isValidFbReadingBusinessId(ref.businessId)) continue
    if (next.some((entry) => entry.act === ref.act)) continue
    const entry = { id: randomUUID(), alias, act: ref.act, businessId: ref.businessId, createdAt: now }
    next.push(entry)
    added.push({ alias, act: ref.act, businessId: ref.businessId })
  }
  return { accounts: next, added }
}

function accountsPath(): string {
  return path.join(app.getPath('userData'), 'fb-reading-accounts.json')
}

function writeAccounts(entries: FbReadingAccountEntry[]): void {
  const file = accountsPath()
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(entries, null, 2) + '\n', 'utf-8')
  renameSync(tmp, file)
}

export function listFbReadingAccounts(): FbReadingAccountEntry[] {
  try {
    return parseFbReadingAccounts(readFileSync(accountsPath(), 'utf-8'))
  } catch {
    // Missing or unreadable file: no accounts yet.
    return []
  }
}

// Only a missing file is an empty registry. Never write through a partial parse.
function accountsForUpdate(): FbReadingAccountEntry[] {
  let text: string
  try { text = readFileSync(accountsPath(), 'utf-8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const raw: unknown = JSON.parse(text)
  const entries = validatedAccounts(raw)
  if (!Array.isArray(raw) || entries.length !== raw.length) throw new Error('Invalid local Facebook account list')
  return entries
}

export function appendFbReadingAccounts(refs: FbReadingAccountRef[]): {
  accounts: FbReadingAccountEntry[]
  added: FbReadingAccountRef[]
} {
  const merged = mergeFbReadingAccounts(accountsForUpdate(), refs)
  if (merged.added.length > 0) writeAccounts(merged.accounts)
  return merged
}

export function removeFbReadingAccount(id: string): FbReadingAccountEntry[] {
  const next = accountsForUpdate().filter((entry) => entry.id !== id)
  writeAccounts(next)
  return next
}
