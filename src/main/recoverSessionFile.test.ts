import { mkdtemp, mkdir, open, readFile, readdir, realpath, rm, symlink, writeFile, appendFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./omp', () => ({ detectCli: () => ({ command: 'omp', available: false }), executableSearchDirs: () => [] }))

import { recoverSessionFile } from './recoverSessionFile'
import { discoverRecoverySources } from './sessionRecoverySources'
import { ompSessionDirCandidatesFor, listSessionHistory } from './sessionHistory'
import { canonicalExistingPath } from './canonicalPath'

let root: string
let sourceDir: string
let workspace: string
let agentDir: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'toushou-recover-session-')))
  sourceDir = path.join(root, 'old')
  workspace = path.join(root, 'workspace')
  agentDir = path.join(root, 'agent')
  await Promise.all([sourceDir, workspace, agentDir].map(dir => mkdir(dir)))
})
afterEach(() => rm(root, { recursive: true, force: true }))

const model = { provider: 'alternate', modelId: 'team/v2' }
async function sample(records: (object | string)[]) {
  const oldFile = path.join(sourceDir, 'fixture.jsonl')
  const original = records.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + '\n'
  await writeFile(oldFile, original)
  const { sources } = await discoverRecoverySources([sourceDir])
  expect(sources).toHaveLength(1)
  const [source] = sources
  return { source, oldFile, original, opts: { source, model, workspace, agentDir } }
}
const user = (content: string) => ({ role: 'user', content })
const answer = (content: string) => ({ role: 'assistant', content, provider: 'defunct', model: 'obsolete' })
const readJournal = async (file: string) => (await readFile(file, 'utf8')).trim().split('\n').map(s => JSON.parse(s))

describe('recoverSessionFile', () => {
  it('publishes complete old histories with an independent id, workspace and model; concurrent or later retries keep continued chat', async () => {
    const { oldFile, original, opts } = await sample([
      { type: 'title', title: 'Archive' },
      { type: 'session', version: 3, id: 'old-id', timestamp: '2025-01-10', cwd: '/gone', additionalDirectories: ['/unrelated'] },
      { type: 'model_change', id: 'old-route', role: 'default', model: 'defunct/obsolete', parentId: null },
      { type: 'message', id: 'a', parentId: 'old-route', message: user('previous question') },
      { type: 'message', id: 'b', parentId: 'a', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'lookup', id: 'call1', arguments: {} }] } },
      { type: 'message', id: 'c', parentId: 'b', message: { role: 'toolResult', toolName: 'lookup', toolCallId: 'call1', content: [{ type: 'text', text: 'result' }] } },
      { type: 'message', id: 'd', parentId: 'c', message: { ...answer('previous answer'),
        responseId: 'previous-account-response', requestControls: { previous: true }, providerPayload: { type: 'openaiResponsesHistory' } } },
      { type: 'message', id: 'e', parentId: 'a', activeLeafId: 'd', message: answer('inactive branch') },
      { type: 'custom', id: 'f', parentId: 'e', activeLeafId: 'd', customType: 'session_exit', data: { kind: 'fatal' } }
    ])
    const [one, two] = await Promise.all([recoverSessionFile(opts), recoverSessionFile(opts)])
    expect(one.uuid).not.toBe('old-id')
    expect(one.uuid).toBe(two.uuid)
    expect([one.reused, two.reused].sort()).toEqual([false, true])
    const rows = await readJournal(one.filePath)
    expect(rows[0]).toMatchObject({ type: 'session', version: 3, cwd: workspace, title: 'Archive', id: one.uuid })
    expect(rows[0]).not.toHaveProperty('additionalDirectories')
    expect(rows.map(row => row.type)).toEqual(['session', 'model_change', 'message', 'message', 'message', 'message', 'message', 'model_change'])
    expect(rows.at(-1)).toMatchObject({ parentId: 'd', role: 'default', model: 'alternate/team/v2' })
    expect(rows[1].parentId).toBe(null)
    expect(rows[1].model).toBe('alternate/team/v2')
    expect(rows[2].parentId).toBe(rows[1].id)
    expect(rows[4].message).toMatchObject({ toolCallId: 'call1', toolName: 'lookup' })
    expect(rows[5].message).toMatchObject({ provider: 'defunct', model: 'obsolete' })
    for (const oldState of ['responseId', 'requestControls', 'providerPayload']) expect(rows[5].message).not.toHaveProperty(oldState)
    expect((await listSessionHistory(workspace, agentDir)).map(entry => entry.uuid)).toContain(one.uuid)
    await appendFile(one.filePath, JSON.stringify({ type: 'message', id: 'new-turn', parentId: rows.at(-1).id, message: user('next question') }) + '\n')
    expect((await recoverSessionFile(opts)).filePath).toBe(one.filePath)
    expect((await readJournal(one.filePath)).at(-1).id).toBe('new-turn')
    const changedModel = await recoverSessionFile({ ...opts, model: { provider: 'other', modelId: 'model' } })
    expect(changedModel.uuid).not.toBe(one.uuid)
    expect(await readFile(oldFile, 'utf8')).toBe(original)
  })

  it('recovers headerless interrupted records, regrafts broken links and keeps valid records after a bad line', async () => {
    const { opts } = await sample(['{broken header', { type: 'message', message: user('surviving question') }, 'broken',
      { type: 'message', id: 'b', parentId: 'missing', message: answer('still readable') }, '{'])
    const result = await recoverSessionFile(opts)
    expect(result.skippedRows).toBe(3)
    const [header, seed, a, b, change] = await readJournal(result.filePath)
    expect(header.title).toBe('surviving question')
    expect(a.parentId).toBe(seed.id)
    expect(b.parentId).toBe(a.id)
    expect(change.parentId).toBe('b')
  })

  it('reopens a copy saved for a deeply nested project after falling back to the bounded directory name', async () => {
    const { opts, original, oldFile } = await sample([{ type: 'message', message: user('Previous machine question') }])
    const deepWorkspace = path.join(root, ...Array.from({ length: 6 }, (_, n) => `client-${n}-${'x'.repeat(48)}`))
    await mkdir(deepWorkspace, { recursive: true })
    const realWorkspace = canonicalExistingPath(deepWorkspace)
    const [preferred, hashed] = ompSessionDirCandidatesFor(realWorkspace, agentDir, canonicalExistingPath)
    expect(path.basename(preferred).length).toBeGreaterThan(255)
    const request = { ...opts, workspace: realWorkspace }
    const copy = await recoverSessionFile(request)
    expect(path.dirname(copy.filePath)).toBe(hashed)
    expect((await listSessionHistory(realWorkspace, agentDir)).map(entry => entry.uuid)).toContain(copy.uuid)
    expect((await recoverSessionFile(request))).toMatchObject({ uuid: copy.uuid, filePath: copy.filePath, reused: true })
    expect(await readFile(oldFile, 'utf8')).toBe(original)
  })

  it.each([
    { type: 'title', title: 'Only surviving name' },
    { type: 'title_change', title: 'Only surviving name' },
    { type: 'session_info', name: 'Only surviving name' }
  ])('recovers a headerless $type record as an empty, model-selectable session', async title => {
    const { oldFile, original, opts } = await sample(['{torn-header', title,
      { type: 'credential_pin', provider: 'old-auth-route', hash: 'old-account' },
      { type: 'session_init', perCallModelIdentity: 'old-auth-route/model', tools: ['old-tool'] },
      { type: 'model_change', model: 'old-auth-route/model', role: 'temporary' }, '{torn-message'])
    const result = await recoverSessionFile(opts)
    expect(result).toMatchObject({ title: 'Only surviving name', skippedRows: 2, reused: false })
    const rows = await readJournal(result.filePath)
    expect(rows.map(entry => entry.type)).toEqual(['session', 'model_change', 'model_change'])
    expect(rows.at(-1)).toMatchObject({ parentId: rows[1].id, model: 'alternate/team/v2' })
    expect(JSON.stringify(rows)).not.toContain('old-auth-route')
    expect((await recoverSessionFile(opts))).toMatchObject({ uuid: result.uuid, filePath: result.filePath, reused: true })
    expect(await readFile(oldFile, 'utf8')).toBe(original)
  })

  it('reconstructs unindexed v1 history and its compaction boundary and migrates v2 hook messages', async () => {
    const { opts } = await sample([{ type: 'session', id: 'legacy' },
      { type: 'message', message: user('past') }, { type: 'message', message: answer('answer') },
      { type: 'compaction', firstKeptEntryIndex: 2, summary: 'summary', tokensBefore: 45, preserveData: { nativeProviderState: true } },
      { type: 'message', message: { role: 'hookMessage', customType: 'note', content: 'legacy note', display: true } }])
    const result = await recoverSessionFile({ ...opts, title: 'Renamed' })
    const [header, , a, b, compact, hook, change] = await readJournal(result.filePath)
    expect(header.title).toBe('Renamed')
    expect(b.parentId).toBe(a.id)
    expect(compact).toMatchObject({ type: 'compaction', parentId: b.id, firstKeptEntryId: b.id })
    expect(compact).not.toHaveProperty('preserveData')
    expect(hook.message.role).toBe('custom')
    expect(change.parentId).toBe(hook.id)
  })

  it('rejects unreadable history and redirected destinations, without publishing a partial file', async () => {
    const { opts } = await sample([{ type: 'message', message: { role: 'user', content: {} } }, '{'])
    await expect(recoverSessionFile({ ...opts, title: 'Display override from UI' })).rejects.toThrow('no-readable-content')
    const [dest] = ompSessionDirCandidatesFor(workspace, agentDir, canonicalExistingPath)
    expect(await readdir(dest)).toEqual([])
    await rm(dest, { recursive: true })
    const outside = path.join(root, 'outside')
    await mkdir(outside)
    await symlink(outside, dest, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(recoverSessionFile(opts)).rejects.toThrow('invalid-recovery-destination')
    expect(await readdir(outside)).toEqual([])
  })

  it('recovers images stored beside an archive and lets text continue when an image is missing', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')
    const hash = createHash('sha256').update(png).digest('hex')
    const ref = { type: 'image', mimeType: 'image/png', data: 'blob:sha256:' + hash }
    const { opts, original, oldFile } = await sample([{ type: 'message', message: { role: 'user', content: [ref] } }])
    const damaged = await recoverSessionFile(opts)
    expect(damaged.skippedRows).toBe(1)
    expect((await readJournal(damaged.filePath))[2].message.content[0].type).toBe('text')
    await mkdir(path.join(sourceDir, 'blobs'))
    await writeFile(path.join(sourceDir, 'blobs', hash), png)
    const restored = await recoverSessionFile(opts)
    expect(restored.skippedRows).toBe(0)
    expect(restored.uuid).not.toBe(damaged.uuid)
    expect((await readJournal(restored.filePath))[2].message.content[0]).toEqual(ref)
    expect(await readFile(path.join(agentDir, 'blobs', hash))).toEqual(png)
    expect(await readFile(oldFile, 'utf8')).toBe(original)
  })

  it('retains turns after the ordinary 64 MiB history preview limit', async () => {
    const file = await open(path.join(sourceDir, 'large.jsonl'), 'w')
    try {
      await file.writeFile(JSON.stringify({ type: 'session', version: 3 }) + '\n')
      const log = JSON.stringify({ type: 'custom', customType: 'diagnostic-log', data: 'x'.repeat(1024 * 1024) }) + '\n'
      for (let i = 0; i < 65; i++) await file.writeFile(log)
      await file.writeFile(JSON.stringify({ type: 'message', message: user('late surviving turn') }) + '\n')
    } finally { await file.close() }
    const { sources: [source] } = await discoverRecoverySources([sourceDir])
    const restored = await recoverSessionFile({ source, model, workspace, agentDir })
    expect((await readJournal(restored.filePath))[2].message.content[0].text).toBe('late surviving turn')
  })

  it('restores packaged image bytes and leaves a readable note for missing or mislabeled members', async () => {
    // An actual `omp session pack` from 19.3.0, using a wholly synthetic profile.
    // Its one user turn references a PNG, an absent hash and the same PNG labeled JPEG.
    const packed = gunzipSync(Buffer.from(
      'H4sIAAAAAAAC/+1WT2vbMBR3Bx3F0GMvg1Ghc5pIliXXvoyWjDWXMkZOG4M5jtK4+N8spWspgdFbv8xO+wBj7L4PsC+x446TlK4pCYWWLBll+iFLz0/Wez/0/J6Ux0U64EI2j0VZOMsBUmC+b0aF2RFhj13LRo+R71MHIGcFGAkZ18q983/i3AUAnvBapGUBI4Ab+j3tKxGKs0IOuUyTnTSPjzg0U8kHM9capKdyVF8py7zSShw2SRNBd+w6Fg8EggsdepP+2b/Jf0w8fy7/g8Dm/0ryH8qzipt0n/wJsHGzHpDGrdUAQJnm6uSIJ8nvIY/uIKxaF6HItKYK5mv94VzR0GtlZtzu1ckwPeHAWBVw7E4ZKeviytWEw3stVnHNC9nRimKUZffh8cdgBM5hXU78jwSvDceykMquUr2ZMpD8VBq2epwlC6Q+N+G4AaYLrvcmV5y6N5WtqjjSE/1YxlrZy8peJIaxR1nkMR8hGjIUYrzbYyFNMAl3kc8CRgKPJ3FAE4L6BHEaIhYEqvf6mHDfH1BCWfI3OAwWxJ05HFd8iRvxdmxPn/tA775oLdeHLuoBpbfe/+blQIXcAdTW/xXFf9G8W/D+j2bv/4wyYs//VeDy5eGLTfeJrpmbnYP2KzWu6Wfjseq3t75dmon2XnfjafLr+5ef2876x0fPOl9/fNarO88P25/2313YOmphYWHx0PAb+nX0hgAUAAA=', 'base64'))
    const archivePath = path.join(sourceDir, 'fixture.tar')
    await writeFile(archivePath, packed)
    const { sources } = await discoverRecoverySources([sourceDir])
    expect(sources).toHaveLength(1)
    const opts = { source: sources[0], model, workspace, agentDir }
    const restored = await recoverSessionFile(opts)
    expect(restored.skippedRows).toBe(1)
    const hash = '2640059609118b695c139804676372eca75c30d30e5906775902d13e44f5356c'
    const { message } = (await readJournal(restored.filePath))[2]
    expect(message.content).toEqual([
      { type: 'text', text: 'Archive image test.' }, { type: 'image', mimeType: 'image/png', data: 'blob:sha256:' + hash },
      { type: 'text', text: '［历史图片的原文件不可用］' }, { type: 'text', text: '［历史图片的原文件不可用］' }
    ])
    const blob = await readFile(path.join(agentDir, 'blobs', hash))
    expect(createHash('sha256').update(blob).digest('hex')).toBe(hash)
    expect(await readdir(path.join(agentDir, 'blobs'))).toEqual([hash])
    expect(await recoverSessionFile(opts)).toMatchObject({ reused: true, uuid: restored.uuid })
    expect(await readFile(archivePath)).toEqual(packed)
  })
})
