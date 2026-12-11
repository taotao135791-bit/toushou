import { safeStorage } from 'electron'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { SecureStorageBackend } from './secureStorageCoordinator'

export type SecretBackend = SecureStorageBackend

const electronBackend: SecretBackend = {
  isAvailable: () => safeStorage.isEncryptionAvailable(),
  encrypt: value => safeStorage.encryptString(value),
  decrypt: value => safeStorage.decryptString(value)
}

const envelopeVersion = Buffer.from('TSLC1')
const keyLength = 32
const nonceLength = 12
const tagLength = 16

function isPrivate(stat: { mode: number; uid: number }): boolean {
  return (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.()
}

function checkPrivateDirectory(directory: string): void {
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || !isPrivate(stat)) throw new Error('invalid local credential directory')
}

function readKey(keyPath: string): Buffer {
  const descriptor = openSync(keyPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(descriptor)
    if (!stat.isFile() || stat.size !== keyLength || !isPrivate(stat)) throw new Error('invalid local credential key')
    const key = readFileSync(descriptor)
    if (key.length !== keyLength) throw new Error('invalid local credential key')
    return key
  } finally {
    closeSync(descriptor)
  }
}

function createKey(directory: string, keyPath: string): Buffer {
  const key = randomBytes(keyLength)
  const temporary = path.join(directory, `.key-${randomUUID()}.tmp`)
  const descriptor = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFileSync(descriptor, key)
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    // Install the complete key without replacing a concurrent writer's key.
    try {
      linkSync(temporary, keyPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return readKey(keyPath)
    }
    return key
  } finally {
    rmSync(temporary, { force: true })
  }
}

function localBackend(directory: string, envelopeName: string): SecretBackend {
  const keyPath = path.join(directory, 'key')
  const context = Buffer.from(envelopeName)
  return {
    isAvailable: () => true,
    encrypt(value) {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      checkPrivateDirectory(directory)
      let key: Buffer
      try {
        key = readKey(keyPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        key = createKey(directory, keyPath)
      }
      const nonce = randomBytes(nonceLength)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      cipher.setAAD(context)
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
      return Buffer.concat([envelopeVersion, nonce, cipher.getAuthTag(), ciphertext])
    },
    decrypt(value) {
      const tagStart = envelopeVersion.length + nonceLength
      const bodyStart = tagStart + tagLength
      if (value.length < bodyStart || !value.subarray(0, envelopeVersion.length).equals(envelopeVersion)) {
        throw new Error('invalid local credential envelope')
      }
      checkPrivateDirectory(directory)
      const nonce = value.subarray(envelopeVersion.length, tagStart)
      const decipher = createDecipheriv('aes-256-gcm', readKey(keyPath), nonce)
      decipher.setAAD(context)
      decipher.setAuthTag(value.subarray(tagStart, bodyStart))
      return Buffer.concat([decipher.update(value.subarray(bodyStart)), decipher.final()]).toString('utf8')
    }
  }
}

export function credentialStorage(filePath: string, backend?: SecretBackend): { filePath: string; backend: SecretBackend } {
  if (backend || process.platform !== 'darwin') return { filePath, backend: backend ?? electronBackend }

  // The legacy envelope is left in place. The new key is protected by the
  // account's file permissions and can be used across unsigned app updates.
  const directory = path.join(path.dirname(filePath), 'local-credentials')
  const envelopeName = path.basename(filePath)
  return { filePath: path.join(directory, envelopeName), backend: localBackend(directory, envelopeName) }
}
