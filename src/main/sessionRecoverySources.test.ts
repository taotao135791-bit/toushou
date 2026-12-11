import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultRecoveryRoots, discoverRecoverySources, readRecoveryArchiveBlob, readRecoverySource, recoveryLines, type RecoverySource } from './sessionRecoverySources'

vi.mock('./omp', () => ({ detectCli: () => { throw new Error('fixture must set agent dir') } }))

let root: string
beforeEach(async () => { root = await realpath(await mkdtemp(path.join(tmpdir(), 'recovery-inventory-'))) })
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }) })

const header = JSON.stringify({ type: 'session', id: 'identifier', cwd: '/departed-project' })
const first = JSON.stringify({ type: 'message', message: { role: 'user', content: 'Sample transcript' } })
const lines = async (source: RecoverySource) => {
  const result: string[] = []
  for await (const line of readRecoverySource(source)) result.push(line)
  return result
}

// Minimal USTAR members let these tests vary malformed layouts independently of a host tar binary.
function tarMember(name: string, data: string, kind = '0'): Buffer {
  const body = Buffer.from(data)
  const header = Buffer.alloc(512)
  header.write(name)
  header.write(body.length.toString(8).padStart(11, '0'), 124)
  header.fill(32, 148, 156)
  header.write(kind, 156)
  header.write('ustar', 257)
  header.write(header.reduce((sum, n) => sum + n, 0).toString(8).padStart(6, '0') + '\0 ', 148)
  return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512)])
}

describe('recovery inventory', () => {
  it('streams the embedded OMP journal, validates blob digests and rejects unrelated or ambiguous tar members', async () => {
    const manifest = tarMember('manifest.json', JSON.stringify({ version: 1, id: 'identifier', cwd: '/departed-project', omp: '19.3.0' }))
    const journal = tarMember('session.jsonl', header + '\n' + first)
    const hash = createHash('sha256').update('sample').digest('hex')
    const prefix = tarMember('blobs/', '', '5')
    const blob = tarMember('blobs/' + hash, 'sample')
    const end = Buffer.alloc(1024)
    const changedHeader = Buffer.from(journal)
    changedHeader[0] ^= 1
    const fixtures = {
      good: [manifest, journal, prefix, blob], badData: [manifest, journal, tarMember('blobs/' + hash, 'tamper')],
      unsafe: [manifest, journal, tarMember('artifacts/../../outside', 'leak')], duplicate: [manifest, journal, journal],
      symlink: [manifest, tarMember('session.jsonl', '', '2')], other: [tarMember('session.jsonl', first)],
      checksum: [manifest, changedHeader], idMismatch: [manifest, tarMember('session.jsonl', header.replace('identifier', 'other'))]
    }
    await Promise.all(Object.entries(fixtures).map(([name, parts]) => writeFile(path.join(root, name + '.tar'), Buffer.concat([...parts, end]))))
    const { sources } = await discoverRecoverySources([root])
    expect(sources.map(source => source.relativePath).sort()).toEqual(['badData.tar', 'good.tar'])
    const good = sources.find(source => source.relativePath === 'good.tar')!
    expect(good).toMatchObject({ headerSeen: true, uuid: 'identifier', duplicateId: true })
    expect(await lines(good)).toEqual([header, first])
    expect((await readRecoveryArchiveBlob(good, hash, 20))?.toString()).toBe('sample')
    expect(await readRecoveryArchiveBlob(good, hash, 4)).toBeUndefined()
    expect(await readRecoveryArchiveBlob(sources.find(source => source.relativePath === 'badData.tar')!, hash, 20)).toBeUndefined()
    await appendFile(good.filePath, end)
    await expect(readRecoveryArchiveBlob(good, hash, 20)).rejects.toThrow()
  })

  it('discovers a transcript staged by an interrupted project move by its generated filename', async () => {
    const name = '.move-12345678-1234-1234-1234-123456789abc.tmp'
    await writeFile(path.join(root, name), header + '\n' + first)
    const [source] = (await discoverRecoverySources([root])).sources
    expect(source).toMatchObject({ relativePath: name, uuid: 'identifier' })
    expect(await lines(source)).toEqual([header, first])
  })

  it('recovers a packed journal with a damaged header using its manifest id and surviving messages', async () => {
    const manifest = tarMember('manifest.json', JSON.stringify({ version: 1, id: 'some-old-id', cwd: '/untrusted', omp: '19.3.0' }))
    await writeFile(path.join(root, 'partial.tar'), Buffer.concat([manifest, tarMember('session.jsonl', '{broken\n' + first), Buffer.alloc(1024)]))
    const [source] = (await discoverRecoverySources([root])).sources
    expect(source).toMatchObject({ headerSeen: false, uuid: 'some-old-id', title: 'Sample transcript' })
    expect(source.cwd).toBeUndefined()
    expect(await lines(source)).toEqual(['{broken', first])
  })
  it('keeps transcripts named changes.jsonl but omits an adjacent file-edit journal', async () => {
    const old = path.join(root, 'nested')
    await mkdir(old)
    await writeFile(path.join(root, 'changes.jsonl'), JSON.stringify({ type: 'change', path: 'synthetic.txt' }))
    await writeFile(path.join(old, 'changes.jsonl'), JSON.stringify({ type: 'message', message: { role: 'user', content: 'Saved question' } }))
    const { sources } = await discoverRecoverySources([root])
    expect(sources.map(file => file.title)).toEqual(['Saved question'])
  })

  it('finds root and nested transcripts, backups, staging files, gzip archives and damaged files without deduping conflicting UUIDs', async () => {
    const nested = path.join(root, 'old-layout', 'nested')
    await mkdir(nested, { recursive: true })
    const names = ['simple.jsonl', 'missing.jsonl.bak', 'rewrite.jsonl.2345667.bak', '.old.jsonl.123.tmp', 'variant.jsonl.gz', 'incomplete.jsonl', 'empty.jsonl', 'unrelated.txt']
    const content = '\uFEFF' + header + '\r\n' + first
    await Promise.all(names.map(name => writeFile(path.join(name === 'simple.jsonl' ? root : nested, name),
      name === 'variant.jsonl.gz' ? gzipSync(content) : name === 'incomplete.jsonl' ? 'bad\n' + first :
        name === 'empty.jsonl' ? '' : content)))
    const { sources, unreadableDirectories } = await discoverRecoverySources([root, nested])
    expect(unreadableDirectories).toBe(0)
    expect(sources).toHaveLength(7)
    expect(sources.filter(s => s.duplicateId)).toHaveLength(5)
    expect(sources.find(s => s.relativePath === 'simple.jsonl')).toMatchObject({ uuid: 'identifier', title: 'Sample transcript', cwd: '/departed-project' })
    const incomplete = sources.find(s => s.filePath.endsWith('incomplete.jsonl'))
    expect(incomplete?.title).toBe('Sample transcript')
    expect(incomplete?.uuid).toBeUndefined()
    const compressed = sources.find(s => s.compressed)!
    expect(await lines(compressed)).toEqual([header, first])
    expect(await readFile(compressed.filePath)).toEqual(gzipSync(content))
  })

  it('does not lose older sources at the sidebar limit or require a header in the head window', async () => {
    for (let index = 0; index < 305; index += 32) {
      await Promise.all(Array.from({ length: Math.min(32, 305 - index) }, (_, n) => writeFile(path.join(root, (index + n) + '.jsonl'), '')))
    }
    const prefix = 'x'.repeat(300_000)
    const content = prefix + '\n' + header + '\n' + first
    await writeFile(path.join(root, 'long-prefix.jsonl.gz'), gzipSync(content))
    const { sources } = await discoverRecoverySources([root])
    expect(sources).toHaveLength(306)
    const sample = sources.find(s => s.compressed)!
    expect(sample.readError).toBeUndefined()
    expect(await lines(sample)).toEqual([prefix, header, first])
  })

  it('salvages complete records from a truncated gzip and reports a corrupt archive separately', async () => {
    const body = Array.from({ length: 1024 }, (_, i) => JSON.stringify({ type: 'message', message: { role: 'user', content: 'message ' + i } }))
    const gzip = gzipSync([header, ...body].join('\n'))
    await writeFile(path.join(root, 'truncated.jsonl.gz'), gzip.subarray(0, -6))
    await writeFile(path.join(root, 'corrupt.jsonl.gz'), 'unrelated bytes')
    const { sources } = await discoverRecoverySources([root])
    expect(sources.find(s => s.filePath.endsWith('corrupt.jsonl.gz'))?.readError).toBeTruthy()
    const truncated = sources.find(s => s.filePath.endsWith('truncated.jsonl.gz'))!
    expect(truncated).toMatchObject({ uuid: 'identifier', truncatedArchive: true })
    let warning = false
    const rows = []
    for await (const row of readRecoverySource(truncated, () => { warning = true })) rows.push(row)
    expect(warning).toBe(true)
    expect(rows).toEqual([header, ...body])
  })

  it('returns valid text preceding a damaged gzip checksum with a partial-archive indication', async () => {
    const original = [header, first, first, first].join('\n')
    const gzip = gzipSync(original)
    gzip[gzip.length - 8] ^= 0xff
    await writeFile(path.join(root, 'damaged.jsonl.gz'), gzip)
    const [source] = (await discoverRecoverySources([root])).sources
    expect(source).toMatchObject({ truncatedArchive: true, uuid: 'identifier', headerSeen: true })
    expect(source.readError).toBeUndefined()
    expect((await lines(source)).slice(0, 2)).toEqual([header, first])
  })

  it('distinguishes an empty journal, a legitimate header-only session, and an unknown format when the entire file fits in the scan', async () => {
    await Promise.all(Object.entries({ empty: '  ', metadata: header + '\n', unknown: '{}\n{', message: first })
      .map(([name, body]) => writeFile(path.join(root, name + '.jsonl'), body)))
    const { sources } = await discoverRecoverySources([root])
    const hints = Object.fromEntries(sources.map(source => [source.title, source.contentHint]))
    expect(hints).toMatchObject({ 'empty.jsonl': 'empty-file', 'metadata.jsonl': 'metadata-only', 'unknown.jsonl': 'unrecognized' })
    expect(hints['Sample transcript']).toBeUndefined()
  })

  it('reads BOM-tagged UTF-16 edited backups in either byte order, including CRLF and CJK text', async () => {
    const title = JSON.stringify({ type: 'session_info', name: '恢复测试' })
    const journal = Buffer.from('\uFEFF' + [header, title, first].join('\r\n'), 'utf16le')
    await writeFile(path.join(root, 'le.jsonl'), journal)
    await writeFile(path.join(root, 'be.jsonl.bak'), Buffer.from(journal).swap16())
    for (const source of (await discoverRecoverySources([root])).sources) {
      expect(source).toMatchObject({ title: '恢复测试', uuid: 'identifier' })
      expect(await lines(source)).toEqual([header, title, first])
    }
  })

  it('reads Windows editor backups without a UTF-16 byte-order marker', async () => {
    const oldHeader = JSON.stringify({ type: 'session', id: 'windows-backup', cwd: 'D:\\旧项目\\工作区' })
    const title = JSON.stringify({ type: 'session_info', name: '跨电脑恢复测试' })
    const journal = Buffer.from([oldHeader, title, first].join('\r\n'), 'utf16le')
    await writeFile(path.join(root, 'windows-le.jsonl'), journal)
    await writeFile(path.join(root, 'windows-be.jsonl.bak'), Buffer.from(journal).swap16())
    const { sources } = await discoverRecoverySources([root])
    expect(sources).toHaveLength(2)
    for (const source of sources) {
      expect(source).toMatchObject({ uuid: 'windows-backup', title: '跨电脑恢复测试', cwd: 'D:\\旧项目\\工作区' })
      expect(await lines(source)).toEqual([oldHeader, title, first])
    }
  })

  it('keeps inventory bounded on gzip headers occupying megabytes before any transcript data', async () => {
    const gzip = gzipSync(header + '\n' + first)
    const frame = Buffer.from(gzip.subarray(0, 10))
    frame[3] |= 8 // gzipped original-filename field (NUL-terminated)
    const archive = Buffer.concat([frame, Buffer.alloc(2 * 1024 * 1024, 65), Buffer.from([0]), gzip.subarray(10)])
    await writeFile(path.join(root, 'long-header.jsonl.gz'), archive)
    const [source] = (await discoverRecoverySources([root])).sources
    expect(source.readError).toBeUndefined()
    expect(source.contentHint).toBeUndefined()
    expect(source.headerSeen).toBe(false)
    expect(source.truncatedArchive).toBeUndefined()
    expect(await lines(source)).toEqual([header, first])
  })

  it('continues after a single row too large to represent as a JavaScript string', async () => {
    async function* chunks() {
      yield Buffer.from('first\n1234')
      yield Buffer.from('56789')
      yield Buffer.from('0\nlast')
    }
    const rows = []
    for await (const row of recoveryLines(chunks(), 8)) rows.push(row)
    expect(rows).toEqual(['first', '{', 'last'])
  })

  it('rejects replaced files, changes during consumption, redirected folder grants and symlink traversal', async () => {
    const picked = path.join(root, 'picked')
    const outside = path.join(root, 'outside')
    const nested = path.join(picked, 'child')
    await Promise.all([mkdir(nested, { recursive: true }), mkdir(outside)])
    const file = path.join(nested, 'a.jsonl')
    await writeFile(file, header + '\n' + first)
    await writeFile(path.join(outside, 'sensitive.jsonl'), header)
    const dirLink = process.platform === 'win32' ? 'junction' : 'dir'
    await symlink(outside, path.join(picked, 'alias'), dirLink)
    const [source] = (await discoverRecoverySources([picked])).sources
    expect((await discoverRecoverySources([picked])).sources).toHaveLength(1)
    const reader = readRecoverySource(source)
    await reader.next()
    await appendFile(file, '\n')
    await expect((async () => { for await (const _ of reader) void _ })()).rejects.toThrow()
    await rename(nested, nested + '-saved')
    await symlink(outside, nested, dirLink)
    await expect(lines(source)).rejects.toThrow()
    await rm(nested, { recursive: true })
    await rename(nested + '-saved', nested)
    await rename(file, file + '.old')
    await writeFile(file, header + '\n' + first)
    await expect(lines(source)).rejects.toThrow()
  })

  it('rejects a redirected archive ancestor in an automatically discovered profile', async () => {
    const agent = path.join(root, '.omp', 'agent')
    const outside = path.join(root, 'unrelated')
    await mkdir(path.join(outside, 'sessions'), { recursive: true })
    await mkdir(agent, { recursive: true })
    await writeFile(path.join(outside, 'sessions', 'external.jsonl'), header)
    await symlink(outside, path.join(agent, 'archive'), process.platform === 'win32' ? 'junction' : 'dir')
    const defaults = await defaultRecoveryRoots(agent, root)
    expect(await discoverRecoverySources(defaults, defaults)).toMatchObject({ sources: [], unreadableDirectories: 1 })
  })

  it('discovers configured session archives, repair backups, and named/legacy profiles only in their own scope', async () => {
    const standard = path.join(root, '.omp', 'agent')
    const named = path.join(root, '.omp', 'profiles', 'design', 'agent')
    const backup = path.join(standard, 'toushou-session-backup.123')
    await Promise.all([backup, named].map(dir => mkdir(dir, { recursive: true })))
    expect(await defaultRecoveryRoots(standard, root)).toEqual(expect.arrayContaining([
      path.join(standard, 'sessions'), path.join(standard, 'archive', 'sessions'), backup,
      path.join(root, '.pi', 'agent', 'sessions'), path.join(named, 'archive', 'sessions'), path.join(named, 'sessions')
    ]))
    const archive = path.join(named, 'archive', 'sessions')
    await mkdir(archive, { recursive: true })
    await writeFile(path.join(archive, 'elsewhere.jsonl.gz'), gzipSync(header + '\n' + first))
    expect((await discoverRecoverySources([archive])).sources[0].blobRoot).toBeUndefined()
    expect((await discoverRecoverySources([archive], await defaultRecoveryRoots(standard, root))).sources[0].blobRoot).toBe(path.join(named, 'blobs'))
    const custom = path.join(root, 'custom')
    vi.stubEnv('PI_CODING_AGENT_SESSION_DIR', '')
    expect(await defaultRecoveryRoots(custom, root)).toEqual([path.join(custom, 'sessions'), path.join(custom, 'archive', 'sessions')])
    vi.stubEnv('PI_CODING_AGENT_SESSION_DIR', path.join(root, 'journal-override'))
    expect(await defaultRecoveryRoots(custom, root)).toContain(path.join(root, 'journal-override'))
  })

  it('finds old standard and other named profiles when OMP is using a named profile', async () => {
    vi.stubEnv('PI_CONFIG_DIR', '')
    vi.stubEnv('PI_CODING_AGENT_SESSION_DIR', '')
    const standard = path.join(root, '.omp', 'agent')
    const profiles = path.join(root, '.omp', 'profiles')
    const active = path.join(profiles, 'active', 'agent')
    const archived = path.join(profiles, 'old', 'agent', 'archive', 'sessions')
    await Promise.all([active, archived].map(dir => mkdir(dir, { recursive: true })))
    const journal = path.join(archived, 'previous-machine.jsonl')
    await writeFile(journal, header + '\n' + first)
    const roots = await defaultRecoveryRoots(active, root)
    expect(roots).toEqual(expect.arrayContaining([
      path.join(active, 'sessions'), path.join(standard, 'sessions'), path.join(root, '.pi', 'agent', 'sessions'), archived
    ]))
    expect((await discoverRecoverySources(roots, roots)).sources).toEqual([
      expect.objectContaining({ filePath: journal, uuid: 'identifier' })
    ])
  })

  it('finds other profiles in the custom OMP configuration root without scanning the standard account', async () => {
    vi.stubEnv('PI_CONFIG_DIR', '.config/omp-team')
    vi.stubEnv('PI_CODING_AGENT_SESSION_DIR', '')
    const config = path.join(root, '.config', 'omp-team')
    const active = path.join(config, 'profiles', 'active', 'agent')
    const old = path.join(config, 'profiles', 'old', 'agent')
    await Promise.all([active, old].map(dir => mkdir(dir, { recursive: true })))
    const roots = await defaultRecoveryRoots(active, root)
    expect(roots).toEqual(expect.arrayContaining([
      path.join(config, 'agent', 'sessions'), path.join(old, 'sessions'), path.join(active, 'sessions')
    ]))
    expect(roots).not.toContain(path.join(root, '.omp', 'agent', 'sessions'))
    expect(roots).not.toContain(path.join(root, '.pi', 'agent', 'sessions'))
  })
})
