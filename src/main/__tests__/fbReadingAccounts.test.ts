import { describe, expect, it, vi } from 'vitest'

import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

let dir: string
vi.mock('electron', () => ({ app: { getPath: () => dir } }))

import {
  FB_READING_ACCOUNT_LIMITS,
  appendFbReadingAccounts,
  removeFbReadingAccount,
  mergeFbReadingAccounts,
  parseFbReadingAccounts
} from '../fbReadingAccounts'

describe('fb reading account registry (pure halves)', () => {
  it('parses valid entries and drops malformed or duplicate ones', () => {
    const json = JSON.stringify([
      { id: 'a1', alias: '示例-IOS', act: '9000000000000101', businessId: '9000000000000201', createdAt: 1 },
      { id: 'a1', alias: 'dup id', act: '999', businessId: null, createdAt: 2 },
      { id: 'a2', alias: '', act: '123456', businessId: null, createdAt: 3 },
      { id: 'a3', alias: 'bad act', act: 'abc', businessId: null, createdAt: 4 },
      { id: 'a4', alias: 'dup act', act: '9000000000000101', businessId: null, createdAt: 5 },
      'junk'
    ])
    const entries = parseFbReadingAccounts(json)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ id: 'a1', alias: '示例-IOS', act: '9000000000000101' })
  })

  it('returns empty for unreadable documents', () => {
    expect(parseFbReadingAccounts('not json')).toEqual([])
    expect(parseFbReadingAccounts('{}')).toEqual([])
  })

  it('merges by act, validates refs, and caps the registry size', () => {
    const existing = Array.from({ length: FB_READING_ACCOUNT_LIMITS.maxAccounts - 1 }, (_, index) => ({
      id: `id-${index}`,
      alias: `acc-${index}`,
      act: String(100000 + index),
      businessId: null,
      createdAt: index
    }))
    const merged = mergeFbReadingAccounts(existing, [
      { alias: '新账户', act: '999999', businessId: null },
      { alias: '', act: '888888', businessId: null },
      { alias: '坏ID', act: 'abc', businessId: null },
      { alias: '坏BM', act: '777777', businessId: 'xyz' }
    ])
    expect(merged.added).toEqual([{ alias: '新账户', act: '999999', businessId: null }])
    expect(merged.accounts).toHaveLength(FB_READING_ACCOUNT_LIMITS.maxAccounts)

    const over = mergeFbReadingAccounts(merged.accounts, [{ alias: '再多一个', act: '666666', businessId: null }])
    expect(over.added).toEqual([])
  })
})

it.each(['{', '[null]'])('protects an unreadable account registry on add and remove', data => {
  dir = mkdtempSync(path.join(tmpdir(), 'test-fb-registry-'))
  const file = path.join(dir, 'fb-reading-accounts.json')
  try {
    writeFileSync(file, data)
    expect(() => appendFbReadingAccounts([{ alias: 'Test', act: '123456', businessId: null }])).toThrow()
    expect(() => removeFbReadingAccount('missing')).toThrow()
    expect(readFileSync(file, 'utf8')).toBe(data)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
