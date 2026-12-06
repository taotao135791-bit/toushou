import { sessionThinkingOptionsFor, supportedSessionThinking } from '../lib/thinking'
import { modelSelectorOf } from '../lib/runtimeSnapshot'
import { parseModelSelector } from '@shared/modelSelector'
import { create } from 'zustand'
import { CheckpointInfo, ComputerUseState, ExternalSessionDescriptor, FileGrant, HistorySessionRow, ScheduledTask, OfficeEditCell, Session, SessionEvent, SessionRuntimeState, SessionStats, PackageDescriptor, InstallStatus, Language, ModelConfig, PermissionMode, PiModel, PromptImage, RuntimeOverview, RuntimeModelInfo, LoginState, LoginAnswer, SessionThinkingSelection, SESSION_THINKING_LEVELS, RecentChatPreferences, HistoricalAgentRecord, WorkspaceGrant, RecentWorkspaceDescriptor } from '@shared/types'
import { applyToolResult, ToolCallRecord } from '../lib/toolCalls'
import { captureSessionSnapshot } from '../lib/runtimeSnapshot'
import { emptyProjection, foldExecutionEvent, ExecutionProjection, applyAgentRoster, foldUserSteer, applyHistoricalAgents } from '../lib/execution'
import { SessionRecord, removeHistoryRecord, removeLiveSessionRecords, purgeHistoryUuid, replaceHistoricalSessionRecords, sessionFileUuid, updateSessionRecordFile, updateSessionRecordTitle, upsertLiveSessionRecord } from '../lib/sessionRegistry'
import { summarizePromptTitle } from '@shared/promptTitle'
import { mergeTranscriptBackfill } from '../lib/transcriptMerge'
import { createStreamQueue } from './streamQueue'
import { clearComposerDraft, ComposerDrafts, draftHasContent, historyComposerDraftKey, NEW_CHAT_DRAFT_KEY, pruneComposerDrafts, sessionComposerDraftKey, SessionComposerDraft, setComposerDraft } from '../lib/composerDraft'
import type { ComposerDraftChanges } from '@shared/types'
import type { BoardReadingLaunch } from '../lib/boardReading'
import { basename } from '../lib/path'
import { translate, type I18nKey } from '../i18n'
import type { OfficeWorkbookSnapshot } from '@shared/officeWorkbook'
import { beginNavigationIntent, isCurrentNavigationIntent } from '../lib/navigationIntent'

/**
 * Externally created sessions whose durable transcript was backfilled once
 * from the runtime on first open. After that, live events keep the transcript
 * current, so each session fetches at most once per app run.
 */
const transcriptBackfilled = new Set<string>()
let globalHistoryReadEpoch = 0
let scopedHistoryReadEpoch = 0
let scopedHistoryInFlight: { grantId: string; epoch: number; promise: Promise<void> } | null = null
const deletedHistoryUuids = new Set<string>()
let sessionLockHydration: Promise<boolean> | null = null

/**
 * Stream-delta appliers, extracted pure so the frame-batched queue (streamQueue)
 * folds a whole frame of segments with ONE store notification while the
 * single-delta actions keep their exact historical semantics.
 */
function applyContentDelta(list: MessageLike[], content: string): MessageLike[] {
  if (list.length === 0) return [{ id: crypto.randomUUID(), role: 'assistant', content }]
  const last = list[list.length - 1]!
  if (last.role !== 'assistant' || last.toolCall || last.replyKey) {
    return [...list, { id: crypto.randomUUID(), role: 'assistant', content }]
  }
  const updated = [...list]
  updated[updated.length - 1] = {
    ...last,
    content: last.content + content,
    // The first text delta after a thinking run closes it (for the elapsed time)
    ...(last.thinking && last.thinkingEndTs === undefined ? { thinkingEndTs: Date.now() } : {})
  }
  return updated
}

function applyThinkingDelta(list: MessageLike[], delta: string, now: number): MessageLike[] {
  const last = list[list.length - 1]
  // Thinking streams before its message's text; once text started (or the
  // previous thinking run closed), a fresh message carries the new run.
  if (last && last.role === 'assistant' && !last.toolCall && !last.content && last.thinkingEndTs === undefined) {
    const updated = [...list]
    updated[updated.length - 1] = {
      ...last,
      thinking: (last.thinking ?? '') + delta,
      thinkingStartTs: last.thinkingStartTs ?? now
    }
    return updated
  }
  return [...list, { id: crypto.randomUUID(), role: 'assistant' as const, content: '', thinking: delta, thinkingStartTs: now }]
}

export interface MessageLike {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  replyKey?: string
  /**
   * Interaction kind of a user-originated message. `steer` marks a message
   * steered into the CURRENT active turn (not a new prompt turn); `prompt`
   * (or undefined) is a normal new user turn. Assistant/system messages leave
   * this unset.
   */
  kind?: 'prompt' | 'steer'
  /** A single system row spans the entire compaction, even if more messages arrive. */
  compactionStatus?: 'running' | 'compacted' | 'skipped' | 'aborted' | 'failed'
  compactionSource?: 'manual' | 'auto'
  /** system messages only: 'info' renders neutral instead of the error style. */
  variant?: 'info'
  /** Assistant thinking text, streamed via thinking deltas (collapsible block). */
  thinking?: string
  /** First thinking delta of this message; elapsed time renders from these. */
  thinkingStartTs?: number
  /** Thinking end (first text delta / tool call / turn end); unset while streaming. */
  thinkingEndTs?: number
  /** Images the user attached to this message (in-memory only, dataURL-grade). */
  images?: { data: string; mimeType: string }[]
  toolCall?: ToolCallRecord
  /**
   * Per-turn runtime snapshot: the actual `provider/id` model selector the
   * session was using when this user turn was dispatched. Historical turns
   * are self-describing — never re-derived from the session's current state.
   */
  runtimeModel?: string
  /** Per-turn runtime snapshot: session thinking level at dispatch. */
  runtimeThinking?: string
  /** User prompt that could not be delivered (dead session); renders a badge. */
  failed?: boolean
  /** IPC acknowledgement was lost; the prompt may have reached the runtime. */
  deliveryUnknown?: boolean
}

/** Verb buckets / turn-progress shapes now live in `../lib/execution` (single source). */


type CompactionEvent = Extract<SessionEvent, { type: 'compaction' }>

function updateCompactionRow(list: MessageLike[], event: CompactionEvent, language: 'zh' | 'en', pendingOnly = false): MessageLike[] {
  const index = list.findLastIndex(row => row.compactionStatus !== undefined)
  const previous = list[index]
  const running = previous?.compactionStatus === 'running'
  const start = event.phase === 'start'
  if (pendingOnly && !running) return list
  if (start && running) return list
  if (!start && previous && !running) return list

  const status = start ? 'running' : event.outcome ?? 'compacted'
  const key: I18nKey = status === 'running' ? (event.source === 'manual' ? 'chat.compacting' : 'chat.autoCompacting')
    : status === 'failed' ? 'chat.compactFailed'
    : status === 'aborted' ? 'chat.compactAborted'
    : event.reason === 'already_compacted' ? 'chat.compactAlready'
    : event.reason === 'too_small' ? 'chat.compactSmall'
    : status === 'skipped' ? 'chat.compactSkipped' : 'chat.compactDone'
  const row: MessageLike = {
    id: running ? previous.id : crypto.randomUUID(),
    role: 'system',
    variant: 'info',
    content: translate(language, key),
    compactionStatus: status,
    compactionSource: event.source ?? (running ? previous.compactionSource : undefined) ?? 'auto'
  }
  if (!running) return [...list, row]
  const next = list.slice()
  next[index] = row
  return next
}

/**
 * Session status → busy mapping. 'waiting_for_user'/'aborting' keep the turn
 * open, so they stay busy; statuses missing from the map leave busy untouched,
 * so a newer main-process state can't wedge the renderer into a wrong one.
 */
const STATUS_BUSY: Partial<Record<SessionRuntimeState, boolean>> = {
  working: true,
  waiting_for_user: true,
  aborting: true,
  idle: false,
  failed: false
}

/**
 * App and Settings can both refresh the runtime overview. Only the most
 * recently-started request may update the singleton store: otherwise an older
 * automatic-default response can arrive last and overwrite a newer model
 * configuration response.
 */
let runtimeOverviewRequestGeneration = 0
let runtimeModelsRequestGeneration = 0

/** A message parked while the session is busy; drained FIFO on idle. */
export interface QueuedMessage {
  id: string
  text: string
  images?: PromptImage[]
}

type QueuePauseReason = 'stopped' | 'failed' | 'unknown' | 'closed'
interface QueuedDispatch { id: string; phase: 'checkpoint' | 'sending'; runtimeStarted?: boolean }

/** A contextual work surface shown beside the active conversation. */
export type WorkspacePanel =
  | { kind: 'browser'; url?: string }
  | { kind: 'office'; grant?: FileGrant; name?: string }
  | { kind: 'computer' }
  | { kind: 'plugins' }

/** A pending interactive extension dialog, keyed by session. */
export type UiRequest = Extract<SessionEvent, { type: 'ui_request' }>

/**
 * An office-edit proposal the person applied in chat, on its way to the
 * Office panel's confirm bar. Presence in the store IS the pending state:
 * the panel applies or the user dismisses it, and either way it is cleared.
 * Only the already-validated `proposal.edits` cross this boundary — the raw
 * fence text never needs to leave the chat card.
 */
export interface OfficeEditHandoff {
  id: string
  edits: OfficeEditCell[]
  note?: string
  /** Workbook identity captured when the person staged the proposal. */
  documentId?: string
  baseRevision?: number
}

interface SessionPreview {
  title: string
  failed: boolean
  cwd: string
  uuid: string
  /** Identifies the open that installed this preview. */
  intent?: number
}

interface AppState {
  theme: 'dark' | 'light'
  /** 主题来源：manual 手动选；system 跟随系统深浅色（theme 是解析后的实际值）。 */
  themeSource: 'manual' | 'system'
  language: Language
  /** 思维链展示策略（学 deepseek-harness TranscriptViewPolicy）：流式时自动展开。 */
  thinkingAutoExpand: boolean
  /** 折叠时机：完成即折（默认）还是保留到下一条用户消息。 */
  thinkingCollapseTiming: 'on-complete' | 'until-next-input'
  /** Default permission mode for new sessions (persisted in electron-store). */
  permissionMode: PermissionMode
  /** Main-owned workspace grant for the current project; UI paths come from grant.displayPath. */
  currentWorkspace: WorkspaceGrant | null
  sessions: Session[]
  currentSessionId: string | null
  messages: Record<string, MessageLike[]>
  /**
   * sessionId -> the normalized execution projection (Agent Hub tree, tool
   * counts, trajectory ledger). ONE fold of the session event stream, from
   * which the Agent Hub and trajectory surfaces derive — never copied per UI.
   */
  executions: Record<string, ExecutionProjection>
  /** sessionId -> pending extension UI dialogs (FIFO) */
  uiRequests: Record<string, UiRequest[]>
  packages: PackageDescriptor[]
  workspacePanel: WorkspacePanel | null
  /** sessionId -> latest Main-pushed Computer Use target/preview/cursor state. */
  computerUseStates: Record<string, ComputerUseState>
  /** sessionId -> run epoch whose preview the UI already auto-opened once. */
  computerUseAutoOpened: Record<string, number>
  activeRightTab: 'files' | 'preview' | 'changes' | 'tools'
  /**
   * Office-edit proposal applied in chat, waiting for the Office panel's
   * confirm bar (null = none pending). See OfficeEditHandoff.
   */
  officeEditHandoff: OfficeEditHandoff | null
  /**
   * True while an OfficePage holds a workbook loaded from a file. Chat-side
   * gating only — the chat cannot reach into the panel's Univer instance,
   * so the panel reports liveness through this flag.
   */
  officeWorkbookOpen: boolean
  officeWorkbookDirty: boolean
  officeWorkbookSnapshot: OfficeWorkbookSnapshot | null
  officeWorkbookRevision: number
  selectedFile: string | null
  previewContent: string | null
  /** sessionId -> checkpoint creation failed once (non-git project); skip further attempts. */
  checkpointUnavailable: Record<string, boolean>
  /**
   * sessionId -> the session's per-turn checkpoints (oldest first), loaded
   * once per selection from the Main-side store and appended in-memory as new
   * turns dispatch. Fuels the transcript's per-turn change chips.
   */
  checkpointsBySession: Record<string, CheckpointInfo[]>
  /**
   * Turn checkpoint id -> the 'pre-undo' checkpoint Main minted when that
   * turn was last undone — the redo target that keeps an undo reversible. An
   * entry exists exactly while the row is in its undone state and is cleared
   * when a redo succeeds. Session-scoped and in-memory by design: redo
   * availability intentionally does not survive an app restart.
   */
  preUndoByTurnCheckpoint: Record<string, string>
  /** Bumped after a rollback so git views (changes tab, header chip) refetch. */
  gitInfoVersion: number
  cliAvailable: boolean | null
  /** null = not yet loaded from disk */
  setupComplete: boolean | null
  installStatus: InstallStatus
  /** Models pi can use right now (credentialed providers); empty until loaded */
  models: PiModel[]
  /** pi's own model configuration; null until loaded */
  modelConfig: ModelConfig | null
  /** sessionId -> whether the agent is currently generating */
  busy: Record<string, boolean>
  /** sessionId -> messages queued while the session is busy (FIFO) */
  queuedMessages: Record<string, QueuedMessage[]>
  queuePauseReasons: Record<string, QueuePauseReason | undefined>
  queueDispatching: Record<string, QueuedDispatch | undefined>
  /** sessionId -> queued ids temporarily reserved for an in-flight Steer RPC */
  steeringQueuedIds: Record<string, string[]>
  /** sessionId -> user-visible failure banner key (dead session / send failure). */
  sessionErrors: Record<string, I18nKey | undefined>
  /** sessionId -> whether context compaction is running */
  compacting: Record<string, boolean>
  /**
   * Instant read-only previews of history rows (preview:<historyId>).
   * The conversation renders from the peeked transcript while
   * the runtime resume continues in the background; a failed resume keeps the
   * preview readable instead of a blank chat.
   */
  sessionPreviews: Record<string, SessionPreview>
  /** 会话内容装载中（首开从 durable 转写回填）；装载完成前聊天区不渲染 home hero。 */
  transcriptHydrating: Record<string, boolean>
  transcriptUnavailable: Record<string, boolean>
  /** Live session ids hidden by an in-flight optimistic delete (still running). */
  pendingDeleteLiveIds: Record<string, true>
  /** 点击历史行时按 uuid 种下的稳定时间：注册表行落地即用，消灭先顶到顶再落回的跳动。 */
  resumeRecencySeeds: Record<string, number>
  /** sessionId -> latest known token/context usage */
  stats: Record<string, SessionStats>
  /** Sidebar: pinned sessions, listed first (persisted in electron-store). */
  pinnedSessionIds: string[]
  /** Unified live + historical session projection used by Sidebar. */
  sessionRecords: SessionRecord[]
  /** Sidebar: archived sessions, folded into the archive group (persisted). */
  archivedSessionIds: string[]
  /** Conversations locked against deletion (durable uuids; persisted; Main enforces). */
  lockedSessionIds: string[]
  sessionLocksLoaded: boolean
  pendingSessionLocks: string[]
  /** sessionId -> finished a turn while not selected; cleared on select. In-memory only. */
  unreadSessionIds: Record<string, boolean>
  /** One-shot composer prefill (e.g. "build your own plugin" from the packages page). */
  composerPrefill: string | null
  /** Send the prefill automatically once its session is ready (one-click tool launch). */
  composerAutosend: boolean
  /** Latest one-click board reading launch; the boards page projects its phase from messages/busy. */
  boardReadingLaunch: BoardReadingLaunch | null
  /** Unsent composer text/images keyed by their owning runtime session. */
  composerDrafts: ComposerDrafts
  /** Sidebar: recent project folders, MRU first (persisted in electron-store). */
  recentProjects: string[]
  /** Main-issued descriptors used to activate recent workspaces by opaque id. */
  recentWorkspaces: RecentWorkspaceDescriptor[]
  /** True while the history list is being (re)loaded; entries may be stale. */
  historyLoading: boolean
  /** Cross-project durable history (metadata only) for the sidebar's flat
   * "最近" list — survives restarts, unlike the live registry. */
  globalHistory: HistorySessionRow[]
  /**
   * Cross-page "open this history row" request. App.tsx owns the workspace
   * switch + resume flow; pages that only know a uuid/cwd pair (e.g. the
   * task card's 查看运行) drop a request here and App consumes it.
   */
  pendingOpenHistory: { uuid: string; cwd: string } | null
  /** User-defined scheduled tasks. */
  scheduledTasks: ScheduledTask[]
  /** Runtime-reported settings overview (profile/capabilities/providers/defaults). */
  runtimeOverview: RuntimeOverview | null
  /** Runtime model catalog (current profile; legacy rides `models`). */
  runtimeModels: RuntimeModelInfo[]
  /** Full static model catalog (credential-independent) for the Settings picker. */
  runtimeModelCatalog: RuntimeModelInfo[]
  /** sessionId -> runtime-confirmed selection (auto or resolved fixed effort). */
  sessionThinking: Record<string, string | undefined>
  /** sessionId -> bumped on model_changed; pickers refetch get_state. */
  sessionModelVersion: Record<string, number>
  /** Native login flow state (idle when no flow runs). */
  loginState: LoginState
  setTheme: (theme: 'dark' | 'light') => void
  /** 主题来源：system 时挂系统深浅色监听自动切换，manual 时移除。 */
  setThemeSource: (source: 'manual' | 'system') => void
  setLanguage: (language: Language) => void
  composerSendMagnetism: boolean
  setComposerSendMagnetism: (value: boolean) => void
  setThinkingAutoExpand: (value: boolean) => void
  setThinkingCollapseTiming: (value: 'on-complete' | 'until-next-input') => void
  /** Set the default permission mode for new sessions and persist it. */
  setPermissionMode: (mode: PermissionMode) => void
  /** Replace the active workspace grant (and sync the MRU real paths). */
  setCurrentWorkspace: (grant: WorkspaceGrant | null, options?: { preserveSession?: boolean }) => void
  /** Activate a Main-listed recent workspace by opaque id. */
  activateRecentWorkspace: (recentId: string, navigationIntent?: number) => Promise<void>
  /** Show the native folder dialog and select the resulting grant. */
  selectWorkspace: () => Promise<void>
  createProjectWorkspace: (name: string) => Promise<boolean>
  selectDefaultWorkspace: (navigationIntent?: number) => Promise<void>
  setSessions: (sessions: Session[], moved?: { uuid: string; retiredIds: ReadonlySet<string> }) => void
  /** Merge Main's live registry without clobbering a session created concurrently. */
  registerSessions: (sessions: Session[]) => void
  addSession: (session: Session, select?: boolean) => void
  setSessionNativePermission: (sessionId: string, mode: PermissionMode) => void
  /**
   * Register a session Main created outside the GUI (e.g. a Feishu chat
   * route) from its minimal descriptor. Idempotent: the descriptor fires
   * again on every channel resume. The row is a normal durable session —
   * archive/delete and the uuid sweep work on it like any other.
   */
  registerExternalSession: (descriptor: ExternalSessionDescriptor) => void
  /** No token starts a user intent; internal completion reuses its captured token. */
  setCurrentSessionId: (id: string | null, navigationIntent?: number) => void
  setPendingOpenHistory: (target: { uuid: string; cwd: string } | null) => void
  /**
   * First-open durable-transcript hydration for ANY session whose transcript
   * is not in the store yet (externally created, task-spawned, …). Sessions
   * already tracked in the store — including freshly created empty ones —
   * are skipped.
   */
  ensureTranscript: (sessionId: string) => Promise<void>
  /** Hydrate the subagent roster for a session from `get_subagents` (live merge). */
  hydrateSubagents: (sessionId: string) => Promise<void>
  /** Fold durable historical agents (reconstructed on resume) into the projection. */
  applyHistoricalAgents: (sessionId: string, records: HistoricalAgentRecord[]) => void
  /** Record a steer interaction inside the ACTIVE turn's trajectory. */
  recordSteer: (sessionId: string, text: string) => void
  addMessage: (sessionId: string, message: MessageLike) => void
  /** Patch one message in place (failed flag, late runtime-snapshot tags). */
  updateMessage: (sessionId: string, messageId: string, patch: Partial<MessageLike>) => void
  /** Replace a session's whole transcript (history resume backfill). */
  setMessages: (sessionId: string, messages: MessageLike[]) => void
  appendMessageContent: (sessionId: string, content: string) => void
  /** Append a thinking delta to the in-flight assistant message. */
  appendThinking: (sessionId: string, delta: string) => void
  /** Stamp thinkingEndTs on the session's last message if its thinking is open. */
  finalizeThinking: (sessionId: string) => void
  resolveUiRequest: (sessionId: string, requestId: string) => void
  setPackages: (packages: PackageDescriptor[]) => void
  setWorkspacePanel: (panel: WorkspacePanel | null) => void
  /** Fold one Main-pushed Computer Use state; stale/older runs are dropped. */
  applyComputerUseEvent: (state: ComputerUseState) => void
  setActiveRightTab: (tab: 'files' | 'preview' | 'changes' | 'tools') => void
  /** Stage (or clear) a chat-applied office-edit proposal for the Office panel. */
  setOfficeEditHandoff: (handoff: OfficeEditHandoff | null) => void
  /** OfficePanel → store liveness signal used to gate the chat apply button. */
  setOfficeWorkbookOpen: (open: boolean) => void
  setOfficeWorkbookDirty: (dirty: boolean) => void
  setOfficeWorkbookSnapshot: (snapshot: OfficeWorkbookSnapshot | null) => void
  setOfficeWorkbookRevision: (revision: number) => void
  setSelectedFile: (path: string | null) => void
  setPreviewContent: (content: string | null) => void
  setCheckpointUnavailable: (sessionId: string, unavailable: boolean) => void
  /** (Re)load a session's persisted checkpoint list from Main, merging in any
   * checkpoint created locally while the fetch was in flight. */
  loadCheckpoints: (sessionId: string) => Promise<void>
  /** Record (or, with null, clear) the redo target of an undone turn. */
  setPreUndoForTurn: (turnCheckpointId: string, preUndoCheckpointId: string | null) => void
  bumpGitInfoVersion: () => void
  /**
   * Snapshot the project after a user message was accepted by the session.
   * No-op for sessions already known to live outside a git repo; the first
   * null result marks the session unavailable so later messages skip the IPC.
   */
  createCheckpointForMessage: (sessionId: string, msgIndex: number, text: string) => Promise<void>
  setCliAvailable: (available: boolean) => void
  setBusy: (sessionId: string, busy: boolean) => void
  /** Set/clear a session's user-visible failure banner (i18n key). */
  setSessionError: (sessionId: string, key: I18nKey | null) => void
  /** Clear a recoverable error only when it is still the expected key. */
  clearSessionErrorIf: (sessionId: string, key: I18nKey) => void
  /** Append a message to the session's queue. */
  enqueueQueuedMessage: (sessionId: string, message: QueuedMessage) => void
  /** Remove one queued message by id. */
  removeQueuedMessage: (sessionId: string, id: string) => void
  /** Reserve one queued message without changing FIFO ownership. */
  reserveQueuedMessage: (sessionId: string, id: string) => boolean
  /** Release a queued-message Steer reservation after ACK failure. */
  releaseQueuedMessage: (sessionId: string, id: string) => void
  /** Drain one queued message when the runtime is idle. */
  drainQueuedMessage: (sessionId: string) => boolean
  pauseQueuedMessages: (sessionId: string, reason: QueuePauseReason) => void
  resumeQueuedMessages: (sessionId: string) => boolean
  moveClosedQueue: (from: string, to: string) => boolean
  setCompacting: (sessionId: string, compacting: boolean) => void
  setSessionPreview: (previewId: string, preview: SessionPreview) => void
  seedResumeRecency: (uuid: string, timestamp: number) => void
  clearSessionPreview: (previewId: string) => void
  setStats: (sessionId: string, stats: SessionStats) => void
  /** Replace the pinned list (startup load; does not persist). */
  setPinnedSessionIds: (ids: string[]) => void
  /** Toggle a session's pin and persist the new list. */
  togglePinSession: (sessionId: string) => void
  /** Replace the archived list (startup load; does not persist). */
  setArchivedSessionIds: (ids: string[]) => void
  /** Archive/unarchive a session by durable key (uuid, else runtime id) and persist the list. */
  setSessionArchived: (sessionId: string, archived: boolean) => void
  /** Replace the locked list (startup load; does not persist). */
  loadSessionLocks: () => Promise<boolean>
  /** Lock/unlock a conversation by durable uuid and persist the list. */
  setSessionLocked: (uuid: string, locked: boolean) => Promise<'saved' | 'pending' | 'failed'>
  markSessionUnread: (sessionId: string) => void
  setComposerPrefill: (text: string | null) => void
  setComposerAutosend: (composerAutosend: boolean) => void
  setBoardReadingLaunch: (launch: BoardReadingLaunch | null) => void
  setComposerDraft: (sessionId: string, draft: SessionComposerDraft) => void
  clearComposerDraft: (sessionId: string) => void
  getComposerDraftVersion: (sessionId: string) => number
  refreshComposerDraftIdentity: (sessionId: string) => Promise<void>
  /** Startup load from Main. Local edits and deletions win over the snapshot. */
  hydrateComposerDrafts: () => Promise<void>
  /** Replace the recent-projects list (startup load; does not persist). */
  setRecentProjects: (paths: string[]) => void
  /** Replace Main-issued recent workspace descriptors (startup load). */
  setRecentWorkspaces: (workspaces: RecentWorkspaceDescriptor[]) => void
  /** Drop one path from the recent-projects list and persist the new list. */
  removeRecentProject: (path: string) => void
  /** (Re)load the persisted session history of the current workspace; null clears the list. */
  loadHistorySessions: (grantId: string | null, options?: { refresh?: boolean }) => Promise<void>
  loadAllHistorySessions: () => Promise<void>
  setScheduledTasks: (tasks: ScheduledTask[]) => void
  /** Drop one entry from the history list (after its opaque capability was deleted). */
  removeHistorySession: (historyId: string) => void
  /** 乐观删除期的持久隐藏：加入墓碑集合并立即从两侧列表移除（跨重扫描生效）。 */
  hideSessionPendingDelete: (uuid: string) => void
  /** 乐观删除期间：把 LIVE 会话从侧栏隐藏但保持进程运行（撤销即原样恢复）。 */
  hideLiveSessionPendingDelete: (sessionId: string) => void
  /** 撤销 live 删除：会话重新出现在侧栏。 */
  revealLiveSessionPendingDelete: (sessionId: string) => void
  /** 撤销乐观删除：移出墓碑集合（行由随后的重扫描恢复）。 */
  revealSessionPendingDelete: (uuid: string) => void
  /**
   * Purge a deleted session's durable uuid from every in-memory cache —
   * registry records of every workspace plus the cross-project history rows —
   * so a rescan cannot resurface it.
   */
  purgeDeletedSession: (uuid: string) => void
  /** Update one session's display title in place. */
  setSessionTitle: (sessionId: string, title: string) => void
  /** Mark real user activity (a sent message) — bumps sidebar recency. */
  touchSession: (sessionId: string) => void
  setSessionFile: (sessionId: string, sessionFile: string, draftSessionUuid?: string) => void
  /**
   * Fill an unnamed session immediately with a safe first-message topic.
   * Same-conversation model updates arrive as Main-owned title events;
   * manual names are never replaced.
   */
  maybeNameSession: (sessionId: string) => Promise<void>
  setSetupComplete: (complete: boolean) => void
  setInstallStatus: (status: InstallStatus) => void
  /** (Re)load model config + available models from the main process. */
  loadModelState: () => Promise<void>
  setCurrentSessionModel: (provider: string, modelId: string) => Promise<boolean>
  setCurrentSessionThinking: (level: SessionThinkingSelection) => Promise<boolean>
  /** Last explicit composer choices, shared by future conversations. */
  pendingModel: string | null
  pendingThinking: SessionThinkingSelection | null
  setPendingModel: (selector: string | null) => void
  setPendingThinking: (level: SessionThinkingSelection | null) => void
  rememberChatPreferences: (choice: RecentChatPreferences) => void
  loadChatPreferences: () => Promise<void>
  getSessionOverrides: () => { modelSelector?: string; thinkingLevel?: SessionThinkingSelection }
  /** Refresh the runtime settings overview (profile/capabilities/providers). */
  loadRuntimeOverview: (force?: boolean) => Promise<void>
  /** Refresh the runtime model catalog (current profile). */
  loadRuntimeModels: () => Promise<void>
  /** Refresh the full static model catalog (Settings picker). */
  loadRuntimeModelCatalog: () => Promise<void>
  /** Persist the runtime default model (current profile; '' = runtime default). */
  selectRuntimeDefaultModel: (selector: string) => Promise<{ ok: boolean; error?: string }>
  /** Persist the runtime default thinking level (current profile). */
  setRuntimeDefaultThinking: (level: string) => Promise<{ ok: boolean; error?: string }>
  /** Toggle machine skills via the runtime config (current profile). */
  setRuntimeMachineSkills: (enabled: boolean) => Promise<{ ok: boolean; error?: string }>
  /** Set a provider's API key directly (paste-key form, provider-validated). */
  setRuntimeApiKey: (providerId: string, key: string) => Promise<{ ok: boolean; error?: string }>
  /** Start the native login flow for a provider. */
  startLogin: (providerId: string) => Promise<{ ok: boolean; error?: string }>
  /** Answer the pending login prompt. */
  answerLogin: (answer: LoginAnswer) => Promise<{ ok: boolean; error?: string }>
  /** Cancel the running login flow. */
  cancelLogin: () => Promise<{ ok: boolean; error?: string }>
  /** Open a login URL the runtime asked for (explicit user action). */
  openLoginUrl: (url: string) => Promise<{ ok: boolean; error?: string }>
  /** Remove a provider credential via the runtime. */
  logoutProvider: (providerId: string) => Promise<{ ok: boolean; error?: string }>
  applySessionEvent: (event: SessionEvent) => void
}

const COMPOSER_DRAFTS_PERSIST_DELAY_MS = 600
let composerDraftsPersistTimer: ReturnType<typeof setTimeout> | null = null
let pendingComposerDraftChanges: ComposerDraftChanges = Object.create(null)
let draftWrite: Promise<unknown> = Promise.resolve()
let draftHydration: Promise<void> | undefined
let draftsHydrated = false
const draftHydrationEdits = new Set<string>()
const draftVersions = new Map<string, number>()

function queueComposerDraftChange(key: string, draft: SessionComposerDraft | null): void {
  if (!draftsHydrated) draftHydrationEdits.add(key)
  pendingComposerDraftChanges[key] = draft
  if (composerDraftsPersistTimer) clearTimeout(composerDraftsPersistTimer)
  composerDraftsPersistTimer = setTimeout(() => {
    void flushComposerDrafts()
  }, COMPOSER_DRAFTS_PERSIST_DELAY_MS)
}

export async function flushComposerDrafts(): Promise<void> {
  do {
    if (composerDraftsPersistTimer) clearTimeout(composerDraftsPersistTimer)
    composerDraftsPersistTimer = null
    const changes = pendingComposerDraftChanges
    pendingComposerDraftChanges = Object.create(null)
    if (Object.keys(changes).length) {
      draftWrite = draftWrite.then(() => window.electronAPI.setComposerDrafts?.(changes)).catch(() => undefined)
    }
    await draftWrite
  } while (Object.keys(pendingComposerDraftChanges).length)
}

function draftKey(sessions: Session[], sessionId: string): string {
  if (sessionId === NEW_CHAT_DRAFT_KEY) return sessionId
  const session = sessions.find((item) => item.id === sessionId)
  return session ? sessionComposerDraftKey(session) : sessionId
}

function migrateComposerDraft(drafts: ComposerDrafts, previousKey: string, nextKey: string): ComposerDrafts {
  if (previousKey === nextKey) return drafts
  const draft = drafts[previousKey]
  if (!draft && !draftHydrationEdits.has(previousKey)) return drafts
  queueComposerDraftChange(nextKey, draft ?? null)
  queueComposerDraftChange(previousKey, null)
  const cleared = clearComposerDraft(drafts, previousKey)
  return draft ? setComposerDraft(cleared, nextKey, draft) : clearComposerDraft(cleared, nextKey)
}

/** 系统深浅色监听（themeSource=system 时挂载）；解析结果走 setTheme 同一链路。 */
let themeMediaRef: MediaQueryList | null = null
function onSystemThemeChanged(): void {
  const dark = window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
  const theme = dark ? 'dark' : 'light'
  useAppStore.setState({ theme })
  document.documentElement.classList.toggle('dark', dark)
  window.electronAPI.setStore('theme', theme)
}

let chatChoiceRevision = 0

export const useAppStore = create<AppState>((set, get) => ({  theme: 'light',
  themeSource: 'manual',
  language: 'en',
  thinkingAutoExpand: true,
  thinkingCollapseTiming: 'on-complete',
  composerSendMagnetism: true,
  permissionMode: 'ask',
  currentWorkspace: null,
  sessions: [],
  currentSessionId: null,
  messages: {},
  executions: {},
  uiRequests: {},
  packages: [],
  // Home stays the full conversation column. 投放 opens the board;
  // the browser panel opens only when a Facebook reading needs it.
  workspacePanel: null,
  computerUseStates: {},
  computerUseAutoOpened: {},
  activeRightTab: 'files',
  officeEditHandoff: null,
  officeWorkbookOpen: false,
  officeWorkbookDirty: false,
  officeWorkbookSnapshot: null,
  officeWorkbookRevision: 0,
  selectedFile: null,
  previewContent: null,
  checkpointUnavailable: {},
  checkpointsBySession: {},
  preUndoByTurnCheckpoint: {},
  gitInfoVersion: 0,
  cliAvailable: null,
  setupComplete: null,
  installStatus: { type: 'idle' },
  models: [],
  modelConfig: null,
  busy: {},
  queuedMessages: {},
  queuePauseReasons: {},
  queueDispatching: {},
  steeringQueuedIds: {},
  sessionErrors: {},
  compacting: {},
  sessionPreviews: {},
  transcriptHydrating: {},
  transcriptUnavailable: {},
  pendingDeleteLiveIds: {},
  resumeRecencySeeds: {},
  stats: {},
  pinnedSessionIds: [],
  sessionRecords: [],
  archivedSessionIds: [],
  lockedSessionIds: [],
  sessionLocksLoaded: false,
  pendingSessionLocks: [],
  unreadSessionIds: {},
  composerPrefill: null,
  composerAutosend: false,
  boardReadingLaunch: null,
  composerDrafts: {},
  recentProjects: [],
  recentWorkspaces: [],
  historyLoading: false,
  globalHistory: [],
  pendingOpenHistory: null,
  scheduledTasks: [],
  runtimeOverview: null,
  runtimeModels: [],
  runtimeModelCatalog: [],
  sessionThinking: {},
  sessionModelVersion: {},
  loginState: { status: 'idle' },
  pendingModel: null,
  pendingThinking: null,

  setTheme: (theme) => {
    // 手动选深/浅 = 放弃跟随系统（source 切回 manual，监听摘除）。
    if (get().themeSource !== 'manual') get().setThemeSource('manual')
    set({ theme })
    document.documentElement.classList.toggle('dark', theme === 'dark')
    window.electronAPI.setStore('theme', theme)
  },
  // 跟随系统：system 时监听系统深浅色，解析成实际主题走 setTheme（窗口底色
  // 由 main 的 applyWindowTheme 经同一 store 键同步）。手动选深/浅会切回 manual。
  setThemeSource: (source) => {
    const media = window.matchMedia?.('(prefers-color-scheme: dark)')
    const mediaRef = themeMediaRef
    if (mediaRef) {
      mediaRef.removeListener(onSystemThemeChanged)
      themeMediaRef = null
    }
    set({ themeSource: source })
    window.electronAPI.setStore('themeSource', source)
    if (source === 'system' && media) {
      themeMediaRef = media
      media.addEventListener('change', onSystemThemeChanged)
      onSystemThemeChanged()
    }
  },
  setLanguage: (language) => {
    set({ language })
    document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en'
    window.electronAPI.setStore('language', language)
  },
  setComposerSendMagnetism: (value) => {
    set({ composerSendMagnetism: value })
    void window.electronAPI.setStore('composerSendMagnetism', value)
  },
  setThinkingAutoExpand: (value) => {
    set({ thinkingAutoExpand: value })
    window.electronAPI.setStore('thinkingAutoExpand', value)
  },
  setThinkingCollapseTiming: (value) => {
    set({ thinkingCollapseTiming: value })
    window.electronAPI.setStore('thinkingCollapseTiming', value)
  },
  setPermissionMode: (permissionMode) => {
    set({ permissionMode })
    window.electronAPI.setStore('permissionMode', permissionMode)
  },
  setCurrentWorkspace: (grant, options) =>
    set((state) => {
      if (!grant) return {
        currentWorkspace: null,
        currentSessionId: null
      }
      // The MRU stores the grant's canonical realPath — that is what Main
      // persists for sessions (session.cwd), so display-spelling variants of
      // the same folder can't produce duplicate entries or orphan groups.
      const realPath = grant.realPath
      const recentProjects = [
        realPath,
        ...state.recentProjects.filter((p) => p !== realPath)
      ].slice(0, 10)
      // Grant ids are ephemeral. Workspace scope follows canonical realPath,
      // so re-activating the same project does not discard its current chat.
      const workspaceChanged = state.currentWorkspace?.realPath !== realPath
      // preserveSession: the caller is mid-navigation and will select the
      // target conversation right after this. Keeping the current session
      // visible across the workspace swap avoids the new-chat flash (and the
      // stuck-on-new-chat failure mode when the navigation is superseded) —
      // 切换期间永远不经过空状态（学 dsh/kimi：旧内容保持到新内容就绪）。
      const clearSession = workspaceChanged && !options?.preserveSession
      return {
        currentWorkspace: grant,
        recentProjects,
        ...(clearSession ? { currentSessionId: null } : {})
      }
    }),
  activateRecentWorkspace: async (recentId, navigationIntent = beginNavigationIntent()) => {
    const grant = await window.electronAPI.activateRecentWorkspace(recentId)
    if (!isCurrentNavigationIntent(navigationIntent)) return
    if (grant) {
      get().setCurrentWorkspace(grant)
    } else {
      // Main revalidates and prunes stale entries. Refresh the descriptor list
      // instead of attempting to remove a renderer-supplied path locally.
      const workspaces = await window.electronAPI.listRecentWorkspaces()
      if (!isCurrentNavigationIntent(navigationIntent)) return
      set((state) => {
        const active = state.currentWorkspace
        const isCurrent = active !== null && !workspaces.some((entry) => entry.displayPath === active.realPath)
        return {
          recentWorkspaces: workspaces,
          recentProjects: workspaces.map((entry) => entry.displayPath),
          ...(isCurrent ? { currentWorkspace: null } : {})
        }
      })
    }
  },
  selectWorkspace: async () => {
    const intent = beginNavigationIntent()
    const grant = await window.electronAPI.selectWorkspace()
    if (grant && isCurrentNavigationIntent(intent)) {
      get().setCurrentWorkspace(grant)
      get().setRecentWorkspaces(await window.electronAPI.listRecentWorkspaces())
    }
  },
  createProjectWorkspace: async (name) => {
    const intent = beginNavigationIntent()
    const grant = await window.electronAPI.createProjectWorkspace(name)
    if (!grant || !isCurrentNavigationIntent(intent)) return false
    get().setCurrentWorkspace(grant)
    get().setRecentWorkspaces(await window.electronAPI.listRecentWorkspaces())
    return true
  },
  selectDefaultWorkspace: async (intent = beginNavigationIntent()) => {
    const grant = await window.electronAPI.getDefaultWorkspace()
    if (grant && isCurrentNavigationIntent(intent)) {
      get().setCurrentWorkspace(grant)
      get().setRecentWorkspaces(await window.electronAPI.listRecentWorkspaces())
    }
  },
  setSessions: (sessions, moved) =>
    set((state) => {
      // Prune pin/unread entries of sessions that no longer exist. Archived
      // ids are deliberately NOT pruned here: they are durable uuids (plus a
      // live-id fallback) and must survive the live list changing — archiving
      // a live session kills it, and its durable row only resurfaces a moment
      // later through the history scans.
      const ids = new Set(sessions.map((s) => s.id))
      const pinnedSessionIds = state.pinnedSessionIds.filter((id) => ids.has(id))
      if (pinnedSessionIds.length !== state.pinnedSessionIds.length) {
        window.electronAPI.setStore('pinnedSessionIds', pinnedSessionIds)
      }
      const unreadSessionIds = Object.fromEntries(
        Object.entries(state.unreadSessionIds).filter(([id]) => ids.has(id))
      )
      let drafts = state.composerDrafts
      if (moved) {
        const durableKey = historyComposerDraftKey(moved.uuid)
        const activeId = state.currentSessionId
        const sourceId = activeId && moved.retiredIds.has(activeId) && drafts[activeId]
          ? activeId
          : Array.from(moved.retiredIds).find(id => drafts[id])
        if (sourceId && !drafts[durableKey]) drafts = migrateComposerDraft(drafts, sourceId, durableKey)
      }
      const composerDrafts = pruneComposerDrafts(drafts, ids)
      if (composerDrafts !== drafts) {
        for (const key of Object.keys(drafts)) {
          if (!(key in composerDrafts)) queueComposerDraftChange(key, null)
        }
      }
      return {
        sessions,
        sessionRecords: removeLiveSessionRecords(state.sessionRecords, ids),
        pinnedSessionIds,
        unreadSessionIds,
        composerDrafts
      }
    }),
  registerSessions: (sessions) => {
    for (const session of sessions) get().addSession(session, false)
  },
  addSession: (session, select = true) => {
    let changed = false
    set((state) => {
      const previous = state.sessions.find((item) => item.id === session.id)
      // Main's live registry re-reports externally-created sessions (Feishu)
      // without their origin metadata. Keep the registered origin, readonly
      // marker and display title so the row never downgrades to the bare
      // project-dir title Main spawns these sessions with.
      const merged =
        previous?.origin && !session.origin
          ? { ...session, origin: previous.origin, remoteReadonly: previous.remoteReadonly, title: previous.title }
          : session
      // Main re-reports running sessions with the bare project-dir title on
      // every registry refresh. A title the user can already read (history
      // resume, auto-naming, rename) must never silently degrade back to that
      // default, or every sidebar row collapses into the same project name.
      const defaultTitle = basename(merged.cwd) || merged.cwd
      const title =
        merged !== session
          ? merged.title
          : previous &&
              previous.title.trim() &&
              previous.title !== defaultTitle &&
              (!merged.title.trim() || merged.title === defaultTitle)
            ? previous.title
            : merged.title
      // Main's registry re-reports don't carry renderer-owned fields — keep
      // the activity time or every push would reset recency to createdAt.
      const guarded = {
        ...merged,
        ...(previous?.readonly === true ? { readonly: true } : {}),
        nativePermissionMode: merged.nativePermissionMode ?? previous?.nativePermissionMode,
        nativePermissionMutable: merged.nativePermissionMutable ?? previous?.nativePermissionMutable,
        draftSessionUuid: merged.draftSessionUuid ?? previous?.draftSessionUuid,
        title,
        titleSource: merged.titleSource ?? previous?.titleSource,
        titleRevision: merged.titleRevision ?? previous?.titleRevision,
        lastActivityAt:
          previous?.lastActivityAt ??
          state.resumeRecencySeeds[sessionFileUuid(merged.resumeFrom ?? merged.sessionFile) ?? ''] ??
          merged.lastActivityAt,
      }
      const same =
        previous &&
        previous.cwd === guarded.cwd &&
        previous.title === guarded.title &&
        previous.titleSource === guarded.titleSource &&
        previous.titleRevision === guarded.titleRevision &&
        previous.createdAt === guarded.createdAt &&
        previous.status === guarded.status &&
        previous.resumeFrom === guarded.resumeFrom &&
        previous.sessionFile === guarded.sessionFile &&
        previous.resumedHistoryId === guarded.resumedHistoryId &&
        previous.draftSessionUuid === guarded.draftSessionUuid &&
        previous.origin === guarded.origin &&
        previous.remoteReadonly === guarded.remoteReadonly &&
        previous.readonly === guarded.readonly &&
        previous.nativePermissionMode === guarded.nativePermissionMode &&
        previous.nativePermissionMutable === guarded.nativePermissionMutable &&
        previous.lastActivityAt === guarded.lastActivityAt
      const nextCurrentSessionId = select ? guarded.id : state.currentSessionId
      if (same && nextCurrentSessionId === state.currentSessionId) return state
      changed = true
      return {
        sessions: [guarded, ...state.sessions.filter((item) => item.id !== guarded.id)],
        sessionRecords: upsertLiveSessionRecord(state.sessionRecords, guarded),
        composerDrafts: migrateComposerDraft(
          state.composerDrafts, previous ? sessionComposerDraftKey(previous) : guarded.id, sessionComposerDraftKey(guarded)
        ),
        currentSessionId: nextCurrentSessionId
      }
    })
    if (!changed) return
    // Backfill the on-disk session file for newly-created sessions. A resumed
    // session carries an opaque history id instead, so Main never has to send
    // its durable transcript path back across preload.
    if (!session.resumeFrom && !session.sessionFile && !session.resumedHistoryId) {
      void get().refreshComposerDraftIdentity(session.id)
    }
    // Hydrate the (possibly already-running) subagent roster.
    void get().hydrateSubagents(session.id)
  },
  setSessionNativePermission: (sessionId, mode) => set((state) => {
    const session = state.sessions.find((item) => item.id === sessionId)
    if (!session?.nativePermissionMutable || session.nativePermissionMode === mode) return state
    return { sessions: state.sessions.map((item) => item.id === sessionId ? { ...item, nativePermissionMode: mode } : item) }
  }),
  registerExternalSession: (descriptor) => {
    if (!descriptor || typeof descriptor.sessionId !== 'string' || !descriptor.sessionId) return
    set((state) => {
      const previous = state.sessions.find((s) => s.id === descriptor.sessionId)
      const defaultTitle = basename(descriptor.workspacePath) || descriptor.workspacePath
      // suggestedTitle only fills a missing/default title; a rename (user or
      // maybeNameSession) wins and is never overridden by later descriptors.
      const title =
        previous?.title && previous.title.trim() && previous.title !== defaultTitle
          ? previous.title
          : descriptor.suggestedTitle?.trim() || defaultTitle
      const session: Session = {
        id: descriptor.sessionId,
        cwd: descriptor.workspacePath,
        title,
        createdAt: previous?.createdAt || descriptor.createdAt || Date.now(),
        status: previous?.status ?? 'idle',
        origin: descriptor.origin,
        // Only Feishu rows are remote-readonly; task rows run with the user's
        // own default permission profile.
        remoteReadonly: descriptor.origin === 'feishu',
        ...(previous?.readonly === true ? { readonly: true } : {}),
        nativePermissionMode: previous?.nativePermissionMode,
        nativePermissionMutable: previous?.nativePermissionMutable,
        ...(previous?.resumeFrom ? { resumeFrom: previous.resumeFrom } : {}),
        ...(previous?.sessionFile ? { sessionFile: previous.sessionFile } : {}),
        ...(previous?.resumedHistoryId ? { resumedHistoryId: previous.resumedHistoryId } : {}),
        ...(previous?.draftSessionUuid ? { draftSessionUuid: previous.draftSessionUuid } : {})
      }
      const same =
        previous &&
        previous.cwd === session.cwd &&
        previous.title === session.title &&
        previous.createdAt === session.createdAt &&
        previous.status === session.status &&
        previous.origin === session.origin &&
        previous.remoteReadonly === session.remoteReadonly &&
        previous.readonly === session.readonly &&
        previous.resumeFrom === session.resumeFrom &&
        previous.sessionFile === session.sessionFile &&
        previous.resumedHistoryId === session.resumedHistoryId
      // Idempotent: a repeated descriptor (channel resume on a later message)
      // must not reorder the list or re-render every row.
      if (same) return state
      return {
        sessions: [session, ...state.sessions.filter((s) => s.id !== session.id)],
        sessionRecords: upsertLiveSessionRecord(state.sessionRecords, session)
      }
    })
    // Same durable-file backfill addSession performs: the archive/delete uuid
    // sweep needs the record linked to the session file.
    if (!get().sessions.find((s) => s.id === descriptor.sessionId)?.sessionFile) {
      void get().refreshComposerDraftIdentity(descriptor.sessionId)
    }
    void get().hydrateSubagents(descriptor.sessionId)
  },
  setSessionFile: (sessionId, sessionFile, draftSessionUuid) =>
    set((state) => {
      const current = state.sessions.find((session) => session.id === sessionId)
      if (!current || (current.sessionFile === sessionFile && (!draftSessionUuid || draftSessionUuid === current.draftSessionUuid))) return state
      const session = { ...current, sessionFile, draftSessionUuid: draftSessionUuid ?? current.draftSessionUuid }
      return {
        sessions: state.sessions.map((s) => (s.id === sessionId ? session : s)),
        sessionRecords: current.sessionFile === sessionFile ? state.sessionRecords : updateSessionRecordFile(state.sessionRecords, sessionId, sessionFile),
        composerDrafts: migrateComposerDraft(state.composerDrafts, sessionComposerDraftKey(current), sessionComposerDraftKey(session))
      }
    }),
  setCurrentSessionId: (currentSessionId, navigationIntent = beginNavigationIntent()) => {
    if (!isCurrentNavigationIntent(navigationIntent)) return
    // Re-attaching to a session re-hydrates its roster (reconcile any agents
    // that spawned while the user was elsewhere).
    if (currentSessionId) {
      void get().hydrateSubagents(currentSessionId)
      void get().ensureTranscript(currentSessionId)
    }
    set((state) => ({
      currentSessionId,
      // Selecting a session marks it read
      unreadSessionIds:
        currentSessionId && state.unreadSessionIds[currentSessionId]
          ? { ...state.unreadSessionIds, [currentSessionId]: false }
          : state.unreadSessionIds
    }))
  },
  setPendingOpenHistory: (target) => {
    set({ pendingOpenHistory: target })
  },
  /** Backfill missed history once while preserving streamed rows and allowing failed reads to retry. */
  ensureTranscript: async (sessionId) => {
    if (sessionId.startsWith('preview:') || transcriptBackfilled.has(sessionId) || get().transcriptHydrating[sessionId]) return
    const state = get()
    const session = state.sessions.find(item => item.id === sessionId)
    const existing = state.messages[sessionId]
    if (existing && !session?.origin && (existing.length > 0 || (!session?.resumeFrom && !session?.resumedHistoryId))) return

    set((current) => ({ transcriptHydrating: { ...current.transcriptHydrating, [sessionId]: true } }))
    const fetched = await window.electronAPI.sessionTranscript?.(sessionId).catch(() => null)
    if (Array.isArray(fetched)) transcriptBackfilled.add(sessionId)
    set((current) => {
      const hydrating = { ...current.transcriptHydrating }
      const unavailable = { ...current.transcriptUnavailable }
      delete hydrating[sessionId]
      if (Array.isArray(fetched)) delete unavailable[sessionId]
      else unavailable[sessionId] = true

      const existing = current.messages[sessionId] ?? []
      const merged = fetched?.length ? mergeTranscriptBackfill(fetched, existing) : existing
      return {
        transcriptHydrating: hydrating,
        transcriptUnavailable: unavailable,
        ...(merged === existing ? {} : { messages: { ...current.messages, [sessionId]: merged } })
      }
    })
  },
  hydrateSubagents: async (sessionId) => {
    const roster = await window.electronAPI.getSubagents(sessionId)
    if (roster === null) return
    set((state) => {
      const current = state.executions[sessionId] ?? emptyProjection(sessionId)
      const next = applyAgentRoster(current, roster)
      if (next === current) return state
      return { executions: { ...state.executions, [sessionId]: next } }
    })
  },
  applyHistoricalAgents: (sessionId, records) => {
    if (records.length === 0) return
    set((state) => {
      const current = state.executions[sessionId] ?? emptyProjection(sessionId)
      const next = applyHistoricalAgents(current, records)
      if (next === current) return state
      return { executions: { ...state.executions, [sessionId]: next } }
    })
  },
  recordSteer: (sessionId, text) => {
    set((state) => {
      const current = state.executions[sessionId]
      if (!current) return state
      const next = foldUserSteer(current, text)
      if (next === current) return state
      return { executions: { ...state.executions, [sessionId]: next } }
    })
  },
  addMessage: (sessionId, message) => set((state) => ({
    messages: {
      ...state.messages,
      [sessionId]: [...(state.messages[sessionId] || []), message]
    }
  })),
  updateMessage: (sessionId, messageId, patch) =>
    set((state) => ({
      messages: {
        ...state.messages,
        [sessionId]: (state.messages[sessionId] || []).map((m) =>
          m.id === messageId ? { ...m, ...patch } : m
        )
      }
    })),
  setMessages: (sessionId, messages) =>
    set((state) => ({ messages: { ...state.messages, [sessionId]: messages } })),
  appendMessageContent: (sessionId, content) => set((state) => ({
    messages: { ...state.messages, [sessionId]: applyContentDelta(state.messages[sessionId] || [], content) }
  })),
  appendThinking: (sessionId, delta) =>
    set((state) => ({
      messages: { ...state.messages, [sessionId]: applyThinkingDelta(state.messages[sessionId] || [], delta, Date.now()) }
    })),
  setSessionPreview: (previewId, preview) =>
    set((state) => ({ sessionPreviews: { ...state.sessionPreviews, [previewId]: preview } })),
  seedResumeRecency: (uuid, timestamp) =>
    set((state) => ({ resumeRecencySeeds: { ...state.resumeRecencySeeds, [uuid]: timestamp } })),
  clearSessionPreview: (previewId) =>
    set((state) => {
      if (!(previewId in state.sessionPreviews) && !state.messages[previewId]) return state
      const previews = { ...state.sessionPreviews }
      delete previews[previewId]
      const messages = { ...state.messages }
      delete messages[previewId]
      return { sessionPreviews: previews, messages }
    }),
  finalizeThinking: (sessionId) =>
    set((state) => {
      const list = state.messages[sessionId] || []
      const last = list[list.length - 1]
      if (!last || last.role !== 'assistant' || last.toolCall) return state
      if (!last.thinking || last.thinkingEndTs !== undefined) return state
      const updated = [...list]
      updated[updated.length - 1] = { ...last, thinkingEndTs: Date.now() }
      return { messages: { ...state.messages, [sessionId]: updated } }
    }),
  resolveUiRequest: (sessionId, requestId) =>
    set((state) => {
      const requests = state.uiRequests[sessionId] || []
      const index = requests.findIndex((request) => request.id === requestId)
      if (index === -1) return state
      // Remove one request only. Main prevents duplicate ids, but this keeps a
      // malformed upstream frame from clearing more than the user answered.
      return {
        uiRequests: {
          ...state.uiRequests,
          [sessionId]: [...requests.slice(0, index), ...requests.slice(index + 1)]
        }
      }
  }),
  setPackages: (packages) => set({ packages }),
  setWorkspacePanel: (workspacePanel) => set({ workspacePanel }),

  applyComputerUseEvent: (state) => set((current) => {
    const previous = current.computerUseStates[state.sessionId]
    // Late or reordered pushes must never overwrite a newer run/frame.
    if (previous && (state.runEpoch < previous.runEpoch ||
        (state.runEpoch === previous.runEpoch && state.seq <= previous.seq))) return current
    const active = state.phase === 'observing' || state.phase === 'acting'
    // Show the live surface once per run, and always for a handoff, without
    // hijacking an already-open browser/office workspace.
    const seen = current.computerUseAutoOpened[state.sessionId] ?? -1
    const shouldOpen = current.currentSessionId === state.sessionId &&
      Boolean(state.target) && (active || state.phase === 'handed_off') && seen < state.runEpoch
    return {
      computerUseStates: { ...current.computerUseStates, [state.sessionId]: state },
      ...(shouldOpen && {
        computerUseAutoOpened: { ...current.computerUseAutoOpened, [state.sessionId]: state.runEpoch },
        // Browser work is shown in the real browser workspace (the preview
        // pane would detach that view and block the agent's own actions).
        workspacePanel: current.workspacePanel ?? (state.target?.kind === 'browser'
          ? { kind: 'browser' as const }
          : { kind: 'computer' as const })
      })
    }
  }),
  setActiveRightTab: (activeRightTab) => set({ activeRightTab }),
  setOfficeEditHandoff: (officeEditHandoff) => set({ officeEditHandoff }),
  setOfficeWorkbookOpen: (officeWorkbookOpen) => set({ officeWorkbookOpen }),
  setOfficeWorkbookDirty: (officeWorkbookDirty) => set({ officeWorkbookDirty }),
  setOfficeWorkbookSnapshot: (officeWorkbookSnapshot) => set({ officeWorkbookSnapshot }),
  setOfficeWorkbookRevision: (officeWorkbookRevision) => set({ officeWorkbookRevision }),
  setSelectedFile: (selectedFile) => set({ selectedFile }),
  setPreviewContent: (previewContent) => set({ previewContent }),
  setCheckpointUnavailable: (sessionId, unavailable) =>
    set((state) =>
      state.checkpointUnavailable[sessionId] === unavailable
        ? state
        : { checkpointUnavailable: { ...state.checkpointUnavailable, [sessionId]: unavailable } }
    ),
  bumpGitInfoVersion: () => set((state) => ({ gitInfoVersion: state.gitInfoVersion + 1 })),
  loadCheckpoints: async (sessionId) => {
    const list = await window.electronAPI.checkpointList(sessionId)
    set((state) => {
      const existing = state.checkpointsBySession[sessionId]
      if (!existing || existing.length === 0) {
        // Keep the disk order untouched on a cold load.
        return { checkpointsBySession: { ...state.checkpointsBySession, [sessionId]: list } }
      }
      // A turn dispatched while the fetch was in flight appended a checkpoint
      // the disk list cannot contain yet — merge by id instead of clobbering.
      const merged = new Map<string, CheckpointInfo>()
      for (const entry of existing) merged.set(entry.id, entry)
      for (const entry of list) merged.set(entry.id, entry)
      const mergedList = [...merged.values()].sort((a, b) => a.createdAt - b.createdAt)
      const same =
        existing.length === mergedList.length &&
        existing.every((entry, i) => entry === mergedList[i])
      return same
        ? state
        : { checkpointsBySession: { ...state.checkpointsBySession, [sessionId]: mergedList } }
    })
  },
  createCheckpointForMessage: async (sessionId, msgIndex, text) => {
    if (get().checkpointUnavailable[sessionId] === true) return
    const info = await window.electronAPI.checkpointCreate(sessionId, msgIndex, text.slice(0, 80))
    get().setCheckpointUnavailable(sessionId, info === null)
    if (info) {
      set((state) => ({
        checkpointsBySession: {
          ...state.checkpointsBySession,
          [sessionId]: [...(state.checkpointsBySession[sessionId] ?? []), info]
        }
      }))
    }
  },
  setPreUndoForTurn: (turnCheckpointId, preUndoCheckpointId) =>
    set((state) => {
      const current = state.preUndoByTurnCheckpoint[turnCheckpointId]
      if (preUndoCheckpointId === null) {
        if (current === undefined) return state
        const next = { ...state.preUndoByTurnCheckpoint }
        delete next[turnCheckpointId]
        return { preUndoByTurnCheckpoint: next }
      }
      // A second undo replaces the target: every undo snapshots afresh, so the
      // newest pre-undo checkpoint is always the right redo target.
      if (current === preUndoCheckpointId) return state
      return {
        preUndoByTurnCheckpoint: {
          ...state.preUndoByTurnCheckpoint,
          [turnCheckpointId]: preUndoCheckpointId
        }
      }
    }),
  setCliAvailable: (cliAvailable) => set({ cliAvailable }),
  // Same-value writes are no-ops: repeated `working`/`idle` status events for
  // a session must not replace the busy map (a new identity would re-render
  // every Sidebar row subscriber) while a turn streams.
  setBusy: (sessionId, busy) =>
    set((state) =>
      state.busy[sessionId] === busy ? state : { busy: { ...state.busy, [sessionId]: busy } }
    ),
  setSessionError: (sessionId, key) =>
    set((state) => {
      const next = key ?? undefined
      if (state.sessionErrors[sessionId] === next) return state
      return { sessionErrors: { ...state.sessionErrors, [sessionId]: next } }
    }),
  clearSessionErrorIf: (sessionId, key) =>
    set((state) => {
      if (state.sessionErrors[sessionId] !== key) return state
      return { sessionErrors: { ...state.sessionErrors, [sessionId]: undefined } }
    }),
  enqueueQueuedMessage: (sessionId, message) =>
    set((state) => ({
      queuedMessages: {
        ...state.queuedMessages,
        [sessionId]: [...(state.queuedMessages[sessionId] || []), message]
      }
    })),
  removeQueuedMessage: (sessionId, id) =>
    set((state) => {
      if (state.queueDispatching[sessionId]?.id === id) return state
      const remaining = (state.queuedMessages[sessionId] || []).filter((m) => m.id !== id)
      return {
        queuedMessages: { ...state.queuedMessages, [sessionId]: remaining },
        ...(!remaining.length && state.queuePauseReasons[sessionId] !== 'closed'
          ? { queuePauseReasons: { ...state.queuePauseReasons, [sessionId]: undefined } }
          : {}),
        steeringQueuedIds: {
          ...state.steeringQueuedIds,
          [sessionId]: (state.steeringQueuedIds[sessionId] || []).filter((queuedId) => queuedId !== id)
        }
      }
    }),
  reserveQueuedMessage: (sessionId, id) => {
    const state = get()
    if (state.computerUseStates[sessionId]?.phase === 'handed_off' ||
        state.queuePauseReasons[sessionId] || state.queueDispatching[sessionId]?.id === id) return false
    if (!(state.queuedMessages[sessionId] || []).some((message) => message.id === id)) return false
    const reserved = state.steeringQueuedIds[sessionId] || []
    if (reserved.includes(id)) return false
    set((current) => ({
      steeringQueuedIds: {
        ...current.steeringQueuedIds,
        [sessionId]: [...(current.steeringQueuedIds[sessionId] || []), id]
      }
    }))
    return true
  },
  releaseQueuedMessage: (sessionId, id) =>
    set((state) => ({
      steeringQueuedIds: {
        ...state.steeringQueuedIds,
        [sessionId]: (state.steeringQueuedIds[sessionId] || []).filter((queuedId) => queuedId !== id)
      }
    })),
  drainQueuedMessage: (sessionId) => {
    const state = get()
    const next = state.queuedMessages[sessionId]?.[0]
    if (!next || state.busy[sessionId] || state.queuePauseReasons[sessionId] || state.queueDispatching[sessionId] ||
      state.computerUseStates[sessionId]?.phase === 'handed_off' ||
      state.steeringQueuedIds[sessionId]?.includes(next.id)) return false
    set((current) => ({
      busy: { ...current.busy, [sessionId]: true },
      queueDispatching: { ...current.queueDispatching, [sessionId]: { id: next.id, phase: 'checkpoint' } }
    }))
    void (async () => {
      // Keep the queue head while snapshotting the pre-edit workspace. Stop
      // or closure can pause the queue before any prompt is delivered.
      let checkpointFailed = false
      try {
        await get().createCheckpointForMessage(sessionId, get().messages[sessionId]?.length ?? 0, next.text)
      } catch { checkpointFailed = true }
      if (get().queueDispatching[sessionId]?.id !== next.id) return
      if (get().queuePauseReasons[sessionId] || get().computerUseStates[sessionId]?.phase === 'handed_off') {
        set((current) => ({
          busy: { ...current.busy, [sessionId]: false },
          queueDispatching: { ...current.queueDispatching, [sessionId]: undefined }
        }))
        return
      }

      const bubbleId = crypto.randomUUID()
      get().addMessage(sessionId, {
        id: bubbleId,
        role: 'user',
        kind: 'prompt',
        content: next.text,
        images: next.images?.map(({ data, mimeType }) => ({ data, mimeType }))
      })
      set((current) => ({ queueDispatching: { ...current.queueDispatching, [sessionId]: { id: next.id, phase: 'sending' } } }))
      const snapshot = captureSessionSnapshot(sessionId)
      let sent: boolean | null = null
      try { sent = await window.electronAPI.sendMessage(sessionId, next.text, next.images) } catch { /* A lost ACK can mean the prompt ran. */ }
      if (get().queueDispatching[sessionId]?.id !== next.id) return

      if (sent === true) {
        set((current) => ({ queueDispatching: { ...current.queueDispatching, [sessionId]: undefined } }))
        get().removeQueuedMessage(sessionId, next.id)
        get().clearSessionErrorIf(sessionId, 'chat.steerQueueFailed')
        get().clearSessionErrorIf(sessionId, 'chat.sendFailed')
        get().clearSessionErrorIf(sessionId, 'chat.queueDeliveryUnknown')
        if (checkpointFailed && !get().sessionErrors[sessionId]) get().setSessionError(sessionId, 'chat.checkpointFailed')
        get().touchSession(sessionId)
        void snapshot.then((snap) => get().updateMessage(sessionId, bubbleId, {
          runtimeModel: snap.modelSelector,
          runtimeThinking: snap.thinkingLevel
        }))
        void get().maybeNameSession(sessionId)
        // A terminal status can arrive before IPC resolves, e.g. a local
        // command. In that case this ACK releases the next FIFO slot.
        if (!get().busy[sessionId]) get().drainQueuedMessage(sessionId)
      } else {
        const reason = sent === null ? 'unknown' : 'failed'
        set((current) => ({
          busy: { ...current.busy, [sessionId]: current.queueDispatching[sessionId]?.runtimeStarted ? current.busy[sessionId] : false },
          queueDispatching: { ...current.queueDispatching, [sessionId]: undefined },
          queuePauseReasons: {
            ...current.queuePauseReasons,
            [sessionId]: reason === 'unknown' ? reason : current.queuePauseReasons[sessionId] ?? reason
          },
          // A lost ACK (sent === null) may still mean the prompt RUNS — keep
          // the user bubble and flag it, exactly like the direct-send path,
          // instead of deleting it and orphaning the streamed reply.
          messages: { ...current.messages, [sessionId]: sent === null
            ? (current.messages[sessionId] ?? []).map((message) => message.id === bubbleId ? { ...message, deliveryUnknown: true } : message)
            : (current.messages[sessionId] ?? []).filter((message) => message.id !== bubbleId) }
        }))
        if (get().sessionErrors[sessionId] !== 'chat.sessionDead') {
          get().setSessionError(sessionId, sent === null ? 'chat.queueDeliveryUnknown' : 'chat.sendFailed')
        }
      }
    })()
    return true
  },
  pauseQueuedMessages: (sessionId, reason) => set((state) => {
    if (!state.queuedMessages[sessionId]?.length || state.queuePauseReasons[sessionId] === 'unknown' || state.queuePauseReasons[sessionId] === 'closed') return state
    return { queuePauseReasons: { ...state.queuePauseReasons, [sessionId]: reason } }
  }),
  resumeQueuedMessages: (sessionId) => {
    const state = get()
    const first = state.queuedMessages[sessionId]?.[0]
    if (!first || state.busy[sessionId] || state.queueDispatching[sessionId] || state.queuePauseReasons[sessionId] === 'closed' ||
      state.computerUseStates[sessionId]?.phase === 'handed_off' || state.steeringQueuedIds[sessionId]?.includes(first.id) || state.sessions.find((session) => session.id === sessionId)?.status === 'error') return false
    set((current) => ({ queuePauseReasons: { ...current.queuePauseReasons, [sessionId]: undefined } }))
    return get().drainQueuedMessage(sessionId)
  },
  moveClosedQueue: (from, to) => {
    const state = get()
    const source = state.sessions.find((session) => session.id === from)
    const target = state.sessions.find((session) => session.id === to)
    const parked = state.queuedMessages[from]
    if (!parked?.length || from === to || !source || !target || source.cwd !== target.cwd || target.status === 'error' ||
      state.queueDispatching[from] || state.queueDispatching[to] || state.queuedMessages[to]?.length ||
      (state.queuePauseReasons[from] !== 'closed' && source.status !== 'error')) return false
    set((current) => ({
      queuedMessages: { ...current.queuedMessages, [from]: [], [to]: parked },
      queuePauseReasons: { ...current.queuePauseReasons, [from]: undefined, [to]: current.queuePauseReasons[from] === 'unknown' ? 'unknown' : 'stopped' }
    }))
    return true
  },
  setCompacting: (sessionId, compacting) =>
    set((state) =>
      state.compacting[sessionId] === compacting
        ? state
        : { compacting: { ...state.compacting, [sessionId]: compacting } }
    ),
  setStats: (sessionId, stats) =>
    set((state) => ({ stats: { ...state.stats, [sessionId]: stats } })),
  setPinnedSessionIds: (pinnedSessionIds) => set({ pinnedSessionIds }),
  togglePinSession: (sessionId) =>
    set((state) => {
      const pinnedSessionIds = state.pinnedSessionIds.includes(sessionId)
        ? state.pinnedSessionIds.filter((id) => id !== sessionId)
        : [...state.pinnedSessionIds, sessionId]
      window.electronAPI.setStore('pinnedSessionIds', pinnedSessionIds)
      return { pinnedSessionIds }
    }),
  setArchivedSessionIds: (archivedSessionIds) => set({ archivedSessionIds }),
  // The key is the session's durable identity — its uuid when the registry
  // knows one, else the live runtime id — so an archive outlives the process.
  setSessionArchived: (sessionId, archived) =>
    set((state) => {
      const archivedSessionIds = archived
        ? [...state.archivedSessionIds.filter((id) => id !== sessionId), sessionId]
        : state.archivedSessionIds.filter((id) => id !== sessionId)
      window.electronAPI.setStore('archivedSessionIds', archivedSessionIds)
      return { archivedSessionIds }
    }),
  loadSessionLocks: () => {
    if (get().sessionLocksLoaded) return Promise.resolve(true)
    if (!sessionLockHydration) {
      sessionLockHydration = Promise.resolve().then(async () => {
        const ids = await window.electronAPI.getStore('lockedSessionIds')
        if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) return false
        set({ lockedSessionIds: ids, sessionLocksLoaded: true })
        return true
      }).catch(() => false).finally(() => { sessionLockHydration = null })
    }
    return sessionLockHydration
  },
  setSessionLocked: async (uuid, locked) => {
    if (get().pendingSessionLocks.includes(uuid)) return 'pending'
    set(state => ({ pendingSessionLocks: [...state.pendingSessionLocks, uuid] }))
    try {
      // A slow startup snapshot must be adopted before any lock is written.
      if (!await get().loadSessionLocks()) return 'failed'
      if (await window.electronAPI.setSessionLocked(uuid, locked) !== true) return 'failed'
      set(state => {
        const ids = state.lockedSessionIds.filter(id => id !== uuid)
        return { lockedSessionIds: locked ? [...ids, uuid] : ids }
      })
      return 'saved'
    } catch {
      return 'failed'
    } finally {
      set(state => ({ pendingSessionLocks: state.pendingSessionLocks.filter(id => id !== uuid) }))
    }
  },
  markSessionUnread: (sessionId) =>
    set((state) =>
      state.unreadSessionIds[sessionId] === true
        ? state
        : { unreadSessionIds: { ...state.unreadSessionIds, [sessionId]: true } }
    ),
  setComposerPrefill: (composerPrefill) => set({ composerPrefill }),
  setComposerAutosend: (composerAutosend) => set({ composerAutosend }),
  setBoardReadingLaunch: (boardReadingLaunch) => set({ boardReadingLaunch }),
  setComposerDraft: (sessionId, draft) =>
    set((state) => {
      const key = draftKey(state.sessions, sessionId)
      draftVersions.set(sessionId, (draftVersions.get(sessionId) ?? 0) + 1)
      queueComposerDraftChange(key, draftHasContent(draft) ? draft : null)
      return { composerDrafts: setComposerDraft(state.composerDrafts, key, draft) }
    }),
  clearComposerDraft: (sessionId) =>
    set((state) => {
      const key = draftKey(state.sessions, sessionId)
      draftVersions.set(sessionId, (draftVersions.get(sessionId) ?? 0) + 1)
      queueComposerDraftChange(key, null)
      return { composerDrafts: clearComposerDraft(state.composerDrafts, key) }
    }),
  getComposerDraftVersion: (sessionId) => draftVersions.get(sessionId) ?? 0,
  refreshComposerDraftIdentity: async (sessionId) => {
    const state = await window.electronAPI.getSessionState?.(sessionId)?.catch(() => null)
    if (state?.sessionFile) get().setSessionFile(sessionId, state.sessionFile, state.draftSessionUuid)
  },
  hydrateComposerDrafts: () => draftHydration ??= (async () => {
    try {
      const stored = await window.electronAPI.getComposerDrafts?.()
      if (!stored || typeof stored !== 'object') return
      set((state) => {
        const original = Object.fromEntries(Object.entries(stored).filter(([key]) => !draftHydrationEdits.has(key)))
        let merged = { ...original, ...state.composerDrafts }
        for (const session of state.sessions) {
          const key = sessionComposerDraftKey(session)
          if (merged[session.id] && !merged[key] && !draftHydrationEdits.has(key)) {
            merged = migrateComposerDraft(merged, session.id, key)
          }
        }
        return { composerDrafts: merged }
      })
    } catch {
      // Local drafts remain available for the current window.
    } finally {
      draftsHydrated = true
      draftHydrationEdits.clear()
    }
  })(),
  setRecentProjects: (recentProjects) => set({ recentProjects }),
  setRecentWorkspaces: (recentWorkspaces) =>
    set({
      recentWorkspaces,
      recentProjects: recentWorkspaces.map((entry) => entry.displayPath)
    }),
  removeRecentProject: (displayPath) => {
    void window.electronAPI.removeRecentWorkspace(displayPath)
    set((state) => ({
      recentWorkspaces: state.recentWorkspaces.filter((entry) => entry.displayPath !== displayPath),
      recentProjects: state.recentProjects.filter((entry) => entry !== displayPath)
    }))
  },
  setScheduledTasks: (scheduledTasks) => set({ scheduledTasks }),
  loadAllHistorySessions: async () => {
    // Read-only metadata scan of the runtime's own session storage. This is
    // what makes the sidebar survive restarts: the live registry is in-memory
    // only, the durable files are not.
    const epoch = ++globalHistoryReadEpoch
    try {
      const rows = await window.electronAPI.listAllSessionHistory()
      if (epoch === globalHistoryReadEpoch) set({ globalHistory: Array.isArray(rows) ? rows.filter(row => !deletedHistoryUuids.has(row.uuid)) : [] })
    } catch {
      // Keep the previous list on failure — an empty sidebar reads as data loss.
    }
  },
  loadHistorySessions: async (grantId, options) => {
    if (!options?.refresh && grantId && scopedHistoryInFlight?.grantId === grantId && scopedHistoryInFlight.epoch === scopedHistoryReadEpoch) return scopedHistoryInFlight.promise
    const epoch = ++scopedHistoryReadEpoch
    if (!grantId) {
      scopedHistoryInFlight = null
      set({ historyLoading: false })
      return
    }
    const pending = (async () => {
      set({ historyLoading: true })
      try {
        const list = await window.electronAPI.listSessionHistory(grantId)
        if (epoch === scopedHistoryReadEpoch && get().currentWorkspace?.id === grantId) {
          const workspaceRealPath = get().currentWorkspace?.realPath
          set((state) => ({
            sessionRecords: workspaceRealPath
              ? replaceHistoricalSessionRecords(state.sessionRecords, workspaceRealPath, list.filter(row => !deletedHistoryUuids.has(row.uuid)))
              : state.sessionRecords,
            historyLoading: false
          }))
        }
      } catch {
        if (epoch === scopedHistoryReadEpoch && get().currentWorkspace?.id === grantId) set({ historyLoading: false })
      }
    })()
    scopedHistoryInFlight = { grantId, epoch, promise: pending }
    try { await pending }
    finally { if (scopedHistoryInFlight?.epoch === epoch) scopedHistoryInFlight = null }
  },
  removeHistorySession: (historyId) =>
    set((state) => ({
      sessionRecords: removeHistoryRecord(state.sessionRecords, historyId)
    })),
  hideLiveSessionPendingDelete: (sessionId) =>
    set((state) => (state.pendingDeleteLiveIds[sessionId] ? state : { pendingDeleteLiveIds: { ...state.pendingDeleteLiveIds, [sessionId]: true } })),
  revealLiveSessionPendingDelete: (sessionId) =>
    set((state) => {
      if (!state.pendingDeleteLiveIds[sessionId]) return state
      const next = { ...state.pendingDeleteLiveIds }
      delete next[sessionId]
      return { pendingDeleteLiveIds: next }
    }),
  hideSessionPendingDelete: (uuid) => {
    if (!uuid) return
    // The loaders already filter by this set, so the hide survives the
    // rescans that a sibling deletion's finalize triggers.
    deletedHistoryUuids.add(uuid)
    set((state) => ({
      sessionRecords: purgeHistoryUuid(state.sessionRecords, uuid),
      globalHistory: state.globalHistory.filter((row) => row.uuid !== uuid)
    }))
  },
  revealSessionPendingDelete: (uuid) => {
    if (!uuid) return
    deletedHistoryUuids.delete(uuid)
  },
  purgeDeletedSession: (uuid) => {
    deletedHistoryUuids.add(uuid)
    globalHistoryReadEpoch += 1
    const key = historyComposerDraftKey(uuid)
    queueComposerDraftChange(key, null)
    set((state) => ({
      sessionRecords: purgeHistoryUuid(state.sessionRecords, uuid),
      composerDrafts: clearComposerDraft(state.composerDrafts, key),
      globalHistory: state.globalHistory.filter((row) => row.uuid !== uuid),
      // A deleted session cannot stay archived: drop its durable key so the
      // list never keeps a hidden entry nothing can restore.
      archivedSessionIds: state.archivedSessionIds.filter((id) => id !== uuid)
    }))
  },
  setSessionTitle: (sessionId, title) =>
    set((state) => {
      const current = state.sessions.find((session) => session.id === sessionId)
      if (!current || (current.title === title && current.titleSource === 'manual')) return state
      return {
        sessions: state.sessions.map((s) => (s.id === sessionId ? { ...s, title, titleSource: 'manual' as const } : s)),
        sessionRecords: updateSessionRecordTitle(state.sessionRecords, sessionId, title)
      }
    }),
  touchSession: (sessionId) =>
    set((state) => {
      const current = state.sessions.find((session) => session.id === sessionId)
      if (!current) return state
      return {
        // 活动即浮顶：当前对话与后台对话都立即刷新 recency（Kimi/ChatGPT 行为）。
        sessions: state.sessions.map((s) => s.id !== sessionId ? s : { ...s, lastActivityAt: Date.now() })
      }
    }),
  maybeNameSession: async (sessionId) => {
    const state = get()
    const session = state.sessions.find((s) => s.id === sessionId)
    if (!session) return
    const projectName = basename(session.cwd)
    const title = session.title
    if (session.titleSource === 'manual') return
    if (title.trim() && title !== projectName && title !== 'Untitled') return
    // First-send fallback is synchronous. The current conversation model
    // refines the topic through Main's title_changed events in the same turn.
    const firstUser = (state.messages[sessionId] || []).find((m) => m.role === 'user')
    const source = typeof firstUser?.content === 'string' ? firstUser.content : ''
    if (!firstUser) return
    const name = summarizePromptTitle(source, state.language === 'zh' ? '链接' : 'link') || (state.language === 'zh' ? '新对话' : 'New conversation')
    set((current) => ({
      sessions: current.sessions.map((item) => item.id === sessionId ? { ...item, title: name, titleSource: 'auto' as const } : item),
      sessionRecords: updateSessionRecordTitle(current.sessionRecords, sessionId, name)
    }))
    const result = await window.electronAPI.setSessionName(sessionId, name, { source: 'auto' }).catch(() => null)
    if (!result) {
      set((current) => {
        const live = current.sessions.find((item) => item.id === sessionId)
        if (!live || live.title !== name || live.titleSource !== 'auto' || live.titleRevision !== session.titleRevision) return current
        return {
          sessions: current.sessions.map((item) => item.id === sessionId ? { ...item, title: session.title, titleSource: session.titleSource } : item),
          sessionRecords: updateSessionRecordTitle(current.sessionRecords, sessionId, session.title)
        }
      })
      return
    }
    set((current) => {
      const live = current.sessions.find((item) => item.id === sessionId)
      if (!live || live.titleSource === 'manual' || (live.title !== name && live.title !== result.title) || (live.titleRevision ?? 0) > result.revision) return current
      return {
        sessions: current.sessions.map((item) => item.id === sessionId ? { ...item, title: result.title, titleSource: result.source, titleRevision: result.revision } : item),
        sessionRecords: updateSessionRecordTitle(current.sessionRecords, sessionId, result.title)
      }
    })
  },
  setSetupComplete: (setupComplete) => {
    set({ setupComplete })
    window.electronAPI.setStore('setupComplete', setupComplete)
  },
  setInstallStatus: (installStatus) => set({ installStatus }),

  loadRuntimeOverview: async (force = false) => {
    const requestGeneration = ++runtimeOverviewRequestGeneration
    const runtimeOverview = await window.electronAPI.runtimeOverview(force)
    if (requestGeneration === runtimeOverviewRequestGeneration) set({ runtimeOverview })
  },

  loadRuntimeModels: async () => {
    const requestGeneration = ++runtimeModelsRequestGeneration
    try {
      const runtimeModels = await window.electronAPI.runtimeListModels()
      if (requestGeneration === runtimeModelsRequestGeneration) set({ runtimeModels })
    } catch {
      // Keep the previous list — a transient IPC failure must not become an
      // unhandled rejection.
    }
  },

  loadRuntimeModelCatalog: async () => {
    try {
      const runtimeModelCatalog = await window.electronAPI.runtimeListModelCatalog()
      set({ runtimeModelCatalog })
    } catch {
      // Same as above: keep the previous catalog on failure.
    }
  },

  selectRuntimeDefaultModel: async (selector) => {
    const result = await window.electronAPI.runtimeSetDefaultModel(selector)
    await get().loadRuntimeOverview(true)
    return result
  },

  setRuntimeDefaultThinking: async (level) => {
    const result = await window.electronAPI.runtimeSetDefaultThinking(level)
    await get().loadRuntimeOverview(true)
    return result
  },

  setRuntimeMachineSkills: async (enabled) => {
    const result = await window.electronAPI.runtimeSetMachineSkills(enabled)
    await get().loadRuntimeOverview(true)
    return result
  },

  setRuntimeApiKey: async (providerId, key) => {
    const result = await window.electronAPI.authSetApiKey(providerId, key)
    await get().loadRuntimeOverview(true)
    return result
  },

  startLogin: async (providerId) => {
    return window.electronAPI.authStartLogin(providerId)
  },

  answerLogin: async (answer) => {
    return window.electronAPI.authAnswerLogin(answer)
  },

  cancelLogin: async () => {
    return window.electronAPI.authCancelLogin()
  },

  openLoginUrl: async (url) => {
    return window.electronAPI.authOpenLoginUrl(url)
  },

  logoutProvider: async (providerId) => {
    const result = await window.electronAPI.authLogout(providerId)
    await get().loadRuntimeOverview(true)
    return result
  },

  loadModelState: async () => {
    const [modelConfig, models] = await Promise.all([
      window.electronAPI.getModelConfig(),
      window.electronAPI.listModels()
    ])
    set({ modelConfig, models })
  },

  setCurrentSessionModel: async (provider, modelId) => {
    const sessionId = get().currentSessionId
    if (!sessionId || !provider || !modelId) return false
    const revision = ++chatChoiceRevision
    if (!await window.electronAPI.setSessionModel(sessionId, provider, modelId)) return false
    const model = `${provider}/${modelId}`
    const state = await window.electronAPI.getSessionState(sessionId).catch(() => null)
    if (revision === chatChoiceRevision) {
      const level = state?.autoThinking ? 'auto' : state?.thinkingLevel
      const thinking = level === 'auto' || SESSION_THINKING_LEVELS.some(item => item === level)
        ? level as SessionThinkingSelection
        : get().pendingThinking
      get().rememberChatPreferences({ model, thinking })
    }
    return true
  },

  setCurrentSessionThinking: async (level) => {
    const sessionId = get().currentSessionId
    if (!sessionId) return false
    const revision = ++chatChoiceRevision
    if (!await window.electronAPI.setThinkingLevel(sessionId, level)) return false
    const state = await window.electronAPI.getSessionState(sessionId).catch(() => null)
    if (revision === chatChoiceRevision) {
      const actual = state?.thinkingLevel
      const thinking = level !== 'auto' && SESSION_THINKING_LEVELS.some(item => item === actual)
        ? actual as SessionThinkingSelection : level
      get().rememberChatPreferences({ model: modelSelectorOf(state) ?? get().pendingModel, thinking })
    }
    return true
  },

  rememberChatPreferences: ({ model, thinking }) => {
    ++chatChoiceRevision
    set({ pendingModel: model, pendingThinking: thinking })
    void window.electronAPI.setStore?.('recentChatPreferences', { model, thinking })?.catch(() => {})
  },

  loadChatPreferences: async () => {
    const revision = chatChoiceRevision
    const choice = await window.electronAPI.getStore('recentChatPreferences').catch(() => null)
    if (revision !== chatChoiceRevision || !choice) return
    const { model, thinking } = choice
    set({
      pendingModel: typeof model === 'string' && model ? model : null,
      pendingThinking: thinking === 'auto' || SESSION_THINKING_LEVELS.some(item => item === thinking) ? thinking : null
    })
  },

  setPendingModel: (selector) => {
    const { pendingThinking, runtimeOverview, runtimeModels } = get()
    const model = runtimeModels.find(item => item.selector === selector)
    const options = sessionThinkingOptionsFor(runtimeOverview?.profile === 'legacy' ? 'legacy' : 'current', model)
    get().rememberChatPreferences({ model: selector, thinking: supportedSessionThinking(pendingThinking, options) })
  },

  setPendingThinking: (thinking) => get().rememberChatPreferences({ model: get().pendingModel, thinking }),

  getSessionOverrides: () => {
    const { pendingModel, pendingThinking, runtimeOverview, runtimeModels } = get()
    let thinking = pendingThinking
    if (thinking === 'off' && runtimeOverview?.profile === 'current') {
      const selector = parseModelSelector(pendingModel ?? runtimeOverview.modelState.defaultModel ?? '')?.modelSelector
      const model = runtimeModels.find(item => item.selector === selector)
      if (model?.thinkingRequired) thinking = supportedSessionThinking(thinking, sessionThinkingOptionsFor('current', model))
    }
    return {
      ...(pendingModel ? { modelSelector: pendingModel } : {}),
      ...(thinking ? { thinkingLevel: thinking } : {})
    }
  },

  applySessionEvent: (event) => {
    // Fold into the single execution projection first — the Agent Hub and
    // trajectory surfaces both derive from this one fold, never a copy each.
    set((state) => {
      const current = state.executions[event.sessionId] ?? emptyProjection(event.sessionId)
      const next = foldExecutionEvent(current, event)
      if (next === current) return state
      return { executions: { ...state.executions, [event.sessionId]: next } }
    })

    if (event.type === 'title_changed') {
      set((state) => {
        const current = state.sessions.find((session) => session.id === event.sessionId)
        if (!current || (current.titleRevision ?? 0) > event.revision || (current.titleSource === 'manual' && event.source === 'auto')) return state
        return {
          sessions: state.sessions.map((session) => session.id === event.sessionId ? { ...session, title: event.title, titleSource: event.source, titleRevision: event.revision } : session),
          sessionRecords: updateSessionRecordTitle(state.sessionRecords, event.sessionId, event.title)
        }
      })
    } else if (event.type === 'message') {
      if (event.role === 'user') {
        // Barrier: the user turn must land AFTER this frame's assistant tail.
        streamQueue.pushBarrier(event.sessionId, () => get().addMessage(event.sessionId, {
          id: crypto.randomUUID(),
          role: 'user',
          content: event.content
        }))
      } else if (event.role === 'system') {
        streamQueue.pushBarrier(event.sessionId, () => get().addMessage(event.sessionId, {
          id: crypto.randomUUID(),
          role: 'system',
          variant: event.variant,
          content: event.content
        }))
      } else {
        streamQueue.push({ kind: 'content', sessionId: event.sessionId, delta: event.content })
      }
    } else if (event.type === 'reply_completed') {
      streamQueue.pushBarrier(event.sessionId, () => set(state => {
        const list = state.messages[event.sessionId] ?? []
        const last = list.at(-1)
        if (last?.role === 'assistant' && !last.toolCall && !last.replyKey && (last.content || event.images)) {
          const reply = { ...last, ...(event.replyKey && { replyKey: event.replyKey }), ...(event.images && { images: event.images }) }
          return { messages: { ...state.messages, [event.sessionId]: [...list.slice(0, -1), reply] } }
        }
        if (!event.images || (event.replyKey && last?.replyKey === event.replyKey)) return state
        const reply: MessageLike = { id: crypto.randomUUID(), role: 'assistant', content: '', images: event.images, replyKey: event.replyKey }
        return { messages: { ...state.messages, [event.sessionId]: [...list, reply] } }
      }))
    } else if (event.type === 'thinking') {
      streamQueue.push({ kind: 'thinking', sessionId: event.sessionId, delta: event.delta })
    } else if (event.type === 'tool_call') {
      // A tool call ends any open thinking run of the previous message. It is
      // an ORDERING BARRIER: it must run after every buffered delta of this
      // frame, or a pending thinking tail would split into a stray message.
      streamQueue.pushBarrier(event.sessionId, () => {
        get().finalizeThinking(event.sessionId)
        get().addMessage(event.sessionId, {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: '',
          toolCall: {
            id: event.id,
            tool: event.tool,
            input: event.input,
            output: event.output
          }
        })
      })
    } else if (event.type === 'tool_result') {
      // Merge the result into its tool-call card: by toolCallId when the event
      // carries one (parallel calls pair by id, order-independent); the legacy
      // name+recency fallback inside applyToolResult covers id-less events.
      streamQueue.pushBarrier(event.sessionId, () => set((state) => ({
        messages: {
          ...state.messages,
          [event.sessionId]: applyToolResult(state.messages[event.sessionId] || [], event)
        }
      })))
    } else if (event.type === 'status') {
      const wasBusy = Boolean(get().busy[event.sessionId])
      const nextBusy = STATUS_BUSY[event.status]
      if (event.status === 'working') {
        get().clearSessionErrorIf(event.sessionId, 'chat.turnFailed')
        const pending = get().queueDispatching[event.sessionId]
        if (pending?.phase === 'sending' && !pending.runtimeStarted) {
          set((state) => ({ queueDispatching: { ...state.queueDispatching, [event.sessionId]: { ...pending, runtimeStarted: true } } }))
        }
        get().setBusy(event.sessionId, true)
      } else if (nextBusy === true) {
        // waiting_for_user / aborting: the turn is still open — stay busy.
        if (event.status === 'aborting') get().pauseQueuedMessages(event.sessionId, 'stopped')
        get().setBusy(event.sessionId, true)
      } else if (nextBusy === false && event.isTerminal !== false && get().queueDispatching[event.sessionId]?.phase !== 'checkpoint') {
        // Turn ended: close the thinking run, clear busy, THEN drain the queued
        // message — all inside ONE barrier. Draining outside let setBusy(false)
        // flush after the next turn's optimistic setBusy(true) and clobber it
        // (UI idle while a turn ran), and finalizeThinking then saw the new
        // user bubble as last, leaving the thinking run open forever.
        streamQueue.pushBarrier(event.sessionId, () => {
          if (get().queueDispatching[event.sessionId]?.phase === 'checkpoint') return
          get().finalizeThinking(event.sessionId)
          get().setBusy(event.sessionId, false)
          // Working→idle with a non-empty queue: send the next queued message.
          // The wasBusy guard plus the optimistic busy=true inside drain keep a
          // stray or repeated 'idle' from draining more than one message.
          if (wasBusy) {
            const drained = get().drainQueuedMessage(event.sessionId)
            if (!drained && !event.aborted && event.sessionId !== get().currentSessionId) {
              // Turn finished in a background session — flag it unread
              get().markSessionUnread(event.sessionId)
            }
          }
        })
        // A first-message naming fired right after the send times out — the
        // runtime drops control queries mid-turn. The idle event itself
        // fires while omp is still finalizing (same drop, observed live), so
        // wait for the runtime to settle before retrying; already-named
        // sessions self-guard inside.
        setTimeout(() => void get().maybeNameSession(event.sessionId), 2000)
      }
    } else if (event.type === 'compaction') {
      set((state) => ({
        compacting: { ...state.compacting, [event.sessionId]: event.phase === 'start' }
      }))
      queueCompactionRow(event)
    } else if (event.type === 'ui_request') {
      set((state) => {
        const requests = state.uiRequests[event.sessionId] || []
        // Keep renderer state in step with Main's request ledger, and never
        // let a duplicate upstream id create two indistinguishable dialogs.
        if (!event.id || requests.some((request) => request.id === event.id)) return state
        return {
          uiRequests: {
            ...state.uiRequests,
            [event.sessionId]: [...requests, event]
          }
        }
      })
    } else if (event.type === 'ui_cancel') {
      // The extension dismissed its own dialog — drop the pending request.
      set((state) => {
        const requests = state.uiRequests[event.sessionId] || []
        const index = requests.findIndex((request) => request.id === event.id)
        if (index === -1) return state
        return {
          uiRequests: {
            ...state.uiRequests,
            [event.sessionId]: [...requests.slice(0, index), ...requests.slice(index + 1)]
          }
        }
      })
    } else if (event.type === 'thinking_level_changed') {
      // Adaptive mode reports auto. A fixed effort can be clamped by the model.
      set((state) => ({
        sessionThinking: { ...state.sessionThinking, [event.sessionId]: event.level }
      }))
    } else if (event.type === 'model_changed') {
      // Session model changed; pickers refetch get_state for details.
      set((state) => ({
        sessionModelVersion: {
          ...state.sessionModelVersion,
          [event.sessionId]: (state.sessionModelVersion[event.sessionId] ?? 0) + 1
        }
      }))
    } else if (event.type === 'error') {
      const turnFailed = event.turnFailed && event.recoverable !== true && get().busy[event.sessionId]
      if (event.recoverable === false && get().compacting[event.sessionId]) {
        get().setCompacting(event.sessionId, false)
        queueCompactionRow({ type: 'compaction', sessionId: event.sessionId, phase: 'end', outcome: 'failed' }, true)
      }
      if (event.recoverable !== true) get().pauseQueuedMessages(event.sessionId, event.recoverable === false ? 'closed' : 'failed')
      streamQueue.pushBarrier(event.sessionId, () => {
        if (event.recoverable !== true) get().finalizeThinking(event.sessionId)
        get().addMessage(event.sessionId, {
          id: crypto.randomUUID(),
          role: 'system',
          content: `Error: ${event.message}`
        })
      })
      // A dead session can't answer dialogs — drop them
      set((state) => ({
        uiRequests: { ...state.uiRequests, [event.sessionId]: [] },
        // A turn-ending failure (recoverable !== true) may arrive with no
        // following idle — e.g. an optimistically-busy prompt that never
        // reached agent_start — so release busy here or the session sticks
        // on "Running" forever. Recoverable errors never touch the turn.
        ...(event.recoverable !== true
          ? { busy: { ...state.busy, [event.sessionId]: false } }
          : {}),
        // recoverable === false means the process is gone: mark the session
        // dead in the sidebar and flag it in the chat header.
        ...(event.recoverable === false
          ? {
              sessions: state.sessions.map((s) =>
                s.id === event.sessionId ? { ...s, status: 'error' as const } : s
              )
            }
          : {})
      }))
      if (turnFailed && event.recoverable !== false) get().setSessionError(event.sessionId, 'chat.turnFailed')
      if (event.recoverable === false) {
        get().setSessionError(event.sessionId, 'chat.sessionDead')
        // The session died out of view — surface it in the sidebar like any
        // other turn end, or the red "dead" row is easy to miss entirely.
        if (get().currentSessionId !== event.sessionId) {
          get().markSessionUnread(event.sessionId)
        }
      }
    } else if (event.type === 'closed') {
      queueCompactionRow({ type: 'compaction', sessionId: event.sessionId, phase: 'end', outcome: 'aborted' }, true)
      const { [event.sessionId]: _computerUse, ...computerUseStates } = get().computerUseStates
      const { [event.sessionId]: _autoOpened, ...computerUseAutoOpened } = get().computerUseAutoOpened
      set((state) => ({
        busy: { ...state.busy, [event.sessionId]: false },
        compacting: { ...state.compacting, [event.sessionId]: false },
        uiRequests: { ...state.uiRequests, [event.sessionId]: [] },
        computerUseStates,
        computerUseAutoOpened,
        ...(state.queuedMessages[event.sessionId]?.length ? {
          sessions: state.sessions.map((session) => session.id === event.sessionId ? { ...session, status: 'error' } : session),
          queuePauseReasons: {
            ...state.queuePauseReasons,
            [event.sessionId]: state.queuePauseReasons[event.sessionId] === 'unknown' ? 'unknown' : 'closed'
          }
        } : {}),
        steeringQueuedIds: { ...state.steeringQueuedIds, [event.sessionId]: [] }
      }))
    }
  }
}))

// Keep lifecycle rows ordered with token deltas, tool results and queued user turns.
function queueCompactionRow(event: CompactionEvent, pendingOnly = false): void {
  streamQueue.pushBarrier(event.sessionId, () => useAppStore.setState(state => {
    const previous = state.messages[event.sessionId] ?? []
    const rows = updateCompactionRow(previous, event, state.language, pendingOnly)
    return rows === previous ? state : { messages: { ...state.messages, [event.sessionId]: rows } }
  }))
}

/**
 * Frame-batched stream queue (rafBatch pattern): one animation frame of model
 * deltas folds into ONE store notification instead of one render per token.
 * Ordering barriers keep message-shaping events (tool calls, user turns, turn
 * end) strictly after the buffered tail. A 100ms timer guards against rAF
 * throttling in hidden windows. See streamQueue.ts.
 */
const streamQueue = createStreamQueue({
  apply: (sessionId, segments) => {
    useAppStore.setState((state) => {
      let list = state.messages[sessionId] || []
      const now = Date.now()
      for (const segment of segments) {
        list = segment.kind === 'thinking'
          ? applyThinkingDelta(list, segment.delta, now)
          : applyContentDelta(list, segment.delta)
      }
      return { messages: { ...state.messages, [sessionId]: list } }
    })
  },
  barrier: (fn) => fn()
})

/**
 * Test/deterministic access point: apply everything queued so far. Production
 * code never needs this — the frame scheduler flushes within ~16ms (100ms in
 * hidden windows).
 */
export function flushStreamQueueForTest(): void {
  streamQueue.flushNow()
}
