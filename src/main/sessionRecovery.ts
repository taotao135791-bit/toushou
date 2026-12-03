import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { RecoveryCandidate, RecoveryItem, RecoveryPreviewResult, RecoveryResult, RecoveryScanResult } from '../shared/sessionRecovery'
import type { ProjectRecord, RuntimeModelInfo } from '../shared/types'
import { isValidModelSelector } from './omp/settings/modelSelector'
import { isProjectDeletionInProgress } from './projectDeletionGate'
import { recoverSessionFile } from './recoverSessionFile'
import { defaultRecoveryRoots, discoverRecoverySources, inspectRecoverySource, readRecoverySource, type RecoverySource } from './sessionRecoverySources'

interface RecoveryDependencies {
  agentDir: () => string
  projects: () => ProjectRecord[]
  project: (id: string) => ProjectRecord | null
  models: () => Promise<RuntimeModelInfo[]>
  titles: () => (filePath: string) => string | undefined
}

/** Windows cannot start OMP with a working directory over the Win32 limit. */
export function isRecoveryWorkspacePathTooLong(workspace: string): boolean {
  return process.platform === 'win32' && workspace.length >= 260
}

function recoveryError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return '没有读取源文件或写入恢复副本的权限。'
  if (code === 'ENOSPC' || code === 'EDQUOT') return '磁盘空间不足，请腾出空间后重试。'
  if (code === 'ENOENT') return '源文件或目标目录已移动，请重新扫描。'
  if (code === 'ENOTSUP' || code === 'EXDEV') return '目标文件系统无法安全保存恢复副本。'
  if (code?.startsWith('Z_')) return '压缩记录损坏，可以选择其他备份再试。'
  switch (error instanceof Error ? error.message : '') {
    case '源文件已发生变化，请重新扫描': return '源文件在扫描后发生了变化，请重新扫描。'
    case 'no-readable-content': return '文件中没有可识别的会话记录，可以选择其他备份再试。'
    case 'invalid-recovery-destination': return '会话存储目录不可用，请检查访问权限和目录位置。'
    case 'recovery-destination-conflict': return '已有同名文件与恢复副本不符，原文件已保留。'
    default: return '读取或保存会话失败，请检查文件是否可读，再重新扫描。'
  }
}

function unavailableSource(source: RecoverySource): string | undefined {
  if (source.readError) return source.readError
  if (source.size === 0 || source.contentHint === 'empty-file') return '空文件，没有可以找回的记录'
  if (source.contentHint === 'exit-only') return '文件只保留了退出记录，没有历史消息。可以扫描其他备份。'
}

function describeSource(source: RecoverySource): string | undefined {
  const unavailable = unavailableSource(source)
  if (unavailable) return unavailable
  const details: string[] = []
  if (source.createdByRecovery) details.push('恢复副本')
  if (source.truncatedArchive) details.push('归档不完整，将尝试找回可读记录')
  if (source.contentHint === 'metadata-only') details.push('只有会话信息，未找到历史消息')
  else if (source.contentHint === 'unrecognized') details.push('记录格式异常，将逐行尝试恢复')
  else if (!source.headerSeen) details.push('文件开头缺少会话信息，将从可读记录重建')
  if (source.duplicateId) details.push('存在相同会话编号的其他源文件')
  return details.join(' · ') || undefined
}

/** Source capabilities belong to the Electron webContents that initiated the native scan. */
export class SessionRecovery {
  private readonly inventories = new WeakMap<object, Map<string, RecoverySource>>()
  private readonly busyOwners = new WeakSet<object>()
  private readonly previews = new WeakMap<object, AbortController>()
  private readonly writes = new Map<string, number>()

  constructor(private readonly deps: RecoveryDependencies) {}

  writingTo(workspace: string): boolean { return this.writes.has(workspace) }

  /** Main supplies the path and UUID from a resolved history capability. */
  async repairHistory(filePath: string, sourceUuid: string | undefined, workspace: string, selector: unknown): Promise<
    | { ok: true; filePath: string; uuid: string; title: string }
    | { ok: false; error: 'recovery_model_unavailable' | 'recovery_copy_failed' }
  > {
    if (typeof selector !== 'string' || !isValidModelSelector(selector)) {
      return { ok: false, error: 'recovery_model_unavailable' }
    }
    const model = (await this.deps.models().catch(() => [])).find(candidate => candidate.selector === selector)
    if (!model) return { ok: false, error: 'recovery_model_unavailable' }
    try {
      const source = await inspectRecoverySource(path.dirname(filePath), filePath)
      if (!source || !sourceUuid || source.uuid !== sourceUuid || unavailableSource(source)) {
        return { ok: false, error: 'recovery_copy_failed' }
      }
      const copy = await this.writeCopy(source, workspace, model, this.deps.titles()(filePath), this.deps.agentDir())
      return { ok: true, filePath: copy.filePath, uuid: copy.uuid, title: copy.title }
    } catch {
      return { ok: false, error: 'recovery_copy_failed' }
    }
  }

  private async writeCopy(source: RecoverySource, workspace: string, model: RuntimeModelInfo, title: string | undefined, agentDir: string) {
    if (isProjectDeletionInProgress(workspace)) throw new Error('project-deletion-in-progress')
    this.writes.set(workspace, (this.writes.get(workspace) ?? 0) + 1)
    try {
      return await recoverSessionFile({ source, agentDir, workspace, title, model: { provider: model.provider, modelId: model.id } })
    } finally {
      const remaining = this.writes.get(workspace)! - 1
      if (remaining) this.writes.set(workspace, remaining)
      else this.writes.delete(workspace)
    }
  }

  async preview(owner: object, id: unknown): Promise<RecoveryPreviewResult> {
    const source = typeof id === 'string' && this.inventories.get(owner)?.get(id)
    if (!source) return { ok: false, error: '会话选择已失效，请重新扫描。' }
    if (this.busyOwners.has(owner)) return { ok: false, error: '正在处理会话，请稍候。' }
    this.previews.get(owner)?.abort()
    const controller = new AbortController()
    this.previews.set(owner, controller)
    try {
      const lines: string[] = []
      let remaining = 16_000
      let truncated = false
      for await (const line of readRecoverySource(source, () => { truncated = true }, controller.signal)) {
        let row
        try { row = JSON.parse(line) } catch { continue }
        const message = row?.type === 'message' ? row.message : null
        let text: string
        if (message?.role === 'user' || message?.role === 'assistant') {
          if (typeof message.content === 'string') text = message.content
          else if (Array.isArray(message.content)) {
            text = message.content.flatMap((block: { type?: string; text?: string } | null) =>
              block?.type === 'text' && typeof block.text === 'string' ? [block.text] :
              block?.type === 'image' ? ['〔图片〕'] : []).join('\n')
          } else continue
        } else if ((row?.type === 'compaction' || row?.type === 'branch_summary') && typeof row.summary === 'string') {
          text = row.summary
        } else continue
        if (!text.trim()) continue
        if (!remaining || lines.length >= 40) { truncated = true; break }
        lines.push(text.slice(0, remaining))
        if (text.length > remaining) { truncated = true; break }
        remaining -= text.length
      }
      return { ok: true, lines, truncated }
    } catch (error) { return { ok: false, error: recoveryError(error) } }
    finally { if (this.previews.get(owner) === controller) this.previews.delete(owner) }
  }

  async scan(owner: object, pick?: () => Promise<string | undefined>): Promise<RecoveryScanResult> {
    if (this.busyOwners.has(owner)) return { ok: false, error: '正在处理会话，请稍候。' }
    this.busyOwners.add(owner)
    this.previews.get(owner)?.abort()
    try {
      const directory = await pick?.()
      if (pick && !directory) return { ok: false, error: 'cancelled' }
      const defaults = await defaultRecoveryRoots(this.deps.agentDir())
      const { sources, unreadableDirectories } = await discoverRecoverySources(directory ? [directory] : defaults, defaults)
      const inventory = new Map<string, RecoverySource>()
      const title = this.deps.titles()
      const candidates = sources.map((source): RecoveryCandidate => {
        const id = randomUUID()
        inventory.set(id, source)
        return {
          id, title: title(source.filePath) || source.title, timestamp: source.modifiedAt,
          sourceLabel: path.join(path.basename(path.dirname(source.root)), path.basename(source.root), source.relativePath),
          reason: describeSource(source),
          ...(source.createdByRecovery ? { recoveredCopy: true } : {}),
          recoverable: !unavailableSource(source)
        }
      })
      this.inventories.set(owner, inventory)
      const warnings = unreadableDirectories ? [`有 ${unreadableDirectories} 处无法读取。可以在取得访问权限后重新扫描。`] : []
      return { ok: true, candidates, warnings }
    } catch {
      return { ok: false, error: '扫描失败，请选择可读取的会话目录。' }
    } finally { this.busyOwners.delete(owner) }
  }

  async restore(owner: object, sourceIds: unknown, selector: unknown): Promise<RecoveryResult> {
    if (this.busyOwners.has(owner)) return { ok: false, error: '正在处理会话，请稍候。' }
    const sources = this.inventories.get(owner)
    if (!sources || !Array.isArray(sourceIds) || !sourceIds.length || sourceIds.length > sources.size ||
        !sourceIds.every(id => typeof id === 'string' && sources.has(id))) {
      return { ok: false, error: '会话选择已失效，请重新扫描。' }
    }
    if (typeof selector !== 'string' || !isValidModelSelector(selector)) return { ok: false, error: '请选择可用的模型。' }
    this.busyOwners.add(owner)
    this.previews.get(owner)?.abort()
    try {
      const models = await this.deps.models().catch(() => [])
      const model = models.find(m => m.selector === selector)
      if (!model) return { ok: false, error: '所选模型当前不可用，请刷新模型列表或重新配置服务商。' }
      const title = this.deps.titles()
      const agentDir = this.deps.agentDir()
      const registered = this.deps.projects()
      const projectByPath = new Map(registered.map(project => [project.path, project.id]))
      const defaultId = registered.find(project => project.isDefault)?.id
      const items: RecoveryItem[] = []
      for (const id of new Set<string>(sourceIds)) {
        const source = sources.get(id)!
        const unavailable = unavailableSource(source)
        if (unavailable) { items.push({ id, status: 'failed', detail: unavailable }); continue }
        // Header cwd is only a hint. Only registered, identity-checked projects can be destinations.
        let workspace: ProjectRecord | null = null
        try {
          const id = source.cwd && projectByPath.get(source.cwd)
          if (id) workspace = this.deps.project(id)
          if (!workspace || workspace.archived || workspace.missing || workspace.path !== source.cwd || isRecoveryWorkspacePathTooLong(workspace.path)) {
            workspace = defaultId ? this.deps.project(defaultId) : null
          }
        } catch { workspace = null }
        if (!workspace || workspace.archived || workspace.missing || isProjectDeletionInProgress(workspace.path)) {
          items.push({ id, status: 'failed', detail: '目标工作区暂不可用，请稍后重试。' })
          continue
        }
        if (isRecoveryWorkspacePathTooLong(workspace.path)) {
          items.push({ id, status: 'failed', detail: '默认工作区路径太长，Windows 无法启动 Oh My Pi。请先在设置中更换默认工作区。' })
          continue
        }
        try {
          const copy = await this.writeCopy(source, workspace.path, model, title(source.filePath), agentDir)
          const notes = []
          if (workspace.isDefault && source.cwd !== workspace.path) notes.push('已放入默认工作区')
          if (copy.skippedRows) notes.push(`有 ${copy.skippedRows} 处记录或附件不完整，已保留可读内容`)
          items.push({ id, status: copy.reused ? 'existing' : 'restored', uuid: copy.uuid, cwd: workspace.path,
            ...(notes.length ? { detail: notes.join(' · ') } : {}) })
        } catch (error) {
          items.push({ id, status: 'failed', detail: recoveryError(error) })
        }
      }
      return { ok: true, items }
    } catch {
      return { ok: false, error: '无法读取工作区信息，请检查工作区是否可访问后重试。' }
    } finally { this.busyOwners.delete(owner) }
  }
}
