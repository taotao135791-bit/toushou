import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { app } from 'electron'

/**
 * Per-install device id + report id.
 *
 * The device id is a random value generated on first use and stored in app
 * data — no hardware serials, MAC addresses or OS identifiers are read.
 * Report ids combine a short device prefix, local date/time and a random
 * suffix so different users' reports cannot collide.
 */

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function randomCode(length: number): string {
  const bytes = randomBytes(length)
  let out = ''
  for (let index = 0; index < length; index++) out += ALPHABET[bytes[index] % ALPHABET.length]
  return out
}

export function deviceIdFile(): string {
  return path.join(app.getPath('userData'), 'diagnostics', 'device-id')
}

export function getDeviceId(): string {
  const file = deviceIdFile()
  try {
    const existing = readFileSync(file, 'utf8').trim()
    if (/^[A-Z2-9]{10}$/.test(existing)) return existing
  } catch { /* create below */ }
  const id = randomCode(10)
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    const temp = `${file}.${randomUUID()}.tmp`
    writeFileSync(temp, id + '\n', { mode: 0o600 })
    renameSync(temp, file)
  } catch { /* a non-persisted id still works for this run */ }
  return id
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

export function makeReportId(deviceId: string, now: Date = new Date(), random: () => string = () => randomCode(4)): string {
  const date = `${pad(now.getFullYear() % 100)}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}`
  return `TS-${deviceId.slice(0, 6)}-${date}-${time}-${random()}`
}
