import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants, promises as fs, type BigIntStats } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { app, protocol, type WebContents } from 'electron'
import type { ChatMediaPreview } from '../shared/chatMedia'
import { mediaToolCommand } from './mediaTools'

const SCHEME = 'toushou-media'
const TTL = 30 * 60_000
const MAX_GRANTS = 240
const MAX_FILE_BYTES = 2n * 1024n ** 3n
const MAX_IMAGE_BYTES = 40n * 1024n ** 2n
const MAX_CONVERSION_BYTES = 256 * 1024 ** 2
const MAX_CONVERSION_SECONDS = 15 * 60
const THUMBNAIL_BYTES = 210 * 1024
const photoMimes: Readonly<Record<string, string>> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', bmp: 'image/bmp', heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff'
}
const videoMimes: Readonly<Record<string, string>> = {
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo'
}
const imageConversion = new Set(['image/heic', 'image/heif', 'image/tiff'])
const inputOptions = [
  '-protocol_whitelist', 'fd',
  // Refuse formats whose manifests can load other files. In MOV, external
  // data references and absolute data-reference paths are off by default.
  '-format_whitelist', 'mov,matroska,avi,jpeg_pipe,png_pipe,webp_pipe,tiff_pipe,bmp_pipe,gif,apng,heif,avif',
  '-max_alloc', String(128 * 1024 ** 2)
]

interface MediaGrant {
  id: string
  key: string
  owner: number
  source: string
  mime: string
  stat: BigIntStats
  expires: number
  cleanup?: string
  metadata?: Promise<ChatMediaPreview>
  conversion?: Promise<string | null>
}

const grants = new Map<string, MediaGrant>()
const sourceGrants = new Map<string, MediaGrant>()
const boundOwners = new WeakSet<WebContents>()
let runningInspectionJobs = 0
let runningConversions = 0
const analysisQueue: Array<() => void> = []

function sameRevision(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs &&
    left.mtimeNs === right.mtimeNs && left.size === right.size
}

function forget(grant: MediaGrant): void {
  grants.delete(grant.id)
  if (sourceGrants.get(grant.key) === grant) sourceGrants.delete(grant.key)
  if (grant.cleanup) void fs.rm(grant.cleanup, { recursive: true, force: true }).catch(() => undefined)
}

function prune(): void {
  const now = Date.now()
  for (const grant of grants.values()) if (grant.expires <= now) forget(grant)
  while (grants.size >= MAX_GRANTS) {
    const oldest = grants.values().next().value
    if (!oldest) break
    forget(oldest)
  }
}

async function createGrant(source: string, mime: string, owner: WebContents, cleanup?: string): Promise<MediaGrant | null> {
  try {
    const stat = await fs.lstat(source, { bigint: true })
    const limit = mime.startsWith('image/') ? MAX_IMAGE_BYTES : MAX_FILE_BYTES
    if (!stat.isFile() || stat.size <= 0n || stat.size > limit ||
        path.relative(source, await fs.realpath(source)) !== '' || owner.isDestroyed()) return null
    const key = JSON.stringify([owner.id, source, String(stat.dev), String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.birthtimeNs)])
    const existing = sourceGrants.get(key)
    if (existing && existing.expires > Date.now()) {
      existing.expires = Date.now() + TTL
      grants.delete(existing.id)
      grants.set(existing.id, existing)
      return existing
    }
    prune()
    const grant = { id: randomUUID(), key, owner: owner.id, source, mime, stat, expires: Date.now() + TTL, cleanup }
    if (!boundOwners.has(owner)) {
      boundOwners.add(owner)
      owner.once('destroyed', () => {
        for (const item of grants.values()) if (item.owner === grant.owner) forget(item)
      })
    }
    grants.set(grant.id, grant)
    sourceGrants.set(key, grant)
    return grant
  } catch { return null }
}

function grantUrl(grant: MediaGrant): string { return SCHEME + '://attachment/' + grant.id }

function fromUrl(raw: unknown): MediaGrant | undefined {
  if (typeof raw !== 'string') return
  const match = /^toushou-media:\/\/attachment\/([a-f\d-]{36})$/.exec(raw)
  const grant = match && grants.get(match[1])
  if (!grant) return
  if (grant.expires <= Date.now()) { forget(grant); return }
  grant.expires = Date.now() + TTL
  grants.delete(grant.id)
  grants.set(grant.id, grant)
  return grant
}

/** Requesting a range never fetches another file or sends the path to Chromium. */
export function chatMediaRange(value: string | null, total: number): { start: number; end: number } | null {
  if (!value) return { start: 0, end: total - 1 }
  const match = /^bytes=(\d{0,16})-(\d{0,16})$/.exec(value)
  if (!match || (!match[1] && !match[2])) return null
  const start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]))
  const end = Math.min(total - 1, match[1] && match[2] ? Number(match[2]) : total - 1)
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end ? { start, end } : null
}

export async function handleChatMediaRequest(request: Request): Promise<Response> {
  const grant = fromUrl(request.url)
  if (!grant || !['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 404 })
  const total = Number(grant.stat.size)
  const header = request.headers.get('range')
  const range = chatMediaRange(header, total)
  if (!range) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + total } })
  const headers: Record<string, string> = {
    'Accept-Ranges': 'bytes',
    'Content-Length': String(range.end - range.start + 1),
    'Content-Type': grant.mime,
    'Content-Security-Policy': "default-src 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store'
  }
  if (header) headers['Content-Range'] = 'bytes ' + range.start + '-' + range.end + '/' + total
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined
  try {
    handle = await fs.open(grant.source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || !sameRevision(grant.stat, opened) || path.relative(grant.source, await fs.realpath(grant.source)) !== '') throw new Error('media changed')
    const status = header ? 206 : 200
    if (request.method === 'HEAD') { await handle.close(); return new Response(null, { status, headers }) }
    const stream = handle.createReadStream(range)
    handle = undefined // the stream closes its own FileHandle
    return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status, headers })
  } catch {
    await handle?.close().catch(() => undefined)
    forget(grant)
    return new Response(null, { status: 404 })
  }
}

export function registerChatMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([{
    scheme: SCHEME, privileges: { secure: true, standard: true, stream: true }
  }])
}

export function registerChatMediaProtocol(): void {
  protocol.handle(SCHEME, handleChatMediaRequest)
  app.once('quit', () => {
    for (const grant of grants.values()) forget(grant)
  })
}

async function runTool(tool: 'ffmpeg' | 'ffprobe', source: string, expected: BigIntStats | undefined, args: string[], timeout: number, maxBuffer: number): Promise<Buffer | null> {
  const executable = mediaToolCommand(tool)
  if (!executable) return null
  const handle = await fs.open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(() => undefined)
  if (!handle) return null
  try {
    const stat = await handle.stat({ bigint: true })
    if (!stat.isFile() || (expected && !sameRevision(stat, expected))) return null
    // FFmpeg gets the already-authorized file descriptor, never a path or
    // network URL. The fd protocol preserves seekability for MOV/MP4.
    return await new Promise(resolve => {
      let failed = false
      const child = spawn(executable, args, { stdio: [handle.fd, 'pipe', 'ignore'], windowsHide: true })
      const chunks: Buffer[] = []
      let length = 0
      const stop = () => { failed = true; child.kill('SIGKILL') }
      const timer = setTimeout(stop, timeout)
      child.stdout?.on('data', (chunk: Buffer) => {
        if (failed) return
        length += chunk.length
        if (length > maxBuffer) stop()
        else chunks.push(chunk)
      })
      child.on('error', () => { failed = true })
      child.once('close', code => {
        clearTimeout(timer)
        resolve(code === 0 && !failed ? Buffer.concat(chunks, length) : null)
      })
    })
  } catch { return null }
  finally { await handle.close().catch(() => undefined) }
}

async function durationFor(source: string, expected?: BigIntStats): Promise<number | undefined> {
  const output = await runTool('ffprobe', source, expected, ['-v', 'error', ...inputOptions, '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1', '-i', 'fd:'], 12_000, 48 * 1024)
  const duration = output ? Number(output.toString('utf8').trim()) : NaN
  return Number.isFinite(duration) && duration > 0 ? duration : undefined
}

async function posterFor(grant: MediaGrant, size: number, seconds?: number) {
  const scale = 'scale=w=min(' + size + '\\,iw):h=min(' + size + '\\,ih):force_original_aspect_ratio=decrease'
  const data = await runTool('ffmpeg', grant.source, grant.stat, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '2',
    ...(seconds ? ['-ss', String(seconds)] : []), ...inputOptions, '-i', 'fd:', '-map', '0:v:0',
    '-frames:v', '1', '-filter_threads', '1', '-vf', scale, '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '4', 'pipe:1'],
    16_000, size <= 480 ? THUMBNAIL_BYTES : 2 * 1024 * 1024)
  return data?.length && data[0] === 0xff && data[1] === 0xd8 ? data : null
}

async function fileStillMatches(grant: MediaGrant): Promise<boolean> {
  try {
    const actual = await fs.lstat(grant.source, { bigint: true })
    return actual.isFile() && sameRevision(grant.stat, actual) && path.relative(grant.source, await fs.realpath(grant.source)) === ''
  } catch { return false }
}

async function inspect(grant: MediaGrant): Promise<ChatMediaPreview> {
  const isVideo = grant.mime.startsWith('video/')
  const kind = isVideo ? 'video' : 'image'
  const playbackUrl = grantUrl(grant)
  if (!await fileStillMatches(grant)) return { kind }
  const duration = isVideo ? await durationFor(grant.source, grant.stat) : undefined
  const seek = duration ? Math.min(0.65, duration / 8) : undefined
  const cover = await posterFor(grant, 480, seek) ?? (seek ? await posterFor(grant, 480) : null)
  const fullImage = imageConversion.has(grant.mime) ? await posterFor(grant, 1800) : null
  if (!await fileStillMatches(grant) || grants.get(grant.id) !== grant) return { kind }
  const thumbnailUrl = cover ? 'data:image/jpeg;base64,' + cover.toString('base64') : undefined
  if (isVideo) return { kind, playbackUrl, duration, thumbnailUrl }
  return { kind, playbackUrl: fullImage ? 'data:image/jpeg;base64,' + fullImage.toString('base64') : playbackUrl, thumbnailUrl }
}

function enqueueInspection(grant: MediaGrant) {
  return new Promise<ChatMediaPreview>(resolve => {
    const execute = () => {
      runningInspectionJobs += 1
      const fallback = { kind: grant.mime.startsWith('video/') ? 'video' as const : 'image' as const }
      void inspect(grant).catch(() => fallback).then(resolve).finally(() => {
        runningInspectionJobs -= 1
        analysisQueue.shift()?.()
      })
    }
    if (runningInspectionJobs < 3) execute()
    else analysisQueue.push(execute)
  })
}

/** Inputs reach this function only after Main has resolved an existing file grant. */
export async function inspectChatMedia(source: string, owner: WebContents): Promise<ChatMediaPreview | null> {
  const ext = path.extname(source).slice(1).toLowerCase()
  const mime = photoMimes[ext] || videoMimes[ext]
  if (!mime || !path.isAbsolute(source)) return null
  const grant = await createGrant(source, mime, owner)
  if (!grant) return null
  // Provide a usable URL even when the converter cannot probe the media.
  if (!grant.metadata && analysisQueue.length >= 40) return {
    kind: mime.startsWith('video/') ? 'video' : 'image', playbackUrl: grantUrl(grant)
  }
  return grant.metadata ??= enqueueInspection(grant)
}

async function buildPlayableCopy(grant: MediaGrant, owner: WebContents): Promise<string | null> {
  if (runningConversions >= 2 || !await fileStillMatches(grant)) return null
  const metadata = await (grant.metadata ??= enqueueInspection(grant))
  if (!metadata.duration || metadata.duration > MAX_CONVERSION_SECONDS || runningConversions >= 2 ||
      grants.get(grant.id) !== grant || owner.isDestroyed()) return null
  runningConversions += 1
  let temporary: string | undefined
  let keep = false
  try {
    temporary = await fs.mkdtemp(path.join(tmpdir(), 'toushou-media-preview-'))
    const macOS = process.platform === 'darwin'
    const windows = process.platform === 'win32'
    const filename = path.join(temporary, macOS || windows ? 'preview.mp4' : 'preview.webm')
    const encoder = macOS ? ['-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-realtime', '1', '-b:v', '1800k']
      : windows ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23']
        : ['-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '5', '-b:v', '1800k']
    const audio = macOS || windows ? ['-c:a', 'aac', '-movflags', '+faststart'] : ['-c:a', 'libopus']
    const converted = await runTool('ffmpeg', grant.source, grant.stat, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '2',
      ...inputOptions, '-i', 'fd:', '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1',
      '-filter_threads', '1', '-vf', 'scale=w=min(1280\\,iw):h=min(720\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2',
      '-pix_fmt', 'yuv420p', ...encoder, ...audio, '-ac', '2', '-fs', String(MAX_CONVERSION_BYTES), '-y', filename],
      120_000, 256 * 1024)
    if (!converted || owner.isDestroyed() || !await fileStillMatches(grant)) return null
    const duration = await durationFor(filename)
    if (!duration || duration < metadata.duration - 1) return null
    const real = await fs.realpath(filename)
    const copy = await createGrant(real, macOS || windows ? 'video/mp4' : 'video/webm', owner, temporary)
    if (!copy) return null
    keep = true
    return grantUrl(copy)
  } catch { return null }
  finally {
    runningConversions -= 1
    if (temporary && !keep) void fs.rm(temporary, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** Convert after Chromium reports an unsupported codec. Only issued video URLs are accepted. */
export async function convertChatVideoPreview(playbackUrl: unknown, owner: WebContents): Promise<string | null> {
  const grant = fromUrl(playbackUrl)
  if (!grant || grant.owner !== owner.id || !grant.mime.startsWith('video/') || grant.cleanup) return null
  grant.conversion ??= buildPlayableCopy(grant, owner)
  const converted = await grant.conversion
  if (converted && fromUrl(converted)) return converted
  grant.conversion = undefined
  return null
}
