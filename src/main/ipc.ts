import { isAutoCompactThreshold } from '../shared/compaction'
import { writeContextPolicy } from './omp/OmpProcess'
import { fileSidebarConversation, sidebarConversationIdentity } from './sessionProjectFiling'
import { isSessionMoving, moveSessionJournal, withSessionMove } from './sessionProjectMove'
import { handleChatAttachment, openChatAttachmentFolder, resolveChatAttachment, resolveChatMediaSource, transcriptReferencesAttachment, transcriptReferencesFile } from './chatAttachment'
import { revokeChromeBridgeTokens } from './chromeBridge'
import { isChromeBridgeManagedPreference, registerChromeBridgeSettingsIpc } from './chromeBridgeSettingsIpc'
import { attachmentPathFromReply, isAttachmentReplyKey } from './attachmentMentions'
import { convertChatVideoPreview, inspectChatMedia } from './chatMediaPreview'
import { rememberChatMediaSelection, selectedChatMediaPath, wasChatMediaJustSelected } from './chatMediaSelections'
import { adjustConnection } from './integrations/adjust/adjustConnection'
import type { MoveConversationResult, ReplyForkTarget } from '../shared/types'
import { suspendedFacebookBrowserResult } from './legacyFacebookBrowser'
import { ipcMain, clipboard, dialog, shell, app, BrowserWindow, IpcMainInvokeEvent } from 'electron'
import fs from 'node:fs'
import { canonicalExistingPath } from './canonicalPath'
import { taskSessionBelongsToWorkspace } from './taskSessionReuse'
import { getWorkspaceSystemPaths, projectSystemPathsError } from './workspaceSystemPaths'
import { ProjectRegistry, validProjectName } from './projectRegistry'
import { discoverProjectSessionFiles } from './projectSessionFiles'
import { pathsOverlap, isProjectDeletionInProgress } from './projectDeletionGate'
import { getChatBoardPreview } from './chatBoardPreview'
import { siteIconService } from './siteIcon'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { IPC_CHANNELS } from '../shared/constants'
import { chatAttachment } from '../shared/chatAttachment'
import { saveReadingSnapshot } from './readingSnapshots'
import { exportReadingSnapshot } from './readingSnapshotExport'
import { loadOrCreateHtmlBoard, findHtmlBoardForReading, saveHtmlBoard, exportHtmlBoard, removeHtmlBoardsForBoard, pruneHtmlBoardsForBoard, pruneOrphanedHtmlBoards } from './htmlBoards'
import { getBoardHighlightEvidence, validateBoardHighlights, applyBoardHighlights } from './boardHighlights'
import { requestHtmlBoardAiEdit, cancelHtmlBoardAiEdit, cancelOwnerHtmlBoardAiEdits } from './htmlBoardAi'
import { validGoogleReportUrl } from '../shared/googleReport'
import { autoFetchGoogleReportCsv } from './googleReportAutoFetch'
import { importGoogleReportFile, readGoogleReportReadings } from './googleReportReadings'
import { announceNamedTask, createSessionNamer, indexSessionTitleOverlays, normalizeSessionTitleFile, removeSessionTitleOverlays } from './sessionNaming'
import { initSessionTopicBridge, revokeSessionTopicBridge } from './sessionTopicBridge'
import type { FbReadingAccountRef } from '../shared/fbReading'
import { isValidFbReadingAct, isValidFbReadingBusinessId } from '../shared/fbReading'
import {
  captureFbReadingAccountFromPanel,
} from './browserUse'
import { listFbReadings } from './fbReadings'
import { listFbAccountBalances } from './fbBalances'
import { appendFbReadingAccounts, listFbReadingAccounts, removeFbReadingAccount } from './fbReadingAccounts'
import {
  SessionEvent,
  CliInfo,
  ExternalSessionDescriptor,
  AppSettings,
  InstallStatus,
  ReadFileResult,
  ModelConfig,
  CheckpointInfo,
  PermissionMode,
  StreamingBehavior,
  SessionThinkingSelection,
  DefaultThinkingLevel,
  SESSION_THINKING_LEVELS,
  DEFAULT_THINKING_LEVELS,
  SelectImageResult,
  LoginAnswer,
  LoginState,
  SubagentTranscriptSelector,
  WorkspaceGrant,
  RecentWorkspaceDescriptor,
  OpenWorkspaceResult,
  PluginScaffoldRequest,
  CustomProvidersListResult,
  CustomProviderSaveResult,
  CustomProviderDeleteResult,
  KimiComputerUseMutationResult,
  ManagedPluginDescriptor,
  ManagedPluginDetail,
  ManagedPluginSaveResult,
  ManagedPluginActionResult,
  BoardDesignChange,
  BoardFileChange
} from '../shared/types'
import {
  detectCli,
  invalidateCliCache,
  getCapabilities,
  createSession,
  sendMessage,
  killAllSessions,
  killSession,
  abortSession,
  listSessions,
  getSession,
  respondExtensionUi,
  setSessionModel,
  getSessionStats,
  listSessionCommands,
  compactSession,
  ResumeModelUnavailableError,
  ResumeTranscriptError,
  steer,
  followUp,
  setThinkingLevel,
  updateApprovalConfig,
  exportHtml,
  getSessionState,
  readSessionInstruction,
  writeSessionInstruction,
  setSessionName,
  markSessionFile,
  markSessionTitle,
  resumeSession,
  getSubagents,
  getSubagentMessages,
  getSessionBridgeAccess,
  hasProjectSessionsInFlight,
  closeIdleProjectSessions,
  closeIdleSessionsForMove,
  liveSessionJournal,
  setSessionUserTurnHook,
  setSessionGoneHook
} from './omp'
import {
  listPackages,
  installPackage,
  removePackage,
  updatePackage,
  setPackageEnabled,
  getPackageManagerCapabilities,
  defaultPiAgentDir
} from './packages'
import { getModelConfig, setModelConfig, setApiKey, clearApiKey, syncMachineSkills, listMachineSkillNames } from './piSettings'
import { listAvailableModels, listCatalogModels, invalidateModelCache } from './piModels'
import { getStore, rememberRecentProject, setStore } from './store'
import { loadComposerDrafts, saveComposerDrafts } from './composerDraftsFile'
import { deleteMemoryEntry, moveMemoryEntry, projectMemoryKey, readMemoryLayer, resetMemoryStorageToDefault, saveMemoryEntry, changeMemoryStorage, updateMemoryText } from './memoryStore'
import { installOmp } from './installer'
import { ensureBundledPackages } from './bundledPackages'
import { beginRuntimePreparation } from './runtimePreparationGate'
import { readBrowserScreenshotData, revokeBrowserUseSession } from './browserUse'
import { computerUseBridgeReady, continueComputerUse, endComputerUseTurn, initComputerUseBridge, installComputerUse, revealComputerUseHelper, revokeComputerUseSession, setupComputerUsePermission } from './computerUseBridge'
import { setPreviewVisible, peekState as peekComputerUseState } from './computerUse/live'
import { verifyComputerUseStatus } from './computerUse/driver'
import { logRendererError, readLogTail } from './lib/logger'
import { chatDiagnostics, getDiagnosticsMarkdown, resetDiagnostics, runDiagnostics, saveDiagnosticsReport } from './diagnostics/service'
import type { DiagnosticsBridgeSnapshot } from '../shared/diagnostics'
import {
  listTasks,
  saveTask,
  deleteTask,
  toggleTask,
  runTaskNow,
  startScheduler,
  setTaskSpawnFn,
  setTaskOutcomeSink,
  setTaskReuseSessionFile,
  clearTaskReuseSessionFile,
  taskReuseContextIsCurrent,
  validateTaskSaveInput,
  resetTaskSessionReuse,
  noteTaskSessionEvent,
  noteTaskSessionFile
} from './scheduledTasks'
import { readKnowledge, writeKnowledge } from './projectKnowledge'
import { deliverTaskResult, pruneTaskDeliveryPayloads } from './taskDelivery'
import { availablePluginChoices, listLaunchableTools } from './toolLaunch'
import { searchCommunityPackages } from './community'
import { scaffoldPlugin } from './pluginScaffold'
import { getKimiComputerUseStatus, setKimiComputerUseEnabled } from './kimiComputerUse'
import {
  deleteManagedPlugin,
  getManagedPlugin,
  listManagedPlugins,
  saveManagedPlugin,
  syncManagedPlugin
} from './managedPlugins'
import { getOperationGrantManager } from './operationGrant'
import { FsGuard } from './fsGuard'
import {
  createCheckpoint,
  restoreCheckpointReversible,
  saveCheckpoint,
  listCheckpoints,
  getCheckpoint,
  diffCheckpoint
} from './checkpoints'
import { getGitInfo, getFileDiff } from './gitinfo'
import { listSessionHistory, deleteSessionFileEverywhere, isSessionFilePath, isSessionUuid, listAllSessions, readSessionHistoryMetadata, readSessionUuid, sessionsRoot } from './sessionHistory'
import { createSessionDeletionLocks } from './sessionDeletionLocks'
import { readSessionTranscript, readSessionFileTranscript } from './sessionTranscript'
import { defaultImportSourceDirectory, importSessionHistory } from './sessionImport'
import type { SessionImportResult } from '../shared/sessionImport'
import { isRecoveryWorkspacePathTooLong, SessionRecovery } from './sessionRecovery'
import { HistorySessionGrantManager } from './historySessionGrant'
import { forkNumberedSessionFile, forkSessionFile } from './sessionFork'
import { applyWindowTheme, setThemeSourceMode } from './windowTheme'
import { requestAiBoardWidget, type AiWidgetBoardContext } from './boardWidgetAi'
import { PackageActionGrantManager, matchesPackageActionTarget } from './packageActionGrant'
import { PackageLocalSourceGrantManager } from './packageLocalSourceGrant'
import { appendBoardNote, applyBoardCards, deleteBoard, listBoards, reorderBoards, saveBoard } from './boards'
import { AdsCopyModelStore, MAX_PROVIDERS, validateAdsCopyModelInput, type AdsCopyModelInput } from './integrations/adscopy/AdsCopyModelStore'
import { SecureStorageUnavailableError } from './integrations/secureStorageCoordinator'
import { adsCopyModelStore, discoverAdsCopyModels, revokeAdsCopyBridgeTokens, setAdsCopyMode, testAdsCopyProviderById } from './adsCopyBridge'
import { revokeBoardsBridgeTokens } from './boardsBridge'
import { cancelPendingMemoryMutations, respondMemoryMutation, revokeMemoryBridgeTokens } from './memoryBridge'
import { revokeDingTalkBridgeTokens } from './dingTalkBridge'
import { refreshBoard } from './boardRefresh'
import { parseBoardRefreshRequest } from '../shared/boardRefresh'
import { getUsdRates } from './integrations/tiktok/fxRates'
import { deleteDataset, importDataset, listDatasets, renameDataset } from './boardDatasets'
import { readBoardDesign, revealBoardDesign, saveBoardDesign, watchBoardDesign } from './boardDesign'
import { readBoardWidgetFile, registerBoardFileBinding } from './boardFiles'
import {
  deleteSkill,
  importSkillFile,
  listBundledSkills,
  listSkills,
  openSkillHtml,
  readSkill,
  readSkillSystemPrompt,
  revealSkillsDir
} from './skills'
import { importGithubSkills, previewGithubSkills } from './skillsGithub'
import { defaultExportFileName } from './exportPath'
import { listProjectFiles } from './projectFiles'
import { openWorkspaceInRequest } from './openWorkspaceIn'
import {
  maybeNotifyTurnFinished,
  maybeNotifyUiRequest,
  notifyTaskFinished,
  notifyTaskAutoDisabled,
  taskFeishuDigest
} from './notify'
import {
  getUpdaterStatus,
  updaterCheck,
  updaterDownload,
  updaterQuitAndInstall,
  updaterOpenReleasePage
} from './updater'
import {
  RuntimeSettings,
  isValidModelSelector,
  splitModelSelector
} from './omp/settings/RuntimeSettings'
import { PROVIDER_ID_PATTERN } from './omp/settings/modelSelector'
import { OmpLoginFlow } from './omp/settings/OmpLoginFlow'
import { configPath, makeExecRunner } from './omp/settings/OmpConfigCli'
import { listOmpModelCatalog, refreshModelCatalog } from './omp/settings/OmpModelCatalog'
import {
  activeCustomProviderConfig,
  clearProviderKey,
  deleteCustomProvider,
  listCustomProviders,
  sanitizeCustomProviderSpec,
  saveCustomProvider,
  saveProviderKey
} from './customProviders'
import { MAX_IMAGE_BYTES, IMAGE_MIME_BY_EXT } from '../shared/promptImages'
import { validatePromptImages } from './imageValidation'
import { RecentWorkspaceRegistry, WorkspaceGrantManager } from './workspaceGrant'
import { safeExternalUrl, safeBrowserPanelUrl, safeLoginExternalUrl } from './navigation'
import { isUiAnswer } from './uiAnswer'
import {
  hideBrowserPanel,
  navigateBrowserPanel,
  sanitizeBrowserPanelBounds,
  setBrowserPanelBounds,
  showBrowserPanel
} from './browserPanel'
import { officeOpenDialog, officeSaveDialog, readOfficeWorkbook, saveOfficeWorkbook } from './officeFile'
import { feishuConnectionManager } from './integrations/feishu/FeishuConnectionManager'
import { feishuDirectConnectionManager } from './integrations/feishuDirect/FeishuDirectConnectionManager'
import { dingTalkConnectionManager, DINGTALK_GUIDE_URL } from './integrations/dingtalk/DingTalkConnectionManager'
import { TikTokAdsConnectionManager } from './integrations/tiktok/TikTokAdsConnectionManager'
import { classifyTikTokError } from './integrations/tiktok/tiktokClient'
import { setTikTokCredentials } from './integrations/tiktok/TikTokConnectionStore'
import { tiktokReportService } from './integrations/tiktok/TikTokRefreshService'
import { buildTikTokReadingSummary, buildTikTokTodayReading, listTikTokMcpReadingAdvertisers } from './integrations/tiktok/tiktokReading'
import { TikTokReadingRequests } from './integrations/tiktok/tiktokReadingRequests'
import { setTikTokReadingAdvertisers } from './integrations/tiktok/tiktokReadingAdvertisers'
import { setTikTokOAuthCredentialLoader } from './integrations/tiktok/resolveTikTokToken'
import { importFbReportFile, readFbReportReadings } from './fbReportReadings'
import { FigmaConnectionManager } from './integrations/figma/FigmaConnectionManager'
import {
  getCodexMetaConnectionStatus,
  beginCodexMetaConnection,
  cancelCodexMetaConnection,
  disconnectCodexMetaConnection,
  openCodexMetaAuthorizationUrl
} from './integrations/meta/CodexMetaConnection'
import { metaAdsTokenConnection } from './metaTokenConnection'
import { requestMetaAdsPluginSetup } from './integrations/meta/CodexMetaPluginSetup'
import { readCodexMetaBoard } from './integrations/meta/CodexMetaBoardReader'
import { removeLegacyMetaAdsConfig } from './metaConnection'
import {
  initializeAppsFlyerConnection,
  getAppsFlyerConnectionSnapshot,
  beginAppsFlyerConnection,
  cancelAppsFlyerConnection,
  disconnectAppsFlyerConnection,
  openAppsFlyerAuthorizationUrl,
  shutdownAppsFlyerConnection
} from './appsflyerConnection'
import { addMcpConnection, listMcpConnections, removeMcpConnection, testMcpConnection } from './integrations/mcp/McpConnectionStore'
import { pullAppsFlyerDatasets } from './integrations/appsflyer/appsflyerDataset'
import { parseAppsFlyerDatasetRefreshRequest } from '../shared/appsflyerDataset'
import { FeishuCapability, FeishuManualCredentials, McpAddInput } from '../shared/connections'
import { SessionOriginIndex } from './sessionOrigins'

const fsGuard = new FsGuard()
const grantManager = new WorkspaceGrantManager({ fsGuard })
const operationGrantManager = getOperationGrantManager()
const operationGrantOwnerCleanupHooks = new Set<number>()
const sessionDeletionLocks = createSessionDeletionLocks(
  () => getStore('lockedSessionIds'),
  ids => setStore('lockedSessionIds', ids)
)
const historySessionGrantManager = new HistorySessionGrantManager({ sessionDeletionLocks })
const historySessionGrantOwnerCleanupHooks = new Set<number>()
// Durable provenance for externally-spawned sessions (Feishu routes, scheduled
// tasks): keeps origin badges on history rows across restarts, where the live
// registry's in-memory Session.origin is gone.
const sessionOriginIndex = new SessionOriginIndex()
/** TikTok Ads official MCP connector — Main-owned OAuth, one instance per app.
 * Exported for the token keep-alive in index.ts. */
export const tiktokAdsConnectionManager = new TikTokAdsConnectionManager()
// Reading paths (TT 读数 widget, report auto-refresh) pull their token from
// this connector through the shared resolver — registered once, lazily used.
setTikTokOAuthCredentialLoader(
  () => tiktokAdsConnectionManager.loadFreshCredentials(),
  () => tiktokAdsConnectionManager.hasOAuthCredentials()
)
/** Figma Dev Mode MCP connector — local loopback endpoint, zero credentials. */
const figmaConnectionManager = new FigmaConnectionManager()
const packageActionGrantManager = new PackageActionGrantManager()
const packageLocalSourceGrantManager = new PackageLocalSourceGrantManager()
const packageGrantOwnerCleanupHooks = new Set<number>()
const recentWorkspaceRegistry = new RecentWorkspaceRegistry(grantManager, {
  readPaths: () => getStore('recentProjects'),
  writePaths: (paths) => setStore('recentProjects', paths)
})

let runtimeSelection: { cli: CliInfo; settings: RuntimeSettings } | undefined

function runtimeSettings(): RuntimeSettings {
  const cli = detectCli()
  const previous = runtimeSelection
  if (previous && cli.path === previous.cli.path && cli.command === previous.cli.command && cli.available === previous.cli.available) {
    return previous.settings
  }
  const settings = new RuntimeSettings({ cli })
  runtimeSelection = { cli, settings }
  return settings
}

function refreshRuntimeSelection(): CliInfo {
  invalidateCliCache()
  invalidateModelCache()
  runtimeSelection = undefined
  return detectCli()
}
let loginFlow: OmpLoginFlow | null = null

function broadcastLoginState(state: LoginState): void {
  const win = BrowserWindow.getAllWindows()[0]
  if (win && !win.isDestroyed()) {
    win.webContents.send(IPC_CHANNELS.AUTH_LOGIN_STATE, state)
  }
}

/** Board design file edits (external editor or in-app save) reach every window. */
function broadcastBoardDesign(change: BoardDesignChange): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.BOARDS_DESIGN_CHANGED, change)
    }
  }
}

/** The design watcher is lazy: it starts with the first design read/subscribe. */
let boardDesignWatching = false
function ensureBoardDesignWatch(): void {
  if (boardDesignWatching) return
  boardDesignWatching = true
  watchBoardDesign(broadcastBoardDesign)
}

/** A bound file-widget file changed on disk; the matching card reloads. */
function broadcastBoardFileChange(change: BoardFileChange): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.BOARDS_FILE_CHANGED, change)
    }
  }
}

/**
 * Resolve a proposed file-card path against the workspace grant named in the
 * request: the grant's canonical real path is the only base, fsGuard confirms
 * containment on the real path (symlinks resolved), and the board stores a
 * normalized workspace-relative form. Returns null for anything outside the
 * grant — applyBoardCards then skips that card with a warning.
 */
function resolveWorkspaceFile(request: unknown, filePath: unknown): string | null {
  if (typeof filePath !== 'string' || !filePath || !request || typeof request !== 'object') return null
  const grantId = (request as Record<string, unknown>).workspaceGrantId
  if (typeof grantId !== 'string' || !grantId) return null
  const grant = grantManager.get(grantId)
  if (!grant) return null
  const absolute = path.resolve(grant.realPath, filePath)
  if (!fsGuard.isAllowed(absolute)) return null
  const relative = path.relative(grant.realPath, absolute)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null
  return relative.split(path.sep).join('/')
}

/** Sanitized board+widget+grant selector for the file-widget read channel. */
function sanitizeWidgetFileRead(request: unknown): { boardId: string; widgetId: string; workspaceGrantId: string } | null {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return null
  const value = request as Record<string, unknown>
  const okId = (id: unknown): id is string =>
    typeof id === 'string' && id.length > 0 && id.length <= 100 && !hasControl(id)
  if (!okId(value.boardId) || !okId(value.widgetId) || !okId(value.workspaceGrantId)) return null
  return {
    boardId: value.boardId,
    widgetId: value.widgetId,
    workspaceGrantId: value.workspaceGrantId
  }
}

const MAX_READ_FILE_BYTES = 2 * 1024 * 1024
function broadcastSessionEvent(event: SessionEvent): void {
  // Publish the final computer-control state before the renderer retires the
  // conversation. No recovered frame or handoff should follow its closure.
  if (event.type === 'closed') revokeComputerUseSession(event.sessionId)
  const wins = BrowserWindow.getAllWindows()
  for (const win of wins) {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.OMP_SESSION_EVENT, event)
    }
  }
  // Task-spawned sessions drive their completion guard/notice from the same
  // event stream everything else uses — no second observation path to drift.
  noteTaskSessionEvent(event.sessionId, event)
  if (event.type === 'closed') {
    revokeSessionTopicBridge(event.sessionId)
    nameSessionDurally.forget(event.sessionId)
    revokeBrowserUseSession(event.sessionId)
    revokeBoardsBridgeTokens(event.sessionId)
    revokeAdsCopyBridgeTokens(event.sessionId)
    revokeMemoryBridgeTokens(event.sessionId)
    revokeChromeBridgeTokens(event.sessionId)
  }
  if (event.type === 'status' && event.status === 'idle') {
    if (event.isTerminal !== false) endComputerUseTurn(event.sessionId)
    nameSessionDurally.runtimeIdle(event.sessionId)
  }
  maybeNotifyTurnFinished(event)
  maybeNotifyUiRequest(event)
}

/**
 * A session was created outside the GUI (Feishu channel route). Broadcast the
 * minimal descriptor so the renderer can register a clickable live row; chat
 * content and route details ride the normal session-event stream only.
 */
function broadcastExternalSession(descriptor: ExternalSessionDescriptor): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.SESSION_EXTERNAL, descriptor)
    }
  }
}

/**
 * setSessionName + registry sync + durable persistence. omp may never flush
 * its own title line to the session file, which is how renames and
 * first-message auto names used to vanish on restart; the settings-store
 * overlay (keyed by durable file path, same cap as setSessionName) is what
 * survives.
 */
function sessionTitleOverlays() {
  return indexSessionTitleOverlays(getStore('sessionTitles') ?? {}, getStore('sessionTitleMetadata') ?? {}, normalizeSessionTitleFile)
}

const nameSessionDurally = createSessionNamer({
  getSession,
  listSessions,
  getTitles: () => getStore('sessionTitles') ?? {},
  normalizeFile: normalizeSessionTitleFile,
  setRuntimeName: setSessionName,
  markTitle: markSessionTitle,
  saveTitles: (titles) => setStore('sessionTitles', titles),
  getMetadata: () => getStore('sessionTitleMetadata') ?? {},
  saveMetadata: metadata => setStore('sessionTitleMetadata', metadata),
  markMetadata: (id, metadata) => { const session = getSession(id); if (session) { session.titleSource = metadata.source; session.titleRevision = metadata.revision } },
  onTitleChanged: (id, result) => broadcastSessionEvent({ type: 'title_changed', sessionId: id, ...result })
})
setSessionUserTurnHook(id => nameSessionDurally.advance(id))
setSessionGoneHook(id => { revokeSessionTopicBridge(id); revokeDingTalkBridgeTokens(id); revokeComputerUseSession(id); nameSessionDurally.forget(id) })

/** Drop one overlay entry (session file deleted — keep the map orphan-free). */
function forgetSessionTitle(filePath: string): void {
  const titles = getStore('sessionTitles') ?? {}
  const nextTitles = removeSessionTitleOverlays(titles, filePath)
  if (Object.keys(nextTitles).length !== Object.keys(titles).length) setStore('sessionTitles', nextTitles)
  const metadata = getStore('sessionTitleMetadata') ?? {}
  const nextMetadata = removeSessionTitleOverlays(metadata, filePath)
  if (Object.keys(nextMetadata).length !== Object.keys(metadata).length) setStore('sessionTitleMetadata', nextMetadata)
}

/**
 * Opportunistic overlay hygiene: once the map grows past the threshold,
 * sweep entries whose session file is verifiably gone (deleted/uuid-swept
 * sessions leave orphans). Only a clean ENOENT counts as "gone" — other
 * stat failures (EPERM, long paths, unavailable drives) must NOT delete a
 * still-valid entry. Runs at most once per app run.
 */
let titlesPrunedThisRun = false
async function pruneSessionTitles(): Promise<void> {
  if (titlesPrunedThisRun) return
  const titles = getStore('sessionTitles') ?? {}
  const keys = Object.keys(titles)
  if (keys.length <= 200) return
  titlesPrunedThisRun = true
  const missing = new Set<string>()
  await Promise.all(keys.map(async file => {
    try { await stat(file) }
    catch (error) { if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') missing.add(file) }
  }))
  if (!missing.size) return
  // Keep a rename or a project move saved while the older scan was in flight.
  const current = { ...getStore('sessionTitles') }
  for (const file of missing) {
    if (current[file] === titles[file]) delete current[file]
  }
  setStore('sessionTitles', current)
}

function sanitizeStreamingBehavior(value: unknown): StreamingBehavior | undefined {
  return value === 'steer' || value === 'followUp' ? value : undefined
}

/**
 * Sanitize a child-transcript selector from the renderer. Accepts a stable
 * subagentId (no control chars, bounded) and/or a sessionFile (also bounded),
 * plus an optional finite fromByte cursor. Existence is the runtime's call —
 * the GUI only guarantees IPC safety, never forwards arbitrary commands.
 */
function sanitizeSubagentSelector(value: unknown): SubagentTranscriptSelector {
  const out: SubagentTranscriptSelector = {}
  if (value && typeof value === 'object') {
    const v = value as Partial<SubagentTranscriptSelector>
    if (typeof v.subagentId === 'string' && isSafeId(v.subagentId)) out.subagentId = v.subagentId
    if (typeof v.sessionFile === 'string' && v.sessionFile.length <= 4096 && !hasControl(v.sessionFile)) {
      out.sessionFile = v.sessionFile
    }
    if (typeof v.fromByte === 'number' && Number.isFinite(v.fromByte) && v.fromByte >= 0) {
      out.fromByte = Math.trunc(v.fromByte)
    }
  }
  return out
}

/** An id that is a non-empty, control-char-free, reasonably-bounded string. */
function isSafeId(id: string): boolean {
  return id.length > 0 && id.length <= 512 && !hasControl(id)
}

const MAX_STORE_VALUE_BYTES = 256 * 1024

/**
 * True when `value` is plain JSON-serializable data within a sane size —
 * the settings store holds plain values only. Prevents prototypes/porcelain
 * (class instances, Maps, functions, cyclic graphs) from entering store:set.
 */
function isPlainStorableValue(value: unknown, depth = 0): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (depth > 12) return false
  if (Array.isArray(value)) {
    if (value.length > 10_000) return false
    return value.every((item) => isPlainStorableValue(item, depth + 1))
  }
  if (value instanceof Date || value instanceof Map || value instanceof Set) return false
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return false
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.length > 1_000) return false
    let bytes = 0
    for (const [k, v] of entries) {
      if (typeof k !== 'string' || k.length > 256) return false
      bytes += k.length
      if (!isPlainStorableValue(v, depth + 1)) return false
      if (typeof v === 'string') bytes += v.length
      if (bytes > MAX_STORE_VALUE_BYTES) return false
    }
    return true
  }
  return false
}

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/

function hasControl(s: string): boolean {
  return CONTROL_RE.test(s)
}

/** Dialog filters from the renderer; falls back to the legacy ts/js default. */
function sanitizeDialogFilters(value: unknown): { name: string; extensions: string[] }[] {
  const fallback = [{ name: 'Extensions', extensions: ['ts', 'js'] }]
  if (!Array.isArray(value)) return fallback
  const out: { name: string; extensions: string[] }[] = []
  for (const f of value as Array<Partial<{ name: string; extensions: unknown[] }>>) {
    if (
      f &&
      typeof f.name === 'string' &&
      Array.isArray(f.extensions) &&
      f.extensions.every((e) => typeof e === 'string')
    ) {
      out.push({ name: f.name, extensions: f.extensions as string[] })
    }
  }
  return out.length ? out : fallback
}

const SESSION_LEVELS: readonly SessionThinkingSelection[] = [...SESSION_THINKING_LEVELS, 'auto']
const DEFAULT_LEVELS: readonly DefaultThinkingLevel[] = DEFAULT_THINKING_LEVELS

const PERMISSION_MODES: PermissionMode[] = ['full', 'no-bash', 'readonly', 'ask']

/** Resolve a renderer-supplied grant id to a canonical realPath. */
function requireGrant(id: unknown): { grant: WorkspaceGrant; realPath: string } | null {
  if (typeof id !== 'string' || !id.trim()) return null
  const grant = grantManager.get(id)
  if (!grant || isProjectDeletionInProgress(grant.realPath)) return null
  return { grant, realPath: grant.realPath }
}

/** Purge short-lived file capabilities as soon as their renderer is gone. */
function bindOperationGrantOwnerCleanup(event: IpcMainInvokeEvent): void {
  const { sender } = event
  const ownerId = sender.id
  if (operationGrantOwnerCleanupHooks.has(ownerId)) return
  operationGrantOwnerCleanupHooks.add(ownerId)
  sender.once('destroyed', () => {
    operationGrantManager.revokeOwner(ownerId)
    operationGrantOwnerCleanupHooks.delete(ownerId)
  })
}

/** Revoke renderer-bound history capabilities when their webContents closes. */
function bindHistorySessionGrantOwnerCleanup(event: IpcMainInvokeEvent): void {
  const { sender } = event
  const ownerId = sender.id
  if (historySessionGrantOwnerCleanupHooks.has(ownerId)) return
  historySessionGrantOwnerCleanupHooks.add(ownerId)
  sender.once('destroyed', () => {
    historySessionGrantManager.revokeOwner(ownerId)
    historySessionGrantOwnerCleanupHooks.delete(ownerId)
  })
}

/** Revoke every renderer-bound package capability once its webContents closes. */
function bindPackageGrantOwnerCleanup(event: IpcMainInvokeEvent): void {
  const { sender } = event
  const ownerId = sender.id
  if (packageGrantOwnerCleanupHooks.has(ownerId)) return
  packageGrantOwnerCleanupHooks.add(ownerId)
  sender.once('destroyed', () => {
    packageActionGrantManager.revokeOwner(ownerId)
    packageLocalSourceGrantManager.revokeOwner(ownerId)
    packageGrantOwnerCleanupHooks.delete(ownerId)
  })
}

function safePackageDialogLabel(value: string): string {
  let cleaned = value.slice(0, 512)
  while (CONTROL_RE.test(cleaned)) cleaned = cleaned.replace(CONTROL_RE, ' ')
  cleaned = cleaned.trim().replace(/\s+/g, ' ')
  return (cleaned || 'package').slice(0, 180)
}

type PackageConfirmationAction = 'install' | 'update' | 'remove' | 'enable' | 'disable'

/**
 * Package installation executes third-party code. Keep the trust decision in
 * an Electron-owned dialog so compromised renderer content cannot perform it
 * silently, even if it can invoke a preload method.
 */
async function confirmPackageAction(
  event: IpcMainInvokeEvent,
  action: PackageConfirmationAction,
  label: string,
  detail?: string
): Promise<boolean> {
  const verbs: Record<PackageConfirmationAction, string> = {
    install: 'Install',
    update: 'Update',
    remove: 'Uninstall',
    enable: 'Enable',
    disable: 'Disable'
  }
  const verb = verbs[action]
  const codeWarning =
    action === 'install' || action === 'update'
      ? 'Plugins can run code with the agent runtime\'s permissions. Review the source before continuing.'
      : 'This changes the plugin state managed by Oh My Pi.'
  const options = {
    type: action === 'remove' ? 'warning' as const : 'question' as const,
    buttons: ['Cancel', verb],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: `${verb} plugin`,
    message: `${verb} “${safePackageDialogLabel(label)}”?`,
    detail: detail ? `${codeWarning}\n\n${detail}` : codeWarning
  }
  const owner = BrowserWindow.fromWebContents(event.sender)
  const result = owner
    ? await dialog.showMessageBox(owner, options)
    : await dialog.showMessageBox(options)
  return result.response === 1
}

/**
 * Enabling the bridge makes a separately installed Kimi CU MCP server
 * available to future OMP sessions. Keep this consent in a Main-owned native
 * dialog: a compromised renderer must not silently gain desktop input tools.
 */
async function confirmKimiComputerUseBridge(event: IpcMainInvokeEvent, enabled: boolean): Promise<boolean> {
  const verb = enabled ? 'Enable' : 'Disable'
  const options = {
    type: enabled ? 'warning' as const : 'question' as const,
    buttons: ['Cancel', verb],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: `${verb} Kimi Computer Use`,
    message: `${verb} the Kimi Computer Use bridge?`,
    detail: enabled
      ? 'Future OMP sessions can use Kimi CU to inspect desktop windows and send keyboard or pointer input. Keep the session permission mode on Ask unless you explicitly want unattended desktop actions.'
      : 'This removes only OMP GUI\'s Kimi CU MCP registration. Kimi CU itself and other MCP servers are left unchanged.'
  }
  const owner = BrowserWindow.fromWebContents(event.sender)
  const result = owner
    ? await dialog.showMessageBox(owner, options)
    : await dialog.showMessageBox(options)
  return result.response === 1
}

/** Remove known private paths/sources and credential fragments from CLI output. */
function redactPackageActionLog(value: unknown, privateValues: readonly (string | undefined)[]): string {
  let log = typeof value === 'string' ? value : ''
  const aliases = new Set<string>()
  for (const raw of privateValues) {
    if (!raw) continue
    aliases.add(raw)
    if (path.isAbsolute(raw)) {
      aliases.add(path.resolve(raw))
      if (raw.startsWith('/private/var/')) aliases.add(raw.slice('/private'.length))
      if (raw.startsWith('/var/')) aliases.add(`/private${raw}`)
    }
  }
  for (const alias of [...aliases].filter(Boolean).sort((a, b) => b.length - a.length)) {
    log = log.split(alias).join('[package source]')
  }
  // Do not return an access token embedded in an URL even if it did not
  // match a source spelling exactly (for example after CLI normalization).
  log = log.replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+):[^\s/@]+@/gi, '$1$2:[redacted]@')
  log = log.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
  return log
}

/**
 * Package-manager output can echo its local source argument. Scaffold output
 * paths are Main-only, so strip both macOS /var ↔ /private/var spellings
 * before returning the compact public PackageActionResult to the renderer.
 */
function redactScaffoldOutputLog(value: unknown, canonicalDir: string): string {
  let log = typeof value === 'string' ? value : ''
  const aliases = new Set<string>([canonicalDir, path.resolve(canonicalDir)])
  if (canonicalDir.startsWith('/private/var/')) aliases.add(canonicalDir.slice('/private'.length))
  if (canonicalDir.startsWith('/var/')) aliases.add(`/private${canonicalDir}`)
  for (const alias of [...aliases].filter(Boolean).sort((a, b) => b.length - a.length)) {
    log = log.split(alias).join('[generated plugin]')
  }
  return log
}

/**
 * Best-effort cleanup on quit: no OMP child (local, remote, or task) should
 * outlive the GUI burning provider quota in the dark.
 */
export function shutdownSessionsForQuit(): void {
  void shutdownAppsFlyerConnection().catch(() => {})
  feishuDirectConnectionManager.shutdown()
  cancelCodexMetaConnection()
  try {
    killAllSessions()
  } catch {
    // Quit proceeds regardless.
  }
  for (const session of listSessions()) revokeBrowserUseSession(session.id)
}

export function registerIpc() {
  void initSessionTopicBridge({ getSession, getRevision: id => nameSessionDurally.revision(id), nameSession: nameSessionDurally }).catch(() => undefined)
  startScheduler()
  void sessionOriginIndex.ready()
  // Restore a stored TikTok Ads connection (self-heals the mcp.json entry and
  // the refresh schedule); never opens anything without a stored credential.
  void tiktokAdsConnectionManager.initialize()
  void initializeAppsFlyerConnection()
  void feishuDirectConnectionManager.initialize()
  removeLegacyMetaAdsConfig()
  // Restore the Figma Dev Mode MCP entry and probe whether the Figma desktop
  // app is currently serving (the endpoint is loopback, no secrets involved).
  void figmaConnectionManager.initialize()
  // The scheduler's execution leg: spawn a real OMP session named after the
  // task, deliver the prompt, and let the normal session-event stream drive
  // completion. Task sessions carry origin 'task' so the sidebar can badge
  // them and the notification layer can treat them specially.
  setTaskSpawnFn(async (cwd, title, prompt, opts) => {
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error('project-unavailable')
    }
    // Kernel/团队打法 tasks carry a skill id: the playbook is injected as the
    // session's system prompt so a scheduled run follows the same SOP as an
    // interactive skill launch. A missing/deleted skill blocks this run rather
    // than silently executing a different workflow.
    let skillSystemPrompt: string | undefined
    if (opts?.skillId) {
      const skill = readSkillSystemPrompt(opts.skillId, getStore('language'))
      if (skill.ok) skillSystemPrompt = skill.prompt
      else throw new Error(`skill-unavailable:${skill.error}`)
    }
    let resumeSessionPath: string | undefined
    if (opts?.resumeSessionFile && opts.taskId && opts.runId && opts.reuseGeneration) {
      const context = { runId: opts.runId, generation: opts.reuseGeneration, cwd }
      const fileUuid = await readSessionUuid(opts.resumeSessionFile)
      if (isSessionUuid(fileUuid) && await taskSessionBelongsToWorkspace(opts.resumeSessionFile, cwd) && taskReuseContextIsCurrent(opts.taskId, context) && !isSessionMoving(fileUuid) && fs.existsSync(opts.resumeSessionFile)) resumeSessionPath = opts.resumeSessionFile
      else clearTaskReuseSessionFile(opts.taskId, opts.resumeSessionFile, context)
    }
    const session = createSession(
      cwd,
      (event) => {
        // The durable file is only knowable AFTER the handshake: get_state
        // reports it once the runtime is connected, so tap that moment to
        // record provenance (a one-shot fetch at spawn time always races it).
        if (event.type === 'connected') {
          const tryRecord = (delayMs: number) => {
            setTimeout(() => {
              void getSessionState(event.sessionId).then(async (state) => {
                if (state?.sessionFile) {
                  markSessionFile(event.sessionId, state.sessionFile)
                  nameSessionDurally.fileAvailable(event.sessionId, state.sessionFile)
                  sessionOriginIndex.record(state.sessionFile, 'task')
                  // Reuse mode: pin the LATEST durable file (a resumed session
                  // forks a new one) so the next firing continues this context.
                  // setTaskReuseSessionFile only writes when the task has
                  // reuseSession on — this bootstraps the FIRST pin too.
                  if (opts?.taskId && opts.runId && opts.reuseGeneration && await taskSessionBelongsToWorkspace(state.sessionFile, cwd)) {
                    setTaskReuseSessionFile(opts.taskId, state.sessionFile, { runId: opts.runId, generation: opts.reuseGeneration, cwd })
                  }
                  const historyUuid = path.basename(state.sessionFile).match(/_([^_]+)\.jsonl$/)?.[1]
                  if (opts?.runId && historyUuid) noteTaskSessionFile(event.sessionId, opts.runId, historyUuid)
                }
              })
            }, delayMs)
          }
          tryRecord(0)
          tryRecord(5_000)
        }
        broadcastSessionEvent(event)
      },
      {
        origin: 'task',
        // An explicitly read-only task must not silently inherit the
        // workspace's global write/exec mode while running unattended.
        ...(opts?.permissionMode === 'readonly' ? { permissionMode: 'readonly' as const } : {}),
        ...(skillSystemPrompt ? { skillSystemPrompt } : {}),
        ...(resumeSessionPath ? { resumeSessionPath } : {})
      }
    )
    if (session.status === 'error') return null
    // The prompt IS the task. A failed write means the child died at spawn —
    // report the firing as failed so the failure counter can act.
    if (!sendMessage(session.id, prompt)) {
      killSession(session.id)
      return null
    }
    // Human-readable identity beats "project-dir title" for recurring runs:
    // name the runtime session AND announce the row with that title so the
    // sidebar shows "每日报告" instead of the bare folder name.
    void announceNamedTask(
      nameSessionDurally(session.id, title),
      () => Boolean(getSession(session.id)),
      title,
      (canonicalTitle) => broadcastExternalSession({
        sessionId: session.id,
        workspacePath: cwd,
        origin: 'task',
        suggestedTitle: canonicalTitle,
        createdAt: session.createdAt
      })
    )
    return {
      sessionId: session.id,
      cancel: () => {
        killSession(session.id)
      }
    }
  })
  setTaskOutcomeSink((outcome) => {
    const { kind, task, sessionId } = outcome
    if (kind === 'finished') {
      notifyTaskFinished(task.name, sessionId)
      // A task pointed at Feishu delivers its digest there too; the desktop
      // notice still fires above so a push failure never loses the run.
      if (task.lastRunId) void deliverTaskResult(task.id, task.lastRunId, taskFeishuDigest(task, sessionId))
        .catch(() => console.warn('[tasks] could not persist delivery state; no automatic resend'))
    } else if (kind === 'disabled') {
      notifyTaskAutoDisabled(task.name)
    }
  })
  feishuConnectionManager.setSessionEventSink(broadcastSessionEvent)
  feishuConnectionManager.setExternalSessionSink(broadcastExternalSession)
  feishuConnectionManager.setSessionOriginRecorder((sessionFile, origin) =>
    sessionOriginIndex.record(sessionFile, origin)
  )
  // Permission gaps and breaker pauses surface in the session that hit them —
  // guidance no longer depends on the model relaying tool-error text.
  feishuConnectionManager.setAuthGapSink((sessionId, notice) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IPC_CHANNELS.FEISHU_AUTH_GAP, { sessionId, ...notice })
    }
  })

  // Connections are Main-owned. The renderer receives only a public status
  // projection and a QR URL; credentials and SDK clients stay here.
  ipcMain.handle(IPC_CHANNELS.CONNECTIONS_LIST, () => [feishuConnectionManager.getSnapshot(), dingTalkConnectionManager.getSnapshot()])
  dingTalkConnectionManager.setStatusListener(snapshot => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(IPC_CHANNELS.DINGTALK_STATUS, snapshot)
    }
  })
  ipcMain.handle(IPC_CHANNELS.DINGTALK_STATUS, () => dingTalkConnectionManager.getSnapshot())
  ipcMain.handle(IPC_CHANNELS.DINGTALK_CONNECT, () => dingTalkConnectionManager.connect())
  ipcMain.handle(IPC_CHANNELS.DINGTALK_CANCEL, () => dingTalkConnectionManager.cancel())
  ipcMain.handle(IPC_CHANNELS.DINGTALK_RECONNECT, () => dingTalkConnectionManager.reconnect())
  ipcMain.handle(IPC_CHANNELS.DINGTALK_DISCONNECT, () => dingTalkConnectionManager.disconnect())
  ipcMain.handle(IPC_CHANNELS.DINGTALK_OPEN_GUIDE, () => shell.openExternal(DINGTALK_GUIDE_URL).then(() => true, () => false))
  feishuDirectConnectionManager.setStatusListener(snapshot => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(IPC_CHANNELS.FEISHU_DIRECT_STATUS, snapshot)
    }
  })
  ipcMain.handle(IPC_CHANNELS.FEISHU_DIRECT_STATUS, () => feishuDirectConnectionManager.getSnapshot())
  ipcMain.handle(IPC_CHANNELS.FEISHU_DIRECT_CONNECT, () => feishuDirectConnectionManager.connect())
  ipcMain.handle(IPC_CHANNELS.FEISHU_DIRECT_CANCEL, () => feishuDirectConnectionManager.cancel())
  ipcMain.handle(IPC_CHANNELS.FEISHU_DIRECT_RECONNECT, () => feishuDirectConnectionManager.reconnect())
  ipcMain.handle(IPC_CHANNELS.FEISHU_DIRECT_DISCONNECT, () => feishuDirectConnectionManager.disconnect())
  ipcMain.handle(IPC_CHANNELS.FEISHU_STATUS, async () => feishuConnectionManager.getSnapshot())
  ipcMain.handle(IPC_CHANNELS.FEISHU_BEGIN_CONNECTION, async (_event, brand: unknown) => {
    return feishuConnectionManager.beginConnection(brand === 'lark' ? 'lark' : 'feishu')
  })
  ipcMain.handle(IPC_CHANNELS.FEISHU_CONNECT_MANUAL, async (_event, raw: unknown) => {
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'invalid credentials', snapshot: feishuConnectionManager.getSnapshot() }
    const input = raw as Record<string, unknown>
    const credentials: FeishuManualCredentials = {
      appId: typeof input.appId === 'string' ? input.appId : '',
      appSecret: typeof input.appSecret === 'string' ? input.appSecret : '',
      brand: input.brand === 'lark' ? 'lark' : 'feishu'
    }
    return feishuConnectionManager.connectManual(credentials)
  })
  ipcMain.handle(IPC_CHANNELS.FEISHU_CANCEL_CONNECTION, async () => feishuConnectionManager.cancelConnection())
  ipcMain.handle(IPC_CHANNELS.FEISHU_BEGIN_REPAIR, async () => feishuConnectionManager.beginPermissionRepair())
  ipcMain.handle(IPC_CHANNELS.FEISHU_DISCONNECT, async () => feishuConnectionManager.disconnect())

  // MCP service connections: the app stewards the runtime's own mcp.json —
  // the renderer never sees tokens, only masked endpoints.
  ipcMain.handle(IPC_CHANNELS.MCP_LIST, () => listMcpConnections())
  ipcMain.handle(IPC_CHANNELS.MCP_ADD, (_event: IpcMainInvokeEvent, input: unknown) => {
    return addMcpConnection(
      input && typeof input === 'object' ? (input as McpAddInput) : {}
    )
  })
  ipcMain.handle(IPC_CHANNELS.MCP_REMOVE, (_event: IpcMainInvokeEvent, name: unknown) => {
    return typeof name === 'string' ? removeMcpConnection(name) : { ok: false, error: 'invalid name' }
  })
  ipcMain.handle(IPC_CHANNELS.MCP_TEST, (_event: IpcMainInvokeEvent, name: unknown) => {
    return typeof name === 'string' ? testMcpConnection(name) : { ok: false, detail: 'invalid name' }
  })
  ipcMain.handle(IPC_CHANNELS.FEISHU_OPEN_URL, async (_event, url: unknown) => {
    return typeof url === 'string' ? feishuConnectionManager.openUrl(url) : false
  })
  ipcMain.handle(IPC_CHANNELS.FEISHU_OAUTH_BEGIN, async (_event, capability: unknown) => {
    const capabilities: FeishuCapability[] = ['docs.read', 'docs.write', 'docs.media', 'sheets.read', 'sheets.write', 'bitable.read', 'bitable.write']
    const allowed = capability === 'all' || capabilities.includes(capability as FeishuCapability)
    return allowed
      ? feishuConnectionManager.beginOAuth(capability as FeishuCapability | 'all')
      : { ok: false, error: '不支持的授权能力', snapshot: feishuConnectionManager.getSnapshot() }
  })
  ipcMain.handle(IPC_CHANNELS.FEISHU_VERIFY_SCOPES, async () => feishuConnectionManager.verifyScopes())
  ipcMain.handle(IPC_CHANNELS.FEISHU_OAUTH_POLL, async () => feishuConnectionManager.pollOAuth())
  ipcMain.handle(IPC_CHANNELS.FEISHU_OAUTH_CANCEL, async () => feishuConnectionManager.cancelOAuth())

  // --- TikTok Ads official MCP connector ---------------------------------
  // The whole OAuth exchange (discovery, dynamic registration, PKCE loopback,
  // token refresh, mcp.json bearer entry) stays in Main; the renderer only
  // ever receives secret-free snapshots.
  ipcMain.handle(IPC_CHANNELS.TIKTOK_STATUS, async () => tiktokAdsConnectionManager.getSnapshot())
  /**
   * 真实连通检测（用户点击触发）：授权状态与网络可达是两回事——MCP 是
   * business-api.tiktok.com 远程端点，代理节点出口被拒时卡片仍显示
   * "已连接"而对话调用全挂。探测做一次真实 MCP 握手（同一路线，绝不
   * 切换节点），如实回报通/不通与原因。
   */
  ipcMain.handle(IPC_CHANNELS.TIKTOK_PROBE, async () => {
    const checkedAt = Date.now()
    let token: string | null = null
    try {
      const credentials = await tiktokAdsConnectionManager.loadFreshCredentials()
      token = credentials?.accessToken ?? null
    } catch {
      token = null
    }
    if (!token) return { ok: false, kind: 'not-authorized', checkedAt }
    try {
      const { TikTokMcpReadingClient } = await import('./integrations/tiktok/tiktokMcpReadingClient')
      const { proxySessionFetch } = await import('./integrations/tiktok/proxyFetch')
      const client = new TikTokMcpReadingClient(token, await proxySessionFetch())
      await Promise.race([
        client.initialize(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('probe-timeout')), 15_000))
      ])
      return { ok: true, checkedAt }
    } catch (error) {
      const { code, detail } = classifyTikTokError(error)
      const kind = code === 'auth' ? 'not-authorized' : code === 'network' ? 'network' : 'api'
      return { ok: false, kind, detail: detail.slice(0, 200), checkedAt }
    }
  })
  ipcMain.handle(IPC_CHANNELS.TIKTOK_BEGIN, async () => tiktokAdsConnectionManager.begin())
  ipcMain.handle(IPC_CHANNELS.TIKTOK_CANCEL, async () => tiktokAdsConnectionManager.cancel())
  ipcMain.handle(IPC_CHANNELS.TIKTOK_DISCONNECT, async () => tiktokAdsConnectionManager.disconnect())
  ipcMain.handle(IPC_CHANNELS.TIKTOK_OPEN_URL, async (_event, url: unknown) => {
    // Only the URL Main itself minted for the in-flight flow may be opened.
    if (typeof url !== 'string') return false
    return tiktokAdsConnectionManager.openAuthorizationUrl(url)
  })

  // MetaAds uses the same Main-owned grant for its card and read-only tools.
  // Neither official OAuth credentials nor arbitrary tool calls cross this IPC.
  ipcMain.handle(IPC_CHANNELS.META_ADS_STATUS, () => getCodexMetaConnectionStatus())
  ipcMain.handle(IPC_CHANNELS.META_ADS_READING, (_event, input: unknown) => readCodexMetaBoard(input))
  ipcMain.handle(IPC_CHANNELS.META_ADS_BEGIN, () => beginCodexMetaConnection())
  ipcMain.handle(IPC_CHANNELS.META_ADS_CANCEL, () => cancelCodexMetaConnection())
  ipcMain.handle(IPC_CHANNELS.META_ADS_DISCONNECT, () => disconnectCodexMetaConnection())
  ipcMain.handle(IPC_CHANNELS.META_ADS_OPEN_URL, (_event, url: unknown) => {
    if (typeof url !== 'string' || url.length > 16384) return false
    return openCodexMetaAuthorizationUrl(url)
  })

  ipcMain.handle(IPC_CHANNELS.META_ADS_PREPARE_PLUGIN, requestMetaAdsPluginSetup)

  // Meta Marketing API 直连（自带 Access Token，只读）：Token 只在 Main 内验证并加密保存。
  ipcMain.handle(IPC_CHANNELS.META_ADS_TOKEN_STATUS, () => metaAdsTokenConnection().getSnapshot())
  ipcMain.handle(IPC_CHANNELS.META_ADS_TOKEN_CONNECT, (_event, token: unknown) => metaAdsTokenConnection().connect(token))
  ipcMain.handle(IPC_CHANNELS.META_ADS_TOKEN_DISCONNECT, () => metaAdsTokenConnection().disconnect())
  ipcMain.handle(IPC_CHANNELS.META_ADS_TOKEN_REFRESH, () => metaAdsTokenConnection().refresh())
  ipcMain.handle(IPC_CHANNELS.META_ADS_TOKEN_SELECT, (_event, accountId: unknown) => metaAdsTokenConnection().selectAccount(accountId))

  // AppsFlyer uses the same Main-owned grant for its card and read-only tools.
  // Neither official OAuth credentials nor arbitrary tool calls cross this IPC.
  ipcMain.handle(IPC_CHANNELS.APPSFLYER_STATUS, async () => {
    await initializeAppsFlyerConnection()
    return getAppsFlyerConnectionSnapshot()
  })
  ipcMain.handle(IPC_CHANNELS.APPSFLYER_BEGIN, () => beginAppsFlyerConnection())
  ipcMain.handle(IPC_CHANNELS.APPSFLYER_CANCEL, () => cancelAppsFlyerConnection())
  ipcMain.handle(IPC_CHANNELS.APPSFLYER_DISCONNECT, () => disconnectAppsFlyerConnection())
  ipcMain.handle(IPC_CHANNELS.APPSFLYER_OPEN_URL, (_event, url: unknown) => {
    if (typeof url !== 'string' || url.length > 16384) return false
    return openAppsFlyerAuthorizationUrl(url)
  })
  // Master-refresh re-pull for AF dataset cards: explicit window dates only
  // (the renderer derives them from the board's master scope), over the specs
  // the agent recorded when it built the board.
  ipcMain.handle(IPC_CHANNELS.APPSFLYER_DATASET_REFRESH, async (_event, raw: unknown) => {
    const request = parseAppsFlyerDatasetRefreshRequest(raw)
    if (!request) return { ok: false, error: 'invalid-refresh-request', results: [] }
    return pullAppsFlyerDatasets({ window: { start: request.start, end: request.end }, datasetIds: request.datasetIds })
  })

  // --- TikTok 报表接入（Open API v1.3 → "TikTok 报表" 数据集） -------------
  // Credentials stay in Main (0600 userData JSON); the renderer only receives
  // the masked projection. Every payload is length/shape bounded here — no
  // filesystem paths, ever.
  ipcMain.handle(IPC_CHANNELS.TIKTOK_CREDENTIALS_SET, (_event, raw: unknown) => {
    return setTikTokCredentials(raw)
  })
  ipcMain.handle(IPC_CHANNELS.TIKTOK_CREDENTIALS_LIST, () => tiktokReportService.getStatus().info)
  ipcMain.handle(IPC_CHANNELS.TIKTOK_REFRESH_NOW, () => tiktokReportService.refreshNow())
  ipcMain.handle(IPC_CHANNELS.TIKTOK_AUTOREFRESH_SET, (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') {
      return { ...tiktokReportService.getStatus(), error: 'invalid-input' }
    }
    return tiktokReportService.setAutoRefresh(enabled)
  })
  ipcMain.handle(IPC_CHANNELS.TIKTOK_REPORT_STATUS, () => tiktokReportService.getStatus())

  // --- TT 读数 board module ----------------------------------------------
  // Reads TikTok Ads straight onto the board: the token comes from the shared
  // resolver (OAuth connector's auto-refreshed token first, paste store as
  // fallback) and the aggregation happens in Main. Input is bounded strings
  // only; failures return stable reading error codes (shared/readingError).
  const ttReadingRequests = new TikTokReadingRequests()
  const runTtReading = async <T>(event: IpcMainInvokeEvent, requestId: unknown, run: (deps: { signal?: AbortSignal; onProgress?: (value: { completed: number; total: number; succeeded: number; today?: import('../shared/todayReading').TikTokTodayProgressItem }) => void; onCommitting?: () => void; onDatasetCommitted?: () => void }) => Promise<T>): Promise<T | { ok: false; error: 'invalid-input' }> => {
    const onDestroyed = () => ttReadingRequests.cancelOwner(event.sender.id)
    event.sender.once('destroyed', onDestroyed)
    try {
      return await ttReadingRequests.run(event.sender.id, requestId, (deps) => run({ ...deps, onDatasetCommitted: () => {
        for (const win of BrowserWindow.getAllWindows()) {
          try { if (!win.isDestroyed()) win.webContents.send(IPC_CHANNELS.TT_READING_DATASET_CHANGED) } catch { /* a closing window must not prevent other notifications */ }
        }
      } }), (value) => {
        if (!event.sender.isDestroyed()) event.sender.send(IPC_CHANNELS.TT_READING_PROGRESS, value)
      })
    } finally {
      event.sender.removeListener('destroyed', onDestroyed)
    }
  }
  ipcMain.handle(IPC_CHANNELS.TT_READING_CANCEL, (event, requestId: unknown) => ttReadingRequests.cancel(event.sender.id, requestId))
  ipcMain.handle(IPC_CHANNELS.TT_READING_SUMMARY, (event, raw: unknown) => {
    const input = (raw ?? {}) as { advertiserIds?: unknown; range?: unknown; requestId?: unknown }
    return runTtReading(event, input.requestId, (deps) => buildTikTokReadingSummary(input, deps))
  })
  ipcMain.handle(IPC_CHANNELS.TT_READING_TODAY, (event, raw: unknown) => {
    const input = (raw ?? {}) as { range?: unknown; startDate?: unknown; endDate?: unknown; advertiserId?: unknown; requestId?: unknown }
    return runTtReading(event, input.requestId, (deps) => buildTikTokTodayReading(input, deps))
  })
  ipcMain.handle(IPC_CHANNELS.TT_READING_ADVERTISERS_LIST, async () => {
    return listTikTokMcpReadingAdvertisers()
  })
  ipcMain.handle(IPC_CHANNELS.TT_READING_ADVERTISERS_SET, (_event, raw: unknown) => setTikTokReadingAdvertisers(raw))

  // --- FB 报表导入读数（fb-report-reading 模块）---------------------------
  // The renderer sends only a widget id. Main owns the file dialog, size
  // caps, parsing and persistence; an unverified import never overwrites
  // the stored reading (fail closed, keep old data).
  ipcMain.handle(IPC_CHANNELS.FB_REPORT_IMPORT, async (_event, raw: unknown) => {
    const input = (raw ?? {}) as { widgetId?: unknown }
    const widgetId =
      typeof input.widgetId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(input.widgetId) ? input.widgetId : null
    if (!widgetId) return { ok: false, error: 'invalid-widget' }
    const picked = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'CSV', extensions: ['csv', 'txt'] }]
    })
    if (picked.canceled || picked.filePaths.length === 0) return { ok: false, canceled: true }
    return importFbReportFile(widgetId, picked.filePaths[0])
  })
  ipcMain.handle(IPC_CHANNELS.FB_REPORT_READING_GET, (_event, raw: unknown) => {
    const input = (raw ?? {}) as { widgetId?: unknown }
    const widgetId =
      typeof input.widgetId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(input.widgetId) ? input.widgetId : null
    if (!widgetId) return null
    return readFbReportReadings()[widgetId] ?? null
  })
  // Keep the old channel callable, but fail before opening an export panel.
  ipcMain.handle(IPC_CHANNELS.FB_REPORT_AUTO_FETCH, async () => {
    return suspendedFacebookBrowserResult()
  })

  // Google links and file paths remain Main-owned. A failed refresh keeps the last verified reading.
  const googleWidgetId = (raw: unknown): string | null => {
    const id = (raw as { widgetId?: unknown } | null)?.widgetId
    if (typeof id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(id)) return null
    return listBoards().some((board) => board.widgets.some((widget) => widget.id === id && widget.type === 'google-report-reading')) ? id : null
  }
  ipcMain.handle(IPC_CHANNELS.GOOGLE_REPORT_IMPORT, async (_event, raw: unknown) => {
    const widgetId = googleWidgetId(raw)
    if (!widgetId) return { ok: false, error: 'invalid-widget' }
    const picked = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'Google Ads CSV', extensions: ['csv', 'txt'] }] })
    if (picked.canceled || !picked.filePaths[0]) return { ok: false, canceled: true }
    return importGoogleReportFile(widgetId, picked.filePaths[0])
  })
  ipcMain.handle(IPC_CHANNELS.GOOGLE_REPORT_READING_GET, (_event, raw: unknown) => {
    const widgetId = googleWidgetId(raw)
    return widgetId ? readGoogleReportReadings()[widgetId] ?? null : null
  })
  ipcMain.handle(IPC_CHANNELS.GOOGLE_REPORT_AUTO_FETCH, async (_event, raw: unknown) => {
    const widgetId = googleWidgetId(raw)
    if (!widgetId) return { ok: false, error: 'invalid-widget' }
    const reportUrl = (raw as { reportUrl?: unknown }).reportUrl
    if (typeof reportUrl !== 'string' || !validGoogleReportUrl(reportUrl)) return { ok: false, fetchError: 'invalid-url' }
    const fetched = await autoFetchGoogleReportCsv(reportUrl)
    if (!fetched.ok || !fetched.filePath) return { ok: false, fetchError: fetched.error ?? 'fetch-failed', detail: fetched.detail }
    try {
      return importGoogleReportFile(widgetId, fetched.filePath, undefined, reportUrl, fetched.context)
    } finally {
      // This file is minted by Main for this read; never retain a raw account export.
      try { fs.unlinkSync(fetched.filePath) } catch { /* already removed by download cleanup */ }
    }
  })

  // --- Figma Dev Mode MCP connector (local, code-token-only flavor) ------
  ipcMain.handle(IPC_CHANNELS.FIGMA_STATUS, async () => figmaConnectionManager.refreshStatus())
  ipcMain.handle(IPC_CHANNELS.FIGMA_CONNECT, async () => figmaConnectionManager.connect())
  ipcMain.handle(IPC_CHANNELS.FIGMA_DISCONNECT, async () => figmaConnectionManager.disconnect())

  ipcMain.handle(IPC_CHANNELS.OMP_DETECT, async (_event: IpcMainInvokeEvent, force?: boolean) => {
    return force ? refreshRuntimeSelection() : detectCli()
  })

  // CLI version + RPC feature surface for the settings page.
  ipcMain.handle(IPC_CHANNELS.OMP_CAPABILITIES, async (_event, retryVersion?: boolean) => {
    return getCapabilities(retryVersion === true)
  })

  ipcMain.handle(
    IPC_CHANNELS.OMP_LIST_SESSIONS,
    async () => listSessions()
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_CREATE_SESSION,
    async (
      _event: IpcMainInvokeEvent,
      grantId: string,
      overrides?: { modelSelector?: unknown; thinkingLevel?: unknown; skillId?: unknown; permissionMode?: unknown }
    ) => {
      await runtimeSettings().waitForModelDiscovery()
      const resolved = requireGrant(grantId)
      if (!resolved) {
        throw new Error('createSession requires a valid WorkspaceGrant id')
      }
      const { realPath } = resolved
      if (overrides?.permissionMode !== undefined && overrides.permissionMode !== 'readonly') throw new Error('Invalid analysis permission mode')
      // Next-session overrides: validated, spawn-arg scoped, one-shot.
      const modelSelector =
        typeof overrides?.modelSelector === 'string' &&
        isValidModelSelector(overrides.modelSelector) &&
        splitModelSelector(overrides.modelSelector)
          ? overrides.modelSelector
          : undefined
      const thinkingLevel = SESSION_LEVELS.includes(overrides?.thinkingLevel as SessionThinkingSelection)
        ? (overrides?.thinkingLevel as SessionThinkingSelection)
        : undefined
      // One-shot SKILL launch: Main resolves the id to SOP text itself; the
      // renderer never supplies prompt content, only a validated entry id.
      let skillSystemPrompt: string | undefined
      if (overrides?.skillId !== undefined) {
        if (typeof overrides.skillId !== 'string') {
          throw new Error('createSession skillId must be a string')
        }
        const skill = readSkillSystemPrompt(overrides.skillId, getStore('language'))
        if (!skill.ok) {
          throw new Error('createSession skill unavailable: ' + skill.error)
        }
        skillSystemPrompt = skill.prompt
      }
      return createSession(realPath, broadcastSessionEvent, {
        ...(modelSelector ? { modelSelector } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(overrides?.permissionMode === 'readonly' ? { permissionMode: 'readonly' as const } : {}),
        ...(skillSystemPrompt ? { skillSystemPrompt } : {})
      })
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_SEND_MESSAGE,
    async (
      _event: IpcMainInvokeEvent,
      sessionId: string,
      text: string,
      images?: unknown,
      streamingBehavior?: unknown
    ) => {
      const validated = validatePromptImages(images)
      if (validated === false) return false
      return sendMessage(
        sessionId,
        text,
        validated,
        sanitizeStreamingBehavior(streamingBehavior),
        _event.sender
      )
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_KILL_SESSION,
    async (_event: IpcMainInvokeEvent, sessionId: string) => {
      return killSession(sessionId)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_ABORT_SESSION,
    async (_event: IpcMainInvokeEvent, sessionId: string) => {
      return abortSession(sessionId)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_RESPOND_UI,
    async (_event: IpcMainInvokeEvent, sessionId: string, requestId: string, answer: unknown) => {
      if (typeof sessionId !== 'string' || typeof requestId !== 'string' || !requestId) return false
      const memoryAnswer = respondMemoryMutation(sessionId, requestId, answer, _event.sender)
      if (memoryAnswer !== undefined) return memoryAnswer
      return respondExtensionUi(sessionId, requestId, answer)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_SET_MODEL,
    async (_event: IpcMainInvokeEvent, sessionId: string, provider: string, modelId: string) => {
      if (typeof provider !== 'string' || typeof modelId !== 'string') return false
      const selector = `${provider}/${modelId}`
      if (!splitModelSelector(selector)) return false
      return setSessionModel(sessionId, provider, modelId)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.PACKAGES_SEARCH,
    async (_event: IpcMainInvokeEvent, query: unknown, curatedOnly: unknown) => {
      return searchCommunityPackages(typeof query === 'string' ? query : '', curatedOnly === true)
    }
  )

  ipcMain.handle(IPC_CHANNELS.PI_LIST_MODELS, async () => {
    return listAvailableModels()
  })

  ipcMain.handle(
    IPC_CHANNELS.OMP_SESSION_STATS,
    async (_event: IpcMainInvokeEvent, sessionId: string) => {
      if (typeof sessionId !== 'string' || !sessionId) return null
      return getSessionStats(sessionId)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_LIST_COMMANDS,
    async (_event: IpcMainInvokeEvent, sessionId: string) => {
      if (typeof sessionId !== 'string' || !sessionId) return []
      return listSessionCommands(sessionId)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_COMPACT,
    async (_event: IpcMainInvokeEvent, sessionId: string) => {
      if (typeof sessionId !== 'string' || !sessionId) return false
      return compactSession(sessionId)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_STEER,
    async (_event: IpcMainInvokeEvent, sessionId: string, message: string, images?: unknown) => {
      if (typeof sessionId !== 'string' || !sessionId || typeof message !== 'string') return false
      const validated = validatePromptImages(images)
      return validated !== false && steer(sessionId, message, validated, _event.sender)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_FOLLOW_UP,
    async (_event: IpcMainInvokeEvent, sessionId: string, message: string, images?: unknown) => {
      if (typeof sessionId !== 'string' || !sessionId || typeof message !== 'string') return false
      const validated = validatePromptImages(images)
      return validated !== false && followUp(sessionId, message, validated, _event.sender)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_SET_THINKING,
    async (_event: IpcMainInvokeEvent, sessionId: string, level: SessionThinkingSelection) => {
      if (typeof sessionId !== 'string' || !sessionId) return false
      if (!SESSION_LEVELS.includes(level)) return false
      return setThinkingLevel(sessionId, level)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_UPDATE_APPROVAL_CONFIG,
    async (_event: IpcMainInvokeEvent, sessionId: string, mode: PermissionMode) => {
      if (typeof sessionId !== 'string' || !sessionId) return false
      if (!PERMISSION_MODES.includes(mode)) return false
      return updateApprovalConfig(sessionId, mode)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_EXPORT_HTML,
    async (_event: IpcMainInvokeEvent, sessionId: string) => {
      if (typeof sessionId !== 'string' || !sessionId) return null
      // The renderer may NOT choose an arbitrary destination: the host always
      // exports to a Main-owned safe directory (Downloads) with a sanitized
      // filename, then reveals it in the Finder.
      const downloads = getWorkspaceSystemPaths().downloads
      if (!downloads) return null
      const target = path.join(
        downloads,
        defaultExportFileName(getSession(sessionId)?.title, sessionId)
      )
      const saved = await exportHtml(sessionId, target)
      if (saved) shell.showItemInFolder(saved)
      return saved
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_SESSION_STATE,
    async (_event: IpcMainInvokeEvent, sessionId: string) => {
      if (typeof sessionId !== 'string' || !sessionId) return null
      const state = await getSessionState(sessionId)
      // Every fresh session funnels through here right after creation (the
      // renderer backfills its own copy) — tap it so Main's record also
      // learns the durable file the title overlay keys on.
      if (state?.sessionFile) {
        markSessionFile(sessionId, state.sessionFile)
        nameSessionDurally.fileAvailable(sessionId, state.sessionFile)
      }
      return state
    }
  )

  // Durable transcript of a LIVE session, validated + parsed Main-side (the
  // same get_messages mapping the resume path uses). Used to backfill
  // externally-created sessions (e.g. Feishu) when the GUI opens them.
  ipcMain.handle(
    IPC_CHANNELS.OMP_SESSION_TRANSCRIPT,
    async (_event: IpcMainInvokeEvent, sessionId: unknown) => readSessionTranscript(sessionId)
  )

  // Cross-project read-only history listing. Metadata only (uuid/title/
  // timestamp/cwd from the runtime's own session files) — no capability is
  // minted here; resume/delete still require the workspace-bound grant flow.
  ipcMain.handle(IPC_CHANNELS.OMP_LIST_ALL_SESSION_HISTORY, async () => {
    await sessionOriginIndex.ready()
    const all = await listAllSessions(undefined, Infinity)
    const overlays = sessionTitleOverlays()
    return all.map((entry) => {
      const origin = sessionOriginIndex.lookup(entry.filePath)
      return {
        uuid: entry.uuid,
        // Same overlay as the workspace list — the cross-project rows must
        // not show a stale title next to their renamed workspace twin.
        title: overlays.size ? overlays.get(normalizeSessionTitleFile(entry.filePath))?.title ?? entry.title : entry.title,
        timestamp: entry.timestamp,
        cwd: entry.cwd,
        ...(entry.importedFrom ? { importedFrom: entry.importedFrom } : {}),
        // Same provenance annotation as the per-workspace listing: cross-project
        // rows keep their 飞书/任务 badge instead of silently losing it.
        ...(origin ? { origin } : {})
      }
    })
  })

  ipcMain.handle(
    IPC_CHANNELS.OMP_LIST_SESSION_HISTORY,
    async (event: IpcMainInvokeEvent, grantId: string) => {
      const resolved = requireGrant(grantId)
      if (!resolved) return []
      bindHistorySessionGrantOwnerCleanup(event)
      await sessionOriginIndex.ready()
      const history = await listSessionHistory(resolved.realPath)
      await pruneSessionTitles()
      const overlays = sessionTitleOverlays()
      const annotated = history.map((entry) => {
        const origin = sessionOriginIndex.lookup(entry.filePath)
        // Renames/auto-names live in the settings overlay — omp's own title
        // line is stale until (unless) it flushes.
        const title = overlays.size ? overlays.get(normalizeSessionTitleFile(entry.filePath))?.title : undefined
        const withTitle = title ? { ...entry, title } : entry
        return origin ? { ...withTitle, origin } : withTitle
      })
      return historySessionGrantManager.mintForWorkspace(annotated, {
        workspaceGrantId: resolved.grant.id,
        workspaceRealPath: resolved.realPath,
        ownerWebContentsId: event.sender.id
      })
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_RESUME_SESSION,
    async (event: IpcMainInvokeEvent, grantId: string, historyId: unknown, modelSelector?: unknown) => {
      const resolved = requireGrant(grantId)
      if (!resolved || typeof historyId !== 'string') return null
      bindHistorySessionGrantOwnerCleanup(event)
      return historySessionGrantManager.withResolved(
        historyId,
        {
          workspaceGrantId: resolved.grant.id,
          workspaceRealPath: resolved.realPath,
          ownerWebContentsId: event.sender.id
        },
        async (filePath) => {
          if (isRecoveryWorkspacePathTooLong(resolved.realPath)) return { error: 'workspace_path_too_long' }
          await runtimeSettings().waitForModelDiscovery()
          const isRepair = modelSelector !== undefined
          const repaired = isRepair
            ? await sessionRecovery.repairHistory(filePath, historySessionGrantManager.descriptorUuid(historyId) ?? undefined, resolved.realPath, modelSelector)
            : null
          if (repaired && !repaired.ok) return { error: repaired.error }
          const journal = repaired?.filePath ?? filePath
          await sessionOriginIndex.ready()
          // Provenance survives the restart through the origin index: pass it
          // back into the resumed session so the live row regains its badge,
          // and refresh the recording (the file may have been re-created).
          const origin = sessionOriginIndex.lookup(filePath)
          if (origin) sessionOriginIndex.record(journal, origin)
          // The session must be BORN with its durable overlay title: the
          // renderer pulls the live registry on the 'connected' event, seconds
          // before this handler's response arrives — a title patched after
          // the fact still flashes the project-dir default for that window.
          const overlay = sessionTitleOverlays().get(normalizeSessionTitleFile(filePath))
          const overlayTitle = overlay?.title
          const disk = overlayTitle ? null : await readSessionHistoryMetadata(filePath)
          const initialTitle = repaired?.title ?? overlayTitle ?? disk?.title
          let resumed: Awaited<ReturnType<typeof resumeSession>>
          try {
            resumed = await resumeSession(resolved.realPath, broadcastSessionEvent, journal, {
              inPlace: true,
              ...(typeof modelSelector === 'string' ? { modelSelector } : {}),
              ...(origin ? { origin } : {}),
              ...(initialTitle ? { initialTitle } : {}),
              ...(overlay?.metadata ? { initialTitleMetadata: overlay.metadata } : {})
            })
          } catch (error) {
            // The session spawned but its transcript could not be fetched.
            // Report this distinctly so the GUI keeps the row and tells the
            // user, instead of opening a blank chat that reads as data loss.
            if (error instanceof ResumeTranscriptError) return { error: 'transcript_unavailable' }
            if (error instanceof ResumeModelUnavailableError) return { error: 'saved_model_unavailable' }
            return { error: 'resume_failed' }
          }
          if (!resumed) return { error: 'resume_failed' }
          const metadata = overlay?.metadata
          const source = metadata?.source ?? (overlayTitle ? 'manual' : undefined)
          if (source) {
            const live = getSession(resumed.session.id)
            if (live) { live.titleSource = source; live.titleRevision = metadata?.revision ?? 0 }
          }
          // The runtime keeps the file path in Main for --session and durable
          // metadata reconstruction. The renderer needs only the opaque
          // history capability to merge the resulting live row.
          const { resumeFrom: _resumeFrom, sessionFile: _sessionFile, ...session } = resumed.session
          return {
            ...resumed,
            session: isRepair ? session : { ...session, resumedHistoryId: historyId }
          }
        }
      )
    }
  )

  /** AI 看板卡片生成：默认对话模型的一次性隔离调用（无会话、无工具）。 */
  ipcMain.handle(IPC_CHANNELS.BOARD_AI_WIDGET, async (_event, raw: unknown) => {
    const request = raw as { requestId?: unknown; instruction?: unknown; context?: unknown }
    if (!request || typeof request !== 'object') return { ok: false, error: 'invalid-input' }
    const context = request.context as AiWidgetBoardContext
    return requestAiBoardWidget({
      requestId: String(request.requestId ?? ''),
      instruction: String(request.instruction ?? ''),
      context
    })
  })

  ipcMain.handle(
    IPC_CHANNELS.OMP_PEEK_SESSION,
    async (event: IpcMainInvokeEvent, grantId: string, historyId: unknown) => {
      const resolved = requireGrant(grantId)
      if (!resolved || typeof historyId !== 'string') return null
      bindHistorySessionGrantOwnerCleanup(event)
      return historySessionGrantManager.withResolved(
        historyId,
        {
          workspaceGrantId: resolved.grant.id,
          workspaceRealPath: resolved.realPath,
          ownerWebContentsId: event.sender.id
        },
        async (filePath) => {
          const messages = await readSessionFileTranscript(filePath)
          if (!messages) return { ok: false, error: 'transcript-unreadable' }
          return { ok: true, messages }
        }
      )
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_FORK_SESSION,
    async (
      event: IpcMainInvokeEvent,
      grantId: string,
      payload: { historyId?: unknown; liveSessionId?: unknown; reply?: ReplyForkTarget; keepUserTurns?: unknown; completeTurnsOnly?: unknown }
    ) => {
      const resolved = requireGrant(grantId)
      if (!resolved || !payload || typeof payload !== 'object') return null
      const keep =
        payload.keepUserTurns === undefined || payload.keepUserTurns === null
          ? undefined
          : typeof payload.keepUserTurns === 'number' && Number.isFinite(payload.keepUserTurns) && payload.keepUserTurns >= 1
            ? Math.floor(payload.keepUserTurns)
            : -1
      if (keep === -1) return { error: 'invalid-request' }
      const completeOnly = payload.completeTurnsOnly === true
      const reply = payload.reply
      if (reply !== undefined && (!reply || typeof reply !== 'object' || typeof reply.key !== 'string' ||
        !/^[0-9a-f]{64}$/.test(reply.key) || !Number.isSafeInteger(reply.total) || !Number.isSafeInteger(reply.occurrence) ||
        reply.occurrence < 1 || reply.occurrence > reply.total || keep !== undefined || completeOnly)) return { error: 'invalid-request' }
      const isBranch = !!reply || keep !== undefined || completeOnly
      async function forkForChat(file: string, live?: ReturnType<typeof getSession>) {
        const options = { reply, keepUserTurns: keep, completeTurnsOnly: completeOnly }
        if (!isBranch) {
          const fork = await forkSessionFile(file, { ...options, titleSuffix: '（副本）' })
          const overlay = live ? undefined : sessionTitleOverlays().get(normalizeSessionTitleFile(file))
          const base = live?.title || overlay?.title
          return { ...fork, initialTitle: base ? base.slice(0, 100) + '（副本）' : undefined, initialTitleMetadata: overlay?.metadata }
        }
        const liveTitle = live && (live.titleSource || live.title !== path.basename(live.cwd)) ? live.title : undefined
        const fork = await forkNumberedSessionFile(file, options, {
          liveTitle, resumeFrom: live?.resumeFrom,
          titles: () => ({ overlays: sessionTitleOverlays(), live: listSessions().map(session => session.title) })
        })
        return { ...fork, initialTitle: fork.title, initialTitleMetadata: { source: 'manual' as const, revision: 0 } }
      }
      // LIVE session fork: the durable file comes from Main's own session
      // record. Bind that source to the supplied workspace grant before
      // writing a copy or starting a process.
      if (typeof payload.liveSessionId === 'string' && payload.historyId === undefined) {
        const live = getSession(payload.liveSessionId)
        if (!live) return { error: 'session-not-found' }
        try {
          if (canonicalExistingPath(live.cwd) !== resolved.realPath) return { error: 'invalid-request' }
          const state = !live.sessionFile || live.resumeFrom ? await getSessionState(live.id) : null
          const file = state?.sessionFile ?? live.sessionFile ?? live.resumeFrom
          if (!file) return { error: 'session-not-found' }
          // A locally restricted session keeps its mode. An explicit GUI fork
          // of a Feishu-origin session follows the existing local resume policy.
          const permissionMode = live.origin === 'feishu' ? undefined : live.readonly ? 'readonly' : live.nativePermissionMode
          const fork = await forkForChat(file, live)
          const forked = await resumeSession(resolved.realPath, broadcastSessionEvent, fork.filePath, {
            ...(permissionMode ? { permissionMode } : {}),
            initialTitle: fork.initialTitle, initialTitleMetadata: fork.initialTitleMetadata
          })
          if (!forked) return null
          const { resumeFrom: _resumeFrom, sessionFile: _sessionFile, ...session } = forked.session
          return { ...forked, session }
        } catch {
          return { error: 'fork-failed' }
        }
      }
      // HISTORY fork: resolve through the same capability manager as resume.
      if (typeof payload.historyId !== 'string') return { error: 'invalid-request' }
      bindHistorySessionGrantOwnerCleanup(event)
      return historySessionGrantManager.withResolved(
        payload.historyId,
        {
          workspaceGrantId: resolved.grant.id,
          workspaceRealPath: resolved.realPath,
          ownerWebContentsId: event.sender.id
        },
        async (filePath) => {
          try {
            const fork = await forkForChat(filePath)
            const forked = await resumeSession(resolved.realPath, broadcastSessionEvent, fork.filePath, {
              initialTitle: fork.initialTitle, initialTitleMetadata: fork.initialTitleMetadata
            })
            if (!forked) return null
            const { resumeFrom: _resumeFrom, sessionFile: _sessionFile, ...session } = forked.session
            return { ...forked, session }
          } catch {
            return { error: 'fork-failed' }
          }
        }
      )
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_DELETE_SESSION_FILE,
    async (event: IpcMainInvokeEvent, grantId: string, historyId: unknown) => {
      const resolved = requireGrant(grantId)
      if (!resolved) return false
      bindHistorySessionGrantOwnerCleanup(event)
      const context = {
        workspaceGrantId: resolved.grant.id,
        workspaceRealPath: resolved.realPath,
        ownerWebContentsId: event.sender.id
      }
      const deleted = await historySessionGrantManager.withResolved(historyId, context, async (filePath) => {
        const declaredUuid = historySessionGrantManager.descriptorUuid(historyId)
        // Copy-proof: sweep same-uuid copies in every layout, or the scanner
        // resurrects the session from its legacy/sanitized duplicate.
        const result = await deleteSessionFileEverywhere(filePath, undefined, (fileUuid, remove) =>
          sessionDeletionLocks.runDeletion([declaredUuid, fileUuid], remove)
        )
        if (result === true) {
          historySessionGrantManager.revoke(historyId)
          forgetSessionTitle(filePath)
        }
        return result
      })
      if (deleted === 'locked') return 'locked'
      if (deleted === true) return true
      // The inode pin no longer matches (omp resume rewrites the file in
      // place) or the file is gone. Sweep by the descriptor's uuid instead so
      // a rewritten row can always be deleted.
      return historySessionGrantManager.deleteStale(historyId, context)
    }
  )

  // Workspace-independent delete: a cross-project history row carries only its
  // durable uuid — never a capability minted for the active workspace — so
  // deleting it (e.g. after a failed restore) must not depend on which project
  // is open. Main resolves the uuid to every transcript copy inside its own
  // sessions root; the renderer never supplies a path.
  ipcMain.handle(
    IPC_CHANNELS.OMP_DELETE_SESSION_BY_UUID,
    async (event: IpcMainInvokeEvent, grantId: string, uuid: unknown) => {
      const resolved = requireGrant(grantId)
      if (!resolved) return false
      bindHistorySessionGrantOwnerCleanup(event)
      return historySessionGrantManager.deleteByUuid(uuid)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_DELETE_LIVE_SESSION,
    async (event: IpcMainInvokeEvent, grantId: string, sessionId: unknown) => {
      if (!requireGrant(grantId) || typeof sessionId !== 'string') return false
      bindHistorySessionGrantOwnerCleanup(event)
      const session = getSession(sessionId)
      if (!session) return false
      const retainedUuid = session.draftSessionUuid
      // A resumed runtime may have switched files since the first get_state.
      const state = !session.sessionFile || session.resumeFrom ? await getSessionState(sessionId) : null
      const currentFile = state?.sessionFile ?? session.sessionFile
      const readUuid = async (file: string | undefined) =>
        file && isSessionFilePath(file) ? readSessionUuid(file) : null
      const [currentUuid, sourceUuid] = await Promise.all([
        readUuid(currentFile),
        session.resumeFrom !== currentFile ? readUuid(session.resumeFrom) : null
      ])
      const uuid = [currentUuid, state?.draftSessionUuid, session.draftSessionUuid, sourceUuid].find(isSessionUuid)
      if (!uuid && (!state || currentFile || session.resumeFrom || state.messageCount !== 0)) return false

      return sessionDeletionLocks.runDeletion([retainedUuid, currentUuid, sourceUuid, uuid], async () => {
        if (getSession(sessionId) !== session || !killSession(sessionId)) return false
        return uuid ? historySessionGrantManager.deleteByUuid(uuid) : true
      })
    }
  )

  ipcMain.handle(IPC_CHANNELS.OMP_SET_SESSION_LOCKED, (_event, uuid: unknown, locked: unknown) =>
    sessionDeletionLocks.setLocked(uuid, locked)
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_SET_SESSION_NAME,
    async (_event: IpcMainInvokeEvent, sessionId: string, name: string, options?: unknown) => {
      if (typeof sessionId !== 'string' || !sessionId || typeof name !== 'string') return null
      if (options !== undefined) {
        if (!options || typeof options !== 'object' || Array.isArray(options)) return null
        const value = options as Record<string, unknown>
        if (value.source !== 'auto' || (value.revision !== undefined && (!Number.isSafeInteger(value.revision) || (value.revision as number) < 0))) return null
        return nameSessionDurally(sessionId, name, { source: 'auto', ...(value.revision === undefined ? {} : { revision: value.revision as number }) })
      }
      return nameSessionDurally(sessionId, name)
    }
  )

  // Subagent bridge — typed, validated. The renderer NEVER issues arbitrary OMP
  // commands; only these two read paths are exposed (roster + child transcript).
  ipcMain.handle(
    IPC_CHANNELS.OMP_GET_SUBAGENTS,
    async (_event: IpcMainInvokeEvent, sessionId: string) => {
      if (typeof sessionId !== 'string' || !sessionId) return null
      return getSubagents(sessionId)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.OMP_GET_SUBAGENT_MESSAGES,
    async (_event: IpcMainInvokeEvent, sessionId: string, selector: unknown) => {
      if (typeof sessionId !== 'string' || !sessionId) return null
      return getSubagentMessages(sessionId, sanitizeSubagentSelector(selector))
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.CHECKPOINT_CREATE,
    async (_event: IpcMainInvokeEvent, sessionId: string, msgIndex: number, promptPreview: string) => {
      if (typeof sessionId !== 'string' || !sessionId) return null
      const session = getSession(sessionId)
      if (!session) return null
      const snapshot = await createCheckpoint(session.cwd)
      if (!snapshot) return null
      const info: CheckpointInfo = {
        id: crypto.randomUUID(),
        sessionId,
        sha: snapshot.sha,
        untracked: snapshot.untracked,
        promptPreview: typeof promptPreview === 'string' ? promptPreview.slice(0, 80) : '',
        msgIndex: typeof msgIndex === 'number' ? msgIndex : 0,
        createdAt: Date.now(),
        kind: 'turn'
      }
      saveCheckpoint(info)
      return info
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.CHECKPOINT_LIST,
    async (_event: IpcMainInvokeEvent, sessionId: string) => {
      if (typeof sessionId !== 'string' || !sessionId) return []
      return listCheckpoints(sessionId)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.CHECKPOINT_RESTORE,
    async (_event: IpcMainInvokeEvent, id: string) => {
      if (typeof id !== 'string' || !id) return { ok: false, log: 'invalid checkpoint id' }
      const checkpoint = getCheckpoint(id)
      if (!checkpoint) return { ok: false, log: 'Checkpoint not found.' }
      const session = getSession(checkpoint.sessionId)
      if (!session) return { ok: false, log: 'Session is no longer running.' }
      // Reversible restore: Main snapshots the CURRENT worktree first and
      // saves it as a linked 'pre-undo' checkpoint, so an undo can itself be
      // undone and the agent's post-turn work survives a misclick. Used by
      // both the per-turn chip and the message rollback menu.
      return restoreCheckpointReversible({
        sessionId: checkpoint.sessionId,
        projectDir: session.cwd,
        targetSha: checkpoint.sha,
        targetUntracked: checkpoint.untracked,
        msgIndex: checkpoint.msgIndex
      })
    }
  )

  // Per-turn change summary for the transcript chip. The renderer only ever
  // sends a checkpoint id minted by Main; project dir and snapshot sha are
  // resolved here. null = non-git project / unknown id / unavailable diff.
  ipcMain.handle(IPC_CHANNELS.CHECKPOINT_DIFF, async (_event: IpcMainInvokeEvent, id: string) => {
    if (typeof id !== 'string' || !id) return null
    const checkpoint = getCheckpoint(id)
    if (!checkpoint) return null
    const session = getSession(checkpoint.sessionId)
    if (!session) return null
    return diffCheckpoint(session.cwd, checkpoint.sha)
  })

  ipcMain.handle(
    IPC_CHANNELS.GIT_INFO,
    async (_event: IpcMainInvokeEvent, grantId: string) => {
      const resolved = requireGrant(grantId)
      if (!resolved) return null
      return getGitInfo(resolved.realPath)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.GIT_FILE_DIFF,
    async (_event: IpcMainInvokeEvent, grantId: string, filePath: string) => {
      const resolved = requireGrant(grantId)
      if (!resolved) return null
      if (typeof filePath !== 'string' || !filePath.trim()) return null
      return getFileDiff(resolved.realPath, filePath)
    }
  )

  // Resolve attachment capabilities in Main. Use the same journal identity
  // for live sessions and history previews of the same conversation.
  async function attachmentContext(event: IpcMainInvokeEvent, grantId: unknown, sessionId: unknown) {
    const workspace = requireGrant(grantId)
    if (!workspace) return
    let readMessages: () => ReturnType<typeof readSessionTranscript> = async () => null
    let attachmentSessionScope: string | undefined
    try {
      if (sessionId != null) {
        if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512) return
        if (sessionId.startsWith('preview:')) {
          const historyId = sessionId.slice(8)
          const context = { workspaceGrantId: workspace.grant.id, workspaceRealPath: workspace.realPath, ownerWebContentsId: event.sender.id }
          const journal = await historySessionGrantManager.resolve(historyId, context)
          if (!journal) return
          attachmentSessionScope = JSON.stringify([event.sender.id, 'journal', journal])
          readMessages = () => historySessionGrantManager.withResolved(historyId, context,
            journal => readSessionFileTranscript(journal, { hydrateImages: false }))
        } else {
          const live = getSession(sessionId)
          if (!live || canonicalExistingPath(live.cwd) !== workspace.realPath) return
          const journal = live.sessionFile ?? live.resumeFrom
          const canonicalJournal = journal ? await fs.promises.realpath(journal).catch(() => undefined) : undefined
          attachmentSessionScope = canonicalJournal
            ? JSON.stringify([event.sender.id, 'journal', canonicalJournal])
            : JSON.stringify([event.sender.id, 'live', sessionId])
          readMessages = () => journal ? readSessionFileTranscript(journal, { hydrateImages: false }) : readSessionTranscript(sessionId)
        }
      }
      let pendingTranscript: ReturnType<typeof readSessionTranscript> | undefined
      const messages = () => pendingTranscript ??= readMessages()
      const downloads = {
        directory: getWorkspaceSystemPaths().downloads,
        isReferenced: async (path: string, kind: 'file' | 'folder') => transcriptReferencesAttachment(await messages(), path, kind)
      }
      return { workspace, downloads, attachmentSessionScope, readMessages: messages }
    } catch { return undefined }
  }
  function scopedAttachment(
    context: NonNullable<Awaited<ReturnType<typeof attachmentContext>>>, target: unknown, replyKey: unknown
  ) {
    const { attachmentSessionScope, downloads, readMessages } = context
    const file = chatAttachment(target)
    if (!attachmentSessionScope || !file || !isAttachmentReplyKey(replyKey)) return { downloads, scope: attachmentSessionScope }
    return {
      downloads: { ...downloads, replyPath: async () => attachmentPathFromReply(await readMessages(), replyKey, target) },
      scope: file.target === file.name ? JSON.stringify([attachmentSessionScope, replyKey]) : attachmentSessionScope
    }
  }
  async function dispatchAttachment(event: IpcMainInvokeEvent, grantId: unknown, target: unknown, action: unknown, sessionId: unknown, folder: boolean, replyKey?: unknown) {
    const context = await attachmentContext(event, grantId, sessionId)
    if (!context) return 'unavailable'
    try {
      if (folder) return await openChatAttachmentFolder(context.workspace.realPath, target, context.downloads)
      const { downloads, scope } = scopedAttachment(context, target, replyKey)
      return await handleChatAttachment(context.workspace.realPath, target, action, downloads, scope)
    } catch { return 'unavailable' }
  }
  ipcMain.handle(IPC_CHANNELS.CHAT_ATTACHMENT, (event, grantId, target, action, sessionId, replyKey) =>
    dispatchAttachment(event, grantId, target, action, sessionId, false, replyKey))
  ipcMain.handle(IPC_CHANNELS.CHAT_ATTACHMENT_FOLDER, (event, grantId, directory, sessionId) =>
    dispatchAttachment(event, grantId, directory, null, sessionId, true))
  ipcMain.handle(IPC_CHANNELS.CHAT_ATTACHMENT_COPY_PATH, async (event, grantId: unknown, target: unknown, sessionId: unknown, replyKey: unknown) => {
    if (!event.senderFrame || event.senderFrame.parent || !BrowserWindow.fromWebContents(event.sender)) return 'unavailable'
    const context = await attachmentContext(event, grantId, sessionId)
    if (!context) return 'unavailable'
    try {
      const { downloads, scope } = scopedAttachment(context, target, replyKey)
      const selected = typeof target === 'string' ? await authorizedSelectedChatMedia(event, context, target) : undefined
      const resolved = await resolveChatAttachment(context.workspace.realPath, target, downloads, process.platform, scope, selected)
      if (!resolved) return 'unavailable'
      clipboard.writeText(resolved)
      return 'ok'
    } catch { return 'unavailable' }
  })
  registerChromeBridgeSettingsIpc()
  async function authorizedSelectedChatMedia(
    event: IpcMainInvokeEvent, context: NonNullable<Awaited<ReturnType<typeof attachmentContext>>>, target: string, selected?: string
  ) {
    const source = selected ?? await selectedChatMediaPath(target)
    if (source && (wasChatMediaJustSelected(target, event.sender.id) ||
        transcriptReferencesFile((await context.readMessages())?.filter(message => message.role === 'user') ?? null, target))) return source
  }
  ipcMain.handle(IPC_CHANNELS.CHAT_MEDIA_GRANT_DROPPED_FILE, (event, trustedPath: unknown) =>
    rememberChatMediaSelection(trustedPath, event.sender.id))
  ipcMain.handle(IPC_CHANNELS.CHAT_MEDIA_PREVIEW, async (event, grantId, target: unknown, sessionId, mode: unknown, replyKey) => {
    if (typeof target !== 'string' || target.length > 4096 || (mode !== 'thumbnail' && mode !== 'open' && mode !== 'draft')) return null
    try {
      const selected = await selectedChatMediaPath(target)
      if (mode === 'draft' && selected) return await inspectChatMedia(selected, event.sender)
      const context = await attachmentContext(event, grantId, sessionId)
      if (!context) return null
      // Optimistic user bubbles appear before the runtime persists the prompt.
      const userSelected = selected && await authorizedSelectedChatMedia(event, context, target, selected)
      const { downloads, scope } = scopedAttachment(context, target, replyKey)
      const source = await resolveChatMediaSource(context.workspace.realPath, target, downloads, scope, mode === 'open', userSelected)
      return source ? await inspectChatMedia(source, event.sender) : null
    } catch { return null }
  })
  ipcMain.handle(IPC_CHANNELS.CHAT_MEDIA_CONVERT, (event, playbackUrl: unknown) => convertChatVideoPreview(playbackUrl, event.sender))
  ipcMain.handle(IPC_CHANNELS.ADJUST_CONNECTION_STATUS, () => adjustConnection.status())
  ipcMain.handle(IPC_CHANNELS.ADJUST_CONNECTION_CONNECT, () => adjustConnection.connect())
  ipcMain.handle(IPC_CHANNELS.ADJUST_CONNECTION_CANCEL, () => adjustConnection.cancel())
  ipcMain.handle(IPC_CHANNELS.ADJUST_CONNECTION_CHECK, () => adjustConnection.check())
  ipcMain.handle(IPC_CHANNELS.ADJUST_CONNECTION_DISCONNECT, () => adjustConnection.disconnect())
  let workspaceIcons: Promise<{ finder?: string; terminal?: string }> | undefined
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_APP_ICONS, () => {
    if (process.platform !== 'win32') return {}
    const system = process.env.SystemRoot || 'C:\\Windows'
    const nativeIcon = (file: string) => app.getFileIcon(path.join(system, file), { size: 'normal' })
      .then(icon => icon.isEmpty() ? undefined : icon.toDataURL()).catch(() => undefined)
    return workspaceIcons ??= Promise.all([nativeIcon('explorer.exe'), nativeIcon('System32/cmd.exe')])
      .then(([finder, terminal]) => ({ finder, terminal }))
  })
  ipcMain.handle(
    IPC_CHANNELS.OPEN_WORKSPACE_IN,
    async (_event: IpcMainInvokeEvent, grantId: unknown, target: unknown): Promise<OpenWorkspaceResult> =>
      openWorkspaceInRequest(requireGrant, grantId, target)
  )

  ipcMain.handle(IPC_CHANNELS.UPDATER_GET_STATUS, async () => {
    return getUpdaterStatus()
  })

  ipcMain.handle(IPC_CHANNELS.UPDATER_CHECK, async () => {
    return updaterCheck()
  })

  ipcMain.handle(IPC_CHANNELS.UPDATER_DOWNLOAD, async () => {
    return updaterDownload()
  })

  ipcMain.handle(IPC_CHANNELS.UPDATER_QUIT_INSTALL, async () => {
    updaterQuitAndInstall()
  })

  ipcMain.handle(IPC_CHANNELS.UPDATER_OPEN_PAGE, async () => {
    await updaterOpenReleasePage()
  })

  ipcMain.handle(
    IPC_CHANNELS.PI_SET_MACHINE_SKILLS,
    async (_event: IpcMainInvokeEvent, enabled: boolean) => {
      const on = enabled === true
      setStore('machineSkills', on)
      const excluded = syncMachineSkills(on)
      return { enabled: on, excluded, available: listMachineSkillNames() }
    }
  )

  // Read-only probe: which machine-local skills exist (no writes either way).
  ipcMain.handle(IPC_CHANNELS.PI_LIST_MACHINE_SKILLS, async () => {
    return listMachineSkillNames()
  })

  ipcMain.handle(IPC_CHANNELS.PI_LIST_CATALOG_MODELS, async () => {
    return listCatalogModels()
  })

  ipcMain.handle(IPC_CHANNELS.PI_GET_MODEL_CONFIG, async () => {
    return getModelConfig()
  })

  ipcMain.handle(
    IPC_CHANNELS.PI_SET_MODEL_CONFIG,
    async (_event, patch: Partial<Omit<ModelConfig, 'authProviders'>>) => {
      if (typeof patch !== 'object' || patch === null) {
        return { ok: false, log: 'invalid model config' }
      }
      return setModelConfig(patch)
    }
  )

  ipcMain.handle(IPC_CHANNELS.PI_SET_API_KEY, async (_event, provider: string, key: string) => {
    if (typeof key !== 'string') return { ok: false, log: 'invalid api key' }
    const result = setApiKey(String(provider ?? ''), key)
    if (result.ok) invalidateModelCache()
    return result
  })

  ipcMain.handle(IPC_CHANNELS.PI_CLEAR_API_KEY, async (_event, provider: string) => {
    const result = clearApiKey(String(provider ?? ''))
    if (result.ok) invalidateModelCache()
    return result
  })

  // ------------------------------------------------------- runtime settings
  // Unified runtime settings/auth API — the renderer renders profile +
  // capabilities; all version differences are absorbed in main.

  ipcMain.handle(IPC_CHANNELS.RUNTIME_OVERVIEW, async (_event, force?: boolean) => {
    return runtimeSettings().getOverview(force === true)
  })

  ipcMain.handle(IPC_CHANNELS.RUNTIME_LIST_MODELS, async () => {
    return runtimeSettings().listModels()
  })

  // Full static catalog — the Settings model dropdown (credential-independent).
  ipcMain.handle(IPC_CHANNELS.RUNTIME_LIST_MODEL_CATALOG, async () => {
    return listOmpModelCatalog()
  })

  ipcMain.handle(IPC_CHANNELS.RUNTIME_REFRESH_MODEL_CATALOG, async () => {
    const result = await refreshModelCatalog()
    if (result.ok) runtimeSettings().invalidate()
    return result
  })

  ipcMain.handle(
    IPC_CHANNELS.RUNTIME_SET_DEFAULT_MODEL,
    async (_event, selector: unknown) => {
      // Single validator, same as set-session-model and next-session override.
      if (typeof selector !== 'string' || (selector !== '' && !isValidModelSelector(selector))) {
        return { ok: false, error: 'invalid model selector' }
      }
      return runtimeSettings().setDefaultModel(selector)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.RUNTIME_SET_DEFAULT_THINKING,
    async (_event, level: unknown) => {
      // OMP config uses auto for its automatic default.
      if (typeof level !== 'string' || (level !== '' && !DEFAULT_LEVELS.includes(level as DefaultThinkingLevel))) {
        return { ok: false, error: 'invalid thinking level' }
      }
      return runtimeSettings().setDefaultThinking(level as DefaultThinkingLevel | '')
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.RUNTIME_SET_MACHINE_SKILLS,
    async (_event, enabled: unknown) => {
      return runtimeSettings().setMachineSkills(enabled === true)
    }
  )

  // ------------------------------------------------------- custom providers
  // opencode-style custom providers via omp's models.yml (current profile
  // only — legacy pi has no models.yml semantics and the UI hides the
  // section there). Writes are runtime-verified with rollback in main.

  ipcMain.handle(IPC_CHANNELS.CUSTOM_PROVIDERS_LIST, async (): Promise<CustomProvidersListResult> => {
    return listCustomProviders(await activeCustomProviderConfig())
  })

  ipcMain.handle(
    IPC_CHANNELS.CUSTOM_PROVIDERS_SAVE,
    async (_event, raw: unknown): Promise<CustomProviderSaveResult> => {
      const spec = sanitizeCustomProviderSpec(raw)
      if (!spec) return { ok: false, error: 'invalid-spec' }
      const result = await saveCustomProvider(spec, await activeCustomProviderConfig())
      if (result.ok) runtimeSettings().invalidate()
      return result
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.CUSTOM_PROVIDERS_DELETE,
    async (_event, id: unknown): Promise<CustomProviderDeleteResult> => {
      if (typeof id !== 'string' || !PROVIDER_ID_PATTERN.test(id)) return { ok: false }
      const result = await deleteCustomProvider(id, await activeCustomProviderConfig())
      if (result.ok) runtimeSettings().invalidate()
      return result
    }
  )

  ipcMain.handle(IPC_CHANNELS.AUTH_START_LOGIN, async (_event, providerId: unknown) => {
    if (typeof providerId !== 'string' || !PROVIDER_ID_PATTERN.test(providerId)) {
      return { ok: false, error: 'invalid provider id' }
    }
    if (loginFlow?.active) {
      return { ok: false, error: 'a login flow is already running' }
    }
    const cli = detectCli()
    const flow = new OmpLoginFlow({
      cli,
      onState: broadcastLoginState,
      // No auto-open: key-based providers (DeepSeek, OpenRouter, xAI, …)
      // emit open_url just to point at the API-key dashboard before showing
      // the paste-key input. The URL is stashed in loginState and opened only
      // on explicit user action via AUTH_OPEN_LOGIN_URL.
      onOpenUrl: () => {}
    })
    loginFlow = flow
    // Fire-and-forget: progress rides the AUTH_LOGIN_STATE channel.
    void flow.start(providerId).finally(() => {
      runtimeSettings().invalidate()
      if (loginFlow === flow) loginFlow = null
    })
    return { ok: true }
  })

  ipcMain.handle(IPC_CHANNELS.AUTH_ANSWER_LOGIN, async (_event, answer: LoginAnswer) => {
    if (!loginFlow?.active) return { ok: false, error: 'no active login flow' }
    if (!isUiAnswer(answer)) return { ok: false, error: 'invalid answer' }
    return { ok: loginFlow.answer(answer) }
  })

  ipcMain.handle(
    IPC_CHANNELS.AUTH_SET_API_KEY,
    async (_event, providerId: unknown, key: unknown) => {
      if (typeof providerId !== 'string' || !PROVIDER_ID_PATTERN.test(providerId)) {
        return { ok: false, error: 'invalid provider id' }
      }
      if (typeof key !== 'string' || !key.trim()) {
        return { ok: false, error: 'invalid api key' }
      }
      // models.yml override — the spawn-free credential path. The RPC login
      // flow stays available for interactive login (AUTH_START_LOGIN) but is
      // not used here: it can hang on prompt drift and leave the UI stuck.
      const result = await saveProviderKey(providerId, key, await activeCustomProviderConfig())
      if (result.ok) runtimeSettings().invalidate()
      return result.ok
        ? { ok: true }
        : { ok: false, error: 'detail' in result ? (result.detail ?? result.error) : result.error }
    }
  )

  ipcMain.handle(IPC_CHANNELS.AUTH_CANCEL_LOGIN, async () => {
    loginFlow?.cancel()
    return { ok: true }
  })

  ipcMain.handle(IPC_CHANNELS.AUTH_OPEN_LOGIN_URL, async (_event, url: unknown) => {
    const safeUrl = safeLoginExternalUrl(url)
    if (!safeUrl) return { ok: false, error: 'invalid url' }
    try {
      await shell.openExternal(safeUrl)
      return { ok: true }
    } catch {
      return { ok: false, error: 'open failed' }
    }
  })

  ipcMain.handle(IPC_CHANNELS.AUTH_LOGOUT, async (_event, providerId: unknown) => {
    if (typeof providerId !== 'string' || !PROVIDER_ID_PATTERN.test(providerId)) {
      return { ok: false, error: 'invalid provider id' }
    }
    // Clears both the models.yml override and any vault credential.
    const result = await clearProviderKey(providerId, await activeCustomProviderConfig())
    if (result.ok) runtimeSettings().invalidate()
    return result
  })

  ipcMain.handle(IPC_CHANNELS.APP_VERSION, async () => {
    return app.getVersion()
  })

  ipcMain.handle(IPC_CHANNELS.OMP_INSTALL, async (event: IpcMainInvokeEvent) => {
    const sender = event.sender
    const finishPreparation = beginRuntimePreparation()
    try {
      let successStatus: InstallStatus | undefined
      const success = await installOmp((status: InstallStatus) => {
        // SetupWizard opens the composer from this event, before the invoke
        // promise resolves. Keep success private until bundled tools are ready.
        if (status.type === 'success') {
          successStatus = status
          return
        }
        if (!sender.isDestroyed()) {
          sender.send(IPC_CHANNELS.OMP_INSTALL_STATUS, status)
        }
      }, app.getPath('userData'))
      if (success) {
        if (!sender.isDestroyed()) {
          sender.send(IPC_CHANNELS.OMP_INSTALL_STATUS, { type: 'installing', stage: 'preparing', message: 'Preparing the OMP runtime…' } satisfies InstallStatus)
        }
        refreshRuntimeSelection()
        // The runtime just became visible: link bundled packages now instead
        // of waiting for the next launch.
        try {
          const preparation = await ensureBundledPackages(true)
          if (!preparation.ok) console.warn('[bundled-packages] runtime installation preparation incomplete', preparation.failed)
        } catch (error) {
          console.warn('[bundled-packages] runtime installation preparation failed', error)
        }
        if (!sender.isDestroyed()) {
          sender.send(IPC_CHANNELS.OMP_INSTALL_STATUS, successStatus ?? { type: 'success' })
        }
      }
      return success
    } finally {
      finishPreparation()
    }
  })

  // Project identity and destructive operations stay in Main; renderers pass opaque IDs only.
  const workspacePaths = getWorkspaceSystemPaths()
  const sessionRecovery = new SessionRecovery({
    agentDir: defaultPiAgentDir,
    projects: () => projectRegistry.list(),
    project: id => projectRegistry.get(id),
    models: () => runtimeSettings().listModels(),
    titles: () => {
      const overlays = sessionTitleOverlays()
      return file => overlays.get(normalizeSessionTitleFile(file))?.title
    }
  })
  const projectRegistry: ProjectRegistry = new ProjectRegistry({
    file: path.join(app.getPath('userData'), 'projects.json'),
    defaultPath: workspacePaths.defaultWorkspace,
    protectedPaths: workspacePaths.protectedPaths,
    sessionStoragePath: sessionsRoot,
    recentPaths: () => getStore('recentProjects') ?? [],
    isBusy: projectPath => sessionRecovery.writingTo(projectPath) || hasProjectSessionsInFlight(projectPath) || listTasks().some(task => {
      if (typeof task.cwd !== 'string') return false
      let cwd = path.resolve(task.cwd)
      try { cwd = canonicalExistingPath(cwd) } catch { /* retain lexical path */ }
      return pathsOverlap(projectPath, cwd) && Array.isArray(task.runs) && task.runs.some(run => run && run.finishedAt === undefined && ['preparing', 'running', 'waiting_user', 'blocked'].includes(run.status ?? ''))
    }),
    discoverSessions: discoverProjectSessionFiles,
    sessionDeletionLocks,
    closeIdleSessions: closeIdleProjectSessions,
    confirmDelete: async (projectPath, sessions) => {
      const result = await dialog.showMessageBox({
        type: 'warning', buttons: ['取消', '移入废纸篓'], defaultId: 0, cancelId: 0, noLink: true,
        message: '删除项目及其会话？',
        detail: `项目目录：${projectPath}\n项目目录及已核验归属的 ${sessions} 份会话文件移入废纸篓；无法确认归属的旧或损坏记录会保留。`
      })
      return result.response === 1
    },
    trash: async target => {
      const isFile = fs.lstatSync(target).isFile()
      await shell.trashItem(target)
      if (isFile) forgetSessionTitle(target)
    }
  })
  ipcMain.handle(IPC_CHANNELS.SESSION_RECOVERY_SCAN, (event, chooseFolder: unknown) => {
    if (typeof chooseFolder !== 'boolean') return { ok: false, error: '无效的扫描请求。' }
    return sessionRecovery.scan(event.sender, chooseFolder ? async () => {
      const parent = BrowserWindow.fromWebContents(event.sender)
      const options = { properties: ['openDirectory' as const] }
      const choice = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
      return choice.canceled ? undefined : choice.filePaths[0]
    } : undefined)
  })
  ipcMain.handle(IPC_CHANNELS.SESSION_RECOVERY_PREVIEW, (event, id: unknown) =>
    sessionRecovery.preview(event.sender, id))
  ipcMain.handle(IPC_CHANNELS.SESSION_RECOVERY_RESTORE, (event, ids: unknown, model: unknown) =>
    sessionRecovery.restore(event.sender, ids, model))
  let importingHistory = false
  ipcMain.handle(IPC_CHANNELS.IMPORT_AGENT_HISTORY, async (event, source: unknown, chooseFolder: unknown): Promise<SessionImportResult> => {
    if ((source !== 'codex' && source !== 'claude') || typeof chooseFolder !== 'boolean') {
      return { ok: false, error: 'invalid-request' }
    }
    if (importingHistory) return { ok: false, error: 'busy' }
    importingHistory = true
    try {
      let sourceDirectory = defaultImportSourceDirectory(source)
      if (chooseFolder) {
        const parent = BrowserWindow.fromWebContents(event.sender)
        const options = { properties: ['openDirectory' as const] }
        const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
        if (result.canceled || !result.filePaths[0]) return { ok: false, error: 'cancelled' }
        sourceDirectory = result.filePaths[0]
      }
      if (!workspacePaths.defaultWorkspace) return { ok: false, error: 'destination-unavailable' }
      const workspaces = projectRegistry.list().filter(project => !project.missing && !project.archived)
      return await importSessionHistory({
        source,
        sourceDirectory,
        agentDir: defaultPiAgentDir(),
        defaultWorkspace: workspaces.find(project => project.isDefault)?.path,
        projects: new Set(workspaces.map(project => project.path)),
        isWorkspaceBusy: isProjectDeletionInProgress
      })
    } catch {
      return { ok: false, error: 'import-failed' }
    } finally {
      importingHistory = false
    }
  })

  ipcMain.handle(IPC_CHANNELS.PROJECT_FILE_CONVERSATION, (_event, key, projectId, previousKey, migrateOnly) =>
    fileSidebarConversation(key, projectId, previousKey, migrateOnly, id => {
      const target = projectRegistry.get(id)
      return Boolean(target && !target.archived && !target.missing && !target.isDefault)
    })
  )

  ipcMain.handle(IPC_CHANNELS.PROJECT_MOVE_CONVERSATION, async (_event, grantId: unknown, key: unknown, projectId: unknown, runtimeId: unknown): Promise<MoveConversationResult> => {
    const identity = sidebarConversationIdentity(key)
    const active = requireGrant(grantId)
    const project = projectRegistry.get(projectId)
    if (!identity || !active || !project || project.isDefault || project.missing || project.archived) return { ok: false, error: 'not-found' }
    const [source, reference] = identity
    if (!path.isAbsolute(source) || hasControl(source)) return { ok: false, error: 'not-found' }
    const liveSessionId = runtimeId ?? (reference.startsWith('runtime:') ? reference.slice('runtime:'.length) : undefined)
    let uuid = reference
    let knownSource = active.realPath === source
    if (liveSessionId !== undefined) {
      if (typeof liveSessionId !== 'string' || !liveSessionId || liveSessionId.length > 512 || hasControl(liveSessionId)) return { ok: false, error: 'not-found' }
      const session = getSession(liveSessionId)
      if (session) {
        if (session.cwd !== source) return { ok: false, error: 'not-found' }
        const journal = await liveSessionJournal(liveSessionId)
        if (!journal) return { ok: false, error: 'not-found' }
        markSessionFile(liveSessionId, journal.filePath)
        nameSessionDurally.fileAvailable(liveSessionId, journal.filePath)
        uuid = journal.uuid
        knownSource = true
      }
    }
    if (!isSessionUuid(uuid)) return { ok: false, error: 'not-found' }
    // Resolve cross-workspace sources against OMP's own index before probing
    // a directory supplied by the renderer (including Windows UNC paths).
    if (!knownSource && !(await listAllSessions(undefined, Infinity)).some(row => row.uuid === uuid && row.cwd === source)) {
      return { ok: false, error: 'not-found' }
    }
    const result = await withSessionMove(uuid, async (): Promise<MoveConversationResult> => {
      if (sessionDeletionLocks.isDeleting(uuid)) return { ok: false, error: 'busy' }
      await sessionOriginIndex.ready()
      const fileMetadata = (file: string) => ({ overlay: sessionTitleOverlays().get(normalizeSessionTitleFile(file)), origin: sessionOriginIndex.lookup(file) })
      let retiredSessionIds: string[] = []
      let savedFileMetadata: ReturnType<typeof fileMetadata> | undefined
      const moved = await moveSessionJournal({
        uuid, source, target: project.path,
        available: () => {
          if (isProjectDeletionInProgress(source) || isProjectDeletionInProgress(project.path)) return false
          const target = projectRegistry.get(project.id)
          return !!target && !target.archived && !target.missing && target.path === project.path
        },
        prepare: async file => {
          const retired = await closeIdleSessionsForMove(uuid, file, source, liveSessionId)
          if (retired === null) return false
          retiredSessionIds = retired.retiredSessionIds
          if (!retired.stopped) return false
          savedFileMetadata = fileMetadata(file)
          return true
        }
      })
      if (!moved.ok) return retiredSessionIds.length ? { ...moved, retiredSessionIds } : moved
      const { sourceFile, filePath } = moved
      const { overlay, origin } = savedFileMetadata ?? fileMetadata(sourceFile)
      if (sourceFile !== filePath) {
        const targetFile = normalizeSessionTitleFile(filePath)
        if (overlay?.title) setStore('sessionTitles', { ...getStore('sessionTitles'), [targetFile]: overlay.title })
        if (overlay?.metadata) setStore('sessionTitleMetadata', { ...getStore('sessionTitleMetadata'), [targetFile]: overlay.metadata })
        forgetSessionTitle(sourceFile)
        if (origin) sessionOriginIndex.record(filePath, origin)
      }
      const assignments = { ...getStore('sidebarSessionProjects') }
      const oldKeys = [JSON.stringify(identity), JSON.stringify([source, uuid]), JSON.stringify([project.path, uuid]), ...retiredSessionIds.map(id => JSON.stringify([source, `runtime:${id}`]))]
      if (oldKeys.some(old => Object.hasOwn(assignments, old))) {
        for (const old of oldKeys) delete assignments[old]
        setStore('sidebarSessionProjects', assignments)
      }
      const disk = await readSessionHistoryMetadata(filePath)
      return {
        ok: true,
        row: { cwd: project.path, uuid, title: overlay?.title ?? disk?.title ?? 'Untitled', timestamp: disk?.timestamp ?? Date.now(), ...(origin ? { origin } : {}), ...(disk?.importedFrom ? { importedFrom: disk.importedFrom } : {}) },
        retiredSessionIds
      }
    })
    return result === 'busy' ? { ok: false, error: 'busy' } : result
  })

  ipcMain.handle(IPC_CHANNELS.PROJECT_LIST, () => {
    if (!workspacePaths.defaultWorkspace) throw new Error('system-paths-unavailable')
    return projectRegistry.list()
  })
  ipcMain.handle(IPC_CHANNELS.PROJECT_CREATE, async (_event, name: unknown) => {
    if (!workspacePaths.defaultWorkspace) return { ok: false, error: 'system-paths-unavailable' }
    if (!validProjectName(name)) return { ok: false, error: 'invalid-name' }
    const selected = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
    if (selected.canceled || !selected.filePaths[0]) return { ok: false, error: 'cancelled' }
    try {
      const parent = canonicalExistingPath(selected.filePaths[0])
      const target = path.join(parent, name)
      if (isProjectDeletionInProgress(target)) return { ok: false, error: 'busy' }
      await fs.promises.mkdir(target)
      const registered = projectRegistry.register(target, name)
      return registered.ok ? activateRegisteredProject(registered.project.id) : registered
    } catch { return { ok: false, error: 'failed' } }
  })
  ipcMain.handle(IPC_CHANNELS.PROJECT_IMPORT, async () => {
    if (!workspacePaths.defaultWorkspace) return { ok: false, error: 'system-paths-unavailable' }
    const selected = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    if (selected.canceled || !selected.filePaths[0]) return { ok: false, error: 'cancelled' }
    const registered = projectRegistry.register(selected.filePaths[0])
    return registered.ok ? activateRegisteredProject(registered.project.id) : registered
  })
  ipcMain.handle(IPC_CHANNELS.PROJECT_RECOVER, async (_event, id: unknown) => {
    if (!workspacePaths.defaultWorkspace) return { ok: false, error: 'system-paths-unavailable' }
    const project = projectRegistry.get(id)
    if (!project) return { ok: false, error: 'not-found' }
    if (project.archived) return { ok: false, error: 'archived' }
    const selected = await dialog.showOpenDialog({ title: '重新确认项目文件夹', defaultPath: project.path, properties: ['openDirectory'] })
    if (selected.canceled || !selected.filePaths[0]) return { ok: false, error: 'cancelled' }
    const recovered = projectRegistry.recover(id, selected.filePaths[0])
    return recovered.ok ? activateRegisteredProject(recovered.project.id) : recovered
  })
  async function activateRegisteredProject(id: unknown) {
    if (!workspacePaths.defaultWorkspace) return { ok: false, error: 'system-paths-unavailable' }
    const project = projectRegistry.get(id, true)
    if (!project) return { ok: false, error: 'not-found' }
    if (project.archived) return { ok: false, error: 'archived' }
    if (project.missing) return { ok: false, error: 'missing' }
    if (isProjectDeletionInProgress(project.path)) return { ok: false, error: 'busy' }
    const grant = await grantManager.createGrant(project.path, project.isDefault ? 'default' : 'dialog')
    const current = projectRegistry.get(id, true)
    if (!grant || grant.realPath !== project.path || !current || current.archived || current.missing || current.path !== project.path || isProjectDeletionInProgress(current.path)) {
      if (grant) { grantManager.revoke(grant.id); historySessionGrantManager.revokeWorkspace(grant.id) }
      return { ok: false, error: 'path-changed' }
    }
    rememberRecentProject(grant.realPath)
    return { ok: true, project: current, grant }
  }
  ipcMain.handle(IPC_CHANNELS.PROJECT_ACTIVATE, async (_event, id: unknown) => activateRegisteredProject(id))
  ipcMain.handle(IPC_CHANNELS.PROJECT_ARCHIVE, (_event, id: unknown) => workspacePaths.defaultWorkspace ? projectRegistry.setArchived(id, true) : { ok: false, error: 'system-paths-unavailable' })
  ipcMain.handle(IPC_CHANNELS.PROJECT_RESTORE, (_event, id: unknown) => workspacePaths.defaultWorkspace ? projectRegistry.setArchived(id, false) : { ok: false, error: 'system-paths-unavailable' })
  ipcMain.handle(IPC_CHANNELS.PROJECT_DELETE, async (_event, id: unknown) => {
    const systemPathsError = projectSystemPathsError(workspacePaths)
    if (systemPathsError) return { ok: false, error: systemPathsError }
    const result = await projectRegistry.delete(id)
    if (result.ok) for (const grant of grantManager.list()) if (pathsOverlap(result.project.path, grant.realPath)) {
      grantManager.revoke(grant.id)
      historySessionGrantManager.revokeWorkspace(grant.id)
    }
    return result
  })

  // Workspace authority: Main-owned grants. The renderer cannot pass an
  // arbitrary path and add it to FsGuard. It can only ask Main to (1) show the
  // native folder dialog, (2) re-authorize a persisted recent path, or (3)
  // re-activate a grant it already holds.
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_SELECT, async (): Promise<WorkspaceGrant | null> => {
    if (!workspacePaths.defaultWorkspace) return null
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    if (result.canceled || !result.filePaths[0]) return null
    if (isProjectDeletionInProgress(result.filePaths[0])) return null
    const grant = await grantManager.createGrant(result.filePaths[0], 'dialog')
    if (grant) { rememberRecentProject(grant.realPath); projectRegistry.register(grant.realPath) }
    return grant
  })

  // The managed no-project directory follows the same registration check as
  // the picker. A default needing confirmation must not be bypassed by typing.
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_DEFAULT, async (): Promise<WorkspaceGrant | null> => {
    if (!workspacePaths.defaultWorkspace) return null
    try {
      const project = projectRegistry.list().find(item => item.isDefault)
      if (!project) return null
      const result = await activateRegisteredProject(project.id)
      return result.ok ? result.grant ?? null : null
    } catch { return null }
  })

  // "New project folder" from the home screen: Main creates a uniquely-named
  // folder under Documents/投手项目 and grants it. The name is display input,
  // never an authorization path — Main sanitizes and resolves it.
  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_CREATE_PROJECT,
    async (_event, rawName: unknown): Promise<WorkspaceGrant | null> => {
      if (typeof rawName !== 'string') return null
      const name = rawName.replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 60)
      if (!name) return null
      if (!workspacePaths.documents) return null
      const base = path.join(workspacePaths.documents, '投手项目')
      let dir = path.join(base, name)
      try {
        await fs.promises.mkdir(base, { recursive: true })
        for (let suffix = 2; fs.existsSync(dir); suffix += 1) {
          dir = path.join(base, name + '-' + suffix)
        }
        await fs.promises.mkdir(dir, { recursive: true })
      } catch {
        return null
      }
      const grant = await grantManager.createGrant(dir, 'dialog')
      if (grant) { rememberRecentProject(grant.realPath); projectRegistry.register(grant.realPath) }
      return grant
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_ACTIVATE_RECENT,
    async (_event, recentId: string): Promise<WorkspaceGrant | null> => {
      if (!workspacePaths.defaultWorkspace) return null
      try {
        const recent = (await recentWorkspaceRegistry.list()).find(item => item.id === recentId)
        if (!recent) return null
        const projects = projectRegistry.list()
        const registered = projects.find(item => item.path === recent.displayPath) ?? projects.find(item => {
          try { return canonicalExistingPath(item.path) === recent.displayPath } catch { return false }
        })
        // A legacy recent entry cannot reauthorize a changed/archived registered
        // project or its replacement symlink behind the project UI's back.
        if (registered) {
          const result = await activateRegisteredProject(registered.id)
          return result.ok ? result.grant ?? null : null
        }
        return recentWorkspaceRegistry.activate(recentId)
      } catch { return null }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_LIST_RECENT,
    async (): Promise<RecentWorkspaceDescriptor[]> => recentWorkspaceRegistry.list()
  )

  ipcMain.handle(IPC_CHANNELS.WORKSPACE_CLEAR_RECENT, async (): Promise<boolean> => {
    await recentWorkspaceRegistry.clear()
    return true
  })

  ipcMain.handle(IPC_CHANNELS.WORKSPACE_REMOVE_RECENT, async (_event, displayPath: unknown): Promise<boolean> => {
    return recentWorkspaceRegistry.remove(displayPath)
  })

  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_ACTIVATE,
    async (_event, grantId: string): Promise<WorkspaceGrant | null> => {
      if (typeof grantId !== 'string' || !grantId.trim()) return null
      const grant = grantManager.get(grantId)
      if (!grant) return null
      // Re-validate the real path still exists and is a directory.
      try {
        const st = await fs.promises.stat(grant.realPath)
        if (!st.isDirectory()) {
          grantManager.revoke(grantId)
          historySessionGrantManager.revokeWorkspace(grantId)
          return null
        }
      } catch {
        grantManager.revoke(grantId)
        historySessionGrantManager.revokeWorkspace(grantId)
        return null
      }
      return grant
    }
  )

  ipcMain.handle(IPC_CHANNELS.WORKSPACE_REVOKE, async (_event, grantId: string): Promise<boolean> => {
    if (typeof grantId !== 'string' || !grantId.trim()) return false
    const revoked = grantManager.revoke(grantId)
    if (revoked) historySessionGrantManager.revokeWorkspace(grantId)
    return revoked
  })

  ipcMain.handle(IPC_CHANNELS.WORKSPACE_LIST, async (): Promise<WorkspaceGrant[]> => {
    return grantManager.list()
  })

  // Deprecated: renderer self-authorization of filesystem roots.
  ipcMain.handle(IPC_CHANNELS.FS_SET_ROOT, async () => false)

  ipcMain.handle(
    IPC_CHANNELS.FS_LIST_DIR,
    async (_event, grantId: string, relativePath?: string) => {
      const resolved = requireGrant(grantId)
      if (!resolved) return []
      const dirPath = path.resolve(resolved.realPath, typeof relativePath === 'string' ? relativePath : '.')
      if (!fsGuard.isAllowed(dirPath)) return []
      const fsp = await import('node:fs/promises')
      try {
        const entries = await fsp.readdir(dirPath, { withFileTypes: true })
        return entries.map((e) => ({
          name: e.name,
          isDirectory: e.isDirectory(),
          path: path.join(typeof relativePath === 'string' ? relativePath : '', e.name).replace(/\\/g, '/')
        }))
      } catch {
        return []
      }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.FS_LIST_PROJECT_FILES,
    async (_event, grantId: string): Promise<string[]> => {
      const resolved = requireGrant(grantId)
      if (!resolved) return []
      return listProjectFiles(resolved.realPath)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.FS_READ_FILE,
    async (_event, grantId: string, relativePath: string): Promise<ReadFileResult> => {
      const resolved = requireGrant(grantId)
      if (!resolved) {
        return { ok: false, error: 'Access denied: invalid workspace grant.' }
      }
      const filePath = path.resolve(resolved.realPath, relativePath)
      if (!fsGuard.isAllowed(filePath)) {
        return { ok: false, error: 'Access denied: path is outside the allowed project folders.' }
      }
      const fs = await import('node:fs/promises')
      try {
        const stat = await fs.stat(filePath)
        if (!stat.isFile()) {
          return { ok: false, error: 'Not a regular file.' }
        }
        if (stat.size > MAX_READ_FILE_BYTES) {
          return {
            ok: false,
            error: `File too large to preview (${(stat.size / 1024 / 1024).toFixed(1)} MB, limit 2 MB).`
          }
        }
        const buf = await fs.readFile(filePath)
        if (buf.subarray(0, 8192).includes(0)) {
          return { ok: false, error: 'Binary file cannot be previewed.' }
        }
        return { ok: true, content: buf.toString('utf-8') }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
  )

  ipcMain.handle(IPC_CHANNELS.PACKAGES_LIST, async (event: IpcMainInvokeEvent) => {
    bindPackageGrantOwnerCleanup(event)
    const [capabilities, packages] = await Promise.all([
      getPackageManagerCapabilities(),
      listPackages()
    ])
    return packageActionGrantManager.mintSnapshot(packages, {
      ownerWebContentsId: event.sender.id,
      profile: capabilities.profile
    })
  })

  ipcMain.handle(IPC_CHANNELS.PACKAGES_CAPABILITIES, async () => {
    return getPackageManagerCapabilities()
  })

  ipcMain.handle(IPC_CHANNELS.TOOLS_LIST, (_event, mode?: unknown) => mode === 'enabled-plugins'
    ? listPackages().then(availablePluginChoices)
    : listLaunchableTools())

  /** Package sources become CLI argv — reject flags, controls and empty input. */
  function validSource(source: unknown): source is string {
    return (
      typeof source === 'string' &&
      source.trim().length > 0 &&
      source.trim().length < 500 &&
      !source.trim().startsWith('-') &&
      !hasControl(source)
    )
  }

  const stalePackageAction = { ok: false, log: 'Package list changed. Refresh and try again.' }
  const unavailableLocalSource = { ok: false, log: 'Selected local package is no longer available. Choose it again.' }
  const cancelledPackageAction = { ok: false, log: '' }

  async function performPackageRowAction(
    event: IpcMainInvokeEvent,
    packageId: unknown,
    action: 'remove' | 'update' | 'toggle',
    enabled?: boolean
  ) {
    bindPackageGrantOwnerCleanup(event)
    const lease = packageActionGrantManager.claimPackageAction(packageId, event.sender.id)
    if (!lease) return stalePackageAction

    let success = false
    try {
      const capabilities = await getPackageManagerCapabilities()
      const listed = await listPackages()
      const current = listed.find((pkg) => matchesPackageActionTarget(lease.target, pkg, capabilities.profile))
      if (!current) {
        packageActionGrantManager.revoke(lease.id)
        return stalePackageAction
      }
      if (action === 'update') {
        const canUpdate = current.canUpdate ?? (current.kind !== 'local' && !current.pinned)
        if (!capabilities.canUpdate || !canUpdate) {
          return { ok: false, log: 'This package cannot be updated by the active OMP version.' }
        }
      }
      if (action === 'toggle' && (!capabilities.canToggle || typeof enabled !== 'boolean')) {
        return { ok: false, log: 'This package cannot be enabled or disabled by the active OMP version.' }
      }

      const confirmationAction: PackageConfirmationAction =
        action === 'toggle' ? (enabled ? 'enable' : 'disable') : action
      if (!await confirmPackageAction(event, confirmationAction, lease.descriptor.name)) {
        return cancelledPackageAction
      }

      // A native confirmation may stay open for a while. Re-list after it
      // closes, then use only the Main-held target that still matches exactly.
      const currentAfterConfirmation = (await listPackages()).find((pkg) =>
        matchesPackageActionTarget(lease.target, pkg, capabilities.profile)
      )
      if (!currentAfterConfirmation) {
        packageActionGrantManager.revoke(lease.id)
        return stalePackageAction
      }

      const commandSource = lease.target.commandSource ?? lease.target.source
      const result =
        action === 'remove'
          ? await removePackage(commandSource, lease.target.scope)
          : action === 'update'
            ? await updatePackage(commandSource, lease.target.scope)
            : await setPackageEnabled(commandSource, enabled as boolean, undefined, lease.target.scope)
      success = result.ok
      return {
        ok: result.ok,
        log: redactPackageActionLog(result.log, [
          lease.target.source,
          lease.target.commandSource,
          current.path,
          currentAfterConfirmation.path
        ])
      }
    } catch (error) {
      return {
        ok: false,
        log: redactPackageActionLog(error instanceof Error ? error.message : String(error), [
          lease.target.source,
          lease.target.commandSource
        ])
      }
    } finally {
      packageActionGrantManager.finishPackageAction(lease.id, success)
    }
  }

  ipcMain.handle(IPC_CHANNELS.PACKAGES_INSTALL, async (event: IpcMainInvokeEvent, source: unknown) => {
    if (!validSource(source)) return { ok: false, log: 'invalid package source' }
    bindPackageGrantOwnerCleanup(event)
    const normalized = source.trim()
    if (!await confirmPackageAction(event, 'install', normalized, `Source: ${normalized}`)) {
      return cancelledPackageAction
    }
    try {
      const result = await installPackage(normalized)
      return { ok: result.ok, log: redactPackageActionLog(result.log, [normalized]) }
    } catch (error) {
      return {
        ok: false,
        log: redactPackageActionLog(error instanceof Error ? error.message : String(error), [normalized])
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.PACKAGES_SELECT_LOCAL_SOURCE, async (event, kind: unknown) => {
    if (kind !== 'file' && kind !== 'directory') return null
    bindPackageGrantOwnerCleanup(event)
    const result = await dialog.showOpenDialog({
      properties: [kind === 'directory' ? 'openDirectory' : 'openFile'],
      ...(kind === 'file'
        ? { filters: [{ name: 'Plugin files', extensions: ['js', 'ts', 'mjs', 'cjs'] }] }
        : {})
    })
    if (result.canceled || !result.filePaths[0]) return null
    return packageLocalSourceGrantManager.mint(result.filePaths[0], event.sender.id)
  })

  ipcMain.handle(
    IPC_CHANNELS.PACKAGES_GRANT_DROPPED_LOCAL_SOURCE,
    async (event, trustedFilePath: unknown) => {
      if (typeof trustedFilePath !== 'string') return null
      bindPackageGrantOwnerCleanup(event)
      return packageLocalSourceGrantManager.mint(trustedFilePath, event.sender.id)
    }
  )

  ipcMain.handle(IPC_CHANNELS.PACKAGES_INSTALL_LOCAL_SOURCE, async (event, grantId: unknown) => {
    bindPackageGrantOwnerCleanup(event)
    const lease = await packageLocalSourceGrantManager.claim(grantId, event.sender.id)
    if (!lease) return unavailableLocalSource
    let success = false
    let source: string | null | undefined
    try {
      if (!await confirmPackageAction(event, 'install', lease.grant.name, 'Source: local selection')) {
        return cancelledPackageAction
      }
      source = await packageLocalSourceGrantManager.resolveClaimedPath(lease.id, event.sender.id)
      if (!source) return unavailableLocalSource
      const result = await installPackage(source)
      success = result.ok
      return { ok: result.ok, log: redactPackageActionLog(result.log, [source]) }
    } catch (error) {
      return {
        ok: false,
        log: redactPackageActionLog(error instanceof Error ? error.message : String(error), [source ?? undefined])
      }
    } finally {
      packageLocalSourceGrantManager.finish(lease.id, success)
    }
  })

  ipcMain.handle(IPC_CHANNELS.PACKAGES_REMOVE, async (event, packageId: unknown) =>
    performPackageRowAction(event, packageId, 'remove')
  )

  ipcMain.handle(IPC_CHANNELS.PACKAGES_UPDATE, async (event, packageId: unknown) =>
    performPackageRowAction(event, packageId, 'update')
  )

  ipcMain.handle(IPC_CHANNELS.PACKAGES_SET_ENABLED, async (event, packageId: unknown, enabled: unknown) => {
    if (typeof enabled !== 'boolean') return { ok: false, log: 'invalid package enabled state' }
    return performPackageRowAction(event, packageId, 'toggle', enabled)
  })

  ipcMain.handle(IPC_CHANNELS.COMPUTER_USE_STATUS, async () => {
    // A helper repaired after startup must make the bridge available without
    // an app restart; init is idempotent and cheap once listening.
    await initComputerUseBridge().catch(() => undefined)
    return { ...(await verifyComputerUseStatus()), bridgeReady: computerUseBridgeReady() }
  })
  ipcMain.handle(IPC_CHANNELS.COMPUTER_USE_SETUP_PERMISSION, (event, permission: unknown) => {
    if (permission !== 'accessibility' && permission !== 'screen') throw new Error('Invalid computer use permission')
    const frame = event.senderFrame
    if (!frame || !BrowserWindow.fromWebContents(event.sender) || frame !== event.sender.mainFrame ||
        new URL(frame.url).hash !== '#/plugins') throw new Error('Computer use setup requires the plugins page')
    return setupComputerUsePermission(permission)
  })
  ipcMain.handle(IPC_CHANNELS.COMPUTER_USE_INSTALL, (event) => {
    const frame = event.senderFrame
    if (!frame || !BrowserWindow.fromWebContents(event.sender) || frame !== event.sender.mainFrame ||
        new URL(frame.url).hash !== '#/plugins') throw new Error('Computer use setup requires the plugins page')
    return installComputerUse()
  })
  ipcMain.handle(IPC_CHANNELS.COMPUTER_USE_REVEAL, (event) => {
    const frame = event.senderFrame
    if (!frame || !BrowserWindow.fromWebContents(event.sender) || frame !== event.sender.mainFrame ||
        new URL(frame.url).hash !== '#/plugins') throw new Error('Computer use setup requires the plugins page')
    return revealComputerUseHelper()
  })
  ipcMain.handle(IPC_CHANNELS.COMPUTER_USE_CONTINUE, async (event, sessionId: unknown, runEpoch: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId ||
        typeof runEpoch !== 'number' || !Number.isSafeInteger(runEpoch) || runEpoch < 1 ||
        !event.senderFrame || event.senderFrame.parent || !BrowserWindow.fromWebContents(event.sender)) {
      return { ok: false, error: 'invalid-request' }
    }
    return continueComputerUse(sessionId, event.sender, runEpoch)
  })
  ipcMain.handle(IPC_CHANNELS.COMPUTER_USE_STATE, (event, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId ||
        !event.senderFrame || event.senderFrame.parent || !BrowserWindow.fromWebContents(event.sender)) return null
    return peekComputerUseState(sessionId, event.sender)
  })
  ipcMain.on(IPC_CHANNELS.COMPUTER_USE_PREVIEW_ACTIVE, (event, visible: unknown) => {
    if (!BrowserWindow.fromWebContents(event.sender)) return
    setPreviewVisible(event.sender, visible === true)
  })

  // Kimi CU is an optional user-installed desktop runtime. Status is
  // read-only; adding/removing the OMP MCP registration always needs native
  // confirmation because it exposes desktop inspection/input to future agent
  // sessions.
  ipcMain.handle(IPC_CHANNELS.KIMI_CU_STATUS, async () => getKimiComputerUseStatus())
  ipcMain.handle(
    IPC_CHANNELS.KIMI_CU_SET_ENABLED,
    async (event: IpcMainInvokeEvent, enabled: unknown): Promise<KimiComputerUseMutationResult> => {
      const current = await getKimiComputerUseStatus()
      if (typeof enabled !== 'boolean') {
        return { ok: false, status: current, error: 'Invalid Kimi CU bridge state.' }
      }
      if (current.configured === enabled) return { ok: true, status: current }
      if (!await confirmKimiComputerUseBridge(event, enabled)) {
        return { ok: false, status: current, error: 'Cancelled.' }
      }
      return setKimiComputerUseEnabled(enabled)
    }
  )

  // Handwritten plugins live under app-owned userData. The renderer submits
  // metadata/code only; it never selects a write location or calls OMP. Sync
  // and delete are still native-confirmed runtime mutations.
  ipcMain.handle(
    IPC_CHANNELS.MANAGED_PLUGINS_LIST,
    async (): Promise<ManagedPluginDescriptor[]> => listManagedPlugins()
  )
  ipcMain.handle(
    IPC_CHANNELS.MANAGED_PLUGINS_GET,
    async (_event, id: unknown): Promise<ManagedPluginDetail | null> => getManagedPlugin(id)
  )
  ipcMain.handle(
    IPC_CHANNELS.MANAGED_PLUGINS_SAVE,
    async (_event, draft: unknown): Promise<ManagedPluginSaveResult> => saveManagedPlugin(draft)
  )
  ipcMain.handle(
    IPC_CHANNELS.MANAGED_PLUGINS_SYNC,
    async (event: IpcMainInvokeEvent, id: unknown): Promise<ManagedPluginActionResult> => {
      const plugin = getManagedPlugin(id)
      if (!plugin) return { ok: false, error: 'The handwritten plugin source is unavailable.', log: '' }
      if (!await confirmPackageAction(event, 'install', plugin.name, 'Source: OMP GUI handwritten plugin')) {
        return { ok: false, error: 'Cancelled.', log: '' }
      }
      return syncManagedPlugin(id)
    }
  )
  ipcMain.handle(
    IPC_CHANNELS.MANAGED_PLUGINS_DELETE,
    async (event: IpcMainInvokeEvent, id: unknown): Promise<ManagedPluginActionResult> => {
      const plugin = getManagedPlugin(id)
      if (!plugin) return { ok: false, error: 'The handwritten plugin source is unavailable.', log: '' }
      if (!await confirmPackageAction(
        event,
        'remove',
        plugin.name,
        'This removes the runtime link and deletes the OMP GUI managed source.'
      )) {
        return { ok: false, error: 'Cancelled.', log: '' }
      }
      return deleteManagedPlugin(id)
    }
  )

  /**
   * The renderer cannot supply a parent path. It may only send the opaque
   * DirectoryGrant id produced by Main's native directory picker; Main then
   * resolves it immediately before scaffoldPlugin writes any files.
   */
  function sanitizeScaffoldRequest(raw: unknown): PluginScaffoldRequest | null {
    if (!raw || typeof raw !== 'object') return null
    const s = raw as Record<string, unknown>
    if (typeof s.name !== 'string' || typeof s.parentGrantId !== 'string') return null
    if (s.name.length > 250 || s.parentGrantId.length > 200 || hasControl(s.parentGrantId)) return null
    const opt = (v: unknown) =>
      typeof v === 'string' && v.trim().length > 0 && v.length <= 500 ? v.trim() : undefined
    return {
      name: s.name.trim(),
      displayName: opt(s.displayName),
      description: typeof s.description === 'string' ? s.description.slice(0, 2000) : '',
      version: typeof s.version === 'string' && s.version.trim() ? s.version.trim() : '0.1.0',
      author: opt(s.author),
      parentGrantId: s.parentGrantId,
      extension: s.extension === true,
      skill: s.skill === true,
      prompt: s.prompt === true,
      template: s.template === 'command' || s.template === 'tool-guard' ? s.template : 'blank'
    }
  }

  ipcMain.handle(IPC_CHANNELS.PLUGINS_SCAFFOLD_SELECT_DIRECTORY, async (event) => {
    bindOperationGrantOwnerCleanup(event)
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    if (result.canceled || !result.filePaths[0]) return null
    return operationGrantManager.mintPluginScaffoldDirectory(result.filePaths[0], event.sender.id)
  })

  ipcMain.handle(IPC_CHANNELS.PLUGINS_SCAFFOLD, async (event, raw: unknown) => {
    bindOperationGrantOwnerCleanup(event)
    const request = sanitizeScaffoldRequest(raw)
    if (!request) return { ok: false, error: 'invalid-spec' }
    const lease = await operationGrantManager.claimPluginScaffoldDirectory(
      request.parentGrantId,
      event.sender.id
    )
    if (!lease) return { ok: false, error: 'invalid-grant' }
    let success = false
    try {
      const { parentGrantId: _parentGrantId, ...spec } = request
      const result = scaffoldPlugin({ ...spec, parentDir: lease.parentDir })
      success = result.ok
      if (!result.ok) {
        // Node's filesystem errors often include the absolute target path. Do
        // not let an internal scaffold result cross preload verbatim now that
        // the selected directory itself is an opaque capability.
        return {
          ok: false,
          error: result.error,
          ...(result.error === 'write-failed'
            ? { detail: 'Could not write the generated package files. Check folder permissions and try again.' }
            : {})
        }
      }

      // The scaffold result's canonical directory stays in Main. The renderer
      // receives only this owner-bound opaque output capability for follow-up
      // reveal/install actions.
      const output = await operationGrantManager.mintPluginScaffoldOutput(result.dir, event.sender.id)
      if (!output) {
        return {
          ok: false,
          error: 'write-failed',
          detail: 'The generated plugin could not be retained for follow-up actions.'
        }
      }
      return { ok: true, output, files: result.files }
    } finally {
      operationGrantManager.finishPluginScaffoldDirectory(lease.id, success)
    }
  })

  ipcMain.handle(IPC_CHANNELS.PLUGINS_SCAFFOLD_REVEAL, async (event, outputId: unknown) => {
    bindOperationGrantOwnerCleanup(event)
    const outputDir = await operationGrantManager.revealPluginScaffoldOutput(outputId, event.sender.id)
    if (!outputDir) return false
    shell.showItemInFolder(outputDir)
    return true
  })

  ipcMain.handle(IPC_CHANNELS.PLUGINS_SCAFFOLD_INSTALL, async (event, outputId: unknown) => {
    bindOperationGrantOwnerCleanup(event)
    const lease = await operationGrantManager.claimPluginScaffoldOutputInstall(outputId, event.sender.id)
    if (!lease) return { ok: false, log: 'Generated plugin is no longer available; create it again.' }
    let success = false
    try {
      const result = await installPackage(lease.dir)
      success = result.ok
      // `runCli` carries stdout/stderr at runtime even though installPackage's
      // public TypeScript type is PackageActionResult. Pick only the public
      // fields and redact every known spelling of the Main-held source path.
      return { ok: result.ok, log: redactScaffoldOutputLog(result.log, lease.dir) }
    } finally {
      operationGrantManager.finishPluginScaffoldOutputInstall(lease.id, success)
    }
  })

  ipcMain.handle(IPC_CHANNELS.SHELL_SHOW_CLI_SETTINGS, async () => {
    const cli = detectCli()
    if (cli.command === 'omp') {
      if (!cli.available) return false
      const configDir = await configPath(makeExecRunner(cli.path ?? cli.command))
      if (!configDir) return false
      return (await shell.openPath(configDir)) === ''
    }
    const settingsFile = path.join(defaultPiAgentDir(), 'settings.json')
    shell.showItemInFolder(settingsFile)
    return true
  })

  ipcMain.handle(IPC_CHANNELS.SITE_ICON_GET, (_event, hostname: unknown) => siteIconService.get(hostname))

  ipcMain.handle(IPC_CHANNELS.SHELL_OPEN_EXTERNAL_URL, async (_event, value: unknown) => {
    const url = safeExternalUrl(value)
    if (!url) return { ok: false, error: 'invalid-url' }
    try {
      await shell.openExternal(url)
      return { ok: true }
    } catch {
      return { ok: false, error: 'open-failed' }
    }
  })

  // In-app browser panel. The renderer supplies only bounds + optional URL;
  // the WebContentsView is Main-owned, sandboxed, preload-free, and limited
  // to validated http(s) pages.
  ipcMain.handle(IPC_CHANNELS.BROWSER_SHOW, async (event, bounds: unknown, url?: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return { ok: false, error: 'no-window' }
    const safeBounds = sanitizeBrowserPanelBounds(bounds)
    if (!safeBounds) return { ok: false, error: 'invalid-bounds' }
    if (url === undefined || url === null) return showBrowserPanel(win, safeBounds)
    const safeUrl = safeBrowserPanelUrl(url)
    if (!safeUrl) return { ok: false, error: 'invalid-url' }
    return showBrowserPanel(win, safeBounds, safeUrl)
  })

  ipcMain.handle(IPC_CHANNELS.BROWSER_HIDE, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return { ok: false }
    return hideBrowserPanel(win)
  })

  ipcMain.handle(IPC_CHANNELS.BROWSER_NAVIGATE, async (event, action: unknown, url?: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return { ok: false, error: 'no-window' }
    if (action !== 'back' && action !== 'forward' && action !== 'reload' && action !== 'go') {
      return { ok: false, error: 'invalid-action' }
    }
    return navigateBrowserPanel(win, action, typeof url === 'string' ? url : undefined)
  })

  ipcMain.handle(IPC_CHANNELS.BROWSER_SET_BOUNDS, async (event, bounds: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return { ok: false }
    const safeBounds = sanitizeBrowserPanelBounds(bounds)
    if (!safeBounds) return { ok: false }
    return setBrowserPanelBounds(win, safeBounds)
  })

  // Office panel — file paths never cross from the renderer. Native pickers
  // mint one-shot grants; reads/writes resolve the grant id privately in Main.
  ipcMain.handle(IPC_CHANNELS.OFFICE_OPEN_DIALOG, async (event) => {
    bindOperationGrantOwnerCleanup(event)
    return officeOpenDialog(event.sender.id)
  })

  ipcMain.handle(IPC_CHANNELS.OFFICE_READ, async (event, grantId: unknown) => {
    const realPath = await operationGrantManager.consumeOfficeFile(grantId, event.sender.id)
    if (!realPath) return { ok: false, error: 'invalid-grant' }
    return readOfficeWorkbook(realPath)
  })

  ipcMain.handle(IPC_CHANNELS.OFFICE_SAVE_DIALOG, async (event, defaultName: unknown) => {
    bindOperationGrantOwnerCleanup(event)
    return officeSaveDialog(defaultName, event.sender.id)
  })

  ipcMain.handle(IPC_CHANNELS.OFFICE_SAVE, async (event, grantId: unknown, snapshot: unknown) => {
    const targetPath = await operationGrantManager.consumeOfficeSaveTarget(grantId, event.sender.id)
    if (!targetPath) return { ok: false, error: 'invalid-grant' }
    return saveOfficeWorkbook(targetPath, snapshot)
  })

  ipcMain.handle(IPC_CHANNELS.STORE_GET, async (_event, key: keyof AppSettings) => {
    return getStore(key)
  })

  ipcMain.handle(IPC_CHANNELS.STORE_SET, async (_event, key: keyof AppSettings, value: unknown) => {
    if (typeof key !== 'string' || isChromeBridgeManagedPreference(key)) return false
    if (key === 'recentProjects' || key === 'lockedSessionIds' || key === 'memoryStoragePath' || key === 'sessionInstructions') return false
    // The store holds plain settings data only — a renderer must not persist
    // functions, class instances, or oversized blobs through this channel.
    if (!isPlainStorableValue(value)) return false
    if ((key === 'composerSendMagnetism' || key === 'memoryEnabled') && typeof value !== 'boolean') return false
    if (key === 'recentChatPreferences') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false
      const { model, thinking } = value as Record<string, unknown>
      if (model !== null && (typeof model !== 'string' || !isValidModelSelector(model) || !splitModelSelector(model))) return false
      if (thinking !== null && !SESSION_LEVELS.includes(thinking as SessionThinkingSelection)) return false
      setStore(key, { model, thinking: thinking as SessionThinkingSelection | null })
      return true
    }
    if (key === 'autoCompactThresholdPercent') {
      if (!isAutoCompactThreshold(value)) return false
      writeContextPolicy(value)
    }
    setStore(key, value as never)
    if (key === 'memoryEnabled' && value === false) cancelPendingMemoryMutations()
    // Transitional: the settings UI still writes the legacy toolAccess tier;
    // mirror it into permissionMode until the renderer exposes 'ask' itself.
    if (key === 'toolAccess' && (value === 'full' || value === 'no-bash' || value === 'readonly')) {
      setStore('permissionMode', value)
    }
    // macOS exposes the native backdrop during rubber-band overscroll, so a
    // theme flip must repaint it too (see applyWindowTheme).
    if (key === 'theme') applyWindowTheme(value)
    // 主题来源（manual/system）决定 nativeTheme 是钉死具体值还是跟随 OS。
    if (key === 'themeSource') setThemeSourceMode(value === 'system' ? 'system' : 'manual')
    return true
  })

  ipcMain.handle(IPC_CHANNELS.COMPOSER_DRAFTS_GET, () => loadComposerDrafts())

  ipcMain.handle(IPC_CHANNELS.COMPOSER_DRAFTS_SET, async (_event, value: unknown) => {
    return saveComposerDrafts(value)
  })

  // --- 长期记忆（设置页管理；omp 工具走 memoryBridge，不经这些通道） ---

  const memoryWorkspace = (cwd: unknown): string | undefined =>
    typeof cwd === 'string' ? grantManager.list().find(grant => grant.realPath === cwd)?.realPath : undefined
  const memoryProjectKeyOf = (cwd: unknown): string | null => {
    const workspace = memoryWorkspace(cwd)
    return workspace ? projectMemoryKey(workspace) : null
  }

  ipcMain.handle(IPC_CHANNELS.MEMORY_LIST, (_event, cwd: unknown) => {
    const key = memoryProjectKeyOf(cwd)
    return {
      global: readMemoryLayer('global', null).entries,
      project: key ? readMemoryLayer('project', key).entries : []
    }
  })

  ipcMain.handle(IPC_CHANNELS.MEMORY_SAVE, (_event, input: unknown) => {
    if (typeof input !== 'object' || input === null) return { ok: false, error: 'invalid-text' as const }
    const request = input as Record<string, unknown>
    const scope = request.scope === 'global' ? 'global' as const : 'project' as const
    const cwd = scope === 'project' ? memoryWorkspace(request.cwd) : undefined
    if (scope === 'project' && !cwd) return { ok: false, error: 'invalid-text' as const }
    const result = saveMemoryEntry({
      text: typeof request.text === 'string' ? request.text : '',
      scope,
      cwd,
      source: typeof request.sourceTitle === 'string' ? { sessionTitle: request.sourceTitle.slice(0, 120) } : undefined
    })
    return result
  })

  ipcMain.handle(IPC_CHANNELS.MEMORY_DELETE, (_event, scope: unknown, id: unknown, cwd: unknown) => {
    if ((scope !== 'global' && scope !== 'project') || typeof id !== 'string') return false
    const key = scope === 'project' ? memoryProjectKeyOf(cwd) : null
    if (scope === 'project' && !key) return false
    return deleteMemoryEntry(scope, id, cwd && typeof cwd === 'string' ? cwd : undefined)
  })

  ipcMain.handle(IPC_CHANNELS.MEMORY_UPDATE, (_event, scope: unknown, id: unknown, text: unknown, cwd: unknown) => {
    if ((scope !== 'global' && scope !== 'project') || typeof id !== 'string' || typeof text !== 'string') return false
    const key = scope === 'project' ? memoryProjectKeyOf(cwd) : null
    if (scope === 'project' && !key) return false
    return updateMemoryText(scope, id, text, typeof cwd === 'string' ? cwd : undefined)
  })

  ipcMain.handle(IPC_CHANNELS.MEMORY_MOVE, (_event, id: unknown, from: unknown, to: unknown, cwd: unknown) => {
    if (typeof id !== 'string') return false
    if ((from !== 'global' && from !== 'project') || (to !== 'global' && to !== 'project')) return false
    const workspace = memoryWorkspace(cwd)
    return workspace ? moveMemoryEntry(id, from, to, workspace) : false
  })

  ipcMain.handle(IPC_CHANNELS.MEMORY_STORAGE_GET, () => {
    const custom = getStore('memoryStoragePath')
    return {
      path: typeof custom === 'string' && custom.trim() ? custom.trim() : path.join(app.getPath('userData'), 'memory'),
      isDefault: !(typeof custom === 'string' && custom.trim())
    }
  })

  ipcMain.handle(IPC_CHANNELS.MEMORY_STORAGE_CHANGE, async (event, migrate: unknown) => {
    if (typeof migrate !== 'boolean') return { ok: false, error: 'invalid-dir' as const }
    const parent = BrowserWindow.fromWebContents(event.sender)
    if (!parent) return { ok: false, error: 'cancelled' as const }
    const selected = await dialog.showOpenDialog(parent, {
      title: getStore('language') === 'en' ? 'Select memory folder' : '选择记忆存储位置',
      properties: ['openDirectory', 'createDirectory']
    })
    if (selected.canceled || !selected.filePaths[0] || parent.isDestroyed()) {
      return { ok: false, error: 'cancelled' as const }
    }
    return changeMemoryStorage(selected.filePaths[0], migrate)
  })

  ipcMain.handle(IPC_CHANNELS.SESSION_INSTRUCTION_GET, (_event, id: unknown) => (
    typeof id === 'string' ? readSessionInstruction(id) : ''
  ))
  ipcMain.handle(IPC_CHANNELS.SESSION_INSTRUCTION_SET, async (_event, id: unknown, value: unknown) => {
    if (typeof id !== 'string' || typeof value !== 'string' || value.length > 4_000) return false
    try { return await writeSessionInstruction(id, value.trim()) } catch { return false }
  })

  ipcMain.handle(IPC_CHANNELS.MEMORY_STORAGE_RESET, (_event, migrate: unknown) => {
    return resetMemoryStorageToDefault(migrate === true)
  })

  // --- Diagnostics -----------------------------------------------------------

  ipcMain.handle(IPC_CHANNELS.RENDERER_ERROR, async (_event, message: unknown) => {
    if (typeof message === 'string' && message.length > 0) {
      logRendererError(message.slice(0, 8_000))
    }
    return true
  })

  ipcMain.handle(IPC_CHANNELS.BROWSER_SCREENSHOT_DATA, async (_event, filePath: unknown) => {
    return readBrowserScreenshotData(filePath)
  })

  // User-initiated bundle: versions, capability facts and the recent log
  // tail. Written where the user chooses via a native dialog; nothing is
  // uploaded (there is no telemetry in this app).
  ipcMain.handle(IPC_CHANNELS.DIAGNOSTICS_EXPORT, async () => {
    const result = await dialog.showSaveDialog({
      title: '投手诊断信息',
      defaultPath: `toushou-diagnostics-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (result.canceled || !result.filePath) return { ok: false, error: 'cancelled' }
    try {
      const cli = detectCli()
      const caps = await getCapabilities()
      const os = await import('node:os')
      const bundle = {
        exportedAt: new Date().toISOString(),
        appVersion: app.getVersion(),
        electron: process.versions.electron,
        node: process.versions.node,
        platform: process.platform,
        osRelease: os.release(),
        locale: app.getLocale(),
        cli: { command: cli.command, available: cli.available },
        capabilities: caps,
        logTail: await readLogTail()
      }
      await fs.promises.writeFile(result.filePath, JSON.stringify(bundle, null, 2), 'utf-8')
      return { ok: true, path: result.filePath }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'write-failed' }
    }
  })

  ipcMain.handle(IPC_CHANNELS.DIAGNOSTICS_RUN, (_event, bridge: unknown) => runDiagnostics(
    bridge && typeof bridge === 'object' ? { bridge: bridge as DiagnosticsBridgeSnapshot } : {}
  ))
  ipcMain.handle(IPC_CHANNELS.DIAGNOSTICS_CHAT, (_event, reportId: unknown, message: unknown) => chatDiagnostics(reportId, message))
  ipcMain.handle(IPC_CHANNELS.DIAGNOSTICS_MARKDOWN, (_event, reportId: unknown) => getDiagnosticsMarkdown(reportId) ?? '')
  ipcMain.handle(IPC_CHANNELS.DIAGNOSTICS_SAVE_REPORT, (_event, reportId: unknown) => saveDiagnosticsReport(reportId))
  ipcMain.handle(IPC_CHANNELS.DIAGNOSTICS_RESET, (_event, reportId: unknown) => resetDiagnostics(reportId))

  // --- Scheduled tasks ---------------------------------------------------

  ipcMain.handle(IPC_CHANNELS.TASKS_LIST, async () => listTasks())
  ipcMain.handle(IPC_CHANNELS.TASKS_FEISHU_TARGETS, async () => feishuConnectionManager.listTaskPushTargets())
  ipcMain.handle(IPC_CHANNELS.TASKS_RETRY_DELIVERY, async (_event, taskId: unknown, runId: unknown) => {
    if (typeof taskId !== 'string' || !taskId || taskId.length > 200 || typeof runId !== 'string' || !runId || runId.length > 200) return false
    return deliverTaskResult(taskId, runId, undefined, true)
  })

  ipcMain.handle(IPC_CHANNELS.TASKS_SAVE, async (_event, task: unknown) => {
    const validated = validateTaskSaveInput(task)
    if (!validated.ok) return validated
    return { ok: true, task: saveTask(validated.task) }
  })

  ipcMain.handle(IPC_CHANNELS.TASKS_DELETE, async (_event, id: unknown) => {
    if (typeof id !== 'string') return false
    const deleted = deleteTask(id)
    if (deleted) pruneTaskDeliveryPayloads()
    return deleted
  })

  ipcMain.handle(IPC_CHANNELS.TASKS_TOGGLE, async (_event, id: unknown, enabled: unknown) => {
    if (typeof id !== 'string' || typeof enabled !== 'boolean') return null
    return toggleTask(id, enabled)
  })

  ipcMain.handle(IPC_CHANNELS.TASKS_RUN_NOW, async (_event, id: unknown) => {
    if (typeof id !== 'string') return 'failed' as const
    return runTaskNow(id)
  })

  // Reuse-mode reset ("下一次开新对话"): clears the pinned transcript so the
  // next firing opens a fresh conversation. Reachable from the UI, the agent
  // bridge, and a message in the task's own conversation.
  ipcMain.handle(IPC_CHANNELS.TASKS_RESET_REUSE, (_event, id: unknown) => {
    if (typeof id !== 'string') return null
    return resetTaskSessionReuse(id)
  })

  // --- Project knowledge ----------------------------------------------------

  ipcMain.handle(IPC_CHANNELS.KNOWLEDGE_READ, async (_event, cwd: unknown) => {
    if (typeof cwd !== 'string' || !cwd) return null
    return readKnowledge(cwd)
  })

  ipcMain.handle(IPC_CHANNELS.KNOWLEDGE_WRITE, async (_event, cwd: unknown, content: unknown) => {
    if (typeof cwd !== 'string' || typeof content !== 'string') return false
    return writeKnowledge(cwd, content)
  })

  // Kanban boards — dedicated module, never the generic store:set. The board
  // payload crosses the trust boundary as `unknown`; structural validation
  // (shapes, length/count limits) happens inside boards.ts via validateBoard.
  ipcMain.handle(IPC_CHANNELS.BOARDS_LIST, async () => {
    return listBoards()
  })
  ipcMain.handle(IPC_CHANNELS.BOARDS_REFRESH, async (_event, raw: unknown) => {
    const request = parseBoardRefreshRequest(raw)
    if (!request) throw new Error('invalid-board-refresh-request')
    return refreshBoard(request)
  })

  // Ads-copy model pool (Connections page section). Keys are validated,
  // stored encrypted and NEVER returned to the renderer — only the masked
  // projection crosses the boundary. Test runs a tiny real completion.
  ipcMain.handle(IPC_CHANNELS.ADS_COPY_MODELS_LIST, async (_event, retry: unknown) => {
    try {
      const pool = await adsCopyModelStore.load({ retry: retry === true })
      return { mode: pool.mode, providers: AdsCopyModelStore.mask(pool) }
    } catch {
      // Unreadable store: tell the renderer "chat mode, nothing listed" —
      // mutations still refuse to write, so the keys stay safe on disk.
      return { mode: 'chat' as const, providers: [], storeUnavailable: true }
    }
  })
  ipcMain.handle(IPC_CHANNELS.ADS_COPY_MODELS_UPSERT, async (_event, raw: unknown) => {
    const input = validateAdsCopyModelInput((raw ?? {}) as Record<string, unknown>)
    if ('error' in input) return { ok: false, error: input.error }
    try {
      await adsCopyModelStore.upsert(input)
      return { ok: true }
    } catch (error) {
      const code = error instanceof SecureStorageUnavailableError ? 'secure-storage-unavailable'
        : error instanceof Error && ['provider-limit', 'not-found'].includes(error.message) ? error.message : 'save-failed'
      return { ok: false, error: code }
    }
  })
  // Batch add for a whole relay's model list: one write, duplicates skipped
  // and the provider cap applied inside the store; this layer validates shape
  // and maps the store's error codes back to the renderer.
  ipcMain.handle(IPC_CHANNELS.ADS_COPY_MODELS_ADD_MANY, async (_event, raw: unknown) => {
    // Discovery can offer up to 500 ids; the store applies the real provider
    // cap and reports `limitReached`, so only the shape is bounded here.
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 500) return { ok: false, error: 'invalid-model' }
    const inputs: AdsCopyModelInput[] = []
    for (const item of raw) {
      const checked = validateAdsCopyModelInput((item ?? {}) as Record<string, unknown>)
      if ('error' in checked) return { ok: false, error: checked.error }
      inputs.push(checked)
    }
    try {
      const result = await adsCopyModelStore.addMany(inputs)
      return { ok: true, added: result.added, skipped: result.skipped, limitReached: result.limitReached }
    } catch (error) {
      const code = error instanceof SecureStorageUnavailableError ? 'secure-storage-unavailable'
        : error instanceof Error && ['provider-limit', 'invalid-name', 'invalid-base-url', 'invalid-protocol', 'invalid-model', 'invalid-api-key'].includes(error.message) ? error.message : 'save-failed'
      return { ok: false, error: code }
    }
  })
  ipcMain.handle(IPC_CHANNELS.ADS_COPY_MODELS_REMOVE, async (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) return { ok: false }
    try {
      await adsCopyModelStore.remove(id)
      return { ok: true }
    } catch {
      return { ok: false }
    }
  })
  ipcMain.handle(IPC_CHANNELS.ADS_COPY_MODELS_SET_POOL, async (_event, raw: unknown) => {
    if (!Array.isArray(raw) || raw.length > MAX_PROVIDERS || !raw.every((id): id is string => typeof id === 'string')) {
      return { ok: false }
    }
    try {
      await adsCopyModelStore.setPool(raw)
      return { ok: true }
    } catch {
      return { ok: false }
    }
  })
  ipcMain.handle(IPC_CHANNELS.ADS_COPY_MODELS_TEST, async (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) return { ok: false, error: 'not-found' }
    return testAdsCopyProviderById(id)
  })
  ipcMain.handle(IPC_CHANNELS.ADS_COPY_MODELS_SET_MODE, async (_event, mode: unknown) => {
    try {
      await setAdsCopyMode(mode === 'pool' ? 'pool' : 'chat')
      return { ok: true }
    } catch {
      return { ok: false }
    }
  })
  ipcMain.handle(IPC_CHANNELS.ADS_COPY_MODELS_DISCOVER, async (_event, raw: unknown) => {
    return discoverAdsCopyModels((raw ?? {}) as Record<string, unknown>)
  })
  ipcMain.handle(IPC_CHANNELS.FX_RATES_GET, () => getUsdRates())

  ipcMain.handle(IPC_CHANNELS.READING_SNAPSHOT_SAVE, (_event, input: unknown) => saveReadingSnapshot(input))
  ipcMain.handle(IPC_CHANNELS.READING_SNAPSHOT_EXPORT, (_event, input: unknown) => exportReadingSnapshot(input))
  ipcMain.handle(IPC_CHANNELS.HTML_BOARD_OPEN, (_event, input: unknown) => loadOrCreateHtmlBoard(input))
  ipcMain.handle(IPC_CHANNELS.HTML_BOARD_FIND, (_event, input: unknown) => findHtmlBoardForReading(input))
  ipcMain.handle(IPC_CHANNELS.BOARD_CHAT_PREVIEW, (_event, input: unknown) => getChatBoardPreview(input, {
    access: getSessionBridgeAccess,
    authorized: cwd => {
      try { const real = canonicalExistingPath(cwd); return grantManager.list().some(grant => grant.realPath === real) }
      catch { return false }
    }
  }))
  ipcMain.handle(IPC_CHANNELS.HTML_BOARD_SAVE, (_event, input: unknown) => saveHtmlBoard(input))
  ipcMain.handle(IPC_CHANNELS.HTML_BOARD_EXPORT, (_event, input: unknown) => exportHtmlBoard(input))
  ipcMain.handle(IPC_CHANNELS.HTML_BOARD_CLEANUP, () => pruneOrphanedHtmlBoards())
  ipcMain.handle(IPC_CHANNELS.HTML_BOARD_AI_GENERATE, async (event, input: unknown) => {
    const owner = event.sender.id
    const cancelOwner = () => cancelOwnerHtmlBoardAiEdits(owner)
    event.sender.once('destroyed', cancelOwner)
    try { return await requestHtmlBoardAiEdit(input, { owner }) }
    finally { event.sender.removeListener('destroyed', cancelOwner) }
  })
  ipcMain.handle(IPC_CHANNELS.HTML_BOARD_AI_CANCEL, (event, requestId: unknown) => cancelHtmlBoardAiEdit(requestId, event.sender.id))
  ipcMain.handle(IPC_CHANNELS.BOARD_HIGHLIGHTS_EVIDENCE, (_event, input: unknown) => getBoardHighlightEvidence(input))
  ipcMain.handle(IPC_CHANNELS.BOARD_HIGHLIGHTS_VALIDATE, (_event, input: unknown) => validateBoardHighlights(input))
  ipcMain.handle(IPC_CHANNELS.BOARD_HIGHLIGHTS_APPLY, (_event, input: unknown) => applyBoardHighlights(input))

  ipcMain.handle(IPC_CHANNELS.BOARDS_SAVE, async (_event, board: unknown, expectedUpdatedAt: unknown) => {
    const expected = expectedUpdatedAt === undefined ? null : expectedUpdatedAt
    if (expected !== null && (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0)) return { ok: false, error: 'invalid-input' }
    const result = saveBoard(board, undefined, expected)
    if (!result.ok) return result
    const saved = listBoards().find(item => item.id === (board as { id: string }).id)
    if (!saved) return { ok: false, error: 'board-store-unreadable' }
    const cleanup = pruneHtmlBoardsForBoard({ boardId: saved.id, retainedWidgetIds: saved.widgets.filter(item => item.type === 'reading-snapshot' || item.type === 'reading-module').map(item => item.id) })
    return cleanup.ok ? result : { ok: false, error: 'html-cleanup-failed' }
  })

  ipcMain.handle(IPC_CHANNELS.BOARDS_REORDER, async (_event, ids: unknown) => {
    return reorderBoards(ids)
  })

  ipcMain.handle(IPC_CHANNELS.BOARDS_DELETE, async (_event, id: unknown) => {
    const result = deleteBoard(id)
    if (!result.ok) return result
    const cleanup = removeHtmlBoardsForBoard(id)
    return cleanup.ok ? result : { ok: false, error: 'html-cleanup-failed' }
  })

  // Chat → board is intentionally a narrow Main-side append, never a
  // renderer-owned whole-board overwrite. Main re-reads the latest board and
  // validates the bounded note before writing it.
  ipcMain.handle(IPC_CHANNELS.BOARDS_APPEND_NOTE, async (_event, request: unknown) => {
    return appendBoardNote(request)
  })

  // Board datasets — file paths never cross from the renderer. Main mints a
  // one-use FileGrant from the native picker (or trusted preload's real Finder
  // File extraction), then resolves the id privately for the import.
  ipcMain.handle(IPC_CHANNELS.BOARDS_DATASETS_LIST, async () => {
    return listDatasets().filter(dataset => !dataset.appsflyer?.materialization)
  })

  ipcMain.handle(IPC_CHANNELS.BOARDS_DATASETS_SELECT_FILE, async (event) => {
    bindOperationGrantOwnerCleanup(event)
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'CSV / Excel', extensions: ['csv', 'xlsx', 'xls'] }]
    })
    if (result.canceled || !result.filePaths[0]) return null
    return operationGrantManager.mintBoardDatasetFile(result.filePaths[0], event.sender.id)
  })

  ipcMain.handle(IPC_CHANNELS.BOARDS_DATASETS_GRANT_DROPPED_FILE, async (event, trustedPath: unknown) => {
    // This channel is invoked only by preload after webUtils.getPathForFile
    // accepts a real dropped File. Never expose it as a renderer string API.
    if (typeof trustedPath !== 'string') return null
    bindOperationGrantOwnerCleanup(event)
    return operationGrantManager.mintBoardDatasetFile(trustedPath, event.sender.id)
  })

  ipcMain.handle(IPC_CHANNELS.BOARDS_DATASETS_IMPORT, async (event, fileGrantId: unknown) => {
    const filePath = await operationGrantManager.consumeBoardDatasetFile(fileGrantId, event.sender.id)
    if (!filePath) return { ok: false, error: 'invalid-path' }
    return importDataset(filePath)
  })

  ipcMain.handle(IPC_CHANNELS.BOARDS_DATASETS_DELETE, async (_event, id: unknown) => {
    return deleteDataset(id)
  })

  // Archived browser reader IPC stays registered so stale widgets fail before navigation.
  // Local report/history readers below remain available.
  ipcMain.handle(IPC_CHANNELS.FB_READING_REFRESH, () => suspendedFacebookBrowserResult())

  ipcMain.handle(IPC_CHANNELS.FB_READING_BALANCE_REFRESH, () => {
    return suspendedFacebookBrowserResult()
  })

  ipcMain.handle(IPC_CHANNELS.FB_READING_BALANCES_LIST, (_event, raw: unknown) => {
    const input = (raw ?? {}) as { accountId?: unknown }
    const accountId = typeof input.accountId === 'string' && /^\d{6,}$/.test(input.accountId)
      ? input.accountId
      : undefined
    return listFbAccountBalances(accountId)
  })

  // Local account registry: IDs only, no credentials; every entry stays on
  // this machine. Widgets snapshot the act into their config at creation.
  ipcMain.handle(IPC_CHANNELS.FB_READING_ACCOUNTS_LIST, () => listFbReadingAccounts())

  ipcMain.handle(IPC_CHANNELS.FB_READING_ACCOUNTS_ADD, (_event, raw: unknown) => {
    const input = (raw ?? {}) as { accounts?: unknown }
    if (!Array.isArray(input.accounts) || input.accounts.length === 0) {
      return { ok: false, error: 'invalid-input' }
    }
    const refs: FbReadingAccountRef[] = []
    for (const item of input.accounts.slice(0, 20)) {
      const candidate = (item ?? {}) as Record<string, unknown>
      const alias = typeof candidate.alias === 'string' ? candidate.alias.trim() : ''
      const businessId = candidate.businessId ?? null
      if (!alias || alias.length > 40) return { ok: false, error: 'invalid-input' }
      if (!isValidFbReadingAct(candidate.act)) return { ok: false, error: 'invalid-input' }
      if (!isValidFbReadingBusinessId(businessId)) return { ok: false, error: 'invalid-input' }
      refs.push({ alias, act: candidate.act, businessId })
    }
    const { accounts, added } = appendFbReadingAccounts(refs)
    return { ok: true, accounts, added }
  })

  ipcMain.handle(IPC_CHANNELS.FB_READING_ACCOUNTS_REMOVE, (_event, raw: unknown) => {
    const input = (raw ?? {}) as { id?: unknown }
    if (typeof input.id !== 'string' || input.id.length === 0 || input.id.length > 64) {
      return { ok: false, error: 'invalid-input' }
    }
    return { ok: true, accounts: removeFbReadingAccount(input.id) }
  })

  // Discovery via the browser is archived; saved local account IDs remain readable.
  ipcMain.handle(IPC_CHANNELS.FB_READING_ACCOUNTS_DISCOVER, async () => {
    return suspendedFacebookBrowserResult()
  })

  ipcMain.handle(IPC_CHANNELS.FB_READING_ACCOUNTS_CAPTURE, () => captureFbReadingAccountFromPanel())

  ipcMain.handle(IPC_CHANNELS.FB_READING_HISTORY, (_event, raw: unknown) => {
    const input = (raw ?? {}) as { accountId?: unknown }
    const accountId = typeof input.accountId === 'string' && /^\d{6,}$/.test(input.accountId)
      ? input.accountId
      : undefined
    return listFbReadings(accountId).slice(0, 10)
  })

  ipcMain.handle(
    IPC_CHANNELS.BOARDS_DATASETS_RENAME,
    async (_event, id: unknown, name: unknown) => {
      return renameDataset(id, name)
    }
  )

  // Board design (userData/board-design.md) — bounded appearance tokens, never
  // arbitrary CSS. Both writer paths (in-app dialog, chat "apply" card) go
  // through saveBoardDesign; a document with parse errors is refused. Reading
  // starts the lazy watcher so external edits broadcast boards:design-changed.
  ipcMain.handle(IPC_CHANNELS.BOARDS_GET_DESIGN, async () => {
    ensureBoardDesignWatch()
    return readBoardDesign()
  })

  ipcMain.handle(IPC_CHANNELS.BOARDS_SAVE_DESIGN, async (_event, markdown: unknown) => {
    const result = saveBoardDesign(markdown)
    if (result.ok) {
      // The watcher's self-write skip would otherwise leave OTHER windows
      // stale; the saving renderer is updated by this response anyway.
      broadcastBoardDesign({ spec: result.spec, issues: result.issues })
    }
    return result
  })

  ipcMain.handle(IPC_CHANNELS.BOARDS_REVEAL_DESIGN, async () => {
    ensureBoardDesignWatch()
    return revealBoardDesign()
  })

  // Chat ```board-cards proposals — the data-card sibling of board-design.
  // The agent only proposes; the person picks a board and applies; Main
  // re-parses the RAW fence text (renderer structures are never trusted),
  // resolves file cards against the named workspace grant, and appends the
  // cards through the same validated save path as a hand edit.
  ipcMain.handle(IPC_CHANNELS.BOARDS_APPLY_CARDS, async (_event, request: unknown) => {
    return applyBoardCards(request, {
      resolveWorkspaceFile: (filePath) => resolveWorkspaceFile(request, filePath)
    })
  })

  // File widgets: the bound path lives in the persisted board and is resolved
  // against the ACTIVE workspace grant's real path; fsGuard re-checks the real
  // path on every read. Absolute paths never cross back to the renderer.
  ipcMain.handle(IPC_CHANNELS.BOARDS_WIDGET_FILE_READ, async (_event, request: unknown) => {
    const selector = sanitizeWidgetFileRead(request)
    if (!selector) return { ok: false, error: 'invalid-request' }
    const grant = grantManager.get(selector.workspaceGrantId)
    if (!grant) return { ok: false, error: 'no-workspace' }
    return readBoardWidgetFile({
      boardId: selector.boardId,
      widgetId: selector.widgetId,
      workspaceRealPath: grant.realPath,
      isAllowed: (absolutePath) => fsGuard.isAllowed(absolutePath),
      onBound: (bound) =>
        registerBoardFileBinding(
          {
            boardId: selector.boardId,
            widgetId: selector.widgetId,
            absolutePath: bound.absolutePath,
            mtime: bound.mtime
          },
          broadcastBoardFileChange
        )
    })
  })

  // Native picker for binding a file-widget file: Main validates the pick is
  // inside the requested workspace grant and answers with a workspace-relative
  // path only (those are already enumerable through the workspace grant).
  ipcMain.handle(IPC_CHANNELS.BOARDS_WIDGET_FILE_SELECT, async (_event, grantId: unknown) => {
    if (typeof grantId !== 'string' || !grantId) return { ok: false, error: 'no-workspace' }
    const grant = grantManager.get(grantId)
    if (!grant) return { ok: false, error: 'no-workspace' }
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Image / HTML', extensions: ['png', 'jpg', 'jpeg', 'html'] }]
    })
    if (result.canceled || !result.filePaths[0]) return null
    const picked = result.filePaths[0]
    let real: string
    try {
      real = canonicalExistingPath(picked)
    } catch {
      return { ok: false, error: 'outside-workspace' }
    }
    if (!fsGuard.isAllowed(real)) return { ok: false, error: 'outside-workspace' }
    const relative = path.relative(grant.realPath, real)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      return { ok: false, error: 'outside-workspace' }
    }
    const extension = path.extname(real).slice(1).toLowerCase()
    if (!['png', 'jpg', 'jpeg', 'html'].includes(extension)) {
      return { ok: false, error: 'unsupported-type' }
    }
    return { ok: true, name: path.basename(real), relativePath: relative.split(path.sep).join('/') }
  })

  // SKILL 目录 — the team library of self-made Markdown docs and HTML tools.
  // Same grant discipline as datasets: the renderer never passes a path;
  // the native picker mints a one-use FileGrant that import consumes.
  ipcMain.handle(IPC_CHANNELS.SKILLS_LIST, async () => {
    return listSkills()
  })

  // Toolkit-bundled skills: read-only entries the packages own; the library
  // page shows them next to personal ones and can copy their invoke prompt.
  ipcMain.handle(IPC_CHANNELS.SKILLS_LIST_BUNDLED, async () => {
    try {
      return { ok: true as const, entries: await listBundledSkills() }
    } catch {
      return { ok: false as const, error: 'unavailable' as const }
    }
  })

  ipcMain.handle(IPC_CHANNELS.SKILLS_READ, async (_event, id: unknown) => {
    return readSkill(id)
  })

  ipcMain.handle(IPC_CHANNELS.SKILLS_DELETE, async (_event, id: unknown) => {
    return deleteSkill(id)
  })

  ipcMain.handle(IPC_CHANNELS.SKILLS_SELECT_FILE, async (event) => {
    bindOperationGrantOwnerCleanup(event)
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Markdown / HTML', extensions: ['md', 'html'] }]
    })
    if (result.canceled || !result.filePaths[0]) return null
    return operationGrantManager.mintSkillFile(result.filePaths[0], event.sender.id)
  })

  ipcMain.handle(IPC_CHANNELS.SKILLS_IMPORT, async (event, fileGrantId: unknown) => {
    const filePath = await operationGrantManager.consumeSkillFile(fileGrantId, event.sender.id)
    if (!filePath) return { ok: false, error: 'invalid-path' as const }
    return importSkillFile(filePath)
  })

  ipcMain.handle(IPC_CHANNELS.SKILLS_REVEAL, async () => {
    return revealSkillsDir()
  })

  ipcMain.handle(IPC_CHANNELS.SKILLS_OPEN_HTML, async (_event, id: unknown) => {
    return openSkillHtml(id)
  })

  // GitHub import — the renderer supplies only a URL; Main parses it and
  // talks to api.github.com / raw.githubusercontent.com itself.
  ipcMain.handle(IPC_CHANNELS.SKILLS_GITHUB_PREVIEW, async (_event, url: unknown) => {
    return previewGithubSkills(url)
  })

  ipcMain.handle(IPC_CHANNELS.SKILLS_GITHUB_IMPORT, async (_event, request: unknown) => {
    return importGithubSkills(request)
  })

  ipcMain.handle(IPC_CHANNELS.DIALOG_SELECT_FOLDER, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory']
    })
    return result.canceled ? null : result.filePaths[0]
  })

  ipcMain.handle(IPC_CHANNELS.DIALOG_SELECT_FILE, async (event, filters?: unknown, asComposerAttachment?: boolean) => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: sanitizeDialogFilters(filters)
    })
    const selected = result.canceled ? undefined : result.filePaths[0]
    if (!selected) return null
    if (asComposerAttachment === true) {
      const ext = path.extname(selected).slice(1).toLowerCase()
      if (Object.hasOwn(IMAGE_MIME_BY_EXT, ext) || /^(avif|heic|heif|svg|bmp|tiff?|ico)$/.test(ext)) {
        return readSelectedImage(selected)
      }
      await rememberChatMediaSelection(selected, event.sender.id)
    }
    return selected
  })

  // Image picker for the composer. The dialog itself is the user's consent,
  // so (like selectFile) the chosen path is read without the fsGuard root check.
  ipcMain.handle(IPC_CHANNELS.DIALOG_SELECT_IMAGE, async (): Promise<SelectImageResult> => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: Object.keys(IMAGE_MIME_BY_EXT) }]
    })
    const filePath = result.canceled ? undefined : result.filePaths[0]
    if (!filePath) return null
    return readSelectedImage(filePath)
  })
}

async function readSelectedImage(filePath: string): Promise<SelectImageResult> {
  const ext = path.extname(filePath).slice(1).toLowerCase()
  const mimeType = Object.hasOwn(IMAGE_MIME_BY_EXT, ext) ? IMAGE_MIME_BY_EXT[ext] : undefined
  if (!mimeType) return { ok: false, error: 'notImage' }
  const fs = await import('node:fs/promises')
  try {
    const stat = await fs.stat(filePath)
    if (stat.size > MAX_IMAGE_BYTES) return { ok: false, error: 'tooLarge' }
    const buf = await fs.readFile(filePath)
    if (!buf.length) return { ok: false, error: 'readFailed' }
    if (buf.length > MAX_IMAGE_BYTES) return { ok: false, error: 'tooLarge' }
    return { ok: true, name: path.basename(filePath), data: buf.toString('base64'), mimeType }
  } catch {
    return { ok: false, error: 'readFailed' }
  }
}
