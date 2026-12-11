import path from 'node:path'
import { existsSync } from 'node:fs'
import { app, BrowserWindow, type WebContents } from 'electron'
import { IPC_CHANNELS } from '../../shared/constants'
import { cleanSessionName } from '../../shared/promptTitle'
import {
  ChatMessage,
  PanelOpenRequest,
  PermissionMode,
  PromptImage,
  Session,
  SessionEvent,
  SessionState,
  SessionStats,
  SlashCommand,
  StreamingBehavior,
  SessionThinkingSelection,
  SessionTitleMetadata,
  SubagentMessagesResult,
  SubagentSnapshot,
  SubagentTranscriptSelector,
  RpcOutcome,
  HistoricalAgentRecord
} from '../../shared/types'
import { getStore, setStore, rememberRecentProject } from '../store'
import { getOperationGrantManager } from '../operationGrant'
import { validateOfficePath } from '../officeFile'
import { AgentMessage, mapAgentMessages } from '../messageMapping'
import { reconstructSessionMetadata, reconstructHistoricalAgents } from '../sessionMetadata'
import { hydrateTranscriptImages } from '../sessionTranscriptFile'
import type { ChatPromptImageRefs } from '../sessionPromptImageRefs'
import { isSessionFilePath, isSessionUuid, readSessionUuid } from '../sessionHistory'
import { isSessionMoving } from '../sessionProjectMove'
import { beginComputerUseTurn, endComputerUseTurn, hasComputerUseTurn } from '../computerUseBridge'
import { currentRunEpoch } from '../computerUse/live'
import { noteAgentToolCall } from '../agentToolCalls'
import { planSpawn, removeApprovalConfig, resolvePermissionMode, spawnProcess, writeApprovalConfig } from './OmpProcess'
import { OmpSession } from './OmpSession'
import { sessionModelThinking } from './OmpProtocol'
import { isProjectDeletionInProgress, pathsOverlap } from '../projectDeletionGate'
import { ProjectChildTracker } from '../projectChildTracker'
import { canonicalExistingPath } from '../canonicalPath'
import { SessionBridgePermissionRegistry } from './bridgePermissions'
import { extensionExternalLinkMessage } from './extensionLinks'
import { cancelBoardEditTargets, getBoardBuildSession, registerBoardBuildTurn, respondBoardEditTargets, revokeBoardBuildSession, type BoardTargetUiEvent } from '../boardBuilds'
import { BoardBuildThinking } from './boardBuildThinking'
import { isUiAnswer } from '../uiAnswer'
import { cancelPendingMemoryMutations, setMemoryTurnOwner } from '../memoryBridge'
import { isRuntimePreparing } from '../runtimePreparationGate'
import { listMcpConnections } from '../integrations/mcp/McpConnectionStore'
import { mcpTurnPrompt } from './mcpMentions'
import {
  detectCli,
  noteHandshake,
  noteSessionState,
  noteSubagentCapabilityOutcome
} from './OmpCapabilities'

/**
 * Facade over the omp session modules (OmpProcess / OmpTransport /
 * OmpHandshake / OmpProtocol / OmpSession / OmpCapabilities). Keeps the
 * exact function surface the old monolithic omp.ts exposed, so ipc.ts and
 * the other consumers (notify, piModels, piSettings) import unchanged from
 * './omp'.
 */

export {
  detectCli,
  invalidateCliCache,
  executableSearchDirs,
  getCapabilities
} from './OmpCapabilities'
export { drainLines } from './OmpTransport'

const sessions = new Map<string, OmpSession>()
const projectChildren = new ProjectChildTracker()
/** Renderer that started the current conversation turn (Computer Use owner). */
const computerUseOwners = new Map<string, WebContents>()
let onUserTurn: ((sessionId: string) => void) | undefined
let onSessionGone: ((sessionId: string) => void) | undefined
export function setSessionGoneHook(hook: (sessionId: string) => void): void { onSessionGone = hook }
export function setSessionUserTurnHook(hook: (sessionId: string) => void): void { onUserTurn = hook }
// Main-owned spawn-time authority, never supplied by the renderer or bridge.
const sessionBridgePermissions = new SessionBridgePermissionRegistry()
const boardThinking = new BoardBuildThinking({
  read: getSessionState,
  write: writeThinkingLevel,
  isActive: (id, buildId) => {
    const build = getBoardBuildSession(id)
    return sessions.has(id) && build?.buildId === buildId && !build.published
  }
})

export function getSessionBridgeAccess(sessionId: string): { cwd: string; mode: PermissionMode; remoteReadonly: boolean } | null {
  const live = sessions.get(sessionId)?.session
  const policy = sessionBridgePermissions.get(sessionId, getStore('permissionMode'))
  if (!live || !policy) return null
  return { cwd: live.cwd, ...policy }
}

export function readSessionInstruction(sessionId: string): string {
  const uuid = sessions.get(sessionId)?.session.draftSessionUuid
  if (!isSessionUuid(uuid)) return ''
  const text = getStore('sessionInstructions')?.[uuid]
  return typeof text === 'string' ? text.slice(0, 4_000) : ''
}

export async function writeSessionInstruction(sessionId: string, text: string): Promise<boolean> {
  const session = sessions.get(sessionId)?.session
  if (!session || session.remoteReadonly) return false
  if (!session.draftSessionUuid) await getSessionState(sessionId)
  const uuid = session.draftSessionUuid
  if (!isSessionUuid(uuid) || sessions.get(sessionId)?.session !== session) return false
  const instructions = { ...getStore('sessionInstructions') }
  if (text) instructions[uuid] = text
  else delete instructions[uuid]
  setStore('sessionInstructions', instructions)
  return true
}

/**
 * A runtime extension asked to open an in-app panel. The request was fully
 * validated at the protocol boundary; forward it to every window's renderer,
 * which owns routing (browser → /browser?url=…, office → /office).
 *
 * Office requests carry a filesystem path that must never reach the renderer:
 * Main revalidates it (realpath, extension, size — see officeFile.ts) and
 * mints one read FileGrant per target window, then broadcasts only the grant
 * and a display name. A failed validation is logged and simply not shown.
 */
/** Windows whose webContents already revoke passively minted grants on close. */
const officeGrantCleanupBound = new Set<number>()

function bindOfficeGrantCleanup(win: BrowserWindow): void {
  const ownerId = win.webContents.id
  if (officeGrantCleanupBound.has(ownerId)) return
  officeGrantCleanupBound.add(ownerId)
  win.webContents.once('destroyed', () => {
    officeGrantCleanupBound.delete(ownerId)
    getOperationGrantManager().revokeOwner(ownerId)
  })
}

function broadcastPanelOpen(request: PanelOpenRequest): void {
  if (request.panel === 'office') {
    void broadcastOfficePanelOpen(request.path).catch(() => undefined)
    return
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.PANEL_OPEN, request)
    }
  }
}

async function broadcastOfficePanelOpen(rawPath: string | undefined): Promise<void> {
  const realPath = await validateOfficePath(rawPath)
  if (!realPath) {
    if (!app.isPackaged) console.debug('[omp] open_panel office request dropped: path failed validation')
    return
  }
  const manager = getOperationGrantManager()
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    bindOfficeGrantCleanup(win)
    const grant = await manager.mintOfficeFile(realPath, win.webContents.id)
    if (grant) {
      win.webContents.send(IPC_CHANNELS.PANEL_OPEN, {
        panel: 'office',
        office: { grant, name: grant.name }
      } satisfies PanelOpenRequest)
    }
  }
}

export function listSessions(): Session[] {
  return Array.from(sessions.values()).map((s) => s.session)
}

export function getSession(sessionId: string): Session | undefined {
  return sessions.get(sessionId)?.session
}

/** Assistant text produced by the session's last completed turn ('' if none). */
export function getLastAssistantText(sessionId: string): string {
  return sessions.get(sessionId)?.lastAssistantText ?? ''
}

export function createSession(
  cwd: string,
  onEvent: (event: SessionEvent) => void,
  opts?: {
    resumeSessionPath?: string
    resumeSessionDir?: string
    draftSessionUuid?: string
    /** Durable overlay title for resumes — see the title comment below. */
    initialTitle?: string
    initialTitleMetadata?: SessionTitleMetadata
    modelSelector?: string
    thinkingLevel?: SessionThinkingSelection
    skillSystemPrompt?: string
    /** Main-owned remote channel sessions can explicitly downgrade access. */
    permissionMode?: PermissionMode
    /** Badge/behavior metadata for sessions spawned outside the composer. */
    origin?: 'feishu' | 'task'
  }
): Session {
  if (isProjectDeletionInProgress(cwd)) throw new Error('project-deletion-in-progress')
  const id = `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  // The binary may become visible before installation/relinking finishes.
  // Keep interactive, task and Feishu spawns on the same synchronous gate.
  if (isRuntimePreparing()) {
    setTimeout(() => onEvent({
      type: 'error', sessionId: id, recoverable: true,
      message: getStore('language') === 'en'
        ? 'Runtime setup is still finishing. Please try again shortly.'
        : '运行环境正在准备，请稍后重试。'
    }), 0)
    return { id, cwd, title: 'Preparing runtime', createdAt: Date.now(), status: 'error' }
  }
  const cli = detectCli()

  if (!cli.available) {
    const errorEvent: SessionEvent = {
      type: 'error',
      sessionId: id,
      message: 'Oh My Pi (omp) or Pi CLI not found. Please install omp first: https://omp.sh'
    }
    setTimeout(() => onEvent(errorEvent), 0)
    return {
      id,
      cwd,
      title: 'Uninitialized',
      createdAt: Date.now(),
      status: 'error'
    }
  }

  // Project knowledge (投手.md): inject as a system prompt prefix so every
  // session for this project starts with the user's account context.
  let knowledgePrompt: string | undefined
  try {
    // Lazy require to avoid a cycle (projectKnowledge → store → … → omp).
    const { readKnowledge } = require('../projectKnowledge') as { readKnowledge(dir: string): string | null }
    knowledgePrompt = readKnowledge(cwd) ?? undefined
  } catch {
    // Knowledge file is optional — never block session creation.
  }

  const permissionMode = opts?.permissionMode ?? getStore('permissionMode')
  const plan = planSpawn(id, cli, {
    permissionMode,
    language: getStore('language'),
    resumeSessionPath: opts?.resumeSessionPath,
    resumeSessionDir: opts?.resumeSessionDir,
    modelSelector: opts?.modelSelector,
    thinkingLevel: opts?.thinkingLevel,
    skillSystemPrompt: [opts?.skillSystemPrompt, knowledgePrompt].filter(Boolean).join('\n\n') || undefined
  })
  // A stale recent-project entry (e.g. a cleaned /tmp dir) would otherwise
  // surface as a misleading "spawn omp ENOENT" — say what actually happened.
  if (!existsSync(cwd)) {
    removeApprovalConfig(id)
    const errorEvent: SessionEvent = {
      type: 'error',
      sessionId: id,
      message: `Project folder does not exist: ${cwd}`,
      recoverable: false
    }
    setTimeout(() => onEvent(errorEvent), 0)
    return {
      id,
      cwd,
      title: 'Missing folder',
      createdAt: Date.now(),
      status: 'error'
    }
  }
  const proc = spawnProcess(plan, cwd)
  const retireProjectChild = projectChildren.watch(id, cwd, proc)

  const session: Session = {
    id,
    cwd,
    // A resumed session must be BORN with its durable overlay title: the
    // renderer syncs the live registry the moment the process connects
    // ('connected' event), long before the resume response with the transcript
    // arrives — a spawn-default title here flashes the project name for that
    // whole window no matter what the response later carries.
    title: opts?.initialTitle ?? (path.basename(cwd) || 'New Chat'),
    ...(opts?.initialTitleMetadata ? { titleSource: opts.initialTitleMetadata.source, titleRevision: opts.initialTitleMetadata.revision } : {}),
    createdAt: Date.now(),
    status: 'idle',
    ...(opts?.thinkingLevel ? { autoThinking: opts.thinkingLevel === 'auto' && cli.command === 'omp' } : {}),
    nativePermissionMode: permissionMode,
    nativePermissionMutable: cli.command !== 'omp' && (permissionMode === 'ask' || permissionMode === 'full'),
    ...(opts?.resumeSessionPath ? { resumeFrom: opts.resumeSessionPath } : {}),
    ...(opts?.draftSessionUuid ? { draftSessionUuid: opts.draftSessionUuid } : {}),
    ...(opts?.origin ? { origin: opts.origin } : {}),
    ...(permissionMode === 'readonly' ? { readonly: true } : {}),
    // Remote-channel sessions stay readonly even when the spawn path is
    // re-entered through resume; the renderer uses this to lock the picker.
    // Only an EXPLICIT readonly downgrade locks — a GUI-resumed Feishu fork
    // runs with the local user's permission profile and must not claim a
    // readonly lock its process does not actually have.
    ...(opts?.origin === 'feishu' && opts?.permissionMode === 'readonly'
      ? { remoteReadonly: true }
      : {})
  }

  sessionBridgePermissions.register(id, permissionMode, session.remoteReadonly === true)
  sessions.set(
    id,
    new OmpSession(session, proc, {
      label: cli.command,
      onEvent: event => {
        if (event.type === 'thinking_level_changed') session.autoThinking = event.level === 'auto'
        // Record runtime-started tool calls for the bridges' call binding. The
        // epoch is the trusted run the call started in; a late request from an
        // older run can never borrow a newer run's authority.
        if (event.type === 'tool_call' && event.id) {
          noteAgentToolCall(id, event.id, event.tool, currentRunEpoch(id) ?? 0)
        }
        // A queued follow-up starts as its own model turn after the previous
        // terminal idle. Grant computer input only at that real start — never
        // when the message was merely accepted into the queue.
        if (event.type === 'status' && event.status === 'working') {
          const owner = computerUseOwners.get(id)
          if (owner && !owner.isDestroyed() && !hasComputerUseTurn(id)) beginComputerUseTurn(id, owner)
        }
        if (event.type === 'status' && event.status === 'idle' && event.isTerminal !== false) {
          if (event.isTerminal === true) cancelBoardEditTargets(id)
          setMemoryTurnOwner(id)
          stopThinkingForCurrentDraft(id)
        }
        if (event.type === 'error' && event.recoverable !== true) setMemoryTurnOwner(id)
        if (event.type === 'closed') computerUseOwners.delete(id)
        onEvent(event)
      },
      onGone: () => { retireProjectChild(); sessions.delete(id); sessionBridgePermissions.remove(id); boardThinking.close(id); revokeBoardBuildSession(id); setMemoryTurnOwner(id); computerUseOwners.delete(id); onSessionGone?.(id) },
      onHandshake: (outcome) => {
        noteHandshake(outcome)
        // Current Oh My Pi: enable subagent progress subscription + roster
        // hydration once the profile is confirmed. A subscription failure never
        // fails the session — subagent capability just stays unknown/unsupported.
        if (outcome.profile === 'current') {
          const entry = sessions.get(id)
          if (entry) void bootstrapSubagentBridge(entry)
        }
      },
      onOpenUrl: (url, launchUrl, instructions) => {
        // Third-party extensions must never open a browser without a user
        // gesture. Surface a safe, explicit link in the transcript instead.
        const content = extensionExternalLinkMessage(url, launchUrl, instructions)
        if (content) {
          onEvent({ type: 'message', sessionId: id, role: 'system', content })
        } else {
          onEvent({
            type: 'error',
            sessionId: id,
            message: 'Extension requested an invalid external URL.',
            recoverable: true
          })
        }
      },
      onPanelOpen: broadcastPanelOpen,
      onDebug: (message) => {
        if (!app.isPackaged) console.debug(`[omp:${id.slice(-6)}]`, message)
      }
    })
  )

  rememberRecentProject(cwd)

  return session
}

export function sendMessage(
  sessionId: string,
  text: string,
  images?: PromptImage[],
  streamingBehavior?: StreamingBehavior,
  owner?: WebContents,
  resumeComputerUseEpoch?: number
): boolean {
  const entry = sessions.get(sessionId)
  if (!entry || isProjectDeletionInProgress(entry.session.cwd)) return false
  // Put the restore on the RPC stream before the next prompt.
  boardThinking.finish(sessionId)
  if (owner && !owner.isDestroyed()) computerUseOwners.set(sessionId, owner)
  const startsTurn = entry.runtimeState === 'idle' && !entry.hasPendingWork
  if (!entry.sendPrompt(mcpTurnPrompt(text, listMcpConnections), images, streamingBehavior)) return false
  setMemoryTurnOwner(sessionId, owner, startsTurn)
  // Capture accepted user input in Main before yielding to runtime tool calls.
  // Generation constraints cannot be replaced by model-supplied check options.
  registerBoardBuildTurn(sessionId, entry.session.cwd, text)
  if (startsTurn) beginComputerUseTurn(sessionId, owner, resumeComputerUseEpoch)
  onUserTurn?.(sessionId)
  return true
}

/** Keep timed-out children busy until the real exit event arrives. */
export function hasProjectSessionsInFlight(projectPath: string): boolean {
  if (projectChildren.hasRetiringOverlap(projectPath)) return true
  return [...sessions.values()].some(entry => {
    let cwd = path.resolve(entry.session.cwd)
    try { cwd = canonicalExistingPath(cwd) } catch { /* retain lexical path */ }
    return pathsOverlap(projectPath, cwd) && (entry.runtimeState !== 'idle' || entry.hasPendingWork || entry.session.status === 'running')
  })
}
export async function closeIdleProjectSessions(projectPath: string): Promise<boolean> {
  if (hasProjectSessionsInFlight(projectPath)) return false
  const relevant = [...sessions.values()].filter(entry => {
    let cwd = path.resolve(entry.session.cwd)
    try { cwd = canonicalExistingPath(cwd) } catch { /* retain lexical path */ }
    return pathsOverlap(projectPath, cwd)
  })
  return terminateIdleSessions(relevant)
}

/** Retire only runtimes writing this journal before migrating it to another project. */
export async function closeIdleSessionsForMove(uuid: string, filePath: string, workspace: string, liveSessionId?: string): Promise<{
  stopped: boolean
  retiredSessionIds: string[]
} | null> {
  if (liveSessionId && getSession(liveSessionId)) {
    // OMP can fork on the first turn after resume. Confirm the journal still
    // belongs to the runtime before testing whether it is idle.
    const current = await liveSessionJournal(liveSessionId)
    if (!current || current.filePath !== filePath || current.uuid !== uuid) return null
  }
  if (projectChildren.hasRetiringOverlap(workspace)) return null
  const relevant = [...sessions.values()].filter(({ session }) => {
    if (session.id === liveSessionId || session.draftSessionUuid === uuid) return true
    // The explicit resume path can be an older journal after OMP has forked.
    // Prefer the file that currently exists for the live session.
    const file = [session.sessionFile, session.resumeFrom].find(candidate => candidate && existsSync(candidate))
    if (!file) return false
    try { return canonicalExistingPath(file) === filePath } catch { return false }
  })
  if (relevant.some(entry => entry.runtimeState !== 'idle' || entry.hasPendingWork || entry.session.status === 'running')) return null
  const stopped = await terminateIdleSessions(relevant)
  // kill() retires the runtime from the registry before the child exits. A
  // timeout still leaves the renderer needing to reopen the original journal.
  const retiredSessionIds = relevant.map(entry => entry.session.id).filter(id => !getSession(id))
  return { stopped, retiredSessionIds }
}

async function terminateIdleSessions(relevant: OmpSession[]): Promise<boolean> {
  const exits = relevant.map(entry => {
    const exit = trackTermination(entry)
    removeApprovalConfig(entry.session.id)
    return exit
  })
  if (!exits.length) return true
  let timer: ReturnType<typeof setTimeout> | undefined
  const exited = await Promise.race([
    Promise.all(exits).then(() => true),
    new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 5000) })
  ])
  if (timer) clearTimeout(timer)
  return exited
}

function trackTermination(entry: OmpSession): Promise<void> {
  return entry.killAndWait()
}

/**
 * Best-effort shutdown of every live session. Used on app quit so no OMP
 * child outlives the GUI (a running remote/task turn would otherwise keep
 * consuming provider quota after the window is gone).
 */
export function killAllSessions(): void {
  for (const id of [...sessions.keys()]) {
    try {
      killSession(id)
    } catch {
      // Quit must proceed even if one child refuses to die.
    }
  }
}

export function killSession(sessionId: string): boolean {
  const entry = sessions.get(sessionId)
  if (!entry) return false
  // kill() closes the session and drops it from the registry via onGone.
  void trackTermination(entry)
  // Drop the per-session approval config alongside the process.
  removeApprovalConfig(sessionId)
  return true
}

export function abortSession(sessionId: string): boolean {
  setMemoryTurnOwner(sessionId)
  computerUseOwners.delete(sessionId)
  endComputerUseTurn(sessionId, 'stopped')
  const session = sessions.get(sessionId)
  const aborted = session?.abort() ?? false
  if (aborted && !session?.isManuallyCompacting) {
    revokeBoardBuildSession(sessionId)
    boardThinking.finish(sessionId)
  }
  return aborted
}

/** Runtime state for Main-owned decisions (continue-after-handoff, etc.). */
export function getSessionRuntimeSnapshot(sessionId: string): { state: OmpSession['runtimeState']; pendingWork: boolean } | null {
  const entry = sessions.get(sessionId)
  return entry ? { state: entry.runtimeState, pendingWork: entry.hasPendingWork } : null
}

export function startBoardBuildThinking(sessionId: string, buildId: string): void {
  void boardThinking.start(sessionId, buildId)
}

export function finishBoardBuildThinking(sessionId: string, buildId: string): void {
  boardThinking.finish(sessionId, buildId)
}

function stopThinkingForCurrentDraft(sessionId: string): void {
  boardThinking.stopForDraft(sessionId, getBoardBuildSession(sessionId)?.buildId)
}

export function emitBoardTargetUi(event: BoardTargetUiEvent): void {
  sessions.get(event.sessionId)?.emitHostUi(event)
}

/** Answer (or cancel) a pending extension UI dialog for a session. */
export function respondExtensionUi(
  sessionId: string,
  requestId: string,
  answer: unknown
): boolean {
  const host = respondBoardEditTargets(sessionId, requestId, answer)
  if (host !== undefined) return host
  return isUiAnswer(answer) && (sessions.get(sessionId)?.respondExtensionUi(requestId, answer) ?? false)
}

/** Hot-switch the model of a live session via the RPC set_model command. */
export async function setSessionModel(sessionId: string, provider: string, modelId: string): Promise<boolean> {
  stopThinkingForCurrentDraft(sessionId)
  const response = await querySession(sessionId, { type: 'set_model', provider, modelId })
  return response?.success === true
}

/**
 * Fetch the live subagent roster (`get_subagents`) and record the capability.
 * Null when the session is missing or the roster command is unsupported; a
 * supported-but-failed call still records `subagents` as supported.
 */
export async function getSubagents(sessionId: string): Promise<SubagentSnapshot[] | null> {
  const outcome = await (sessions.get(sessionId)?.getSubagents() ??
    Promise.resolve<RpcOutcome<SubagentSnapshot[]>>({ kind: 'unknown' }))
  noteSubagentCapabilityOutcome('subagents', outcome)
  return outcome.kind === 'success' ? outcome.data : null
}

/**
 * Incrementally read a child agent transcript (`get_subagent_messages`). The
 * transcript is NOT merged into the root transcript — it is a separate
 * conversation surfaced only when the user opens the child. Null on failure;
 * a "not found" error records `subagentMessages` as supported (the command
 * exists), only `Unknown command:` records it unsupported.
 */
export async function getSubagentMessages(
  sessionId: string,
  selector: SubagentTranscriptSelector
): Promise<SubagentMessagesResult | null> {
  const outcome = await (sessions.get(sessionId)?.getSubagentMessages(selector) ??
    Promise.resolve<RpcOutcome<SubagentMessagesResult>>({ kind: 'unknown' }))
  noteSubagentCapabilityOutcome('subagentMessages', outcome)
  return outcome.kind === 'success' ? outcome.data : null
}

/**
 * Post-handshake bootstrap for a Current-Oh-My-Pi session: enable the
 * `progress` subscription and record the real capability. The roster is NOT
 * fetched here — the renderer hydrates it once via `getSubagents()` on session
 * attach, so there is no duplicate bootstrap request. A rejected subscription
 * leaves the session usable (subagent capability stays unknown/unsupported).
 */
async function bootstrapSubagentBridge(session: OmpSession): Promise<void> {
  const outcome = await session.setSubagentSubscription('progress')
  noteSubagentCapabilityOutcome('subagentProgress', outcome)
}

/**
 * Send an RPC command and await its response, matched by request id.
 * Resolves null on timeout, missing session, or process exit.
 */
function querySession(
  sessionId: string,
  command: Record<string, unknown>,
  timeoutMs = 8000
): Promise<Record<string, unknown> | null> {
  return sessions.get(sessionId)?.query(command, timeoutMs) ?? Promise.resolve(null)
}

/** Token/context usage for the usage monitor. */
export function getSessionStats(sessionId: string): Promise<SessionStats | null> {
  return sessions.get(sessionId)?.getSessionStats() ?? Promise.resolve(null)
}

/** Slash commands available in this session (extensions, prompts, skills). */
export async function listSessionCommands(sessionId: string): Promise<SlashCommand[]> {
  // Current Oh My Pi renamed the command (get_commands →
  // get_available_commands); probe the new name first and fall back for
  // legacy runtimes. Both answer `{commands: [...]}`.
  let res = await querySession(sessionId, { type: 'get_available_commands' })
  if (!res || res.success !== true) {
    res = await querySession(sessionId, { type: 'get_commands' })
  }
  if (!res || res.success !== true || !res.data) return []
  const raw = (res.data as { commands?: unknown }).commands
  if (!Array.isArray(raw)) return []
  const out: SlashCommand[] = []
  for (const c of raw) {
    const cmd = c as { name?: unknown; description?: unknown; source?: unknown }
    if (typeof cmd?.name !== 'string' || cmd.name === 'toushou-compact-context') continue
    out.push({
      name: cmd.name,
      description: typeof cmd.description === 'string' ? cmd.description : undefined,
      source: cmd.source === 'extension' || cmd.source === 'skill' ? cmd.source : 'prompt'
    })
  }
  return out
}

/** Trigger context compaction; the summarization LLM call can take a while. */
export async function compactSession(sessionId: string): Promise<boolean> {
  const entry = sessions.get(sessionId)
  if (!entry || isProjectDeletionInProgress(entry.session.cwd)) return false
  return entry.compact()
}

/** Inject a steering message into a running turn. */
export async function steer(
  sessionId: string,
  message: string,
  images?: PromptImage[],
  owner?: WebContents
): Promise<boolean> {
  const session = getSession(sessionId)
  if (session && isProjectDeletionInProgress(session.cwd)) return false
  if (owner && !owner.isDestroyed()) computerUseOwners.set(sessionId, owner)
  cancelPendingMemoryMutations(sessionId)
  stopThinkingForCurrentDraft(sessionId)
  const res = await querySession(sessionId, {
    type: 'steer',
    message: mcpTurnPrompt(message, listMcpConnections),
    ...(images?.length ? { images } : {})
  })
  if (!res || res.success !== true) return false
  if (session) onUserTurn?.(sessionId)
  return true
}

/** Queue a follow-up message, delivered after the current turn finishes. */
export async function followUp(
  sessionId: string,
  message: string,
  images?: PromptImage[],
  owner?: WebContents
): Promise<boolean> {
  const session = getSession(sessionId)
  if (session && isProjectDeletionInProgress(session.cwd)) return false
  if (owner && !owner.isDestroyed()) computerUseOwners.set(sessionId, owner)
  cancelPendingMemoryMutations(sessionId)
  stopThinkingForCurrentDraft(sessionId)
  if (session) onUserTurn?.(sessionId)
  const res = await querySession(sessionId, {
    type: 'follow_up',
    message: mcpTurnPrompt(message, listMcpConnections),
    ...(images?.length ? { images } : {})
  })
  return Boolean(res && res.success === true)
}

/** Change the thinking level of a live session. */
export async function setThinkingLevel(sessionId: string, level: SessionThinkingSelection): Promise<boolean> {
  // A user's explicit choice must be written after any automatic restore.
  const runner = sessions.get(sessionId)
  if (!runner || (level === 'auto' && runner.handshakeOutcome?.profile !== 'current')) return false
  stopThinkingForCurrentDraft(sessionId)
  const ok = await writeThinkingLevel(sessionId, level)
  if (ok) runner.session.autoThinking = level === 'auto'
  return ok
}

async function writeThinkingLevel(sessionId: string, level: SessionThinkingSelection): Promise<boolean> {
  const res = await querySession(sessionId, { type: 'set_thinking_level', level })
  return Boolean(res && res.success === true)
}

/**
 * Rewrite the approval extension config of a live session. The extension
 * re-reads the file (mtime-cached) on every tool call, so 'ask' ↔ 'off'
 * flips apply mid-session. no-bash/readonly are spawn-time tool exclusions
 * (--exclude-tools / --tools) with no live equivalent — writing their
 * approval config (inert 'off') would silently turn a restricted session
 * into full auto-approve, so they are refused here.
 */
export function updateApprovalConfig(sessionId: string, mode: PermissionMode): boolean {
  const entry = sessions.get(sessionId)
  if (!entry?.session.nativePermissionMutable || entry.session.readonly === true || entry.session.remoteReadonly === true) return false
  if (mode !== 'ask' && mode !== 'full') return false
  const { approval } = resolvePermissionMode(mode)
  writeApprovalConfig(sessionId, approval)
  sessionBridgePermissions.update(sessionId, mode)
  entry.session.nativePermissionMode = mode
  return true
}

/** Export the session transcript as HTML; resolves the saved file path. */
export async function exportHtml(sessionId: string, outputPath?: string): Promise<string | null> {
  const res = await querySession(
    sessionId,
    { type: 'export_html', ...(outputPath ? { outputPath } : {}) },
    30_000
  )
  if (!res || res.success !== true || !res.data) return null
  const saved = (res.data as { path?: unknown }).path
  return typeof saved === 'string' ? saved : null
}

/** Live session state from the RPC get_state command. */
export async function getSessionState(sessionId: string): Promise<SessionState | null> {
  const res = await querySession(sessionId, { type: 'get_state' })
  if (!res || res.success !== true || !res.data) return null
  const state = res.data as SessionState & { thinkingLevels?: unknown }
  // A live get_state response doubles as the runtime capability probe.
  noteSessionState(state)
  const live = getSession(sessionId)
  // A fresh runtime already knows the UUID of the file it will create on its
  // first turn. A resumed runtime keeps its source identity until a new file
  // exists, so a draft written before a fork is still found in history.
  if (live && state.sessionFile && isSessionUuid(state.sessionId) &&
      live.draftSessionUuid !== state.sessionId && (!live.draftSessionUuid || existsSync(state.sessionFile))) {
    const previous = live.draftSessionUuid
    if (isSessionUuid(previous)) {
      const instructions = getStore('sessionInstructions') ?? {}
      if (typeof instructions[previous] === 'string' && !Object.hasOwn(instructions, state.sessionId)) {
        setStore('sessionInstructions', { ...instructions, [state.sessionId]: instructions[previous] })
      }
    }
    live.draftSessionUuid = state.sessionId
  }
  return { ...state, autoThinking: live?.autoThinking, draftSessionUuid: live?.draftSessionUuid, modelThinking: sessionModelThinking(state.model, state.thinkingLevels) }
}

/** Resolve an existing live journal from Main and the runtime's current state. */
export async function liveSessionJournal(sessionId: string): Promise<{ filePath: string; uuid: string } | null> {
  const session = getSession(sessionId)
  if (!session) return null
  const state = await getSessionState(sessionId)
  if (!state || getSession(sessionId) !== session) return null
  const candidate = [state.sessionFile, session.sessionFile, session.resumeFrom].find(file => file && existsSync(file))
  if (!candidate) return null
  try {
    const filePath = canonicalExistingPath(candidate)
    // OMP may report the Windows drive letter or directory alias differently
    // from Main. Check containment on the real journal path.
    if (!isSessionFilePath(filePath)) return null
    const uuid = await readSessionUuid(filePath)
    return isSessionUuid(uuid) && getSession(sessionId) === session ? { filePath, uuid } : null
  } catch { return null }
}

/** Full transcript of a session, mapped to GUI chat messages (get_messages). */
export async function getSessionMessages(sessionId: string, history?: { filePath: string; promptImages?: ChatPromptImageRefs }): Promise<ChatMessage[] | null> {
  const res = await querySession(sessionId, { type: 'get_messages' }, 15_000)
  if (!res || res.success !== true || !res.data) return null
  const raw = (res.data as { messages?: unknown }).messages
  if (!Array.isArray(raw)) return null
  const messages = raw as AgentMessage[]
  if (history) await hydrateTranscriptImages(messages, history.filePath, undefined, history.promptImages)
  return mapAgentMessages(messages)
}

/** Set the session display name (single line, truncated to 60 chars). */
export async function setSessionName(sessionId: string, name: string): Promise<boolean> {
  const clean = cleanSessionName(name)
  if (!clean) return false
  const res = await querySession(sessionId, { type: 'set_session_name', name: clean })
  return Boolean(res && res.success === true)
}

/**
 * Record the runtime-reported durable file on Main's session record. Main
 * never learned this on its own (only the renderer backfilled its own copy
 * via get_state); the durable title overlay keys on it, so every get_state
 * consumer funnels through here.
 */
export function markSessionFile(sessionId: string, sessionFile: string): void {
  const entry = sessions.get(sessionId)
  if (entry && !entry.session.sessionFile) entry.session.sessionFile = sessionFile
}

/**
 * Sync Main's in-memory session record with a name set through the runtime,
 * and return the session's durable file so callers can persist the title
 * against it. Prefers sessionFile — a resumed session FORKS a new file that
 * the conversation now lives in, so the overlay must ride the fork, not the
 * superseded original (resumeFrom is only a fallback). Without the record
 * sync, registry pushes downgrade a renamed row back to the spawn default.
 */
export function markSessionTitle(sessionId: string, title: string): string | null {
  const entry = sessions.get(sessionId)
  if (!entry) return null
  entry.session.title = title
  return entry.session.sessionFile ?? entry.session.resumeFrom ?? null
}

/**
 * The resumed session came back with an EMPTY transcript while the durable
 * file itself demonstrably holds user turns. Surfacing this as a typed
 * failure lets the GUI show "couldn't load the conversation" instead of
 * silently opening a blank session that reads as data loss.
 */
export class ResumeTranscriptError extends Error {
  constructor() {
    super('resumed session returned an empty transcript for a non-empty session file')
    this.name = 'ResumeTranscriptError'
  }
}

export class ResumeModelUnavailableError extends Error {
  constructor() {
    super('saved session model is unavailable')
    this.name = 'ResumeModelUnavailableError'
  }
}

/**
 * Resume a persisted session file as a new live session and return it together
 * with its transcript in one round-trip. Returns null when the path is not a
 * session file under the sessions root, or when the CLI is unavailable.
 */
export async function resumeSession(
  cwd: string,
  onEvent: (event: SessionEvent) => void,
  filePath: string,
  opts?: {
    /** A recovered copy may select the configured model explicitly at startup. */
    modelSelector?: string
    /** GUI history opens stay in the verified journal directory and reuse a matching runtime. */
    inPlace?: boolean
    /** Remote channels must keep their downgraded access across resumes. */
    permissionMode?: PermissionMode
    origin?: 'feishu' | 'task'
    /** Durable title so the live row is correct from the 'connected' sync on. */
    initialTitle?: string
    initialTitleMetadata?: SessionTitleMetadata
  }
): Promise<{ session: Session; messages: ChatMessage[]; historicalAgents: HistoricalAgentRecord[] } | null> {
  if (!isSessionFilePath(filePath)) return null
  const uuid = await readSessionUuid(filePath)
  if (!isSessionUuid(uuid) || isSessionMoving(uuid) || !existsSync(filePath)) return null
  const { turns: metadata, autoThinking, promptImages } = await reconstructSessionMetadata(filePath)
  if (isSessionMoving(uuid) || !existsSync(filePath)) return null
  const existing = opts?.inPlace ? listSessions().find(session =>
    session.status !== 'error' && !session.remoteReadonly && path.relative(cwd, session.cwd) === '' &&
    [session.sessionFile, session.resumeFrom].some(journal => journal && path.relative(filePath, journal) === '')
  ) : undefined

  let modelRestoreFailed = false
  let restoring = true
  const session = existing ?? createSession(cwd, event => {
    if (restoring && event.type === 'error' && event.recoverable !== true &&
        /Could not restore model |SessionModelRestoreError/.test(event.message)) {
      modelRestoreFailed = true
      return
    }
    onEvent(event)
  }, {
    resumeSessionPath: filePath,
    ...(opts?.inPlace ? { resumeSessionDir: path.dirname(filePath) } : {}),
    draftSessionUuid: uuid,
    ...(opts?.modelSelector ? { modelSelector: opts.modelSelector } : {}),
    ...(opts?.initialTitle ? { initialTitle: opts.initialTitle } : {}),
    ...(opts?.initialTitleMetadata ? { initialTitleMetadata: opts.initialTitleMetadata } : {}),
    ...(opts?.permissionMode ? { permissionMode: opts.permissionMode } : {}),
    ...(opts?.origin ? { origin: opts.origin } : {})
  })
  if (session.status === 'error') return null
  // Reconstruct per-turn model/thinking from the durable session JSONL and tag
  // each user message. Steer kind is already set by mapAgentMessages from the
  // `steering` flag. Unknown (unrecorded) metadata stays unknown — never guessed.
  const history = { filePath, promptImages }
  let messages = await getSessionMessages(session.id, history)
  session.autoThinking ??= autoThinking
  if (!messages || (messages.length === 0 && metadata.length > 0)) {
    // A cold runtime (or a very large transcript) can miss the get_messages
    // round-trip. Give it one more chance before declaring the transcript
    // unavailable — but never present an empty chat for a file that has turns.
    messages = await getSessionMessages(session.id, history)
    if (!messages || (messages.length === 0 && metadata.length > 0)) {
      restoring = false
      if (!existing) killSession(session.id)
      if (modelRestoreFailed) throw new ResumeModelUnavailableError()
      throw new ResumeTranscriptError()
    }
  }
  restoring = false
  let metaIndex = 0
  for (const message of messages) {
    if (message.role !== 'user') continue
    const meta = metadata[metaIndex++]
    if (!meta) break
    if (meta.model !== undefined) message.runtimeModel = meta.model
    if (meta.thinking !== undefined) message.runtimeThinking = meta.thinking
  }
  // Reconstruct historical children from durable task results, async-result
  // delivery, and child session artifacts, so a resumed session shows its
  // agent history even though the live roster is empty. Running state is NEVER
  // claimed from a stale durable progress snapshot.
  const historicalAgents = await reconstructHistoricalAgents(filePath)
  // A project move can retire this runtime while the transcript is loading.
  if (getSession(session.id) !== session) return null
  return { session, messages, historicalAgents }
}
