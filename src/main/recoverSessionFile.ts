import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, open, realpath, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { MAX_IMAGE_BYTES } from '../shared/promptImages'
import { cleanAutomaticSessionTitle, cleanSessionName } from '../shared/promptTitle'
import { canonicalExistingPath } from './canonicalPath'
import { splitModelSelector } from './omp/settings/modelSelector'
import { ompSessionDirCandidatesFor, readSessionUuid, sessionsRoot } from './sessionHistory'
import { readRecoveryArchiveBlob, readRecoverySource, type RecoverySource } from './sessionRecoverySources'
import { promptImageHash } from './sessionPromptImageRefs'
import { readTranscriptImageBlob } from './sessionTranscriptFile'

type Row = Record<string, unknown>
function record(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asDate(value: unknown): number | undefined {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(time) && Math.abs(time) < 8.64e15 ? time : undefined
}

/** Normalize partially written messages into shapes accepted by the pinned runtime and its provider adapters. */
function recoverMessage(raw: unknown, timestamp: number): Row | undefined {
  if (!record(raw) || typeof raw.role !== 'string') return
  const role = raw.role === 'hookMessage' ? 'custom' : raw.role
  const message: Row = { ...raw, role, timestamp: asDate(raw.timestamp) ?? timestamp }
  // A new account or model must replay the local transcript, not continue a
  // remote response, cached history or controls minted by the previous account.
  delete message.providerPayload
  delete message.requestControls
  delete message.responseId
  if (role === 'bashExecution' || role === 'pythonExecution') {
    return typeof raw.output === 'string' && typeof raw[role === 'bashExecution' ? 'command' : 'code'] === 'string' ? message : undefined
  }
  if (role === 'fileMention') return Array.isArray(raw.files) && raw.files.every(file =>
    record(file) && typeof file.path === 'string' && typeof file.content === 'string') ? message : undefined
  if (role === 'branchSummary' || role === 'compactionSummary') return typeof raw.summary === 'string' ? message : undefined
  if (!['user', 'assistant', 'toolResult', 'custom', 'developer'].includes(role)) return
  const rawBlocks = Array.isArray(raw.content) ? raw.content : [raw.content]
  const blocks = rawBlocks.map(block => typeof block === 'string' ? { type: 'text', text: block } : block)
    .filter((block): block is Row => record(block) && typeof block.type === 'string' &&
      (block.type !== 'text' || typeof block.text === 'string') && (block.type !== 'thinking' || typeof block.thinking === 'string') &&
      (block.type !== 'toolCall' || typeof block.id === 'string' && typeof block.name === 'string') &&
      (block.type !== 'image' || typeof block.data === 'string' && typeof block.mimeType === 'string'))
  if (!blocks.length && !(role === 'assistant' && (raw.stopReason === 'error' || raw.stopReason === 'aborted'))) return
  message.content = blocks
  if (role === 'toolResult' && (typeof raw.toolCallId !== 'string' || !raw.toolCallId || typeof raw.toolName !== 'string')) {
    // A damaged tool envelope cannot be paired safely by strict provider adapters.
    return { role: 'assistant', provider: 'recovered', model: 'history', api: 'openai-completions', stopReason: 'stop',
      timestamp: message.timestamp, content: [{ type: 'text', text: '［历史工具结果］' }, ...blocks] }
  }
  if (role === 'assistant') {
    // A legacy authorship gap must not attribute earlier replies to the newly selected model.
    message.api = typeof raw.api === 'string' ? raw.api : 'openai-completions'
    message.provider = typeof raw.provider === 'string' ? raw.provider : 'recovered'
    message.model = typeof raw.model === 'string' ? raw.model : 'history'
    message.stopReason = typeof raw.stopReason === 'string' ? raw.stopReason : 'stop'
    // OMP fills absent accounting fields when loading; a non-object legacy value cannot be normalized in place.
    if (!record(message.usage)) delete message.usage
  }
  return message
}

/** Only carry history into the new session. CLI init, auth pins and extension job state belong to the old process. */
function historyPayload(row: Row, timestamp: number, keptId: string | null | undefined): Row | undefined {
  if (row.type === 'message') {
    const message = recoverMessage(row.message, timestamp)
    if (message) return { type: 'message', message }
  } else if (row.type === 'custom' && row.customType === 'toushou-chat-user-images') {
    return { type: 'custom', customType: row.customType, data: row.data }
  } else if (row.type === 'custom_message' && typeof row.customType === 'string' && (typeof row.content === 'string' || Array.isArray(row.content))) {
    return { ...row }
  } else if (row.type === 'branch_summary' && typeof row.summary === 'string') {
    return { type: 'branch_summary', summary: row.summary, fromId: typeof row.fromId === 'string' ? row.fromId : '' }
  } else if (row.type === 'compaction' && typeof row.summary === 'string' && row.summary.trim()) {
    // Replay the portable text summary, not provider-bound compaction payloads from another model.
    if (keptId) return { type: 'compaction', summary: row.summary, firstKeptEntryId: keptId, tokensBefore: typeof row.tokensBefore === 'number' ? row.tokensBefore : 0 }
    // A missing/broken boundary cannot decide which valid earlier messages to hide.
    return { type: 'branch_summary', summary: row.summary, fromId: '' }
  } else if (row.type === 'reset_boundary') {
    return { type: 'reset_boundary' }
  }
}

interface RecoverOptions {
  source: RecoverySource
  agentDir: string
  /** Already authorized by Main. The source header's cwd never grants write access. */
  workspace: string
  model: { provider: string; modelId: string }
  title?: string
}

/** A journal can reference image bytes even when the old profile was moved or lost. */
function recoveryImageStore(source: RecoverySource): string | undefined {
  if (source.blobRoot) return source.blobRoot
  // A folder picker grants the selected tree, never the parent of that tree.
  let dir = path.dirname(source.filePath)
  while (dir !== source.root && path.dirname(dir) !== dir) {
    if (path.basename(dir) === 'sessions') return path.join(path.dirname(dir), 'blobs')
    dir = path.dirname(dir)
  }
  return path.join(source.root, 'blobs')
}

/** Verify the actual staged bytes against both the declared image format and their content address before publishing. */
async function publishImageBlob(store: string, hash: string, mime: string, bytes: Buffer): Promise<boolean> {
  await mkdir(store, { recursive: true, mode: 0o700 })
  if (!(await lstat(store)).isDirectory() || path.relative(store, await realpath(store)) !== '') throw new Error('invalid-recovery-destination')
  const stage = await mkdtemp(path.join(store, '.recover-'))
  const file = path.join(stage, hash)
  try {
    const handle = await open(file, 'wx', 0o600)
    try { await handle.writeFile(bytes); await handle.sync() }
    finally { await handle.close() }
    if (!await readTranscriptImageBlob(stage, hash, mime, MAX_IMAGE_BYTES)) return false
    try {
      await link(file, path.join(store, hash))
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return Boolean(await readTranscriptImageBlob(store, hash, mime, MAX_IMAGE_BYTES))
    }
  } finally { await unlink(file).catch(() => undefined); await rmdir(stage).catch(() => undefined) }
}

async function recoverImageBlocks(blocks: unknown, source: RecoverySource, current: string, archived: string | undefined, verified: Set<string>): Promise<boolean> {
  if (!Array.isArray(blocks)) return true
  let complete = true
  for (const [index, image] of blocks.entries()) {
    if (!record(image) || image.type !== 'image' || typeof image.data !== 'string' || !image.data.startsWith('blob:')) continue
    const hash = promptImageHash.exec(image.data)?.[1]
    const mime = typeof image.mimeType === 'string' ? image.mimeType : ''
    const cacheKey = hash + ':' + mime
    if (hash && !verified.has(cacheKey)) {
      if (await readTranscriptImageBlob(current, hash, mime, MAX_IMAGE_BYTES)) {
        verified.add(cacheKey)
      } else {
        const packed = await readRecoveryArchiveBlob(source, hash, MAX_IMAGE_BYTES)
        const bytes = packed ?? (archived && archived !== current ? await readTranscriptImageBlob(archived, hash, mime, MAX_IMAGE_BYTES) : null)
        if (bytes && await publishImageBlob(current, hash, mime, bytes)) verified.add(cacheKey)
      }
    }
    if (!verified.has(cacheKey)) {
      blocks[index] = { type: 'text', text: '［历史图片的原文件不可用］' }
      complete = false
    }
  }
  return complete
}

// OMP bookkeeping outside the transcript must never reinstate the old runtime's configuration.
const metadataOnly = new Set(['model_usage', 'thinking_level_change', 'model_change', 'service_tier_change', 'custom',
  'label', 'title_change', 'session_info', 'ttsr_injection', 'credential_pin', 'session_init', 'mode_change'])

/** Publish a source-preserving OMP v3 copy. A second request for the same snapshot and model reopens the first copy. */
export async function recoverSessionFile({ source, agentDir, workspace, model, title: overrideTitle }: RecoverOptions): Promise<{
  filePath: string; uuid: string; title: string; reused: boolean; skippedRows: number
}> {
  const selector = `${model.provider}/${model.modelId}`
  if (splitModelSelector(selector)?.provider !== model.provider) throw new Error('invalid-recovery-model')
  workspace = canonicalExistingPath(workspace)
  await mkdir(agentDir, { recursive: true, mode: 0o700 })
  const profile = canonicalExistingPath(agentDir)
  const sessions = sessionsRoot(profile)
  await mkdir(sessions, { recursive: true, mode: 0o700 })
  if (!(await lstat(sessions)).isDirectory() || path.relative(sessions, await realpath(sessions)) !== '') throw new Error('invalid-recovery-destination')
  const [preferred, hashed] = ompSessionDirCandidatesFor(workspace, agentDir, canonicalExistingPath)
  const preferredName = path.basename(preferred)
  const hashedDestination = path.join(sessions, path.basename(hashed))
  // The flat name can exceed the volume's single component limit even when
  // the nested project is valid. Windows can report that case as ENOENT.
  const overComponentLimit = (process.platform === 'win32' ? preferredName.length : Buffer.byteLength(preferredName)) > 255
  let destination = overComponentLimit ? hashedDestination : path.join(sessions, preferredName)
  try {
    await mkdir(destination, { recursive: true, mode: 0o700 })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (destination === hashedDestination || (code !== 'ENAMETOOLONG' && !(process.platform === 'win32' && code === 'ENOENT'))) throw error
    destination = hashedDestination
    await mkdir(destination, { recursive: true, mode: 0o700 })
  }
  const assertDestination = async () => {
    if (!(await lstat(destination)).isDirectory() || path.relative(destination, await realpath(destination)) !== '') throw new Error('invalid-recovery-destination')
  }
  await assertDestination()
  const temporary = path.join(destination, `.recover-${randomUUID()}.tmp`)
  const output = await open(temporary, 'wx', 0o600)
  try {
    // Reserve the physical header until the stream supplies the original title and digest.
    // Existing history readers and OMP both accept trailing JSON whitespace.
    const headerSize = Buffer.byteLength(JSON.stringify(workspace)) + 2048
    await output.writeFile(Buffer.alloc(headerSize, 32))
    const digest = createHash('sha256').update(JSON.stringify(['toushou-journal-recovery-v1', workspace, selector])).update('\n')
    const aliases = new Map<string, string | null>()
    const byIndex: (string | null)[] = []
    // Put the chosen model on the shared ancestor so a later fork from ANY old
    // turn also inherits it, even if the archived assistant used a retired model.
    const modelSeed = randomUUID()
    const ids = new Set<string>([modelSeed])
    const blobs = path.join(profile, 'blobs')
    const archivedBlobs = recoveryImageStore(source)
    const verifiedImages = new Set<string>()
    let active: string | null = modelSeed
    let lastContent: string | null = null
    let recognizedHeader = false
    let skippedRows = 0
    let sourceTitle = '', fallbackTitle = '', titleSlot = ''
    let started: number | undefined
    let outputBuffer = JSON.stringify({ type: 'model_change', id: modelSeed, parentId: null,
      timestamp: new Date(asDate(source.modifiedAt) ?? 0).toISOString(), role: 'default', model: selector }) + '\n'
    for await (const line of readRecoverySource(source, () => { skippedRows++ })) {
      digest.update(line).update('\n')
      if (!line.trim()) continue
      let row: unknown
      try { row = JSON.parse(line.replace(/^\uFEFF/, '')) } catch { skippedRows++; continue }
      if (!record(row) || typeof row.type !== 'string') { skippedRows++; continue }
      if (row.type === 'title') {
        if (typeof row.title === 'string') titleSlot = row.title
        continue
      }
      if (row.type === 'session') {
        recognizedHeader = true
        if (typeof row.title === 'string') sourceTitle = row.title
        started ??= asDate(row.timestamp)
        byIndex.push(null)
        continue
      }
      if (row.type === 'title_change' && typeof row.title === 'string') sourceTitle = row.title
      if (row.type === 'session_info' && typeof row.name === 'string') sourceTitle = row.name
      const recordedTime = asDate(row.timestamp) ?? (record(row.message) ? asDate(row.message.timestamp) : undefined)
      const timestamp: number = recordedTime ?? started ?? asDate(source.modifiedAt) ?? 0
      // The unindexed v1 format was chronological. On damaged graphs connect orphans to the last
      // active entry; valid explicit root parents and late/off-branch activeLeafId references win.
      const parent: string = row.parentId === null ? modelSeed : typeof row.parentId === 'string' && aliases.has(row.parentId)
        ? aliases.get(row.parentId) ?? modelSeed : active ?? modelSeed
      const keptId = typeof row.firstKeptEntryId === 'string' ? aliases.get(row.firstKeptEntryId)
        : typeof row.firstKeptEntryIndex === 'number' ? byIndex[row.firstKeptEntryIndex] : undefined
      const payload = historyPayload(row, timestamp, keptId)
      let anchor: string | null = parent
      if (payload) {
        const blocks = record(payload.message) ? payload.message.content
          : payload.type === 'custom' && record(payload.data) ? payload.data.images : payload.content
        if (Array.isArray(blocks) && !await recoverImageBlocks(blocks, source, blobs, archivedBlobs, verifiedImages)) {
          // When a previously missing blob is restored, allow a new, complete recovery.
          digest.update('\x00missing-image\n')
          skippedRows++
        }
        let id = typeof row.id === 'string' && row.id && !ids.has(row.id) ? row.id : randomUUID()
        while (ids.has(id)) id = randomUUID()
        ids.add(id)
        anchor = id
        delete payload.activeLeafId
        outputBuffer += JSON.stringify({ ...payload, id, parentId: parent, timestamp: new Date(timestamp).toISOString() }) + '\n'
        if (outputBuffer.length > 128 * 1024) { await output.writeFile(outputBuffer); outputBuffer = '' }
        if (['message', 'compaction', 'branch_summary', 'custom_message'].includes(String(payload.type))) {
          lastContent = id
          started ??= recordedTime
          if (!fallbackTitle && record(payload.message) && payload.message.role === 'user' && Array.isArray(payload.message.content)) {
            fallbackTitle = payload.message.content.find(block => block?.type === 'text')?.text || ''
          }
        }
      } else if (!metadataOnly.has(row.type)) skippedRows++
      if (typeof row.id === 'string' && row.id) aliases.set(row.id, anchor)
      byIndex.push(anchor)
      active = row.activeLeafId === null ? null : typeof row.activeLeafId === 'string' && aliases.has(row.activeLeafId)
        ? aliases.get(row.activeLeafId)! : anchor
    }
    const recordedTitle = cleanSessionName(titleSlot) || cleanSessionName(sourceTitle)
    // Even a detached title slot can identify an empty/damaged conversation.
    // A filename or display override alone is not evidence of a recoverable journal.
    if (!lastContent && !recognizedHeader && !recordedTitle) throw new Error('no-readable-content')
    const hash = digest.digest('hex')
    const uuid = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
    const date = new Date(started ?? asDate(source.modifiedAt) ?? 0).toISOString()
    const title = cleanSessionName(overrideTitle ?? '') || recordedTitle || cleanAutomaticSessionTitle(fallbackTitle) || '已恢复的会话'
    const header = { type: 'session', version: 3, id: uuid, timestamp: date, cwd: workspace, title, titleSource: 'user', toushouRecovery: 1 }
    const bytes = Buffer.from(JSON.stringify(header))
    if (bytes.length >= headerSize) throw new Error('invalid-recovery-header')
    const padded = Buffer.alloc(headerSize, 32)
    bytes.copy(padded)
    padded[headerSize - 1] = 10
    const change = { type: 'model_change', id: randomUUID(), parentId: active ?? lastContent ?? modelSeed, timestamp: new Date().toISOString(), role: 'default', model: selector }
    await output.writeFile(outputBuffer + JSON.stringify(change) + '\n')
    for (let offset = 0; offset < padded.length;) {
      const { bytesWritten } = await output.write(padded, offset, padded.length - offset, offset)
      if (!bytesWritten) throw new Error('recovery-write-failed')
      offset += bytesWritten
    }
    await output.sync()
    await output.close()
    // For undated copies the mtime is a display fallback, not part of their identity.
    const fileDate = new Date(started ?? 0).toISOString().replace(/[:.]/g, '-')
    const filePath = path.join(destination, `${fileDate}_${uuid}.jsonl`)
    let reused = false
    try {
      await assertDestination()
      await link(temporary, filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (!(await lstat(filePath)).isFile() || path.relative(filePath, await realpath(filePath)) !== '' || await readSessionUuid(filePath) !== uuid) throw new Error('recovery-destination-conflict')
      reused = true
    }
    return { filePath, uuid, title, reused, skippedRows }
  } finally {
    await output.close()
    await unlink(temporary).catch(() => undefined)
  }
}
