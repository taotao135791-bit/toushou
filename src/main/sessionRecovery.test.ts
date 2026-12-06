import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ProjectRecord, RuntimeModelInfo } from '../shared/types'
import { SessionRecovery } from './sessionRecovery'
import { listSessionHistory } from './sessionHistory'

vi.mock('./omp', () => ({ detectCli: () => ({ command: 'omp' }) }))

let root: string, agentDir: string, backup: string, workspace: string
const owner = {}
const model: RuntimeModelInfo = {
  provider: 'local-fixture', id: 'team/test', selector: 'local-fixture/team/test', name: 'Fixture', reasoning: false, thinking: []
}
const models = vi.fn(async () => [model])
let recovery: SessionRecovery
let project: ProjectRecord
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'toushou-recovery-')))
  agentDir = path.join(root, 'agent')
  workspace = path.join(root, 'workspace')
  backup = path.join(root, 'backups')
  await Promise.all([mkdir(workspace), mkdir(backup)])
  models.mockClear()
  project = { id: 'default', name: 'Workspace', path: workspace, isDefault: true, archived: false, missing: false, createdAt: 0 }
  recovery = new SessionRecovery({ agentDir: () => agentDir, projects: () => [project], project: id => id === project.id ? project : null, models, titles: () => () => undefined })
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

it('identifies journals containing only shutdown events and explains how to look for another copy', async () => {
  await writeFile(path.join(backup, 'abandoned.jsonl'), JSON.stringify({ type: 'custom', customType: 'session_exit', data: { code: 1 } }))
  const scan = await recovery.scan(owner, async () => backup)
  if (!scan.ok) throw Error(scan.error)
  const [candidate] = scan.candidates
  expect(candidate).toMatchObject({ recoverable: false, reason: expect.stringContaining('只保留了退出记录') })
  expect(await recovery.restore(owner, [candidate.id], model.selector)).toMatchObject({
    items: [{ status: 'failed', detail: candidate.reason }]
  })
})

it('previews and restores a picked backup across a missing project, handles damaged siblings individually, and reuses the published chat', async () => {
  await writeFile(path.join(backup, 'good.jsonl'), [
    { type: 'session', id: 'old', cwd: '/synthetic-gone' },
    { type: 'model_change', role: 'default', model: 'defunct/alias' },
    { type: 'message', message: { role: 'user', content: 'Previous question' } }
  ].map(row => JSON.stringify(row)).join('\n'))
  await writeFile(path.join(backup, 'broken.jsonl'), 'truncated{')
  const scan = await recovery.scan(owner, async () => backup)
  if (!scan.ok) throw Error(scan.error)
  const good = scan.candidates.find(file => file.sourceLabel.endsWith('good.jsonl'))!
  const broken = scan.candidates.find(file => file.sourceLabel.endsWith('broken.jsonl'))!
  expect(await recovery.preview(owner, good.id)).toMatchObject({ ok: true, lines: ['Previous question'] })
  expect(models).not.toHaveBeenCalled()
  models.mockResolvedValueOnce([])
  expect((await recovery.restore(owner, [good.id], model.selector)).ok).toBe(false)
  const result = await recovery.restore(owner, [broken.id, good.id], model.selector)
  if (!result.ok) throw Error(result.error)
  expect(result.items[0]).toMatchObject({ status: 'failed', detail: expect.stringContaining('没有可识别') })
  expect(result.items[1]).toMatchObject({ status: 'restored', cwd: workspace, detail: expect.stringContaining('默认工作区') })
  expect(await listSessionHistory(workspace, agentDir)).toContainEqual(expect.objectContaining({ uuid: result.items[1].uuid }))
  expect(await recovery.restore(owner, [good.id], model.selector)).toMatchObject({ ok: true, items: [{ status: 'existing', uuid: result.items[1].uuid }] })
})

it('binds source selection to window and scan, rejects changed files and arbitrary selectors, and retains selections on picker cancel', async () => {
  const file = path.join(backup, 'old.jsonl.bak')
  await writeFile(file, JSON.stringify({ type: 'message', message: { role: 'assistant', content: 'Answer' } }))
  const scan = await recovery.scan(owner, async () => backup)
  if (!scan.ok) throw Error(scan.error)
  const id = scan.candidates[0].id
  expect(await recovery.scan(owner, async () => undefined)).toMatchObject({ ok: false, error: 'cancelled' })
  expect((await recovery.restore({}, [id], model.selector)).ok).toBe(false)
  expect((await recovery.preview({}, id)).ok).toBe(false)
  expect((await recovery.restore(owner, [file], model.selector)).ok).toBe(false)
  expect((await recovery.restore(owner, [id], 'unknown/unavailable')).ok).toBe(false)
  await writeFile(file, 'new contents')
  expect((await recovery.preview(owner, id)).ok).toBe(false)
  expect(await recovery.restore(owner, [id], model.selector)).toMatchObject({ items: [{ status: 'failed' }] })
  await recovery.scan(owner, async () => backup)
  expect((await recovery.restore(owner, [id], model.selector)).ok).toBe(false)
})

it('uses a registered source project, and rechecks it before restoring after the project is archived', async () => {
  const original = { ...project, id: 'client', path: path.join(root, 'client'), isDefault: false }
  await mkdir(original.path)
  recovery = new SessionRecovery({
    agentDir: () => agentDir, projects: () => [project, original],
    project: id => id === original.id ? original : project, models, titles: () => () => undefined
  })
  await writeFile(path.join(backup, 'client.jsonl'), [
    { type: 'session', id: 'previous', cwd: original.path },
    { type: 'message', message: { role: 'user', content: 'Saved topic' } }
  ].map(row => JSON.stringify(row)).join('\n'))
  const scan = await recovery.scan(owner, async () => backup)
  if (!scan.ok) throw Error(scan.error)
  const [file] = scan.candidates
  expect(await recovery.restore(owner, [file.id], model.selector)).toMatchObject({ items: [{ status: 'restored', cwd: original.path }] })
  original.archived = true
  expect(await recovery.restore(owner, [file.id], model.selector)).toMatchObject({ items: [{ status: 'restored', cwd: workspace }] })
})

it('repairs only the authorized history identity with a configured model and keeps the source', async () => {
  const file = path.join(backup, 'original.jsonl')
  const uuid = '3a269fb2-b559-4783-b93e-2110bebddac9'
  const original = [
    { type: 'session', id: uuid, cwd: '/retired-project' },
    { type: 'model_change', role: 'default', model: 'retired-provider/old' },
    { type: 'message', message: { role: 'user', content: 'Recoverable history' } }
  ].map(row => JSON.stringify(row)).join('\n')
  await writeFile(file, original)

  expect(await recovery.repairHistory(file, uuid, workspace, 'unknown/model')).toEqual({ ok: false, error: 'recovery_model_unavailable' })
  expect(await recovery.repairHistory(file, 'different-source', workspace, model.selector)).toEqual({ ok: false, error: 'recovery_copy_failed' })
  const result = await recovery.repairHistory(file, uuid, workspace, model.selector)
  if (!result.ok) throw Error(result.error)
  expect(result.uuid).not.toBe(uuid)
  expect(await readFile(file, 'utf8')).toBe(original)
  expect(await recovery.repairHistory(file, uuid, workspace, model.selector)).toEqual(result)
  expect(await listSessionHistory(workspace, agentDir)).toContainEqual(expect.objectContaining({ uuid: result.uuid }))
})
