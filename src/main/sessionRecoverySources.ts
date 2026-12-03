import { constants as bufferLimits } from 'node:buffer'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { pipeline, Readable } from 'node:stream'
import { constants as zlibConstants, createGunzip } from 'node:zlib'
import { defaultPiAgentDir, ompConfigRoot } from './piSettings'
import { indexRecoveryTar, readTarRange, type RecoveryTar } from './sessionRecoveryTar'

/** Main-only descriptors, obtained from native-picked directories or a runtime session root. */
export interface RecoverySource {
  root: string
  filePath: string
  relativePath: string
  size: number
  modifiedAt: number
  fingerprint: string
  compressed: boolean
  tar?: RecoveryTar
  blobRoot?: string
  truncatedArchive?: boolean
  title: string
  uuid?: string
  cwd?: string
  duplicateId: boolean
  /** Metadata from a bounded scan. Missing properties never rule out later surviving records. */
  headerSeen: boolean
  contentHint?: 'empty-file' | 'exit-only' | 'metadata-only' | 'unrecognized'
  createdByRecovery: boolean
  readError?: string
}

const SOURCE_NAME = /\.jsonl(?:\.gz)?(?:~|(?:\.[\w-]+)*\.(?:bak|backup|tmp|old)(?:[.-][\w-]+)*)?$/i
const MOVE_STAGING_NAME = /^\.move-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/i
const TAR_NAME = /\.tar$/i
const METADATA_BYTES = 256 * 1024
const CHUNK_BYTES = 64 * 1024
// A malformed gzip header can consume arbitrary input without producing a byte.
const METADATA_INPUT_BYTES = METADATA_BYTES + CHUNK_BYTES
const HISTORY_TYPES = new Set(['message', 'custom_message', 'branch_summary', 'compaction'])
const METADATA_TYPES = new Set(['session', 'title', 'title_change', 'model_change', 'thinking_level_change',
  'session_info', 'label', 'custom', 'reset_boundary', 'ttsr_injection', 'credential_pin', 'session_init', 'mode_change'])

/** OMP and Pi have independent homes. A deliberately isolated agent must stay isolated. */
export async function defaultRecoveryRoots(agentDir = defaultPiAgentDir(), home = homedir()): Promise<string[]> {
  const standardOmp = path.join(home, '.omp')
  const legacy = path.join(home, '.pi', 'agent')
  const agents = new Set([agentDir])
  const omp = path.relative(legacy, agentDir) === '' ? standardOmp :
    [ompConfigRoot(home), standardOmp].find(root => {
      if (path.relative(path.join(root, 'agent'), agentDir) === '') return true
      const relativeProfile = path.relative(path.join(root, 'profiles'), agentDir)
      const profileParts = relativeProfile.split(path.sep)
      return !path.isAbsolute(relativeProfile) && profileParts.length === 2 &&
        profileParts[0] !== '..' && profileParts[1] === 'agent'
    })
  if (omp) {
    agents.add(path.join(omp, 'agent'))
    if (omp === standardOmp) agents.add(legacy)
    const profiles = path.join(omp, 'profiles')
    try {
      if ((await lstat(profiles)).isDirectory()) {
        for (const entry of await readdir(profiles, { withFileTypes: true })) {
          if (entry.isDirectory()) agents.add(path.join(profiles, entry.name, 'agent'))
        }
      }
    } catch { /* Named profiles are optional. */ }
  }
  const roots: string[] = []
  for (const dir of agents) {
    roots.push(path.join(dir, 'sessions'), path.join(dir, 'archive', 'sessions'))
    try {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith('toushou-session-backup.')) roots.push(path.join(dir, entry.name))
      }
    } catch { /* The primary directories above still report an access failure on scan. */ }
  }
  // Pinned OMP also accepts an explicit journal directory independent of its agent directory.
  const override = process.env.PI_CODING_AGENT_SESSION_DIR
  if (override && !override.includes('\0') && path.isAbsolute(override)) roots.push(path.normalize(override))
  return [...new Set(roots)]
}

function fingerprint(info: BigIntStats): string {
  return [info.dev, info.ino, info.birthtimeNs, info.size, info.mtimeNs, info.ctimeNs].join(':')
}

function within(root: string, file: string): boolean {
  const relative = path.relative(root, file)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

const changed = () => new Error('源文件已发生变化，请重新扫描')

async function verifyPath(source: RecoverySource): Promise<void> {
  if (!within(source.root, source.filePath) ||
      path.relative(source.filePath, await realpath(source.filePath)) !== '') throw changed()
  const current = await lstat(source.filePath, { bigint: true })
  if (!current.isFile() || fingerprint(current) !== source.fingerprint) throw changed()
}

async function openVerified(source: RecoverySource): Promise<FileHandle> {
  await verifyPath(source)
  const file = await open(source.filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (fingerprint(await file.stat({ bigint: true })) !== source.fingerprint) throw changed()
    await verifyPath(source)
    return file
  } catch (error) { await file.close(); throw error }
}

async function closeVerified(file: FileHandle, source: RecoverySource): Promise<void> {
  try {
    if (fingerprint(await file.stat({ bigint: true })) !== source.fingerprint) throw changed()
    await verifyPath(source)
  } finally { await file.close() }
}

/** Positive verification of the selected archive and blob hash precedes any publication to the image store. */
export async function readRecoveryArchiveBlob(source: RecoverySource, hash: string, maxBytes: number): Promise<Buffer | undefined> {
  const member = source.tar?.blobs.get(hash)
  if (!member || !Number.isSafeInteger(maxBytes) || member.size > maxBytes) return
  const file = await openVerified(source)
  try {
    const bytes = await readTarRange(file, member)
    return createHash('sha256').update(bytes).digest('hex') === hash ? bytes : undefined
  } finally { await closeVerified(file, source) }
}

/** Use the verified open handle for every byte, including decompression. Never invoke the runtime. */
async function* sourceChunks(source: RecoverySource, byteLimit?: number, onTruncatedArchive?: () => void, signal?: AbortSignal): AsyncGenerator<Buffer> {
  const file = await openVerified(source)
  try {
    const range = source.tar?.journal ?? { offset: 0, size: source.size }
    const inputLimit = source.compressed && byteLimit !== undefined ? Math.min(range.size, METADATA_INPUT_BYTES) : range.size
    async function* rawChunks(sliceBytes = CHUNK_BYTES, end = inputLimit) {
      let position = 0
      while (position < end) {
        signal?.throwIfAborted()
        const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, end - position))
        const { bytesRead } = await file.read(chunk, 0, chunk.length, range.offset + position)
        if (!bytesRead) throw changed()
        position += bytesRead
        for (let offset = 0; offset < bytesRead; offset += sliceBytes) {
          yield chunk.subarray(offset, Math.min(offset + sliceBytes, bytesRead))
        }
      }
    }
    let total = 0
    async function* decode(retry: boolean, sliceBytes = CHUNK_BYTES, end = inputLimit): AsyncGenerator<Buffer> {
      const chunks = source.compressed
        ? pipeline(Readable.from(rawChunks(sliceBytes, end), { objectMode: false }),
          createGunzip(retry ? { finishFlush: zlibConstants.Z_SYNC_FLUSH } : undefined),
          () => { /* The async iterator below observes stream errors. */ })
        : rawChunks()
      // A truncated gzip may still have complete JSONL entries. Replay only
      // bytes the strict decoder did not already emit while discovering EOF.
      let skip = retry ? total : 0
      for await (let chunk of chunks) {
        signal?.throwIfAborted()
        if (skip) {
          const consumed = Math.min(skip, chunk.length)
          skip -= consumed
          chunk = chunk.subarray(consumed)
          if (!chunk.length) continue
        }
        if (byteLimit !== undefined && total + chunk.length >= byteLimit) {
          yield chunk.subarray(0, byteLimit - total)
          break
        }
        total += chunk.length
        yield chunk
      }
    }
    try {
      yield* decode(false)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (!source.compressed || (code !== 'Z_BUF_ERROR' && code !== 'Z_DATA_ERROR')) throw error
      try {
        // Feed small pieces on corruption. zlib can discard output from the
        // entire faulty write even when it contains several complete records.
        const end = code === 'Z_DATA_ERROR' && source.size === inputLimit ? Math.max(0, inputLimit - 8) : inputLimit
        yield* decode(true, code === 'Z_DATA_ERROR' && !total ? 16 : CHUNK_BYTES, end)
      } catch (partialError) {
        if (!total || (partialError as NodeJS.ErrnoException).code !== 'Z_DATA_ERROR') throw partialError
      }
      if (source.size === inputLimit) {
        if (!total) throw error
        onTruncatedArchive?.()
      }
    }
  } finally {
    // The preview may stop after one page. Revalidate partial reads, too.
    await closeVerified(file, source)
  }
}

// Native journals are UTF-8. Windows editors can save backups as UTF-16
// without a BOM. Literal NULs in two consecutive ASCII JSON code units
// distinguish this from UTF-8 and from one damaged byte in the first line.
function decoderFor(bytes: Buffer): TextDecoder {
  const [first, second, third, fourth] = bytes.subarray(0, 4)
  const jsonStart = (byte: number) => byte === 0x7b || byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
  const ascii = (byte: number) => byte > 0 && byte < 0x80
  if ((first === 0xff && second === 0xfe) || (jsonStart(first) && second === 0 && ascii(third) && fourth === 0)) {
    return new TextDecoder('utf-16le')
  }
  if ((first === 0xfe && second === 0xff) || (first === 0 && jsonStart(second) && third === 0 && ascii(fourth))) {
    return new TextDecoder('utf-16be')
  }
  return new TextDecoder('utf-8')
}

async function* decodedText(chunks: AsyncIterable<Buffer>): AsyncGenerator<string> {
  let first: Buffer = Buffer.alloc(0)
  let decoder: TextDecoder | undefined
  for await (let chunk of chunks) {
    if (!decoder) {
      if (first.length) chunk = Buffer.concat([first, chunk])
      if (chunk.length < 4) { first = chunk; continue }
      decoder = decoderFor(chunk)
    }
    yield decoder.decode(chunk, { stream: true })
  }
  yield decoder ? decoder.decode() : decoderFor(first).decode(first)
}

/** JSONL with LF or CRLF and an optional unterminated last line. */
export async function* readRecoverySource(source: RecoverySource, onTruncatedArchive?: () => void, signal?: AbortSignal): AsyncGenerator<string> {
  yield* recoveryLines(sourceChunks(source, undefined, onTruncatedArchive, signal))
}

/** Once an individual row cannot fit the JS JSON parser, keep scanning for the next newline. */
export async function* recoveryLines(chunks: AsyncIterable<Buffer>, maxChars = bufferLimits.MAX_STRING_LENGTH): AsyncGenerator<string> {
  let pieces: string[] = []
  let length = 0
  function append(piece: string) {
    length += piece.length
    if (length <= maxChars) pieces.push(piece)
    else if (pieces.length) pieces = []
  }
  function consume() {
    // An invalid JSON marker lets the same corruption accounting cover this row.
    const line = length <= maxChars ? pieces.join('') : '{'
    pieces = []
    length = 0
    return line
  }
  const emit = (line: string) => line.endsWith('\r') ? line.slice(0, -1) : line
  for await (const text of decodedText(chunks)) {
    const parts = text.split('\n')
    for (let index = 0; index < parts.length - 1; index++) {
      append(parts[index])
      yield emit(consume())
    }
    append(parts[parts.length - 1])
  }
  if (length) yield emit(consume())
}

function shortTitle(value: unknown): string | undefined {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 80) || undefined : undefined
}

/** Take a verified snapshot of a file selected by Main within an authorized root. */
export async function inspectRecoverySource(root: string, filePath: string): Promise<RecoverySource | undefined> {
  if (!within(root, filePath)) return
  const info = await lstat(filePath, { bigint: true })
  if (!info.isFile()) return
  const source: RecoverySource = {
    root, filePath, relativePath: path.relative(root, filePath),
    title: path.basename(filePath), size: Number(info.size), modifiedAt: Number(info.mtimeMs),
    fingerprint: fingerprint(info), compressed: /\.jsonl\.gz(?:[.~]|$)/i.test(path.basename(filePath)),
    duplicateId: false, headerSeen: false, createdByRecovery: false
  }
  try {
    if (TAR_NAME.test(filePath)) {
      const file = await openVerified(source)
      try { source.tar = await indexRecoveryTar(file, source.size) }
      finally { await closeVerified(file, source) }
      if (!source.tar) return
    }
    const head: Buffer[] = []
    for await (const chunk of sourceChunks(source, METADATA_BYTES, () => { source.truncatedArchive = true })) head.push(chunk)
    let title: string | undefined
    let prompt: string | undefined
    let renamed: string | undefined
    const bytes = Buffer.concat(head)
    const text = decoderFor(bytes).decode(bytes)
    let unexpected = false
    let hasHistory = false
    let onlyExit = true
    let onlyFileChanges = /^changes\.jsonl(?:[.~]|$)/i.test(path.basename(filePath))
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let entry
      try { entry = JSON.parse(line) } catch { unexpected = true; onlyExit = false; onlyFileChanges = false; continue }
      if (entry?.type !== 'custom' || entry.customType !== 'session_exit') onlyExit = false
      if (entry?.type !== 'change' || typeof entry.path !== 'string') onlyFileChanges = false
      if (HISTORY_TYPES.has(entry?.type)) hasHistory = true
      else if (!METADATA_TYPES.has(entry?.type)) unexpected = true
      if (entry?.type === 'session_info') renamed = shortTitle(entry.name) ?? renamed
      if (entry?.type === 'title_change') renamed = shortTitle(entry.title) ?? renamed
      if (entry?.type === 'title') title ??= shortTitle(entry.title)
      if (entry?.type === 'session') {
        source.headerSeen = true
        if (typeof entry.id === 'string' && entry.id.length <= 256 && entry.id) source.uuid ??= entry.id
        if (typeof entry.cwd === 'string' && !entry.cwd.includes('\0')) source.cwd ??= entry.cwd
        source.createdByRecovery ||= entry.toushouRecovery === 1
        title ??= shortTitle(entry.title)
      }
      if (!prompt && entry?.type === 'message' && entry.message?.role === 'user') {
        const content = entry.message.content
        prompt = shortTitle(Array.isArray(content) ? content.find(block => block?.type === 'text')?.text : content)
      }
    }
    if (source.tar) {
      if (source.uuid && source.uuid !== source.tar.id) return
      if (!source.uuid) {
        // The manifest identifies the backup even if its first JSONL row is damaged.
        // Its cwd is never used as a recovery destination.
        source.headerSeen = false
        source.uuid = source.tar.id
      }
    }
    if (MOVE_STAGING_NAME.test(path.basename(filePath)) && !source.headerSeen && !hasHistory) return
    source.title = title ?? renamed ?? prompt ?? source.title
    if (bytes.length < METADATA_BYTES && (!source.compressed || source.size <= METADATA_INPUT_BYTES) && !source.truncatedArchive && !hasHistory) {
      if (!text.trim()) source.contentHint = 'empty-file'
      else if (onlyFileChanges) return // A file-edit journal can live alongside the conversation it describes.
      else if (onlyExit) source.contentHint = 'exit-only'
      else if (((source.headerSeen && source.uuid) || title || renamed) && !unexpected) source.contentHint = 'metadata-only'
      else source.contentHint = 'unrecognized'
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    source.readError = code === 'EACCES' || code === 'EPERM' ? '缺少源文件读取权限'
      : source.compressed && code?.startsWith('Z_') ? '压缩文件读取失败'
      : '源文件读取失败或已发生变化，请重新扫描'
  }
  return source
}

/** Exhaustive user-initiated inventory. No project registry, runtime, or UUID is required. */
export async function discoverRecoverySources(roots: readonly string[], profileRoots: readonly string[] = []): Promise<{
  sources: RecoverySource[]; unreadableDirectories: number
}> {
  const sources: RecoverySource[] = []
  let unreadableDirectories = 0
  const visited = new Set<string>()
  for (const requested of roots) {
    let root: string
    try {
      if (!(await lstat(requested)).isDirectory()) continue
      root = await realpath(requested)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unreadableDirectories++
      continue
    }
    // Only Main-supplied runtime roots convey access to sibling profile blobs.
    // A picker grant for a similarly named folder does not include its parent.
    let blobRoot: string | undefined
    if (profileRoots.includes(requested) &&
        (!process.env.PI_CODING_AGENT_SESSION_DIR || path.relative(requested, process.env.PI_CODING_AGENT_SESSION_DIR) !== '')) {
      const parent = path.dirname(requested)
      const profile = path.basename(requested) === 'sessions' && path.basename(parent) === 'archive' ? path.dirname(parent) : parent
      try {
        const realProfile = await realpath(profile)
        const expected = path.join(realProfile, path.relative(profile, requested))
        if (path.relative(expected, root) !== '' || !(await lstat(profile)).isDirectory()) {
          unreadableDirectories++
          continue
        }
        blobRoot = path.join(realProfile, 'blobs')
      } catch {
        unreadableDirectories++
        continue
      }
    }
    const pending = [root]
    while (pending.length) {
      const directory = pending.pop()!
      if (visited.has(directory)) continue
      visited.add(directory)
      try {
        if (path.relative(directory, await realpath(directory)) !== '' || !(await lstat(directory)).isDirectory()) continue
        for (const item of await readdir(directory, { withFileTypes: true })) {
          const candidate = path.join(directory, item.name)
          if (item.isDirectory()) pending.push(candidate)
          if (!item.isFile() || !(SOURCE_NAME.test(item.name) || TAR_NAME.test(item.name) || MOVE_STAGING_NAME.test(item.name))) continue
          try {
            const source = await inspectRecoverySource(root, candidate)
            if (source) {
              if (blobRoot) source.blobRoot = blobRoot
              sources.push(source)
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unreadableDirectories++
          }
        }
      } catch { unreadableDirectories++ }
    }
  }
  const originals = new Map<string, RecoverySource>()
  for (const source of sources) {
    if (!source.uuid) continue
    const first = originals.get(source.uuid)
    if (first) first.duplicateId = source.duplicateId = true
    else originals.set(source.uuid, source)
  }
  sources.sort((a, b) => b.modifiedAt - a.modifiedAt || a.filePath.localeCompare(b.filePath))
  return { sources, unreadableDirectories }
}
