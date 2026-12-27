import { randomUUID } from 'node:crypto'
import { BrowserWindow } from 'electron'
import { getStore, setStore } from './store'
import { ScheduledTask, TaskFailureReason, TaskRunEntry, TaskSchedule } from '../shared/types'
import { isValidSkillId } from '../shared/skills'
import { IPC_CHANNELS } from '../shared/constants'
import { canonicalExistingPath } from './canonicalPath'
import path from 'node:path'

/**
 * Scheduled task engine.
 *
 * Tasks are stored in the settings store under `scheduledTasks`. A timer
 * checks the next due task; when one fires, it creates a session in the
 * task's project directory via the injected `spawnFn`, sends the prompt, and
 * the session's own events drive completion (see noteTaskSessionEvent).
 *
 * Tasks only fire while the app is running. A task never overlaps itself:
 * the running guard is released by the session's terminal event — with a
 * generous wall-clock fallback in case events are lost. A task that fails
 * three times in a row is auto-disabled and surfaced through a notification
 * instead of retrying forever in the dark.
 *
 * `spawnFn` is injected (instead of imported from omp/) so this module has no
 * static dependency on the OMP runtime — tests can stub it and the import
 * chain stays acyclic.
 */

/** Periodically recompute even distant deadlines to account for clock changes. */
const CHECK_INTERVAL_MS = 15 * 60_000
const STARTUP_CATCHUP_MS = 10_000
/** Fallback guard lifetime if the session's terminal event never arrives. */
export const MAX_RUN_MS = 6 * 60 * 60 * 1000
/** Consecutive execution failures before a task disables itself. */
export const MAX_CONSECUTIVE_FAILURES = 3
/** Cap on stored tasks — mainly so an agent-created loop cannot flood the store. */
export const MAX_TASKS = 50
/** Per-task run-ledger length. Older entries fall off the front. */
export const MAX_RUN_ENTRIES = 10

export interface TaskSpawnResult {
  sessionId: string
  /** Optional cancellation hook for a spawn that returns after its run timed out. */
  cancel?: () => void | Promise<void>
}

/** Task-level options handed to the spawn implementation. */
export interface TaskSpawnOptions {
  taskId: string
  runId?: string
  /** 'readonly' opts the unattended session down from the global mode. */
  permissionMode?: 'default' | 'readonly'
  /** Skill library id injected as the firing session's system prompt. */
  skillId?: string
  /**
   * Reuse mode: resume this durable transcript instead of opening a new
   * conversation, so a recurring task keeps one running context.
   */
  resumeSessionFile?: string
  /** Captured at firing; invalidated on reset or workspace change. */
  reuseGeneration?: string
}

export type TaskSpawnFn = (
  cwd: string,
  title: string,
  prompt: string,
  opts?: TaskSpawnOptions
) => Promise<TaskSpawnResult | null>

/** Terminal-session hook so guards and completion notices track reality. */
export type TaskSessionEventNote = (
  sessionId: string,
  event: { type: string; status?: string; isTerminal?: boolean; recoverable?: boolean; turnFailed?: boolean }
) => void

let spawnFn: TaskSpawnFn | null = null
/** taskId → { sessionId, fallbackTimer } for the currently-running firing. */
interface RunningFiring {
  runId: string
  sessionId?: string
  /** Main-side abort handle for a session that has already spawned. */
  cancel?: TaskSpawnResult['cancel']
  startedAt: number
  fallbackTimer: ReturnType<typeof setTimeout>
}
const runningTasks = new Map<string, RunningFiring>()
/** sessionId → taskId once a firing's session exists. */
const taskBySession = new Map<string, string>()
/** Durable lookup retained after a terminal event so a late runtime
 * handshake can still attach the opaque history UUID to the finished run. */
const taskRunBySession = new Map<string, { taskId: string; runId: string }>()
const cancellationRequested = new Set<string>()
const reuseGenerations = new Map<string, string>()
function reuseGeneration(id: string): string {
  let value = reuseGenerations.get(id)
  if (!value) { value = randomUUID(); reuseGenerations.set(id, value) }
  return value
}
function invalidateReuse(id: string): void { reuseGenerations.set(id, randomUUID()) }
function sameTaskWorkspace(left: string, right: string): boolean {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false
  try { return canonicalExistingPath(left) === canonicalExistingPath(right) }
  catch { return path.resolve(left) === path.resolve(right) }
}

export function setTaskSpawnFn(fn: TaskSpawnFn): void {
  spawnFn = fn
}

function getTasks(): ScheduledTask[] {
  const value = getStore('scheduledTasks')
  return Array.isArray(value) ? (value as ScheduledTask[]) : []
}

function saveTasks(tasks: ScheduledTask[]): void {
  setStore('scheduledTasks', tasks)
}

export function listTasks(): ScheduledTask[] {
  return getTasks()
}

/** Fields owned by the engine, never by the renderer: an edit (which sends a
 * whole task back) must not reset the run ledger. */
const RUNTIME_OWNED_KEYS = [
  'lastRunAt',
  'lastRunSessionId',
  'lastRunId',
  'lastRunStatus',
  'consecutiveFailures',
  'lastFailureReason',
  'runs',
  'reuseSessionFile'
] as const

/** Explicit user intent, not runtime state: an edit carries it like any other field. */
const USER_OWNED_KEYS = ['reuseSession'] as const

export function saveTask(task: ScheduledTask): ScheduledTask {
  // Defend the engine ledger even if a future caller bypasses IPC's input
  // projection, including when the stored task has no previous value for a
  // particular runtime-owned key.
  const userTask = { ...task }
  for (const key of RUNTIME_OWNED_KEYS) delete userTask[key]
  const tasks = getTasks()
  const index = tasks.findIndex((t) => t.id === userTask.id)
  if (index >= 0) {
    const previous = tasks[index]
    const carried = Object.fromEntries(
      RUNTIME_OWNED_KEYS.filter((key) => previous[key] !== undefined).map((key) => [key, previous[key]])
    )
    const userCarried = Object.fromEntries(
      USER_OWNED_KEYS.filter((key) => userTask[key] === undefined && previous[key] !== undefined).map((key) => [key, previous[key]])
    )
    const clearReuse = userTask.reuseSession === false || !sameTaskWorkspace(previous.cwd, userTask.cwd)
    if (clearReuse) { delete carried.reuseSessionFile; invalidateReuse(userTask.id) }
    tasks[index] = { ...userTask, ...userCarried, ...carried }
    if (clearReuse) delete tasks[index].reuseSessionFile
  } else {
    tasks.push(userTask)
  }
  saveTasks(tasks)
  broadcastTasksChanged()
  rescheduleScheduler()
  // Return the STORED task, not the caller's payload: carried fields (the run
  // ledger, reuse pin) only exist on the stored copy.
  return tasks[index] ?? tasks[tasks.length - 1]!
}

/**
 * Turn reuse mode OFF for one task (the user's "下一次开新对话" reset), and
 * drop the pinned transcript so the next firing starts fresh. Works from the
 * UI, from the agent bridge, and from a message inside the task's own
 * conversation — one path, one semantics.
 */
export function resetTaskSessionReuse(id: string): ScheduledTask | null {
  const tasks = getTasks()
  const task = tasks.find((t) => t.id === id)
  if (!task) return null
  task.reuseSession = false
  invalidateReuse(id)
  delete task.reuseSessionFile
  saveTasks(tasks)
  broadcastTasksChanged()
  return task
}

/** A firing can only reuse the task state it was started with. */
export function taskReuseContextIsCurrent(id: string, context: { runId: string; generation: string; cwd: string }): boolean {
  const task = getTasks().find((item) => item.id === id)
  return !!task && task.reuseSession === true && task.lastRunId === context.runId && reuseGeneration(id) === context.generation && sameTaskWorkspace(task.cwd, context.cwd)
}

/**
 * Set reuse mode ON and pin the transcript the next firing resumes. The
 * spawn implementation records the durable session file after each run.
 */
export function setTaskReuseSessionFile(id: string, sessionFile: string, context: { runId: string; generation: string; cwd: string }): ScheduledTask | null {
  const tasks = getTasks()
  const task = tasks.find((t) => t.id === id)
  if (!task || !task.reuseSession || !sessionFile || !context.runId || task.lastRunId !== context.runId || reuseGeneration(id) !== context.generation || !sameTaskWorkspace(task.cwd, context.cwd)) return task ?? null
  task.reuseSessionFile = sessionFile
  saveTasks(tasks)
  return task
}

/** Clear only the stale pin observed by this same firing. */
export function clearTaskReuseSessionFile(id: string, expected: string, context: { runId: string; generation: string; cwd: string }): void {
  const tasks = getTasks()
  const task = tasks.find((t) => t.id === id)
  if (!task || task.lastRunId !== context.runId || task.reuseSessionFile !== expected || reuseGeneration(id) !== context.generation || !sameTaskWorkspace(task.cwd, context.cwd)) return
  delete task.reuseSessionFile
  saveTasks(tasks)
}


export function deleteTask(id: string): boolean {
  const tasks = getTasks()
  const next = tasks.filter((t) => t.id !== id)
  if (next.length === tasks.length) return false
  saveTasks(next)
  reuseGenerations.delete(id)
  broadcastTasksChanged()
  rescheduleScheduler()
  return true
}

/** Validate user-owned task fields before Main persists an IPC edit. */
export function validateTaskSaveInput(task: unknown): { ok: true; task: ScheduledTask } | { ok: false; error: string } {
  if (!task || typeof task !== 'object') return { ok: false, error: 'invalid' }
  const t = task as Record<string, unknown>
  if (typeof t.id !== 'string' || !t.id) return { ok: false, error: 'missing-id' }
  if (typeof t.name !== 'string' || !t.name.trim()) return { ok: false, error: 'missing-name' }
  if (typeof t.prompt !== 'string' || !t.prompt.trim()) return { ok: false, error: 'missing-prompt' }
  if (typeof t.cwd !== 'string' || !t.cwd) return { ok: false, error: 'missing-cwd' }
  if (!isValidSchedule(t.schedule)) return { ok: false, error: 'invalid-schedule' }
  if (t.permissionMode !== undefined && t.permissionMode !== 'default' && t.permissionMode !== 'readonly') return { ok: false, error: 'invalid-permission-mode' }
  if (t.notifyChannel !== undefined && t.notifyChannel !== 'system' && t.notifyChannel !== 'feishu') return { ok: false, error: 'invalid-notify-channel' }
  if (t.feishuChatId !== undefined && (typeof t.feishuChatId !== 'string' || !/^oc_[A-Za-z0-9_-]{1,200}$/.test(t.feishuChatId))) return { ok: false, error: 'invalid-feishu-chat' }
  if (t.skillId !== undefined && !isValidSkillId(t.skillId)) return { ok: false, error: 'invalid-skill-id' }
  if (t.reuseSession !== undefined && typeof t.reuseSession !== 'boolean') return { ok: false, error: 'invalid-reuse-session' }
  return { ok: true, task: {
    id: t.id, name: t.name.trim(), prompt: t.prompt.trim(), cwd: t.cwd, schedule: t.schedule,
    enabled: t.enabled === true, createdAt: typeof t.createdAt === 'number' ? t.createdAt : Date.now(),
    notifyOnComplete: t.notifyOnComplete !== false,
    ...(t.notifyChannel === 'feishu' ? { notifyChannel: 'feishu' as const } : {}),
    ...(t.notifyChannel === 'feishu' && typeof t.feishuChatId === 'string' ? { feishuChatId: t.feishuChatId } : {}),
    ...(typeof t.skillId === 'string' && isValidSkillId(t.skillId) ? { skillId: t.skillId } : {}),
    ...(t.permissionMode === 'readonly' ? { permissionMode: 'readonly' as const } : {}),
    ...(typeof t.reuseSession === 'boolean' ? { reuseSession: t.reuseSession } : {})
  } }
}

export type AgentTaskInputResult =
  | { ok: true; task: ScheduledTask }
  | { ok: false; error: string }

/**
 * Validate agent-supplied task fields and bind them to `cwd` — the session's
 * own workspace, never a directory the agent names. The engine owns identity
 * (id/createdAt/enabled) and the run ledger; a created task always starts
 * enabled so "create then run" needs no second step.
 */
export function buildTaskFromAgentInput(raw: unknown, cwd: string, now: number): AgentTaskInputResult {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'invalid-input' }
  const value = raw as Record<string, unknown>
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 80) {
    return { ok: false, error: 'invalid-name' }
  }
  if (typeof value.prompt !== 'string' || !value.prompt.trim() || value.prompt.trim().length > 4000) {
    return { ok: false, error: 'invalid-prompt' }
  }
  if (!isValidSchedule(value.schedule)) return { ok: false, error: 'invalid-schedule' }
  if (
    value.permissionMode !== undefined &&
    value.permissionMode !== 'default' &&
    value.permissionMode !== 'readonly'
  ) {
    return { ok: false, error: 'invalid-permission-mode' }
  }
  if (value.notifyChannel !== undefined && value.notifyChannel !== 'system' && value.notifyChannel !== 'feishu') {
    return { ok: false, error: 'invalid-notify-channel' }
  }
  if (value.skillId !== undefined && !isValidSkillId(value.skillId)) {
    return { ok: false, error: 'invalid-skill-id' }
  }
  if (getTasks().length >= MAX_TASKS) return { ok: false, error: 'too-many-tasks' }
  const task: ScheduledTask = {
    id: `task-${now}-${Math.random().toString(36).slice(2, 6)}`,
    name: value.name.trim(),
    prompt: value.prompt.trim(),
    cwd,
    schedule: value.schedule,
    enabled: true,
    createdAt: now,
    notifyOnComplete: value.notifyOnComplete !== false,
    ...(value.notifyChannel === 'feishu' ? { notifyChannel: 'feishu' as const } : {}),
    ...(typeof value.skillId === 'string' && isValidSkillId(value.skillId) ? { skillId: value.skillId } : {}),
    ...(value.permissionMode === 'readonly' ? { permissionMode: 'readonly' as const } : {})
  }
  return { ok: true, task }
}

export function toggleTask(id: string, enabled: boolean): ScheduledTask | null {
  const tasks = getTasks()
  const task = tasks.find((t) => t.id === id)
  if (!task) return null
  task.enabled = enabled
  if (enabled) {
    task.consecutiveFailures = 0
    task.lastFailureReason = undefined
  }
  saveTasks(tasks)
  broadcastTasksChanged()
  rescheduleScheduler()
  return task
}

/** Structural validation for a schedule coming over IPC or the agent bridge. */
export function isValidSchedule(value: unknown): value is TaskSchedule {
  if (!value || typeof value !== 'object') return false
  const schedule = value as Record<string, unknown>
  if (schedule.type === 'daily' || schedule.type === 'weekly' || schedule.type === 'weekdays') {
    if (typeof schedule.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.time)) return false
    if (schedule.type === 'weekly') {
      if (typeof schedule.dayOfWeek !== 'number' || !Number.isInteger(schedule.dayOfWeek)) return false
      if (schedule.dayOfWeek < 0 || schedule.dayOfWeek > 6) return false
    }
    return true
  }
  if (schedule.type === 'interval') {
    // Exactly one granularity must be present — a shape with both (or neither)
    // would make the due computation ambiguous.
    if (schedule.minutes !== undefined) {
      if (schedule.hours !== undefined) return false
      return (
        typeof schedule.minutes === 'number' &&
        Number.isInteger(schedule.minutes) &&
        schedule.minutes >= 1 &&
        schedule.minutes <= 7 * 24 * 60
      )
    }
    return (
      typeof schedule.hours === 'number' &&
      Number.isInteger(schedule.hours) &&
      schedule.hours >= 1 &&
      schedule.hours <= 168
    )
  }
  return false
}

/** Compute the next due timestamp for a schedule, anchored to `after`. */
export function nextRunAt(schedule: TaskSchedule, after: number): number {
  const d = new Date(after)
  const parseTime = (time: string): [number, number] => {
    const [h, m] = time.split(':').map(Number)
    return [h ?? 0, m ?? 0]
  }
  if (schedule.type === 'daily') {
    const [h, m] = parseTime(schedule.time)
    const next = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m, 0, 0)
    if (next.getTime() <= after) next.setDate(next.getDate() + 1)
    return next.getTime()
  }
  if (schedule.type === 'weekly') {
    const [h, m] = parseTime(schedule.time)
    const next = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m, 0, 0)
    const delta = (schedule.dayOfWeek - next.getDay() + 7) % 7
    next.setDate(next.getDate() + delta)
    if (next.getTime() <= after) next.setDate(next.getDate() + 7)
    return next.getTime()
  }
  if (schedule.type === 'weekdays') {
    const [h, m] = parseTime(schedule.time)
    const next = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m, 0, 0)
    // 0=Sun .. 6=Sat — roll forward to the next Monday–Friday slot.
    while (next.getDay() === 0 || next.getDay() === 6 || next.getTime() <= after) {
      next.setDate(next.getDate() + 1)
    }
    return next.getTime()
  }
  if (schedule.type === 'interval') {
    if (typeof schedule.minutes === 'number') return after + schedule.minutes * 60_000
    return after + (schedule.hours ?? 0) * 3_600_000
  }
  // Unknown schedule shape: never due (a malformed store entry must not turn
  // into a 30-minute retry loop).
  return Number.NaN
}

/** True when a task should fire now. */
export function isDue(task: ScheduledTask, now: number): boolean {
  if (!task || !task.enabled || !isValidSchedule(task.schedule)) return false
  if (runningTasks.has(task.id)) return false
  const anchor = task.lastRunAt ?? task.createdAt
  if (typeof anchor !== 'number' || !Number.isFinite(anchor)) return false
  const due = nextRunAt(task.schedule, anchor)
  return Number.isFinite(due) && due <= now
}

function broadcastTasksChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.TASKS_STATE_CHANGED, getTasks())
    }
  }
}

/** Completion/failure notice sink — wired by ipc.ts to desktop notifications
 * and the Feishu push. Receives the stored task so the sink can honor its
 * notify options without re-reading the store. */
type TaskOutcome = {
  kind: 'finished' | 'failed' | 'disabled'
  task: ScheduledTask
  sessionId?: string
}
let onTaskOutcome: ((outcome: TaskOutcome) => void) | null = null

export function setTaskOutcomeSink(sink: (outcome: TaskOutcome) => void): void {
  onTaskOutcome = sink
}

/** Test-only: drop the outcome sink so module state cannot leak between cases. */
export function setTaskOutcomeSinkResetForTest(): void {
  onTaskOutcome = null
}

/** Test-only: clear running guards so cases start from a clean slate. */
export function resetRunningGuardsForTest(): void {
  for (const running of runningTasks.values()) clearTimeout(running.fallbackTimer)
  runningTasks.clear()
  taskBySession.clear()
  taskRunBySession.clear()
  cancellationRequested.clear()
}

function releaseFiring(taskId: string): void {
  const running = runningTasks.get(taskId)
  if (!running) return
  clearTimeout(running.fallbackTimer)
  runningTasks.delete(taskId)
  if (running.sessionId) taskBySession.delete(running.sessionId)
  rescheduleScheduler()
}

/**
 * Feed session events for task-spawned sessions. The session's terminal
 * state (idle after a turn, fatal error, or process exit) releases the
 * per-task guard so a long-running turn can never overlap itself, closes the
 * firing's run-ledger entry, and fires the task-scoped completion notice when
 * the task asks for one.
 */
export function noteTaskSessionEvent(sessionId: string, event: {
  type: string
  status?: string
  isTerminal?: boolean
  recoverable?: boolean
  turnFailed?: boolean
}): void {
  const taskId = taskBySession.get(sessionId)
  if (!taskId) return
  const terminal =
    (event.type === 'status' && event.status === 'idle' && event.isTerminal !== false) ||
    (event.type === 'error' && (event.recoverable === false || event.turnFailed === true)) ||
    event.type === 'closed'
  if (event.type === 'status' && event.status === 'aborting') {
    cancellationRequested.add(sessionId)
    return
  }
  if (!terminal) return
  if (event.type === 'status' && event.status === 'idle') {
    const running = runningTasks.get(taskId)
    const cancelled = cancellationRequested.delete(sessionId)
    if (running) settleFiring(taskId, running.runId, cancelled ? 'failed' : 'success', cancelled ? 'cancelled' : undefined, sessionId)
    return
  }
  // error (fatal) or closed without a completing idle: the run did not finish
  // cleanly — an open run is settled exactly once and never reads as success.
  const running = runningTasks.get(taskId)
  const cancelled = cancellationRequested.delete(sessionId)
  if (running) settleFiring(taskId, running.runId, 'failed', cancelled ? 'cancelled' : 'run-error', sessionId)
}

/** Attach the runtime's opaque durable transcript identity to this run. */
export function noteTaskSessionFile(sessionId: string, runId: string, historyUuid: string): void {
  const relation = taskRunBySession.get(sessionId)
  const taskId = taskBySession.get(sessionId) ?? relation?.taskId
  const linkedRunId = relation?.runId ?? runId
  if (!taskId || !linkedRunId || !historyUuid || (relation && relation.runId !== runId)) return
  updateStoredTask(taskId, (stored) => {
    const run = (stored.runs ?? []).find((entry) => entry.runId === linkedRunId)
    if (run && !run.historyUuid) run.historyUuid = historyUuid.slice(0, 200)
  })
}

/** Update one task from one fresh store snapshot, then broadcast the result. */
function updateStoredTask(taskId: string, update: (task: ScheduledTask) => void): ScheduledTask | null {
  const tasks = getTasks()
  const index = tasks.findIndex((task) => task.id === taskId)
  if (index < 0) return null
  const stored = {
    ...tasks[index],
    ...(tasks[index].runs ? { runs: tasks[index].runs!.map((run) => ({ ...run })) } : {})
  }
  update(stored)
  tasks[index] = stored
  saveTasks(tasks)
  broadcastTasksChanged()
  return stored
}

/** Claim one delivery synchronously before any network request. A retry is
 * allowed only when the previous attempt is known not to have been sent. */
export function beginTaskDelivery(taskId: string, runId: string, isRetry = false): { task: ScheduledTask; run: TaskRunEntry } | null {
  let claimed = false
  const task = updateStoredTask(taskId, (stored) => {
    const run = stored.runs?.find((item) => item.runId === runId)
    if (!run || run.outcome !== 'success' || (isRetry ? run.delivery?.status !== 'failed' : !!run.delivery)) return
    run.delivery = { status: 'sending', attemptedAt: Date.now() }
    claimed = true
  })
  const run = task?.runs?.find((item) => item.runId === runId)
  return claimed && task && run ? { task, run } : null
}

export function finishTaskDelivery(taskId: string, runId: string, result: { status: 'sent' | 'failed' | 'unknown'; error?: string }): void {
  updateStoredTask(taskId, (task) => {
    const run = task.runs?.find((item) => item.runId === runId)
    if (!run?.delivery || run.delivery.status !== 'sending') return
    run.delivery = { ...run.delivery, status: result.status, ...(result.error ? { error: result.error } : {}) }
  })
}

function updateRunEntry(
  taskId: string,
  runId: string,
  update: (run: TaskRunEntry) => void
): { task: ScheduledTask; settled: boolean } | null {
  let settled = false
  const task = updateStoredTask(taskId, (stored) => {
    const run = (stored.runs ?? []).find((entry) => entry.runId === runId)
    if (!run || run.finishedAt !== undefined) return
    update(run)
    settled = true
  })
  return task ? { task, settled } : null
}

function settleFiring(
  taskId: string,
  runId: string,
  outcome: 'success' | 'failed',
  reason?: TaskFailureReason,
  sessionId?: string
): void {
  const running = runningTasks.get(taskId)
  if (!running || running.runId !== runId) return
  releaseFiring(taskId)
  const updated = updateRunEntry(taskId, runId, (run) => {
    const finishedAt = Date.now()
    run.finishedAt = finishedAt
    run.outcome = outcome
    run.status = outcome === 'success' ? 'completed' : reason === 'cancelled' ? 'cancelled' : reason === 'interrupted' || reason === 'timeout' ? 'interrupted' : 'failed'
    if (reason) run.reason = reason
    if (reason === 'timeout' || reason === 'interrupted') {
      run.recovery = '可以立即重试；旧运行已从任务队列中解除。'
    } else if (reason === 'run-error') {
      run.recovery = '检查会话错误后可重新运行。'
    }
    if (sessionId && !run.sessionId) run.sessionId = sessionId
  })
  if (!updated?.settled) return
  const task = updateStoredTask(taskId, (stored) => {
    stored.lastRunStatus = outcome === 'success' ? 'completed' : updated.task.runs?.find((run) => run.runId === runId)?.status
    stored.lastRunSessionId = sessionId ?? stored.lastRunSessionId
    stored.lastFailureReason = reason
    stored.consecutiveFailures = outcome === 'success' ? 0 : (stored.consecutiveFailures ?? 0) + 1
    if (outcome === 'failed' && (stored.consecutiveFailures ?? 0) >= MAX_CONSECUTIVE_FAILURES) {
      stored.enabled = false
    }
  })
  if (!task) return
  if (outcome === 'success') {
    if (task.notifyOnComplete !== false) onTaskOutcome?.({ kind: 'finished', task, sessionId })
  } else if ((task.consecutiveFailures ?? 0) >= MAX_CONSECUTIVE_FAILURES && !task.enabled) {
    onTaskOutcome?.({ kind: 'disabled', task, sessionId })
  } else if (task.notifyOnComplete !== false) {
    onTaskOutcome?.({ kind: 'failed', task, sessionId })
  }
}

function beginFiring(task: ScheduledTask): { runId: string; startedAt: number } | null {
  const runId = randomUUID()
  const startedAt = Date.now()
  runningTasks.set(task.id, {
    runId,
    startedAt,
    fallbackTimer: setTimeout(() => {
      // Events lost (runtime killed without a closed event) are a failed,
      // interrupted run. If spawn already returned, invoke its real cancel
      // handle before releasing the guard; changing the ledger alone would
      // let an old session continue beside the retry.
      const running = runningTasks.get(task.id)
      if (running?.runId === runId && running.cancel) {
        try {
          void running.cancel()
        } catch (error) {
          console.warn('[scheduled-tasks] timed-out session cancellation failed:', error)
        }
      }
      settleFiring(task.id, runId, 'failed', 'timeout')
    }, MAX_RUN_MS)
  })
  const stored = updateStoredTask(task.id, (current) => {
    const entry: TaskRunEntry = {
      runId,
      status: 'preparing',
      startedAt,
      ...(task.notifyChannel === 'feishu' && task.notifyOnComplete !== false ? { feishuDeliveryRequested: true } : {}),
      ...(task.notifyChannel === 'feishu' && task.feishuChatId ? { feishuChatId: task.feishuChatId } : {}),
      recovery: '正在启动运行时…'
    }
    current.runs = [entry, ...(current.runs ?? [])].slice(0, MAX_RUN_ENTRIES)
    current.lastRunAt = startedAt
    current.lastRunId = runId
    current.lastRunStatus = 'preparing'
    current.lastRunSessionId = undefined
  })
  if (!stored) {
    releaseFiring(task.id)
    return null
  }
  return { runId, startedAt }
}

async function recordFailure(taskId: string, runId: string, reason: TaskFailureReason): Promise<void> {
  settleFiring(taskId, runId, 'failed', reason)
}

async function fireTask(task: ScheduledTask): Promise<string | null> {
  const firing = beginFiring(task)
  if (!firing) return null
  const { runId } = firing
  try {
    if (!spawnFn) {
      console.error('[scheduled-tasks] spawnFn not set; cannot fire task')
      await recordFailure(task.id, runId, 'engine-unavailable')
      return null
    }
    // Reuse mode resumes the pinned transcript; a stale pin (session file
    // deleted, workspace reset) must not sink the run — fall back to a fresh
    // conversation and clear the pin so the next firing re-pins it.
    const resumeSessionFile = task.reuseSession ? task.reuseSessionFile : undefined
    const firingGeneration = task.reuseSession ? reuseGeneration(task.id) : undefined
    const result = await spawnFn(task.cwd, task.name, task.prompt, {
      taskId: task.id,
      runId,
      permissionMode: task.permissionMode,
      ...(task.skillId ? { skillId: task.skillId } : {}),
      ...(firingGeneration ? { reuseGeneration: firingGeneration } : {}),
      ...(resumeSessionFile ? { resumeSessionFile } : {})
    })
    if (!result) {
      // A failed resume is retried fresh next time; the pinned file was the
      // difference between "every day keeps its context" and "task is dead".
      if (resumeSessionFile && firingGeneration && taskReuseContextIsCurrent(task.id, { runId, generation: firingGeneration, cwd: task.cwd })) {
        const tasks = getTasks()
        const stored = tasks.find((t) => t.id === task.id)
        if (stored?.reuseSessionFile === resumeSessionFile) {
          delete stored.reuseSessionFile
          saveTasks(tasks)
        }
      }
      await recordFailure(task.id, runId, 'spawn-failed')
      return null
    }
    const running = runningTasks.get(task.id)
    if (!running || running.runId !== runId) {
      // A timeout may have settled while spawnFn was still returning. Kill the
      // late session when the real spawner supplied a cancellation hook.
      await result.cancel?.()
      return null
    }
    if (running) {
      running.sessionId = result.sessionId
      running.cancel = result.cancel
      taskBySession.set(result.sessionId, task.id)
      taskRunBySession.set(result.sessionId, { taskId: task.id, runId })
    }
    updateRunEntry(task.id, runId, (run) => {
      run.status = 'running'
      run.sessionId = result.sessionId
      run.recovery = '会话运行中；结束事件会更新最终结果。'
    })
    updateStoredTask(task.id, (stored) => {
      stored.lastRunStatus = 'running'
      stored.lastRunSessionId = result.sessionId
      stored.lastRunId = runId
    })
    return result.sessionId
  } catch (error) {
    console.error(`[scheduled-tasks] failed to fire task ${task.id}:`, error)
    const message = error instanceof Error ? error.message : String(error)
    const reason: TaskFailureReason = message.startsWith('skill-unavailable')
      ? 'skill-unavailable'
      : message.startsWith('project-unavailable')
        ? 'project-unavailable'
        : 'threw'
    await recordFailure(task.id, runId, reason)
    return null
  }
}

/** Mark entries left open by a previous app process as interrupted. */
export function reconcileInterruptedTaskRuns(now = Date.now()): void {
  const tasks = getTasks()
  let changed = false
  for (const task of tasks) {
    if (!task || typeof task !== 'object' || !Array.isArray(task.runs)) continue
    for (const run of task.runs) {
      if (!run || typeof run !== 'object') continue
      if (run.delivery?.status === 'sending') {
        run.delivery = { ...run.delivery, status: 'unknown', error: 'interrupted' }
        changed = true
      }
      if (run.finishedAt !== undefined) continue
      run.finishedAt = now
      run.outcome = 'failed'
      run.status = 'interrupted'
      run.reason = 'interrupted'
      run.recovery = '应用已重启；请核对会话后手动重试。'
      if (task.lastRunId === run.runId) task.lastRunStatus = 'interrupted'
      task.lastFailureReason = 'interrupted'
      // An interrupted run is an app restart, not a task execution failure —
      // it must not feed the auto-disable counter, or three restarts during a
      // long task permanently disable a task that never actually failed.
      changed = true
    }
  }
  if (changed) {
    saveTasks(tasks)
    broadcastTasksChanged()
  }
}

let dispatchPending = false

/** Dispatch due tasks serially, without queueing duplicate checks while spawning. */
function checkAndFireTasks(): void {
  if (dispatchPending) return
  try {
    if (!getTasks().some(task => isDue(task, Date.now()))) return
  } catch (error) {
    console.error('[scheduled-tasks] tick failed:', error)
    return
  }
  dispatchPending = true
  void Promise.resolve().then(async () => {
    // Re-read due state after entering the queue: a task may have been edited,
    // paused or deleted while another firing was starting.
    const taskIds = getTasks().filter(task => task && typeof task.id === 'string').map(task => task.id)
    for (const taskId of taskIds) {
      // A previous spawn may have yielded while this task was paused, edited
      // or deleted. Never dispatch the stale snapshot captured before it.
      const task = getTasks().find(item => item && item.id === taskId)
      if (!task || !isDue(task, Date.now())) continue
      console.info(`[scheduled-tasks] firing "${task.name}" (${task.id})`)
      await fireTask(task)
    }
  }).catch(error => {
    console.error('[scheduled-tasks] dispatch failed:', error)
  }).finally(() => {
    dispatchPending = false
    scheduleNextTick()
  })
}

let schedulerStarted = false
let schedulerReadyAt = 0
let tickTimer: ReturnType<typeof setTimeout> | null = null
let startupTimer: ReturnType<typeof setTimeout> | null = null

/** Recompute the earliest eligible deadline without dropping malformed records. */
function nextTickDelay(now: number): number {
  let deadline = now + CHECK_INTERVAL_MS
  for (const task of getTasks()) {
    if (!task || !task.enabled || runningTasks.has(task.id) || !isValidSchedule(task.schedule)) continue
    const anchor = task.lastRunAt ?? task.createdAt
    if (typeof anchor !== 'number' || !Number.isFinite(anchor)) continue
    const due = nextRunAt(task.schedule, anchor)
    if (Number.isFinite(due)) deadline = Math.min(deadline, due)
  }
  return Math.max(0, Math.max(deadline, schedulerReadyAt) - now)
}

function scheduleNextTick(): void {
  if (tickTimer) clearTimeout(tickTimer)
  tickTimer = null
  // The serial dispatcher will re-arm after it finishes; do not enqueue
  // repeated immediate checks for the same overdue task while it is busy.
  if (!schedulerStarted || dispatchPending) return
  tickTimer = setTimeout(() => {
    tickTimer = null
    checkAndFireTasks()
    scheduleNextTick()
  }, nextTickDelay(Date.now()))
}

/** Re-arm from actual deadlines after the task list changes. */
export function rescheduleScheduler(): void {
  scheduleNextTick()
}

export function startScheduler(): void {
  if (schedulerStarted) return
  schedulerStarted = true
  reconcileInterruptedTaskRuns()
  // Recover missed tasks after startup, preserving the existing 10-second
  // grace period for Main and the runtime to finish initialization.
  schedulerReadyAt = Date.now() + STARTUP_CATCHUP_MS
  startupTimer = setTimeout(() => {
    startupTimer = null
    checkAndFireTasks()
  }, STARTUP_CATCHUP_MS)
  scheduleNextTick()
  console.info('[scheduled-tasks] scheduler started')
}

/** Test-only: stop the ticker so a suite can start it again cleanly. */
export function stopSchedulerForTest(): void {
  schedulerStarted = false
  schedulerReadyAt = 0
  if (tickTimer) { clearTimeout(tickTimer); tickTimer = null }
  if (startupTimer) { clearTimeout(startupTimer); startupTimer = null }
}

export type RunNowResult = 'ok' | 'running' | 'not-found' | 'failed'

export async function runTaskNow(id: string): Promise<RunNowResult> {
  const task = getTasks().find((t) => t.id === id)
  if (!task) return 'not-found'
  // Manual run respects the same no-overlap guard as scheduled firing.
  if (runningTasks.has(task.id)) return 'running'
  const sessionId = await fireTask(task)
  return sessionId !== null ? 'ok' : 'failed'
}
