import type { FileHandle } from 'node:fs/promises'

interface TarRange { offset: number; size: number }
export interface RecoveryTar {
  id: string
  journal: TarRange
  blobs: Map<string, TarRange>
}

const BLOCK = 512
const MAX_ARCHIVE = 2 * 1024 ** 3 // Same bound as OMP session-transfer.
const MAX_METADATA = 64 * 1024
const MAX_MEMBERS = 65_536
const ZERO_BLOCK = Buffer.alloc(BLOCK)
const HASH = /^blobs\/([0-9a-f]{64})$/

export async function readTarRange(file: FileHandle, { offset, size }: TarRange): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(size)
  for (let n = 0; n < size;) {
    const { bytesRead } = await file.read(bytes, n, size - n, offset + n)
    if (!bytesRead) throw new Error('源文件已发生变化，请重新扫描')
    n += bytesRead
  }
  return bytes
}

function octal(bytes: Buffer): number {
  const value = field(bytes).trim()
  return /^[0-7]+$/.test(value) ? parseInt(value, 8) : NaN
}

function field(bytes: Buffer): string {
  const end = bytes.indexOf(0)
  return bytes.toString('utf8', 0, end >= 0 ? end : bytes.length)
}

/** Only a PAX pathname can affect the index. Refuse sizes, links and sparse encodings. */
function paxPath(bytes: Buffer): string | undefined | false {
  let path: string | undefined
  let start = 0
  while (start < bytes.length) {
    const space = bytes.indexOf(32, start)
    if (space === -1 || space - start > 8) return false
    const len = bytes.toString('ascii', start, space)
    if (!/^[1-9]\d*$/.test(len)) return false
    const end = start + Number(len)
    if (end <= space + 2 || end > bytes.length || bytes[end - 1] !== 10) return false
    const equals = bytes.indexOf(61, space + 1)
    if (equals <= space + 1 || equals >= end - 1) return false
    const key = bytes.toString('ascii', space + 1, equals)
    if (key === 'path') path = bytes.toString('utf8', equals + 1, end - 1)
    if (key === 'size' || key === 'linkpath' || key.includes('sparse') || key === 'SCHILY.filetype') return false
    start = end
  }
  return path
}

/** Read indexes by offset. The only extracted bytes are the manifest, journal and requested hashes. */
export async function indexRecoveryTar(file: FileHandle, total: number): Promise<RecoveryTar | undefined> {
  if (total < 2 * BLOCK || total > MAX_ARCHIVE || total % BLOCK) return
  let id: string | undefined
  let journal: TarRange | undefined
  const blobs = new Map<string, TarRange>()
  let nextPath: string | undefined
  let entries = 0
  for (let offset = 0; offset <= total - BLOCK && entries++ < MAX_MEMBERS;) {
    const header = await readTarRange(file, { offset, size: BLOCK })
    if (header.equals(ZERO_BLOCK)) return id && journal && !nextPath ? { id, journal, blobs } : undefined
    // Checksum excludes its own eight bytes, treated as ASCII spaces.
    let sum = 8 * 32
    for (let i = 0; i < BLOCK; i++) if (i < 148 || i >= 156) sum += header[i]
    if (octal(header.subarray(148, 156)) !== sum) return
    const size = octal(header.subarray(124, 136))
    const member = { offset: offset + BLOCK, size }
    offset += BLOCK * (1 + Math.ceil(size / BLOCK))
    if (!Number.isSafeInteger(offset) || offset > total) return
    const type = String.fromCharCode(header[156] || 48)
    if (type === 'x' || type === 'g' || type === 'L') {
      if (size > MAX_METADATA) return
      const metadata = await readTarRange(file, member)
      const name = type === 'L' ? field(metadata) : paxPath(metadata)
      if (name === false || (type === 'g' && name !== undefined)) return
      if (name !== undefined) nextPath = name
      continue
    }
    const prefix = field(header.subarray(345, 500))
    const shortName = field(header.subarray(0, 100))
    const name = (nextPath ?? (prefix ? prefix + '/' + shortName : shortName)).replace(/\/$/, '')
    nextPath = undefined
    if (!name || /[\\\0]/.test(name) || name.split('/').some(part => !part || part === '.' || part === '..')) return
    if (type === '5' && !size && (name === 'blobs' || name === 'artifacts' || name.startsWith('artifacts/'))) continue
    if (type !== '0') return
    if (name === 'manifest.json') {
      if (id || size > MAX_METADATA) return
      let m
      try { m = JSON.parse((await readTarRange(file, member)).toString('utf8')) } catch { return }
      if (m?.version !== 1 || typeof m.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(m.id) ||
          typeof m.cwd !== 'string' || typeof m.omp !== 'string' || !m.omp) return
      id = m.id
    } else if (name === 'session.jsonl') {
      if (journal) return
      journal = member
    } else if (!name.startsWith('artifacts/')) {
      const hash = HASH.exec(name)?.[1]
      if (!hash || blobs.has(hash)) return
      blobs.set(hash, member)
    }
  }
}
