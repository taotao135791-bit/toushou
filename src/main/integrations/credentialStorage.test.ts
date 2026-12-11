import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { credentialStorage } from './credentialStorage'

const safeStorage = vi.hoisted(() => ({
  isEncryptionAvailable: vi.fn(() => true),
  encryptString: vi.fn((value: string) => Buffer.from(value)),
  decryptString: vi.fn((value: Buffer) => value.toString('utf8'))
}))
vi.mock('electron', () => ({ safeStorage }))

const hostPlatform = process.platform
const nativePlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
let root: string

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...nativePlatform, value: platform })
}

beforeEach(() => {
  vi.clearAllMocks()
  root = mkdtempSync(path.join(os.tmpdir(), 'toushou-local-credential-test-'))
})

afterEach(() => {
  Object.defineProperty(process, 'platform', nativePlatform)
  rmSync(root, { recursive: true, force: true })
})

describe.skipIf(hostPlatform === 'win32')('local credentials on macOS', () => {
  it('stores credentials separately and opens them across instances without using safeStorage', () => {
    setPlatform('darwin')
    const legacy = path.join(root, 'fixture.bin')
    writeFileSync(legacy, 'old encrypted envelope')
    const first = credentialStorage(legacy)
    expect(existsSync(path.dirname(first.filePath))).toBe(false)

    const secret = 'synthetic test token'
    const data = first.backend.encrypt(secret)
    writeFileSync(first.filePath, data, { mode: 0o600 })
    const next = credentialStorage(legacy)
    expect(next.filePath).not.toBe(legacy)
    expect(next.backend.decrypt(readFileSync(next.filePath))).toBe(secret)
    expect(readFileSync(next.filePath).includes(secret)).toBe(false)
    expect(readFileSync(legacy, 'utf8')).toBe('old encrypted envelope')

    const directory = path.dirname(next.filePath)
    expect(statSync(directory).mode & 0o777).toBe(0o700)
    expect(statSync(path.join(directory, 'key')).mode & 0o777).toBe(0o600)
    expect(safeStorage.isEncryptionAvailable).not.toHaveBeenCalled()
    expect(safeStorage.encryptString).not.toHaveBeenCalled()
    expect(safeStorage.decryptString).not.toHaveBeenCalled()
  })

  it('rejects altered envelopes and never creates a key on read', () => {
    setPlatform('darwin')
    const storage = credentialStorage(path.join(root, 'fixture.bin'))
    const data = storage.backend.encrypt('synthetic test token')
    const corrupt = Buffer.from(data)
    corrupt[corrupt.length - 1] ^= 1
    expect(() => storage.backend.decrypt(corrupt)).toThrow()
    expect(storage.backend.decrypt(data)).toBe('synthetic test token')

    const other = credentialStorage(path.join(root, 'different-provider.bin'))
    expect(() => other.backend.decrypt(data)).toThrow()
    const keyPath = path.join(path.dirname(storage.filePath), 'key')
    rmSync(keyPath)
    expect(() => storage.backend.decrypt(data)).toThrow()
    expect(existsSync(keyPath)).toBe(false)
    expect(safeStorage.decryptString).not.toHaveBeenCalled()
  })
})

it('keeps the original storage path and backend outside macOS', () => {
  setPlatform('win32')
  const legacy = path.join(root, 'fixture.bin')
  const storage = credentialStorage(legacy)
  expect(storage.filePath).toBe(legacy)
  expect(storage.backend.isAvailable()).toBe(true)
  expect(storage.backend.decrypt(storage.backend.encrypt('synthetic test token'))).toBe('synthetic test token')
  expect(safeStorage.isEncryptionAvailable).toHaveBeenCalledOnce()
  expect(safeStorage.encryptString).toHaveBeenCalledOnce()
  expect(safeStorage.decryptString).toHaveBeenCalledOnce()
})

it('preserves explicitly injected storage in an isolated profile', () => {
  setPlatform('darwin')
  const filePath = path.join(root, 'fixture.bin')
  const backend = {
    isAvailable: () => true,
    encrypt: (value: string) => Buffer.from(value),
    decrypt: (value: Buffer) => value.toString('utf8')
  }
  expect(credentialStorage(filePath, backend)).toEqual({ filePath, backend })
})
