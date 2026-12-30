import type { MoveConversationResult, ReplyForkTarget } from '../shared/types'
import type { DiagnosticsBridgeSnapshot, DiagnosticsChatResult, DiagnosticsReport, DiagnosticsSaveResult } from '../shared/diagnostics'
import type { MetaReadingResult, MetaReadingSummary, MetaReadingAccount, MetaReadingRange } from '../shared/metaReading'
import type { AppsFlyerDatasetRefreshRequest, AppsFlyerDatasetRefreshResult } from '../shared/appsflyerDataset'
import type { BoardRefreshRequest, BoardRefreshResult } from '../shared/boardRefresh'
import { contextBridge, ipcRenderer, webUtils, IpcRendererEvent } from 'electron'
import { IPC_CHANNELS } from '../shared/constants'
import type { SessionImportResult, SessionImportSource } from '../shared/sessionImport'
import type { HistoryResumeError, RecoveryPreviewResult, RecoveryResult, RecoveryScanResult } from '../shared/sessionRecovery'
import type { SaveReadingSnapshotInput } from '../shared/readingSnapshot'
import type { SaveReadingSnapshotResult } from './readingSnapshots'
import type { ReadingSnapshotExportResult } from './readingSnapshotExport'
import type { HtmlBoardOpenInput, HtmlBoardSaveInput, HtmlBoardExportInput, HtmlBoardDocumentResult, HtmlBoardExportResult } from '../shared/htmlBoard'
import type { HtmlBoardAiInput, HtmlBoardAiResult } from '../shared/htmlBoardAi'
import type { ChatBoardPreviewInput, ChatBoardPreviewResult } from '../shared/chatBoardPreview'
import type { ChatMediaPreview } from '../shared/chatMedia'
import type { AdjustConnectionSnapshot } from '../shared/adjustConnection'
import type { BoardHighlightsEvidenceResult, BoardHighlightsValidationResult, BoardHighlightsApplyResult } from '../shared/boardHighlights'
import type {
  FbAccountBalanceRefreshResult,
  FbReadingAccountDiscoveryResult,
  FbReadingAccountsAddResult,
  FbReadingAccountEntry,
  FbReadingAccountRef,
  FbReadingHistoryListResult,
  FbReadingRefreshResult
} from '../shared/fbReading'
import type { FbAccountBalance } from '../shared/fbBillingParser'
import {
  DingTalkConnectionResult,
  DingTalkConnectionSnapshot,
  FeishuConnectionResult,
  FeishuConnectionSnapshot,
  FeishuDirectConnectionResult,
  FeishuDirectConnectionSnapshot,
  FeishuManualCredentials,
  FeishuOAuthBeginResult,
  FeishuCapability,
  McpAddInput,
  McpConnectionInfo,
  McpMutationResult,
  McpTestOutcome,
  TikTokAdsConnectionSnapshot,
  AppsFlyerConnectionSnapshot,
  MetaAdsConnectionSnapshot,
  MetaAdsPluginSetupResult,
  MetaAdsTokenSnapshot,
  FigmaConnectionSnapshot
} from '../shared/connections'
import type {
  TikTokCredentialInput,
  TikTokCredentialInfo,
  TikTokCredentialsSetResult,
  TikTokReadingAdvertisers,
  TikTokReadingAdvertisersSetResult,
  TikTokReadingResult,
  TikTokRefreshOutcome,
  TikTokReportStatus
} from '../shared/tiktokReport'
import { TIKTOK_ADVERTISER_LIST_MAX_LENGTH } from '../shared/tiktokReport'
import type { TikTokTodayProgressItem, TikTokTodayReadingInput, TikTokTodayReadingResult } from '../shared/todayReading'
import type { FbReportAutoFetchResult, FbReportImportResult, FbReportStoredReading } from '../shared/fbReportCsv'
import type { MemoryEntry, MemorySaveResult } from '../shared/memory'
import type { GoogleReportReadingResult, GoogleReportImportResult, GoogleReportStoredReading } from '../shared/googleReport'
import {
  CliCapabilities,
  CliInfo,
  HistorySessionRow,
  ScheduledTask,
  TaskFeishuTarget,
  Session,
  SessionEvent,
  ExternalSessionDescriptor,
  SessionStats,
  SlashCommand,
  LaunchableTool,
  PackageDescriptor,
  PackageActionResult,
  PackageManagerCapabilities,
  AppSettings,
  ComposerDrafts,
  ComposerDraftChanges,
  InstallStatus,
  ReadFileResult,
  SessionUiAnswer,
  ModelConfig,
  PiModel,
  CommunityPackageInfo,
  CheckpointInfo,
  CheckpointDiff,
  CheckpointRestoreResult,
  GitInfo,
  PromptImage,
  SessionState,
  StreamingBehavior,
  SessionThinkingSelection,
  PermissionMode,
  SelectImageResult,
  UpdaterStatus,
  ChatMessage,
  HistorySessionDescriptor,
  RuntimeOverview,
  RuntimeModelInfo,
  LoginState,
  LoginAnswer,
  SubagentSnapshot,
  SubagentMessagesResult,
  SubagentTranscriptSelector,
  HistoricalAgentRecord,
  WorkspaceGrant,
  RecentWorkspaceDescriptor,
  ProjectRecord,
  ProjectResult,
  OpenWorkspaceTarget,
  OpenWorkspaceResult,
  FileGrant,
  DirectoryGrant,
  PluginScaffoldRequest,
  PluginScaffoldResult,
  KanbanBoard,
  BoardNoteAppendRequest,
  BoardNoteAppendResult,
  BoardCardsApplyRequest,
  BoardCardsApplyResult,
  BoardDataset,
  BoardDesignChange,
  BoardDesignDocument,
  BoardDesignSaveResult,
  BoardFileChange,
  BoardWidgetFilePickResult,
  BoardWidgetFileReadRequest,
  BoardWidgetFileReadResult,
  SkillImportResult,
  SkillListResult,
  SkillBundledListResult,
  SkillDeleteResult,
  SkillOpenHtmlResult,
  SkillReadResult,
  SkillGithubImportResult,
  SkillGithubPreviewResult,
  GithubSkillImportRequest,
  CustomProviderSpec,
  CustomProvidersListResult,
  CustomProviderSaveResult,
  CustomProviderDeleteResult,
  PackageLocalSourceGrant,
  ComputerUsePermission,
  ComputerUseStatus,
  ComputerUseState,
  KimiComputerUseStatus,
  KimiComputerUseMutationResult,
  ManagedPluginDraft,
  ManagedPluginDescriptor,
  ManagedPluginDetail,
  ManagedPluginSaveResult,
  ManagedPluginActionResult,
  BrowserNavigateAction,
  BrowserPanelBounds,
  BrowserPanelState,
  PanelOpenRequest
} from '../shared/types'
import { KanbanSaveResult } from '../shared/boards'
import type { SiteIconResult } from '../shared/siteIcon'
import { DatasetImportResult, DatasetMutationResult } from '../shared/datasets'
import {
  OfficeOpenDialogResult,
  OfficeReadResult,
  OfficeSaveDialogResult,
  OfficeSaveResult,
  OfficeWorkbookSnapshot
} from '../shared/officeWorkbook'

export interface ElectronAPI {
  detectCli: (force?: boolean) => Promise<CliInfo>
  /** CLI version + RPC feature surface of the detected CLI. */
  getCapabilities: (retryVersion?: boolean) => Promise<CliCapabilities>
  listSessions: () => Promise<Session[]>
  /** Cross-project read-only history rows (metadata; no resume capability). */
  listAllSessionHistory: () => Promise<HistorySessionRow[]>
  /** Create a session under a Main-owned workspace grant. */
  createSession: (
    grantId: string,
    overrides?: { modelSelector?: string; thinkingLevel?: SessionThinkingSelection; skillId?: string; permissionMode?: 'readonly' }
  ) => Promise<Session>
  sendMessage: (
    sessionId: string,
    text: string,
    images?: PromptImage[],
    streamingBehavior?: StreamingBehavior
  ) => Promise<boolean>
  killSession: (sessionId: string) => Promise<boolean>
  abortSession: (sessionId: string) => Promise<boolean>
  onSessionEvent: (callback: (event: SessionEvent) => void) => () => void
  /** Main → renderer push: a session was created outside the GUI (e.g. Feishu). */
  onExternalSession: (callback: (descriptor: ExternalSessionDescriptor) => void) => () => void
  installOmp: () => Promise<boolean>
  onInstallStatus: (callback: (status: InstallStatus) => void) => () => void
  /** @deprecated Workspace authority is grant-based; this stub returns false. */
  setFsRoot: (root: string) => Promise<boolean>
  listDir: (
    grantId: string,
    relativePath?: string
  ) => Promise<{ name: string; isDirectory: boolean; path: string }[]>
  readFile: (grantId: string, relativePath: string) => Promise<ReadFileResult>
  /** Flat relative-path file list of a project under a workspace grant. */
  listProjectFiles: (grantId: string) => Promise<string[]>
  fileSidebarConversation: (key: string, projectId: string | null, previousKey?: string, migrateOnly?: boolean) => Promise<boolean>
  moveSidebarConversation: (grantId: string, key: string, projectId: string, liveSessionId?: string) => Promise<MoveConversationResult>
  listProjects: () => Promise<ProjectRecord[]>
  createProject: (name: string) => Promise<ProjectResult>
  importProject: () => Promise<ProjectResult>
  recoverProject: (id: string) => Promise<ProjectResult>
  activateProject: (id: string) => Promise<ProjectResult>
  archiveProject: (id: string) => Promise<ProjectResult>
  restoreProject: (id: string) => Promise<ProjectResult>
  deleteProject: (id: string) => Promise<ProjectResult>
  /** Show the native folder dialog and mint a new WorkspaceGrant. */
  selectWorkspace: () => Promise<WorkspaceGrant | null>
  /** Create a named project folder under Documents/投手项目 and grant it. */
  createProjectWorkspace: (name: string) => Promise<WorkspaceGrant | null>
  /** Activate the app-managed default workspace (Documents/投手工作区). */
  getDefaultWorkspace: () => Promise<WorkspaceGrant | null>
  /** Re-authorize a Main-listed recent workspace by its opaque id. */
  activateRecentWorkspace: (recentId: string) => Promise<WorkspaceGrant | null>
  /** List currently valid recent workspaces from Main's registry. */
  listRecentWorkspaces: () => Promise<RecentWorkspaceDescriptor[]>
  /** Clear Main's recent workspace registry. */
  clearRecentWorkspaces: () => Promise<boolean>
  /** Remove one Main-listed recent workspace from the registry. */
  removeRecentWorkspace: (displayPath: string) => Promise<boolean>
  /** Re-activate an existing grant if its real path is still valid. */
  activateWorkspace: (grantId: string) => Promise<WorkspaceGrant | null>
  /** Revoke a workspace grant and drop its FsGuard root. */
  revokeWorkspaceGrant: (grantId: string) => Promise<boolean>
  /** List active workspace grants. */
  listWorkspaceGrants: () => Promise<WorkspaceGrant[]>
  /** One-click tools from bundled and installed packages (new session + auto-sent command). */
  listLaunchableTools: (mode?: 'enabled-plugins') => Promise<LaunchableTool[]>
  /** Path-free, opaque package rows; ids authorize row mutations. */
  listPackages: () => Promise<PackageDescriptor[]>
  getPackageCapabilities: () => Promise<PackageManagerCapabilities>
  /** Search the npm registry for community pi packages (keyword pi-package). */
  searchPackages: (query: string, curatedOnly?: boolean) => Promise<CommunityPackageInfo[]>
  /** Native chooser for a local package source; returns no filesystem path. */
  selectPackageLocalSource: (kind: 'file' | 'directory') => Promise<PackageLocalSourceGrant | null>
  /** Convert a real Finder-dropped File into a path-free local-source grant. */
  grantDroppedPackageLocalSource: (file: File) => Promise<PackageLocalSourceGrant | null>
  installPackage: (source: string) => Promise<PackageActionResult>
  /** Install the Main-held local source selected above. */
  installPackageLocalSource: (grantId: string) => Promise<PackageActionResult>
  removePackage: (packageId: string) => Promise<PackageActionResult>
  updatePackage: (packageId: string) => Promise<PackageActionResult>
  setPackageEnabled: (packageId: string, enabled: boolean) => Promise<PackageActionResult>
  /** Detect the separately installed Kimi CU runtime without touching desktop state. */
  getComputerUseStatus: () => Promise<ComputerUseStatus>
  setupComputerUsePermission: (permission: ComputerUsePermission) => Promise<ComputerUseStatus>
  /** Install or repair the fixed-identity desktop helper. */
  installComputerUse: () => Promise<ComputerUseStatus>
  /** Reveal the helper in Finder so it can be added in System Settings. */
  revealComputerUseHelper: () => Promise<boolean>
  /** Live Computer Use target/preview/cursor state for the owning renderer. */
  onComputerUseEvent: (callback: (state: ComputerUseState) => void) => () => void
  /** Re-read the current state after a renderer reload/re-subscribe. */
  getComputerUseState: (sessionId: string) => Promise<ComputerUseState | null>
  /** Resume a handed-off run in the same conversation (user gesture). */
  continueComputerUse: (sessionId: string, runEpoch: number) => Promise<{ ok: boolean; error?: string }>
  /** Tell Main whether the preview surface is on screen (throttle hint). */
  setComputerUsePreviewActive: (active: boolean) => void
  getKimiComputerUseStatus: () => Promise<KimiComputerUseStatus>
  /** Explicitly add/remove OMP GUI's managed Kimi CU MCP bridge registration. */
  setKimiComputerUseEnabled: (enabled: boolean) => Promise<KimiComputerUseMutationResult>
  /** App-owned handwritten plugin sources (no filesystem paths cross preload). */
  listManagedPlugins: () => Promise<ManagedPluginDescriptor[]>
  getManagedPlugin: (id: string) => Promise<ManagedPluginDetail | null>
  saveManagedPlugin: (draft: ManagedPluginDraft) => Promise<ManagedPluginSaveResult>
  syncManagedPlugin: (id: string) => Promise<ManagedPluginActionResult>
  deleteManagedPlugin: (id: string) => Promise<ManagedPluginActionResult>
  /** Native directory picker for one opaque plugin-scaffold write grant. */
  selectPluginScaffoldDirectory: () => Promise<DirectoryGrant | null>
  /** Scaffold a new pi package under the DirectoryGrant selected above. */
  scaffoldPlugin: (request: PluginScaffoldRequest) => Promise<PluginScaffoldResult>
  /** Reveal the Main-held directory from a successful plugin scaffold. */
  revealScaffoldedPlugin: (outputId: string) => Promise<boolean>
  /** Install the Main-held directory from a successful plugin scaffold. */
  installScaffoldedPlugin: (outputId: string) => Promise<PackageActionResult>
  /** Safely open an ordinary HTTP(S) URL in the system browser. */
  openExternalUrl: (url: string) => Promise<{ ok: boolean; error?: string }>
  /** Bounded, credential-free favicon lookup for a public hostname. */
  getSiteIcon: (hostname: string) => Promise<SiteIconResult>
  /** Show the in-app browser panel over the given bounds, optionally loading a URL. */
  browserShow: (bounds: BrowserPanelBounds, url?: string) => Promise<{ ok: boolean; error?: string }>
  /** Detach the browser panel (its navigation state is preserved). */
  browserHide: () => Promise<{ ok: boolean }>
  /** Panel navigation; 'go' requires a valid http(s) URL. */
  browserNavigate: (action: BrowserNavigateAction, url?: string) => Promise<{ ok: boolean; error?: string }>
  /** Mirror the placeholder element's bounds onto the native panel. */
  browserSetBounds: (bounds: BrowserPanelBounds) => Promise<{ ok: boolean }>
  /** Browser panel navigation state stream (url/title/loading/history). */
  onBrowserState: (callback: (state: BrowserPanelState) => void) => () => void
  /** A runtime extension asked to open an in-app panel (validated in Main). */
  onPanelOpen: (callback: (request: PanelOpenRequest) => void) => () => void
  /** Office panel: native open dialog minting one opaque read grant. */
  officeOpenDialog: () => Promise<OfficeOpenDialogResult | null>
  /** Read+parse the granted workbook file into a bounded snapshot. */
  officeRead: (grantId: string) => Promise<OfficeReadResult>
  /** Office panel: native save-as dialog minting one opaque write grant. */
  officeSaveDialog: (defaultName: string) => Promise<OfficeSaveDialogResult | null>
  /** Atomically write the snapshot through its opaque write grant. */
  officeSave: (grantId: string, snapshot: OfficeWorkbookSnapshot) => Promise<OfficeSaveResult>
  getStore: <K extends keyof AppSettings>(key: K) => Promise<AppSettings[K]>
  setStore: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => Promise<boolean>
  /** Unsent composer drafts (per session + new-chat sentinel), persisted by Main. */
  getComposerDrafts: () => Promise<ComposerDrafts>
  setComposerDrafts: (changes: ComposerDraftChanges) => Promise<boolean>
  onComposerDraftsFlush: (flush: () => Promise<void>) => () => void
  /** 长期记忆（全局/项目分层；cwd 决定项目层）。 */
  memoryList: (cwd: string | null) => Promise<{ global: MemoryEntry[]; project: MemoryEntry[] }>
  memorySave: (input: { text: string; scope: 'global' | 'project'; cwd?: string; sourceTitle?: string }) => Promise<MemorySaveResult>
  memoryDelete: (scope: 'global' | 'project', id: string, cwd?: string) => Promise<boolean>
  memoryUpdate: (scope: 'global' | 'project', id: string, text: string, cwd?: string) => Promise<boolean>
  memoryMove: (id: string, from: 'global' | 'project', to: 'global' | 'project', cwd?: string) => Promise<boolean>
  /** Main → renderer：模型刚写入一条记忆（toast 撤回用）。 */
  onMemorySaved: (handler: (event: { id: string; scope: 'global' | 'project'; text: string; duplicate?: boolean; cwd?: string }) => void) => () => void
  /** 记忆存储位置（默认/自定义 + 迁移）。 */
  memoryStorageGet: () => Promise<{ path: string; isDefault: boolean }>
  memoryStorageChange: (migrate: boolean) => Promise<{ ok: true; path: string } | { ok: false; error: string }>
  sessionInstruction: (id: string) => Promise<string>
  setSessionInstruction: (id: string, text: string) => Promise<boolean>
  memoryStorageReset: (migrate: boolean) => Promise<{ ok: true } | { ok: false; error: string }>
  /** Kanban boards (local-only, validated in main on every read/write). */
  listBoards: () => Promise<KanbanBoard[]>
  /** Main resolves every module's dates and refreshes the board as one run. */
  boardRefresh: (request: BoardRefreshRequest) => Promise<BoardRefreshResult>
  /** Whole-board upsert; rejects structurally invalid boards. */
  saveReadingSnapshot: (input: SaveReadingSnapshotInput) => Promise<SaveReadingSnapshotResult>
  exportReadingSnapshot: (input: { boardId: string; widgetId: string; anonymize?: boolean; language?: 'zh' | 'en' }) => Promise<ReadingSnapshotExportResult>
  loadOrCreateHtmlBoard: (input: HtmlBoardOpenInput) => Promise<HtmlBoardDocumentResult>
  findHtmlBoardForReading: (input: { boardId: string; widgetId: string; language?: 'zh' | 'en' }) => Promise<HtmlBoardDocumentResult>
  getChatBoardPreview: (input: ChatBoardPreviewInput) => Promise<ChatBoardPreviewResult>
  saveHtmlBoard: (input: HtmlBoardSaveInput) => Promise<HtmlBoardDocumentResult>
  exportHtmlBoard: (input: HtmlBoardExportInput) => Promise<HtmlBoardExportResult>
  cleanupOrphanedHtmlBoards: () => Promise<{ ok: true; removed: number } | { ok: false; error: string }>
  generateHtmlBoardEdit: (input: HtmlBoardAiInput) => Promise<HtmlBoardAiResult>
  cancelHtmlBoardEdit: (requestId: string) => Promise<boolean>
  getBoardHighlightEvidence: (input: { boardId: string; widgetId: string }) => Promise<BoardHighlightsEvidenceResult>
  validateBoardHighlights: (input: { raw: string }) => Promise<BoardHighlightsValidationResult>
  applyBoardHighlights: (input: { raw: string }) => Promise<BoardHighlightsApplyResult>
  saveBoard: (board: KanbanBoard, expectedUpdatedAt?: number | null) => Promise<KanbanSaveResult>
  reorderBoards: (ids: string[]) => Promise<KanbanSaveResult>
  /** Direct panel refresh of one FB reading module (no chat session). */
  refreshFbReading: (request: {
    alias: string
    act: string
    businessId: string | null
    range: string
    startDate?: string
    endDate?: string
  }) => Promise<FbReadingRefreshResult>
  /** Read one ad account's Account Overview available spend through Main. */
  refreshFbAccountBalance: (request: {
    alias: string
    act: string
    businessId: string | null
  }) => Promise<FbAccountBalanceRefreshResult>
  /** Latest verified balances, newest first. */
  listFbAccountBalances: (request?: { accountId?: string }) => Promise<Array<FbAccountBalance & { id?: string }>>
  /** Latest verified FB readings for the module to render. */
  listFbReadings: (request: { accountId?: string }) => Promise<FbReadingHistoryListResult>
  /** Local FB account registry (IDs only; nothing leaves the machine). */
  listFbReadingAccounts: () => Promise<FbReadingAccountEntry[]>
  addFbReadingAccounts: (request: { accounts: FbReadingAccountRef[] }) => Promise<FbReadingAccountsAddResult>
  removeFbReadingAccount: (request: { id: string }) => Promise<{ ok: boolean; accounts?: FbReadingAccountEntry[]; error?: string }>
  /** Enumerate ad accounts reachable from the logged-in browser panel. */
  discoverFbReadingAccounts: (request: { query?: string }) => Promise<FbReadingAccountDiscoveryResult>
  /** Capture act/businessId from the panel's current Ads Manager page. */
  captureFbReadingAccount: () => Promise<{ ok: boolean; account?: { act: string; businessId: string | null }; error?: string }>
  deleteBoard: (id: string) => Promise<KanbanSaveResult>
  /** Atomically append one bounded note to the latest persisted board. */
  appendBoardNote: (request: BoardNoteAppendRequest) => Promise<BoardNoteAppendResult>
  /** Imported CSV/XLSX datasets board widgets can bind to. */
  listBoardDatasets: () => Promise<BoardDataset[]>
  /** Native file picker for one opaque board-dataset import grant. */
  selectBoardDatasetFile: () => Promise<FileGrant | null>
  /** Turn a real Finder-dropped File into one opaque board-dataset import grant. */
  grantDroppedBoardDatasetFile: (file: File) => Promise<FileGrant | null>
  /** Import a CSV/XLSX dataset through its opaque FileGrant id. */
  importBoardDataset: (fileGrantId: string) => Promise<DatasetImportResult>
  deleteBoardDataset: (id: string) => Promise<DatasetMutationResult>
  renameBoardDataset: (id: string, name: string) => Promise<DatasetMutationResult>
  /** Board appearance defaults document (template when the file is absent). */
  getBoardDesign: () => Promise<BoardDesignDocument>
  /** Validated write of board-design.md; refuses documents with parse errors. */
  saveBoardDesign: (markdown: string) => Promise<BoardDesignSaveResult>
  /** Reveal board-design.md in the OS file manager (writes the template first if missing). */
  revealBoardDesign: () => Promise<boolean>
  /** Fired when board-design.md changes on disk (any source). */
  onBoardDesignChanged: (callback: (change: BoardDesignChange) => void) => () => void
  /** Apply a ```board-cards proposal; Main re-parses the raw fence text. */
  applyBoardCards: (request: BoardCardsApplyRequest) => Promise<BoardCardsApplyResult>
  /** Ads-copy model pool management (Connections page; keys never return). */
  adsCopyModelsList: (retry?: boolean) => Promise<{ mode: 'chat' | 'pool'; providers: Array<{ id: string; name: string; baseUrl: string; protocol: 'openai' | 'anthropic'; model: string; inPool: boolean; createdAt: number }>; storeUnavailable?: boolean }>
  adsCopyModelsUpsert: (input: { name: string; baseUrl: string; protocol: 'openai' | 'anthropic'; model: string; apiKey: string }) => Promise<{ ok: boolean; error?: string }>
  adsCopyModelsAddMany: (inputs: Array<{ name: string; baseUrl: string; protocol: 'openai' | 'anthropic'; model: string; apiKey: string }>) => Promise<{ ok: boolean; error?: string; added?: number; skipped?: number; limitReached?: boolean }>
  adsCopyModelsRemove: (id: string) => Promise<{ ok: boolean }>
  adsCopyModelsSetPool: (poolIds: string[]) => Promise<{ ok: boolean }>
  adsCopyModelsTest: (id: string) => Promise<{ ok: boolean; error?: string }>
  adsCopyModelsSetMode: (mode: 'chat' | 'pool') => Promise<{ ok: boolean }>
  adsCopyModelsDiscover: (input: { baseUrl: string; protocol: 'openai' | 'anthropic'; apiKey: string }) => Promise<{ ok: boolean; models?: string[]; error?: string }>
  /** Cached currency → USD multipliers; resolves null when unavailable. */
  fxRatesGet: () => Promise<Record<string, number> | null>
  /** Read a file widget's bound workspace file through the active grant. */
  readBoardWidgetFile: (request: BoardWidgetFileReadRequest) => Promise<BoardWidgetFileReadResult>
  /** Native picker → workspace-relative bind path for a file widget (null = canceled). */
  selectBoardWidgetFile: (workspaceGrantId: string) => Promise<BoardWidgetFilePickResult | null>
  /** Fired when a bound file-widget file changes on disk. */
  onBoardFileChanged: (callback: (change: BoardFileChange) => void) => () => void
  /** SKILL 目录 — the team library of self-made docs and HTML tools. */
  listSkills: () => Promise<SkillListResult>
  listBundledSkills: () => Promise<SkillBundledListResult>
  readSkill: (id: string) => Promise<SkillReadResult>
  deleteSkill: (id: string) => Promise<SkillDeleteResult>
  /** Native picker → opaque one-import grant (no path crosses to the renderer). */
  selectSkillFile: () => Promise<FileGrant | null>
  importSkill: (fileGrantId: string) => Promise<SkillImportResult>
  /** Reveal the skills folder in the OS file manager (creates it if missing). */
  revealSkills: () => Promise<boolean>
  /** Serve one library HTML over loopback for the hardened browser panel. */
  openSkillHtml: (id: string) => Promise<SkillOpenHtmlResult>
  /** Parse a GitHub repo/file link and list the importable skills it finds. */
  previewGithubSkills: (url: string) => Promise<SkillGithubPreviewResult>
  /** Download the selected files and store them in the library. */
  importGithubSkills: (request: GithubSkillImportRequest) => Promise<SkillGithubImportResult>
  selectFolder: () => Promise<string | null>
  selectFile: (filters?: { name: string; extensions: string[] }[]) => Promise<string | null>
  /** Pick an image file; resolves its base64 bytes (null when cancelled). */
  selectComposerAttachment: () => Promise<string | SelectImageResult>
  selectImage: () => Promise<SelectImageResult>
  showCliSettings: () => Promise<boolean>
  respondUi: (sessionId: string, requestId: string, answer: SessionUiAnswer) => Promise<boolean>
  setSessionModel: (sessionId: string, provider: string, modelId: string) => Promise<boolean>
  /** Token/context usage of a session; null when unavailable. */
  getSessionStats: (sessionId: string) => Promise<SessionStats | null>
  /** Slash commands (extensions/prompts/skills) available in a session. */
  listCommands: (sessionId: string) => Promise<SlashCommand[]>
  /** Trigger context compaction for a session. */
  compactSession: (sessionId: string) => Promise<boolean>
  /** Inject a steering message into a running turn. */
  steer: (sessionId: string, message: string, images?: PromptImage[]) => Promise<boolean>
  /** Queue a message delivered after the current turn finishes. */
  followUp: (sessionId: string, message: string, images?: PromptImage[]) => Promise<boolean>
  /** Change the thinking level of a live session. */
  setThinkingLevel: (sessionId: string, level: SessionThinkingSelection) => Promise<boolean>
  /** Rewrite a live session's approval-extension config (permission mode hot-swap). */
  updateApprovalConfig: (sessionId: string, mode: PermissionMode) => Promise<boolean>
  /** Export the session transcript as HTML to the host's Downloads dir; resolves the path. */
  exportHtml: (sessionId: string) => Promise<string | null>
  /** Live RPC get_state snapshot of a session; null when unavailable. */
  getSessionState: (sessionId: string) => Promise<SessionState | null>
  /**
   * Full durable transcript of a live session (Main-parsed), for backfilling
   * externally-created sessions; null for invalid ids or dead sessions.
   */
  sessionTranscript: (sessionId: string) => Promise<ChatMessage[] | null>
  /** Persisted sessions of a workspace, represented by opaque Main-held ids. */
  listSessionHistory: (grantId: string) => Promise<HistorySessionDescriptor[]>
  importAgentHistory: (source: SessionImportSource, chooseFolder?: boolean) => Promise<SessionImportResult>
  scanSessionRecovery: (chooseFolder?: boolean) => Promise<RecoveryScanResult>
  previewRecoverySource: (id: string) => Promise<RecoveryPreviewResult>
  recoverSessions: (sourceIds: string[], modelSelector: string) => Promise<RecoveryResult>
  /**
   * Resume an opaque history entry under the workspace grant that listed it.
   * An explicit model recovers a copy of the journal and starts that copy.
   * On failure keep the source row and its readable preview.
   */
  resumeSession: (
    grantId: string,
    historyId: string,
    modelSelector?: string
  ) => Promise<
    | { error: HistoryResumeError }
    | { session: Session; messages: ChatMessage[]; historicalAgents: HistoricalAgentRecord[] }
    | null
  >
  /**
   * Instant read-only view of a history row (no runtime spawn). Same grant
   * resolution as resumeSession; the full resume still runs for interaction.
   */
  peekSession: (
    grantId: string,
    historyId: string
  ) => Promise<{ ok: true; messages: ChatMessage[] } | { ok: false; error: string } | null>
  /**
   * Fork a conversation into a NEW live session (开分支/复制会话). Source is
   * either an opaque history entry or a live session id; `keepUserTurns`
   * truncates the fork after that many complete user turns (omit = full
   * copy). `completeTurnsOnly` (with keepUserTurns omitted) keeps every
   * COMPLETE turn and drops a trailing turn that has no assistant reply yet —
   * safe to branch a session that is mid-stream. Same result shape as
   * resumeSession; the original is untouched.
   */
  forkSession: (
    grantId: string,
    payload: { historyId?: string; liveSessionId?: string; reply?: ReplyForkTarget; keepUserTurns?: number; completeTurnsOnly?: boolean }
  ) => Promise<
    | { error: 'invalid-request' | 'session-not-found' | 'fork-failed' | 'transcript_unavailable' }
    | { session: Session; messages: ChatMessage[]; historicalAgents: HistoricalAgentRecord[] }
    | null
  >
  /** Delete an opaque history entry under the workspace grant that listed it.
   * Resolves 'locked' when the conversation is locked against deletion. */
  deleteSessionFile: (grantId: string, historyId: string) => Promise<boolean | 'locked'>
  /**
   * Delete every durable copy of a session uuid, in any project and layout.
   * Works regardless of the active workspace; true when nothing resolves anymore.
   * Resolves 'locked' when the conversation is locked against deletion.
   */
  deleteSessionByUuid: (grantId: string, uuid: string) => Promise<boolean | 'locked'>
  /** Resolve and delete a live session under Main's durable-session lock. */
  deleteLiveSession: (grantId: string, sessionId: string) => Promise<boolean | 'locked'>
  /** Persist one durable lock change. Resolves false if Main could not apply it. */
  setSessionLocked: (uuid: string, locked: boolean) => Promise<boolean>
  /** Return the canonical saved display name, or null if naming failed. */
  setSessionName: (sessionId: string, name: string, options?: import('../shared/types').SessionNameOptions) => Promise<import('../shared/types').SessionNamingResult | null>
  /** Live subagent roster (get_subagents); null when unsupported/unavailable. */
  getSubagents: (sessionId: string) => Promise<SubagentSnapshot[] | null>
  /** Incrementally read a child agent transcript (get_subagent_messages). */
  getSubagentMessages: (
    sessionId: string,
    selector: SubagentTranscriptSelector
  ) => Promise<SubagentMessagesResult | null>
  /** Snapshot the session's project as a git checkpoint; null for non-git dirs. */
  checkpointCreate: (
    sessionId: string,
    msgIndex: number,
    promptPreview: string
  ) => Promise<CheckpointInfo | null>
  checkpointList: (sessionId: string) => Promise<CheckpointInfo[]>
  /**
   * Restore the project to a checkpoint; deletes files created after it.
   * Main first snapshots the current worktree as a 'pre-undo' checkpoint and
   * returns its id (preUndoCheckpointId) so an undo can be redone; absent
   * when no snapshot was possible or the restore failed. pre-undo entries
   * never appear in checkpointList.
   */
  checkpointRestore: (id: string) => Promise<CheckpointRestoreResult>
  /**
   * Files that differ between a checkpoint snapshot and the worktree now
   * (the turn's change summary); null for non-git dirs / unknown ids.
   */
  checkpointDiff: (id: string) => Promise<CheckpointDiff | null>
  /** Working-tree change summary for the changes panel; null for non-git dirs. */
  gitInfo: (grantId: string) => Promise<GitInfo | null>
  /** Unified diff of one file (synthetic new-file diff for untracked files). */
  gitFileDiff: (grantId: string, filePath: string) => Promise<string | null>
  /** Open, save or show a conversation attachment in its system folder. */
  chatAttachment: (workspaceId: string, target: string, action: 'open' | 'save' | 'reveal', sessionId?: string | null, replyKey?: string) => Promise<'ok' | 'unavailable' | 'cancelled'>
  openChatAttachmentFolder: (workspaceId: string, directory: string, sessionId?: string | null) => Promise<'ok' | 'unavailable'>
  /** Copy an authorized attachment path without returning filesystem metadata. */
  copyChatAttachmentPath: (workspaceId: string, target: string, sessionId?: string | null, replyKey?: string) => Promise<'ok' | 'unavailable'>
  /** Chrome bridge (local preview): native messaging host info. */
  chromeBridgeInfo: () => Promise<{ extensionPath: string; firefoxExtensionPath: string; extensionId: string; hostPath: string; manifestPath: string; firefoxManifestPath: string; registered: boolean; connected: boolean; browsers: Array<{ browser: string; extension?: string; version?: string }> }>
  /** 一键开关：关闭时停掉管道并拒绝所有桥接动作。 */
  chromeBridgeSetEnabled: (enabled: boolean) => Promise<{ enabled: boolean; allowedHosts: string[]; blockedHosts: string[] } | null>
  chromeBridgePolicyGet: () => Promise<{ enabled: boolean; allowedHosts: string[]; blockedHosts: string[] }>
  chromeBridgePolicySet: (allowed: string[], blocked: string[]) => Promise<{ enabled: boolean; allowedHosts: string[]; blockedHosts: string[] } | null>
  chromeBridgeOpenAudit: () => Promise<void>
  /** 扩展安装引导：每个浏览器的扩展页地址、本机是否安装、要导入的扩展路径。 */
  chromeBridgeSetupTargets: () => Promise<Array<{ browser: string; url: string; installed: boolean; staged: boolean; stagedVersion?: string; stagedPath?: string; importPath?: string }>>
  /** 用浏览器自己的可执行文件打开扩展管理页（新开标签，不动已有标签）。 */
  chromeBridgeOpenExtensionPage: (browser: string) => Promise<{ opened: boolean; url: string; error?: string }>
  chromeBridgeRevealExtension: (browser: string) => Promise<void>
  /** 复制扩展文件到 userData 并注册原生主机，返回导入路径与版本。 */
  chromeBridgePrepareExtension: (browser: string) => Promise<{ browser: string; extensionPath: string; importPath: string; version: string; hostRegistered: boolean; error?: string } | null>
  /** 对每个已连接浏览器发一次 ping，检查扩展是否真的响应。 */
  chromeBridgeProbe: () => Promise<Array<{ browser: string; extension?: string; version?: string; responsive: boolean; error?: string }>>
  /** 当前运行环境：Windows 显示注册表安装；macOS 显示待接入内容。 */
  chromeBridgeEnvironment: () => Promise<{ platform: 'win32' | 'darwin' | 'other'; label: string; supported: boolean; planned: boolean; installMode: 'registry' | 'files'; nativeHostDirs: Record<string, string[]> }>
  getChatMedia: (workspaceId: string | null, target: string, sessionId: string | null, mode: 'thumbnail' | 'open' | 'draft', replyKey?: string) => Promise<ChatMediaPreview | null>
  convertChatVideo: (playbackUrl: string) => Promise<string | null>
  grantDroppedChatMedia: (file: File) => Promise<void>
  adjustConnectionStatus: () => Promise<AdjustConnectionSnapshot>
  adjustConnectionConnect: () => Promise<AdjustConnectionSnapshot>
  adjustConnectionCancel: () => Promise<AdjustConnectionSnapshot>
  adjustConnectionCheck: () => Promise<AdjustConnectionSnapshot>
  adjustConnectionDisconnect: () => Promise<AdjustConnectionSnapshot>
  platform: NodeJS.Platform
  workspaceAppIcons: () => Promise<{ finder?: string; terminal?: string }>
  /** Open the granted workspace in its platform file manager, terminal or VS Code. */
  openWorkspaceIn: (workspaceId: string, target: OpenWorkspaceTarget) => Promise<OpenWorkspaceResult>
  /** Toggle loading of machine-local ~/.agents/skills; returns what changed. */
  setMachineSkills: (enabled: boolean) => Promise<{ enabled: boolean; excluded: string[]; available: string[] }>
  /** Read-only: names of machine-local skills present under ~/.agents/skills. */
  listMachineSkills: () => Promise<string[]>
  getModelConfig: () => Promise<ModelConfig>
  setModelConfig: (patch: Partial<Omit<ModelConfig, 'authProviders'>>) => Promise<PackageActionResult>
  setApiKey: (provider: string, key: string) => Promise<PackageActionResult>
  clearApiKey: (provider: string) => Promise<PackageActionResult>
  listModels: () => Promise<PiModel[]>
  /** pi's full built-in model registry, credentials not required. */
  listCatalogModels: () => Promise<PiModel[]>
  getAppVersion: () => Promise<string>
  /** Current auto-update state. */
  updaterGetStatus: () => Promise<UpdaterStatus>
  /** Manually check for updates; { status: 'dev' } in development. */
  updaterCheck: () => Promise<UpdaterStatus>
  /** Download the available update; progress arrives via onUpdaterStatus. */
  updaterDownload: () => Promise<UpdaterStatus>
  updaterQuitAndInstall: () => Promise<void>
  /** Open the releases page in the browser — manual fallback for unsigned builds. */
  updaterOpenReleasePage: () => Promise<void>
  onUpdaterStatus: (callback: (status: UpdaterStatus) => void) => () => void
  /** Fired when a completion notification is clicked; selects the session. */
  onNotifySelectSession: (callback: (sessionId: string) => void) => () => void
  onNotifyOpenHistory: (callback: (target: { uuid: string; cwd: string }) => void) => () => void
  onFeishuAuthGap: (
    callback: (notice: { sessionId: string; kind: 'auth' | 'paused'; capability?: string }) => void
  ) => () => void
  /** Real filesystem path for a File dropped from Finder (contextIsolation-safe). */
  getPathForFile: (file: File) => string

  // ------------------------------------------------------- runtime settings
  /** Runtime-reported settings overview (profile, providers, capabilities, defaults). */
  runtimeOverview: (force?: boolean) => Promise<RuntimeOverview>
  /** Runtime model catalog (credential-filtered by the runtime). */
  runtimeListModels: () => Promise<RuntimeModelInfo[]>
  /** Full static model catalog (credential-independent) for the Settings picker. */
  runtimeListModelCatalog: () => Promise<RuntimeModelInfo[]>
  /** Download the latest model catalog into userData (takes effect for future reads). */
  runtimeRefreshModelCatalog: () => Promise<{ ok: boolean; providers?: number; error?: string }>
  /** Set the new-session default model; '' resets to the runtime default. Read-after-write verified. */
  runtimeSetDefaultModel: (selector: string) => Promise<{ ok: boolean; error?: string }>
  /** Set the default thinking level for new sessions. Read-after-write verified. */
  runtimeSetDefaultThinking: (level: string) => Promise<{ ok: boolean; error?: string }>
  /** Toggle machine-local skills via the runtime config (current profile). */
  runtimeSetMachineSkills: (enabled: boolean) => Promise<{ ok: boolean; error?: string }>
  /** List custom providers from models.yml (never carries key material). */
  customProvidersList: () => Promise<CustomProvidersListResult>
  /** Upsert a custom provider; runtime-verified, rolled back when omp rejects it. */
  customProvidersSave: (spec: CustomProviderSpec) => Promise<CustomProviderSaveResult>
  /** Remove a custom provider from models.yml. */
  customProvidersDelete: (id: string) => Promise<CustomProviderDeleteResult>
  /** Start the runtime's native login flow; progress rides onLoginState. */
  authStartLogin: (providerId: string) => Promise<{ ok: boolean; error?: string }>
  /** Set a provider's API key directly (paste-key form, provider-validated). */
  authSetApiKey: (providerId: string, key: string) => Promise<{ ok: boolean; error?: string }>
  /** Answer the pending login prompt (input/select/confirm, or cancel). */
  authAnswerLogin: (answer: LoginAnswer) => Promise<{ ok: boolean; error?: string }>
  /** Cancel the running login flow (kills the runtime operation). */
  authCancelLogin: () => Promise<{ ok: boolean; error?: string }>
  /** Open a login URL the runtime asked for (explicit user action). */
  authOpenLoginUrl: (url: string) => Promise<{ ok: boolean; error?: string }>
  /** Remove a provider credential via the runtime; read-after-write verified. */
  authLogout: (providerId: string) => Promise<{ ok: boolean; error?: string }>
  /** Login flow state stream. */
  onLoginState: (callback: (state: LoginState) => void) => () => void
  // ------------------------------------------------------- connections
  listConnections: () => Promise<(FeishuConnectionSnapshot | DingTalkConnectionSnapshot)[]>
  dingTalkStatus: () => Promise<DingTalkConnectionSnapshot>
  dingTalkConnect: () => Promise<DingTalkConnectionResult>
  dingTalkCancel: () => Promise<DingTalkConnectionResult>
  dingTalkReconnect: () => Promise<DingTalkConnectionResult>
  dingTalkDisconnect: () => Promise<DingTalkConnectionResult>
  dingTalkOpenGuide: () => Promise<boolean>
  onDingTalkStatus: (callback: (snapshot: DingTalkConnectionSnapshot) => void) => () => void
  feishuStatus: () => Promise<FeishuConnectionSnapshot>
  feishuBeginConnection: (brand?: 'feishu' | 'lark') => Promise<FeishuConnectionResult>
  /** Advanced fallback only; the secret is sent directly to Main. */
  feishuConnectManual: (credentials: FeishuManualCredentials) => Promise<FeishuConnectionResult>
  feishuCancelConnection: () => Promise<FeishuConnectionSnapshot>
  feishuBeginRepair: () => Promise<FeishuConnectionResult>
  feishuDisconnect: () => Promise<FeishuConnectionSnapshot>
  feishuOpenUrl: (url: string) => Promise<boolean>
  feishuBeginOAuth: (capability: FeishuCapability | 'all') => Promise<FeishuOAuthBeginResult>
  feishuPollOAuth: () => Promise<FeishuConnectionSnapshot>
  feishuCancelOAuth: () => Promise<FeishuConnectionSnapshot>
  /** 刷新令牌并重建已授权能力清单（权限核验）。 */
  feishuVerifyScopes: () => Promise<FeishuConnectionSnapshot>
  onFeishuStatus: (callback: (snapshot: FeishuConnectionSnapshot) => void) => () => void
  feishuDirectStatus: () => Promise<FeishuDirectConnectionSnapshot>
  feishuDirectConnect: () => Promise<FeishuDirectConnectionResult>
  feishuDirectCancel: () => Promise<FeishuDirectConnectionResult>
  feishuDirectReconnect: () => Promise<FeishuDirectConnectionResult>
  feishuDirectDisconnect: () => Promise<FeishuDirectConnectionResult>
  onFeishuDirectStatus: (callback: (snapshot: FeishuDirectConnectionSnapshot) => void) => () => void
  /** TikTok Ads official MCP connector (app-side OAuth; Main owns the bearer). */
  tiktokStatus: () => Promise<TikTokAdsConnectionSnapshot>
  /** 真实连通检测：一次真实 MCP 握手，授权状态与网络可达分开回报。 */
  /** AI 看板卡片生成（默认对话模型的一次性隔离调用；返回提案，不自动落板）。 */
  boardAiWidget: (request: { requestId: string; instruction: string; context: { widgets: Array<{ type: string; title: string }>; datasets: Array<{ id: string; name: string; columns: Array<{ name: string; type: 'number' | 'date' | 'text' }>; rowCount: number }> } }) => Promise<{ ok: true; proposal: { type: string; title: string; config: Record<string, unknown>; reason: string } } | { ok: false; error: string }>
  tiktokProbe: () => Promise<{ ok: boolean; kind: 'network' | 'api' | 'not-authorized' | 'probe-timeout'; detail?: string; checkedAt: number }>
  tiktokBegin: () => Promise<TikTokAdsConnectionSnapshot>
  tiktokCancel: () => Promise<TikTokAdsConnectionSnapshot>
  tiktokDisconnect: () => Promise<TikTokAdsConnectionSnapshot>
  tiktokOpenUrl: (url: string) => Promise<boolean>
  onTiktokStatus: (callback: (snapshot: TikTokAdsConnectionSnapshot) => void) => () => void
  /** Official Meta Ads connection; only secret-free snapshots cross IPC. */
  metaAdsReading: (input: { action: 'accounts' } | { action: 'summary'; accountId: string; range: MetaReadingRange; window?: { start: string; end: string } }) => Promise<MetaReadingResult<MetaReadingSummary | { accounts: MetaReadingAccount[]; partial: boolean }>>
  metaAdsStatus: () => Promise<MetaAdsConnectionSnapshot>
  metaAdsBegin: () => Promise<MetaAdsConnectionSnapshot>
  metaAdsCancel: () => Promise<MetaAdsConnectionSnapshot>
  metaAdsDisconnect: () => Promise<MetaAdsConnectionSnapshot>
  metaAdsOpenUrl: (url: string) => Promise<boolean>
  metaAdsPreparePlugin: () => Promise<MetaAdsPluginSetupResult>
  /** Meta Marketing API 直连（自带 Access Token，只读）；Token 只在 Main 内使用。 */
  metaAdsTokenStatus: () => Promise<MetaAdsTokenSnapshot>
  metaAdsTokenConnect: (token: string) => Promise<MetaAdsTokenSnapshot>
  metaAdsTokenDisconnect: () => Promise<MetaAdsTokenSnapshot>
  metaAdsTokenRefresh: () => Promise<MetaAdsTokenSnapshot>
  metaAdsTokenSelect: (accountId: string) => Promise<MetaAdsTokenSnapshot>
  onMetaAdsStatus: (callback: (snapshot: MetaAdsConnectionSnapshot) => void) => () => void

  /** AppsFlyer official connection; only secret-free snapshots cross IPC. */
  appsflyerStatus: () => Promise<AppsFlyerConnectionSnapshot>
  /** Re-query only the AF datasets bound to the current board over exact dates. */
  appsflyerDatasetRefresh: (request: AppsFlyerDatasetRefreshRequest) => Promise<AppsFlyerDatasetRefreshResult>
  appsflyerBegin: () => Promise<AppsFlyerConnectionSnapshot>
  appsflyerCancel: () => Promise<AppsFlyerConnectionSnapshot>
  appsflyerDisconnect: () => Promise<AppsFlyerConnectionSnapshot>
  appsflyerOpenUrl: (url: string) => Promise<boolean>
  onAppsFlyerStatus: (callback: (snapshot: AppsFlyerConnectionSnapshot) => void) => () => void
  /** TikTok 报表接入（Open API v1.3）：凭据 Main 侧 0600 JSON，渲染层只见脱敏投影。 */
  tiktokReportSetCredentials: (input: TikTokCredentialInput) => Promise<TikTokCredentialsSetResult>
  tiktokReportListCredentials: () => Promise<TikTokCredentialInfo>
  tiktokReportRefreshNow: () => Promise<TikTokRefreshOutcome>
  tiktokReportSetAutoRefresh: (enabled: boolean) => Promise<TikTokReportStatus>
  tiktokReportStatus: () => Promise<TikTokReportStatus>
  onTiktokReportStatus: (callback: (status: TikTokReportStatus) => void) => () => void
  /** TT 读数 board module: Main resolves the token + aggregates the report. */
  ttReadingSummary: (input: { advertiserIds?: string; range?: string; requestId?: string }) => Promise<TikTokReadingResult>
  /** Today page TikTok read: current window and the previous equal window. */
  ttReadingToday: (input: TikTokTodayReadingInput) => Promise<TikTokTodayReadingResult>
  ttReadingCancel: (requestId: string) => Promise<boolean>
  onTtReadingProgress: (callback: (value: { requestId: string; completed: number; total: number; succeeded: number; today?: TikTokTodayProgressItem }) => void) => () => void
  onTtReadingDatasetChanged: (callback: () => void) => () => void
  /** Advertisers the readings use: the user's own list wins over the authorization's. */
  ttReadingAdvertisers: () => Promise<TikTokReadingAdvertisers>
  ttReadingSetAdvertisers: (input: { advertiserIds: string }) => Promise<TikTokReadingAdvertisersSetResult>
  /** FB 报表读数 board module: Main owns the file dialog, parse and store. */
  googleReportImport: (widgetId: string) => Promise<GoogleReportImportResult>
  googleReportReadingGet: (widgetId: string) => Promise<GoogleReportStoredReading | null>
  googleReportAutoFetch: (widgetId: string, reportUrl: string) => Promise<GoogleReportReadingResult>
  fbReportImport: (widgetId: string) => Promise<FbReportImportResult>
  fbReportReadingGet: (widgetId: string) => Promise<FbReportStoredReading | null>
  /** Automated export: Main opens the named report and downloads the CSV. */
  fbReportAutoFetch: (widgetId: string, reportName: string, reportId?: string, range?: string) => Promise<FbReportAutoFetchResult>
  /** Figma Dev Mode MCP connector (local endpoint, no credentials). */
  figmaStatus: () => Promise<FigmaConnectionSnapshot>
  figmaConnect: () => Promise<FigmaConnectionSnapshot>
  figmaDisconnect: () => Promise<FigmaConnectionSnapshot>
  onFigmaStatus: (callback: (snapshot: FigmaConnectionSnapshot) => void) => () => void
  /** MCP service connections — masked listings; tokens never cross to the renderer. */
  mcpList: () => Promise<McpConnectionInfo[]>
  mcpAdd: (input: McpAddInput) => Promise<McpMutationResult>
  mcpRemove: (name: string) => Promise<McpMutationResult | { ok: false; error: string }>
  mcpTest: (name: string) => Promise<McpTestOutcome>
  /** Fetch a Main-captured browser screenshot as a PNG data URL (validated path). */
  readBrowserScreenshot: (filePath: string) => Promise<string | null>
  /** Forward a renderer exception into the main-process file log. */
  logRendererError: (message: string) => Promise<boolean>
  /** User-initiated diagnostics bundle (versions + log tail) via save dialog. */
  exportDiagnostics: () => Promise<{ ok: boolean; path?: string; error?: string }>
  /** Built-in self diagnosis: checks + model analysis + follow-up chat + markdown report. */
  diagnosticsRun: (bridge?: DiagnosticsBridgeSnapshot) => Promise<DiagnosticsReport>
  diagnosticsChat: (reportId: string, message: string) => Promise<DiagnosticsChatResult>
  diagnosticsMarkdown: (reportId: string) => Promise<string>
  diagnosticsSaveReport: (reportId: string) => Promise<DiagnosticsSaveResult>
  diagnosticsReset: (reportId: string) => Promise<boolean>
  listTasks: () => Promise<ScheduledTask[]>
  listTaskFeishuTargets: () => Promise<TaskFeishuTarget[]>
  retryTaskDelivery: (taskId: string, runId: string) => Promise<boolean>
  saveTask: (task: ScheduledTask) => Promise<{ ok: boolean; task?: ScheduledTask; error?: string }>
  deleteTask: (id: string) => Promise<boolean>
  toggleTask: (id: string, enabled: boolean) => Promise<ScheduledTask | null>
  /**
   * Fire a task immediately. Result: 'ok' | 'running' | 'not-found' | 'failed'
   * — callers surface anything but ok instead of spinning silently.
   */
  runTaskNow: (id: string) => Promise<'ok' | 'running' | 'not-found' | 'failed'>
  /** Turn reuse mode off and drop the pinned transcript (下一次开新对话). */
  resetTaskReuse: (id: string) => Promise<ScheduledTask | null>
  onTasksStateChanged: (callback: (tasks: ScheduledTask[]) => void) => () => void
  readKnowledge: (cwd: string) => Promise<string | null>
  writeKnowledge: (cwd: string, content: string) => Promise<boolean>
}

/** Bounded projection of the TikTok credential form — drops unknown fields,
 * enforces the same length caps as Main, never forwards a path-shaped value. */
function sanitizeTikTokCredentialInput(input: TikTokCredentialInput): TikTokCredentialInput {
  const bounded = (value: unknown, max: number): string | undefined =>
    typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined
  const out: TikTokCredentialInput = {
    accessToken: bounded(input?.accessToken, 4096) ?? ''
  }
  const appId = bounded(input?.appId, 64)
  if (appId) out.appId = appId
  const appSecret = bounded(input?.appSecret, 256)
  if (appSecret) out.appSecret = appSecret
  const refreshToken = bounded(input?.refreshToken, 4096)
  if (refreshToken) out.refreshToken = refreshToken
  if (Array.isArray(input?.advertiserIds)) {
    const ids: Array<number | string> = []
    for (const entry of input.advertiserIds.slice(0, 50)) {
      if (typeof entry === 'number' && Number.isSafeInteger(entry) && entry > 0) ids.push(entry)
      else if (typeof entry === 'string' && /^\d{1,25}$/.test(entry.trim())) ids.push(entry.trim())
    }
    if (ids.length > 0) out.advertiserIds = ids
  }
  return out
}

const api: ElectronAPI = {
  detectCli: (force?: boolean) => ipcRenderer.invoke(IPC_CHANNELS.OMP_DETECT, force),
  getCapabilities: (retryVersion?: boolean) => ipcRenderer.invoke(IPC_CHANNELS.OMP_CAPABILITIES, retryVersion),
  listSessions: () => ipcRenderer.invoke(IPC_CHANNELS.OMP_LIST_SESSIONS),
  listAllSessionHistory: () =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_LIST_ALL_SESSION_HISTORY) as Promise<HistorySessionRow[]>,
  createSession: (
    grantId: string,
    overrides?: { modelSelector?: string; thinkingLevel?: SessionThinkingSelection; skillId?: string; permissionMode?: 'readonly' }
  ) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_CREATE_SESSION, grantId, overrides),
  sendMessage: (
    sessionId: string,
    text: string,
    images?: PromptImage[],
    streamingBehavior?: StreamingBehavior
  ) => ipcRenderer.invoke(IPC_CHANNELS.OMP_SEND_MESSAGE, sessionId, text, images, streamingBehavior),
  killSession: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.OMP_KILL_SESSION, sessionId),
  abortSession: (sessionId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_ABORT_SESSION, sessionId),
  onSessionEvent: (callback: (event: SessionEvent) => void) => {
    const handler = (_event: IpcRendererEvent, ev: SessionEvent) => callback(ev)
    ipcRenderer.on(IPC_CHANNELS.OMP_SESSION_EVENT, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.OMP_SESSION_EVENT, handler)
    }
  },
  onExternalSession: (callback: (descriptor: ExternalSessionDescriptor) => void) => {
    const handler = (_event: IpcRendererEvent, descriptor: ExternalSessionDescriptor) => callback(descriptor)
    ipcRenderer.on(IPC_CHANNELS.SESSION_EXTERNAL, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.SESSION_EXTERNAL, handler)
    }
  },
  installOmp: () => ipcRenderer.invoke(IPC_CHANNELS.OMP_INSTALL),
  onInstallStatus: (callback: (status: InstallStatus) => void) => {
    const handler = (_event: IpcRendererEvent, status: InstallStatus) => callback(status)
    ipcRenderer.on(IPC_CHANNELS.OMP_INSTALL_STATUS, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.OMP_INSTALL_STATUS, handler)
    }
  },
  setFsRoot: (_root: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_SET_ROOT),
  listDir: (grantId: string, relativePath?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_LIST_DIR, grantId, relativePath),
  readFile: (grantId: string, relativePath: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_READ_FILE, grantId, relativePath),
  listProjectFiles: (grantId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_LIST_PROJECT_FILES, grantId),
  fileSidebarConversation: (key: string, projectId: string | null, previousKey?: string, migrateOnly?: boolean) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_FILE_CONVERSATION, key, projectId, previousKey, migrateOnly),
  moveSidebarConversation: (grantId, key, projectId, liveSessionId) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_MOVE_CONVERSATION, grantId, key, projectId, liveSessionId),
  listProjects: () => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_LIST),
  createProject: (name: string) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_CREATE, name),
  importProject: () => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_IMPORT),
  recoverProject: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_RECOVER, id),
  activateProject: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_ACTIVATE, id),
  archiveProject: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_ARCHIVE, id),
  restoreProject: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_RESTORE, id),
  deleteProject: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_DELETE, id),
  selectWorkspace: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_SELECT),
  createProjectWorkspace: (name: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_CREATE_PROJECT, name),
  getDefaultWorkspace: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_DEFAULT),
  activateRecentWorkspace: (recentId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_ACTIVATE_RECENT, recentId),
  listRecentWorkspaces: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_LIST_RECENT),
  clearRecentWorkspaces: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_CLEAR_RECENT),
  removeRecentWorkspace: (displayPath: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_REMOVE_RECENT, displayPath),
  activateWorkspace: (grantId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_ACTIVATE, grantId),
  revokeWorkspaceGrant: (grantId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_REVOKE, grantId),
  listWorkspaceGrants: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_LIST),
  listLaunchableTools: (mode?: 'enabled-plugins') => ipcRenderer.invoke(IPC_CHANNELS.TOOLS_LIST, mode),
  listPackages: () => ipcRenderer.invoke(IPC_CHANNELS.PACKAGES_LIST),
  getPackageCapabilities: () => ipcRenderer.invoke(IPC_CHANNELS.PACKAGES_CAPABILITIES),
  searchPackages: (query: string, curatedOnly?: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.PACKAGES_SEARCH, query, curatedOnly),
  selectPackageLocalSource: (kind: 'file' | 'directory') =>
    ipcRenderer.invoke(IPC_CHANNELS.PACKAGES_SELECT_LOCAL_SOURCE, kind),
  grantDroppedPackageLocalSource: async (file: File) => {
    const filePath = webUtils.getPathForFile(file)
    if (!filePath) return null
    return ipcRenderer.invoke(IPC_CHANNELS.PACKAGES_GRANT_DROPPED_LOCAL_SOURCE, filePath)
  },
  installPackage: (source: string) => ipcRenderer.invoke(IPC_CHANNELS.PACKAGES_INSTALL, source),
  installPackageLocalSource: (grantId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.PACKAGES_INSTALL_LOCAL_SOURCE, grantId),
  removePackage: (packageId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.PACKAGES_REMOVE, packageId),
  updatePackage: (packageId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.PACKAGES_UPDATE, packageId),
  setPackageEnabled: (packageId: string, enabled: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.PACKAGES_SET_ENABLED, packageId, enabled),
  getComputerUseStatus: () => ipcRenderer.invoke(IPC_CHANNELS.COMPUTER_USE_STATUS),
  setupComputerUsePermission: (permission) => ipcRenderer.invoke(IPC_CHANNELS.COMPUTER_USE_SETUP_PERMISSION, permission),
  installComputerUse: () => ipcRenderer.invoke(IPC_CHANNELS.COMPUTER_USE_INSTALL),
  revealComputerUseHelper: () => ipcRenderer.invoke(IPC_CHANNELS.COMPUTER_USE_REVEAL),
  onComputerUseEvent: (callback: (state: ComputerUseState) => void) => {
    const handler = (_event: IpcRendererEvent, state: ComputerUseState) => callback(state)
    ipcRenderer.on(IPC_CHANNELS.COMPUTER_USE_EVENT, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.COMPUTER_USE_EVENT, handler)
    }
  },
  getComputerUseState: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.COMPUTER_USE_STATE, sessionId),
  continueComputerUse: (sessionId: string, runEpoch: number) => ipcRenderer.invoke(IPC_CHANNELS.COMPUTER_USE_CONTINUE, sessionId, runEpoch),
  setComputerUsePreviewActive: (active: boolean) =>
    ipcRenderer.send(IPC_CHANNELS.COMPUTER_USE_PREVIEW_ACTIVE, active),
  getKimiComputerUseStatus: () => ipcRenderer.invoke(IPC_CHANNELS.KIMI_CU_STATUS),
  setKimiComputerUseEnabled: (enabled: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.KIMI_CU_SET_ENABLED, enabled),
  listManagedPlugins: () => ipcRenderer.invoke(IPC_CHANNELS.MANAGED_PLUGINS_LIST),
  getManagedPlugin: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.MANAGED_PLUGINS_GET, id),
  saveManagedPlugin: (draft: ManagedPluginDraft) =>
    ipcRenderer.invoke(IPC_CHANNELS.MANAGED_PLUGINS_SAVE, draft),
  syncManagedPlugin: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.MANAGED_PLUGINS_SYNC, id),
  deleteManagedPlugin: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.MANAGED_PLUGINS_DELETE, id),
  selectPluginScaffoldDirectory: () =>
    ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_SCAFFOLD_SELECT_DIRECTORY),
  scaffoldPlugin: (request: PluginScaffoldRequest) =>
    ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_SCAFFOLD, request),
  revealScaffoldedPlugin: (outputId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_SCAFFOLD_REVEAL, outputId),
  installScaffoldedPlugin: (outputId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_SCAFFOLD_INSTALL, outputId),
  openExternalUrl: (url: string) => ipcRenderer.invoke(IPC_CHANNELS.SHELL_OPEN_EXTERNAL_URL, url),
  getSiteIcon: (hostname: string) => ipcRenderer.invoke(IPC_CHANNELS.SITE_ICON_GET, hostname),
  browserShow: (bounds: BrowserPanelBounds, url?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_SHOW, bounds, url),
  browserHide: () => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_HIDE),
  browserNavigate: (action: BrowserNavigateAction, url?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_NAVIGATE, action, url),
  browserSetBounds: (bounds: BrowserPanelBounds) =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_SET_BOUNDS, bounds),
  onBrowserState: (callback: (state: BrowserPanelState) => void) => {
    const handler = (_event: IpcRendererEvent, state: BrowserPanelState) => callback(state)
    ipcRenderer.on(IPC_CHANNELS.BROWSER_STATE, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_STATE, handler)
    }
  },
  onPanelOpen: (callback: (request: PanelOpenRequest) => void) => {
    const handler = (_event: IpcRendererEvent, request: PanelOpenRequest) => callback(request)
    ipcRenderer.on(IPC_CHANNELS.PANEL_OPEN, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.PANEL_OPEN, handler)
    }
  },
  officeOpenDialog: () => ipcRenderer.invoke(IPC_CHANNELS.OFFICE_OPEN_DIALOG),
  officeRead: (grantId: string) => ipcRenderer.invoke(IPC_CHANNELS.OFFICE_READ, grantId),
  officeSaveDialog: (defaultName: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OFFICE_SAVE_DIALOG, defaultName),
  officeSave: (grantId: string, snapshot: OfficeWorkbookSnapshot) =>
    ipcRenderer.invoke(IPC_CHANNELS.OFFICE_SAVE, grantId, snapshot),
  getStore: (key: keyof AppSettings) => ipcRenderer.invoke(IPC_CHANNELS.STORE_GET, key),
  setStore: (key: keyof AppSettings, value: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.STORE_SET, key, value),
  getComposerDrafts: () => ipcRenderer.invoke(IPC_CHANNELS.COMPOSER_DRAFTS_GET),
  setComposerDrafts: (changes: ComposerDraftChanges) => ipcRenderer.invoke(IPC_CHANNELS.COMPOSER_DRAFTS_SET, changes),
  onComposerDraftsFlush: (flush) => {
    const handler = (_event: unknown, requestId: number) => {
      void Promise.resolve().then(flush).catch(() => undefined).then(() => {
        ipcRenderer.send(IPC_CHANNELS.COMPOSER_DRAFTS_FLUSHED, requestId)
      })
    }
    ipcRenderer.on(IPC_CHANNELS.COMPOSER_DRAFTS_FLUSH_REQUEST, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.COMPOSER_DRAFTS_FLUSH_REQUEST, handler)
  },
  memoryList: (cwd: string | null) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_LIST, cwd),
  memorySave: (input: { text: string; scope: 'global' | 'project'; cwd?: string; sourceTitle?: string }) =>
    ipcRenderer.invoke(IPC_CHANNELS.MEMORY_SAVE, input),
  memoryDelete: (scope: 'global' | 'project', id: string, cwd?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.MEMORY_DELETE, scope, id, cwd),
  memoryUpdate: (scope: 'global' | 'project', id: string, text: string, cwd?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.MEMORY_UPDATE, scope, id, text, cwd),
  memoryMove: (id: string, from: 'global' | 'project', to: 'global' | 'project', cwd?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.MEMORY_MOVE, id, from, to, cwd),
  onMemorySaved: (handler: (event: { id: string; scope: 'global' | 'project'; text: string; duplicate?: boolean; cwd?: string }) => void) => {
    const listener = (_event: unknown, payload: { id: string; scope: 'global' | 'project'; text: string; duplicate?: boolean }) => handler(payload)
    ipcRenderer.on(IPC_CHANNELS.MEMORY_SAVED_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.MEMORY_SAVED_EVENT, listener)
  },
  memoryStorageGet: () => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_STORAGE_GET),
  memoryStorageChange: (migrate: boolean) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_STORAGE_CHANGE, migrate),
  sessionInstruction: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_INSTRUCTION_GET, id),
  setSessionInstruction: (id: string, text: string) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_INSTRUCTION_SET, id, text),
  memoryStorageReset: (migrate: boolean) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_STORAGE_RESET, migrate),
  listBoards: () => ipcRenderer.invoke(IPC_CHANNELS.BOARDS_LIST),
  boardRefresh: (request: BoardRefreshRequest) => ipcRenderer.invoke(IPC_CHANNELS.BOARDS_REFRESH, request),
  saveReadingSnapshot: (input: SaveReadingSnapshotInput) => ipcRenderer.invoke(IPC_CHANNELS.READING_SNAPSHOT_SAVE, input),
  exportReadingSnapshot: (input: { boardId: string; widgetId: string; anonymize?: boolean; language?: 'zh' | 'en' }) => ipcRenderer.invoke(IPC_CHANNELS.READING_SNAPSHOT_EXPORT, input),
  loadOrCreateHtmlBoard: (input: HtmlBoardOpenInput) => ipcRenderer.invoke(IPC_CHANNELS.HTML_BOARD_OPEN, input),
  findHtmlBoardForReading: (input: { boardId: string; widgetId: string; language?: 'zh' | 'en' }) => ipcRenderer.invoke(IPC_CHANNELS.HTML_BOARD_FIND, input),
  getChatBoardPreview: (input: ChatBoardPreviewInput) => ipcRenderer.invoke(IPC_CHANNELS.BOARD_CHAT_PREVIEW, input),
  saveHtmlBoard: (input: HtmlBoardSaveInput) => ipcRenderer.invoke(IPC_CHANNELS.HTML_BOARD_SAVE, input),
  exportHtmlBoard: (input: HtmlBoardExportInput) => ipcRenderer.invoke(IPC_CHANNELS.HTML_BOARD_EXPORT, input),
  cleanupOrphanedHtmlBoards: () => ipcRenderer.invoke(IPC_CHANNELS.HTML_BOARD_CLEANUP),
  generateHtmlBoardEdit: (input: HtmlBoardAiInput) => ipcRenderer.invoke(IPC_CHANNELS.HTML_BOARD_AI_GENERATE, input),
  cancelHtmlBoardEdit: (requestId: string) => ipcRenderer.invoke(IPC_CHANNELS.HTML_BOARD_AI_CANCEL, requestId),
  getBoardHighlightEvidence: (input: { boardId: string; widgetId: string }) => ipcRenderer.invoke(IPC_CHANNELS.BOARD_HIGHLIGHTS_EVIDENCE, input),
  validateBoardHighlights: (input: { raw: string }) => ipcRenderer.invoke(IPC_CHANNELS.BOARD_HIGHLIGHTS_VALIDATE, input),
  applyBoardHighlights: (input: { raw: string }) => ipcRenderer.invoke(IPC_CHANNELS.BOARD_HIGHLIGHTS_APPLY, input),
  saveBoard: (board: KanbanBoard, expectedUpdatedAt?: number | null) => ipcRenderer.invoke(IPC_CHANNELS.BOARDS_SAVE, board, expectedUpdatedAt),
  reorderBoards: (ids: string[]) => ipcRenderer.invoke(IPC_CHANNELS.BOARDS_REORDER, ids),
  refreshFbReading: (request: { alias: string; act: string; businessId: string | null; range: string; startDate?: string; endDate?: string }) =>
    ipcRenderer.invoke(IPC_CHANNELS.FB_READING_REFRESH, request),
  refreshFbAccountBalance: (request: { alias: string; act: string; businessId: string | null }) =>
    ipcRenderer.invoke(IPC_CHANNELS.FB_READING_BALANCE_REFRESH, request),
  listFbAccountBalances: (request?: { accountId?: string }) =>
    ipcRenderer.invoke(IPC_CHANNELS.FB_READING_BALANCES_LIST, request),
  listFbReadings: (request: { accountId?: string }) =>
    ipcRenderer.invoke(IPC_CHANNELS.FB_READING_HISTORY, request),
  listFbReadingAccounts: () =>
    ipcRenderer.invoke(IPC_CHANNELS.FB_READING_ACCOUNTS_LIST),
  addFbReadingAccounts: (request: { accounts: FbReadingAccountRef[] }) =>
    ipcRenderer.invoke(IPC_CHANNELS.FB_READING_ACCOUNTS_ADD, request),
  removeFbReadingAccount: (request: { id: string }) =>
    ipcRenderer.invoke(IPC_CHANNELS.FB_READING_ACCOUNTS_REMOVE, request),
  discoverFbReadingAccounts: (request: { query?: string }) =>
    ipcRenderer.invoke(IPC_CHANNELS.FB_READING_ACCOUNTS_DISCOVER, request),
  captureFbReadingAccount: () =>
    ipcRenderer.invoke(IPC_CHANNELS.FB_READING_ACCOUNTS_CAPTURE),
  deleteBoard: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.BOARDS_DELETE, id),
  appendBoardNote: (request: BoardNoteAppendRequest) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOARDS_APPEND_NOTE, request),
  listBoardDatasets: () => ipcRenderer.invoke(IPC_CHANNELS.BOARDS_DATASETS_LIST),
  selectBoardDatasetFile: () => ipcRenderer.invoke(IPC_CHANNELS.BOARDS_DATASETS_SELECT_FILE),
  grantDroppedBoardDatasetFile: async (file: File) => {
    // webUtils only accepts a real renderer File object. The raw path stays in
    // trusted preload and Main mints an opaque grant before the renderer sees it.
    try {
      const filePath = webUtils.getPathForFile(file)
      if (!filePath) return null
      return await ipcRenderer.invoke(IPC_CHANNELS.BOARDS_DATASETS_GRANT_DROPPED_FILE, filePath)
    } catch {
      return null
    }
  },
  importBoardDataset: (fileGrantId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOARDS_DATASETS_IMPORT, fileGrantId),
  deleteBoardDataset: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.BOARDS_DATASETS_DELETE, id),
  renameBoardDataset: (id: string, name: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOARDS_DATASETS_RENAME, id, name),
  getBoardDesign: () => ipcRenderer.invoke(IPC_CHANNELS.BOARDS_GET_DESIGN),
  saveBoardDesign: (markdown: string) => ipcRenderer.invoke(IPC_CHANNELS.BOARDS_SAVE_DESIGN, markdown),
  revealBoardDesign: () => ipcRenderer.invoke(IPC_CHANNELS.BOARDS_REVEAL_DESIGN),
  onBoardDesignChanged: (callback: (change: BoardDesignChange) => void) => {
    const handler = (_event: IpcRendererEvent, change: BoardDesignChange) => callback(change)
    ipcRenderer.on(IPC_CHANNELS.BOARDS_DESIGN_CHANGED, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.BOARDS_DESIGN_CHANGED, handler)
    }
  },
  applyBoardCards: (request: BoardCardsApplyRequest) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOARDS_APPLY_CARDS, request),
  readBoardWidgetFile: (request: BoardWidgetFileReadRequest) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOARDS_WIDGET_FILE_READ, request),
  selectBoardWidgetFile: (workspaceGrantId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOARDS_WIDGET_FILE_SELECT, workspaceGrantId),
  onBoardFileChanged: (callback: (change: BoardFileChange) => void) => {
    const handler = (_event: IpcRendererEvent, change: BoardFileChange) => callback(change)
    ipcRenderer.on(IPC_CHANNELS.BOARDS_FILE_CHANGED, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.BOARDS_FILE_CHANGED, handler)
    }
  },
  adsCopyModelsList: (retry) => ipcRenderer.invoke(IPC_CHANNELS.ADS_COPY_MODELS_LIST, retry === true),
  adsCopyModelsUpsert: (input: { name: string; baseUrl: string; protocol: 'openai' | 'anthropic'; model: string; apiKey: string }) =>
    ipcRenderer.invoke(IPC_CHANNELS.ADS_COPY_MODELS_UPSERT, input),
  adsCopyModelsAddMany: (inputs: Array<{ name: string; baseUrl: string; protocol: 'openai' | 'anthropic'; model: string; apiKey: string }>) =>
    ipcRenderer.invoke(IPC_CHANNELS.ADS_COPY_MODELS_ADD_MANY, inputs),
  adsCopyModelsRemove: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.ADS_COPY_MODELS_REMOVE, id),
  adsCopyModelsSetPool: (poolIds: string[]) => ipcRenderer.invoke(IPC_CHANNELS.ADS_COPY_MODELS_SET_POOL, poolIds),
  adsCopyModelsTest: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.ADS_COPY_MODELS_TEST, id),
  adsCopyModelsSetMode: (mode: 'chat' | 'pool') =>
    ipcRenderer.invoke(IPC_CHANNELS.ADS_COPY_MODELS_SET_MODE, mode === 'pool' ? 'pool' : 'chat'),
  adsCopyModelsDiscover: (input: { baseUrl: string; protocol: 'openai' | 'anthropic'; apiKey: string }) =>
    ipcRenderer.invoke(IPC_CHANNELS.ADS_COPY_MODELS_DISCOVER, input),
  fxRatesGet: () => ipcRenderer.invoke(IPC_CHANNELS.FX_RATES_GET),
  listSkills: () => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_LIST),
  listBundledSkills: (): Promise<SkillBundledListResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SKILLS_LIST_BUNDLED),
  readSkill: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_READ, id),
  deleteSkill: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_DELETE, id),
  selectSkillFile: () => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_SELECT_FILE),
  importSkill: (fileGrantId: string) => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_IMPORT, fileGrantId),
  revealSkills: () => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_REVEAL),
  openSkillHtml: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_OPEN_HTML, id),
  previewGithubSkills: (url: string) => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_GITHUB_PREVIEW, url),
  importGithubSkills: (request: GithubSkillImportRequest) =>
    ipcRenderer.invoke(IPC_CHANNELS.SKILLS_GITHUB_IMPORT, request),
  selectFolder: () => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SELECT_FOLDER),
  selectFile: (filters?: { name: string; extensions: string[] }[]) =>
    ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SELECT_FILE, filters),
  selectComposerAttachment: () => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SELECT_FILE, undefined, true),
  selectImage: () => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SELECT_IMAGE),
  showCliSettings: () => ipcRenderer.invoke(IPC_CHANNELS.SHELL_SHOW_CLI_SETTINGS),
  respondUi: (sessionId: string, requestId: string, answer: SessionUiAnswer) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_RESPOND_UI, sessionId, requestId, answer),
  setSessionModel: (sessionId: string, provider: string, modelId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_SET_MODEL, sessionId, provider, modelId),
  getSessionStats: (sessionId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_SESSION_STATS, sessionId),
  listCommands: (sessionId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_LIST_COMMANDS, sessionId),
  compactSession: (sessionId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_COMPACT, sessionId),
  steer: (sessionId: string, message: string, images?: PromptImage[]) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_STEER, sessionId, message, images),
  followUp: (sessionId: string, message: string, images?: PromptImage[]) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_FOLLOW_UP, sessionId, message, images),
  setThinkingLevel: (sessionId: string, level: SessionThinkingSelection) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_SET_THINKING, sessionId, level),
  updateApprovalConfig: (sessionId: string, mode: PermissionMode) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_UPDATE_APPROVAL_CONFIG, sessionId, mode),
  exportHtml: (sessionId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_EXPORT_HTML, sessionId),
  getSessionState: (sessionId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_SESSION_STATE, sessionId),
  sessionTranscript: (sessionId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_SESSION_TRANSCRIPT, sessionId) as Promise<ChatMessage[] | null>,
  listSessionHistory: (grantId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_LIST_SESSION_HISTORY, grantId),
  importAgentHistory: (source: SessionImportSource, chooseFolder = false) =>
    ipcRenderer.invoke(IPC_CHANNELS.IMPORT_AGENT_HISTORY, source, chooseFolder),
  scanSessionRecovery: (chooseFolder = false) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_RECOVERY_SCAN, chooseFolder),
  previewRecoverySource: id => ipcRenderer.invoke(IPC_CHANNELS.SESSION_RECOVERY_PREVIEW, id),
  recoverSessions: (sourceIds, modelSelector) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_RECOVERY_RESTORE, sourceIds, modelSelector),
  resumeSession: (grantId: string, historyId: string, modelSelector?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_RESUME_SESSION, grantId, historyId, modelSelector),
  peekSession: (grantId: string, historyId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_PEEK_SESSION, grantId, historyId),
  forkSession: (grantId: string, payload: { historyId?: string; liveSessionId?: string; reply?: ReplyForkTarget; keepUserTurns?: number; completeTurnsOnly?: boolean }) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_FORK_SESSION, grantId, payload),
  deleteSessionFile: (grantId: string, historyId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_DELETE_SESSION_FILE, grantId, historyId),
  deleteSessionByUuid: (grantId: string, uuid: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_DELETE_SESSION_BY_UUID, grantId, uuid),
  deleteLiveSession: (grantId: string, sessionId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_DELETE_LIVE_SESSION, grantId, sessionId),
  setSessionLocked: (uuid: string, locked: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_SET_SESSION_LOCKED, uuid, locked),
  setSessionName: (sessionId: string, name: string, options?: import('../shared/types').SessionNameOptions) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_SET_SESSION_NAME, sessionId, name, options) as Promise<import('../shared/types').SessionNamingResult | null>,
  getSubagents: (sessionId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_GET_SUBAGENTS, sessionId),
  getSubagentMessages: (sessionId: string, selector: SubagentTranscriptSelector) =>
    ipcRenderer.invoke(IPC_CHANNELS.OMP_GET_SUBAGENT_MESSAGES, sessionId, selector),
  checkpointCreate: (sessionId: string, msgIndex: number, promptPreview: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHECKPOINT_CREATE, sessionId, msgIndex, promptPreview),
  checkpointList: (sessionId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHECKPOINT_LIST, sessionId),
  checkpointRestore: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.CHECKPOINT_RESTORE, id),
  checkpointDiff: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.CHECKPOINT_DIFF, id),
  gitInfo: (grantId: string) => ipcRenderer.invoke(IPC_CHANNELS.GIT_INFO, grantId),
  gitFileDiff: (grantId: string, filePath: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.GIT_FILE_DIFF, grantId, filePath),
  chatAttachment: (workspaceId, target, action, sessionId, replyKey) => ipcRenderer.invoke(IPC_CHANNELS.CHAT_ATTACHMENT, workspaceId, target, action, sessionId, replyKey),
  openChatAttachmentFolder: (workspaceId, directory, sessionId) => ipcRenderer.invoke(IPC_CHANNELS.CHAT_ATTACHMENT_FOLDER, workspaceId, directory, sessionId),
  copyChatAttachmentPath: (workspaceId, target, sessionId, replyKey) => ipcRenderer.invoke(IPC_CHANNELS.CHAT_ATTACHMENT_COPY_PATH, workspaceId, target, sessionId, replyKey),
  chromeBridgeInfo: () => ipcRenderer.invoke(IPC_CHANNELS.CHROME_BRIDGE_INFO),
  chromeBridgeSetEnabled: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.CHROME_BRIDGE_SET_ENABLED, enabled),
  chromeBridgePolicyGet: () => ipcRenderer.invoke(IPC_CHANNELS.CHROME_BRIDGE_POLICY_GET),
  chromeBridgePolicySet: (allowed, blocked) => ipcRenderer.invoke(IPC_CHANNELS.CHROME_BRIDGE_POLICY_SET, allowed, blocked),
  chromeBridgeOpenAudit: () => ipcRenderer.invoke(IPC_CHANNELS.CHROME_BRIDGE_OPEN_AUDIT),
  chromeBridgeSetupTargets: () => ipcRenderer.invoke(IPC_CHANNELS.CHROME_BRIDGE_SETUP_TARGETS),
  chromeBridgeOpenExtensionPage: (browser) => ipcRenderer.invoke(IPC_CHANNELS.CHROME_BRIDGE_OPEN_EXTENSION_PAGE, browser),
  chromeBridgeRevealExtension: (browser) => ipcRenderer.invoke(IPC_CHANNELS.CHROME_BRIDGE_REVEAL_EXTENSION, browser),
  chromeBridgePrepareExtension: (browser) => ipcRenderer.invoke(IPC_CHANNELS.CHROME_BRIDGE_PREPARE_EXTENSION, browser),
  chromeBridgeProbe: () => ipcRenderer.invoke(IPC_CHANNELS.CHROME_BRIDGE_PROBE),
  chromeBridgeEnvironment: () => ipcRenderer.invoke(IPC_CHANNELS.CHROME_BRIDGE_ENVIRONMENT),
  getChatMedia: (workspaceId, target, sessionId, mode, replyKey) => ipcRenderer.invoke(IPC_CHANNELS.CHAT_MEDIA_PREVIEW, workspaceId, target, sessionId, mode, replyKey),
  convertChatVideo: playbackUrl => ipcRenderer.invoke(IPC_CHANNELS.CHAT_MEDIA_CONVERT, playbackUrl),
  grantDroppedChatMedia: async file => {
    const filePath = webUtils.getPathForFile(file)
    if (filePath) await ipcRenderer.invoke(IPC_CHANNELS.CHAT_MEDIA_GRANT_DROPPED_FILE, filePath)
  },
  adjustConnectionStatus: () => ipcRenderer.invoke(IPC_CHANNELS.ADJUST_CONNECTION_STATUS),
  adjustConnectionConnect: () => ipcRenderer.invoke(IPC_CHANNELS.ADJUST_CONNECTION_CONNECT),
  adjustConnectionCancel: () => ipcRenderer.invoke(IPC_CHANNELS.ADJUST_CONNECTION_CANCEL),
  adjustConnectionCheck: () => ipcRenderer.invoke(IPC_CHANNELS.ADJUST_CONNECTION_CHECK),
  adjustConnectionDisconnect: () => ipcRenderer.invoke(IPC_CHANNELS.ADJUST_CONNECTION_DISCONNECT),
  platform: process.platform,
  workspaceAppIcons: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_APP_ICONS),
  /** Open the granted workspace in its platform file manager, terminal or VS Code. */
  openWorkspaceIn: (workspaceId: string, target: OpenWorkspaceTarget) =>
    ipcRenderer.invoke(IPC_CHANNELS.OPEN_WORKSPACE_IN, workspaceId, target),
  setMachineSkills: (enabled: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.PI_SET_MACHINE_SKILLS, enabled),
  listMachineSkills: () => ipcRenderer.invoke(IPC_CHANNELS.PI_LIST_MACHINE_SKILLS),
  getModelConfig: () => ipcRenderer.invoke(IPC_CHANNELS.PI_GET_MODEL_CONFIG),
  setModelConfig: (patch: Partial<Omit<ModelConfig, 'authProviders'>>) =>
    ipcRenderer.invoke(IPC_CHANNELS.PI_SET_MODEL_CONFIG, patch),
  setApiKey: (provider: string, key: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.PI_SET_API_KEY, provider, key),
  clearApiKey: (provider: string) => ipcRenderer.invoke(IPC_CHANNELS.PI_CLEAR_API_KEY, provider),
  listModels: () => ipcRenderer.invoke(IPC_CHANNELS.PI_LIST_MODELS),
  listCatalogModels: () => ipcRenderer.invoke(IPC_CHANNELS.PI_LIST_CATALOG_MODELS),
  getAppVersion: () => ipcRenderer.invoke(IPC_CHANNELS.APP_VERSION),
  updaterGetStatus: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATER_GET_STATUS),
  updaterCheck: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATER_CHECK),
  updaterDownload: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATER_DOWNLOAD),
  updaterQuitAndInstall: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATER_QUIT_INSTALL),
  updaterOpenReleasePage: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATER_OPEN_PAGE),
  onUpdaterStatus: (callback: (status: UpdaterStatus) => void) => {
    const handler = (_event: IpcRendererEvent, status: UpdaterStatus) => callback(status)
    ipcRenderer.on(IPC_CHANNELS.UPDATER_STATUS, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.UPDATER_STATUS, handler)
    }
  },
  onNotifySelectSession: (callback: (sessionId: string) => void) => {
    const handler = (_event: IpcRendererEvent, sessionId: string) => callback(sessionId)
    ipcRenderer.on(IPC_CHANNELS.NOTIFY_SELECT_SESSION, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.NOTIFY_SELECT_SESSION, handler)
    }
  },
  onNotifyOpenHistory: (callback: (target: { uuid: string; cwd: string }) => void) => {
    const handler = (_event: IpcRendererEvent, target: { uuid: string; cwd: string }) => callback(target)
    ipcRenderer.on(IPC_CHANNELS.NOTIFY_OPEN_HISTORY, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.NOTIFY_OPEN_HISTORY, handler)
    }
  },
  onFeishuAuthGap: (
    callback: (notice: { sessionId: string; kind: 'auth' | 'paused'; capability?: string }) => void
  ) => {
    const handler = (
      _event: IpcRendererEvent,
      notice: { sessionId: string; kind: 'auth' | 'paused'; capability?: string }
    ) => callback(notice)
    ipcRenderer.on(IPC_CHANNELS.FEISHU_AUTH_GAP, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.FEISHU_AUTH_GAP, handler)
    }
  },
  getPathForFile: (file: File) => webUtils.getPathForFile(file),

  runtimeOverview: (force?: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_OVERVIEW, force),
  runtimeListModels: () => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_LIST_MODELS),
  runtimeListModelCatalog: () => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_LIST_MODEL_CATALOG),
  runtimeRefreshModelCatalog: () => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_REFRESH_MODEL_CATALOG),
  runtimeSetDefaultModel: (selector: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_SET_DEFAULT_MODEL, selector),
  runtimeSetDefaultThinking: (level: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_SET_DEFAULT_THINKING, level),
  runtimeSetMachineSkills: (enabled: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_SET_MACHINE_SKILLS, enabled),
  customProvidersList: () => ipcRenderer.invoke(IPC_CHANNELS.CUSTOM_PROVIDERS_LIST),
  customProvidersSave: (spec: CustomProviderSpec) =>
    ipcRenderer.invoke(IPC_CHANNELS.CUSTOM_PROVIDERS_SAVE, spec),
  customProvidersDelete: (id: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.CUSTOM_PROVIDERS_DELETE, id),
  authStartLogin: (providerId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.AUTH_START_LOGIN, providerId),
  authSetApiKey: (providerId: string, key: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.AUTH_SET_API_KEY, providerId, key),
  authAnswerLogin: (answer: LoginAnswer) =>
    ipcRenderer.invoke(IPC_CHANNELS.AUTH_ANSWER_LOGIN, answer),
  authCancelLogin: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_CANCEL_LOGIN),
  authOpenLoginUrl: (url: string) => ipcRenderer.invoke(IPC_CHANNELS.AUTH_OPEN_LOGIN_URL, url),
  authLogout: (providerId: string) => ipcRenderer.invoke(IPC_CHANNELS.AUTH_LOGOUT, providerId),
  onLoginState: (callback: (state: LoginState) => void) => {
    const handler = (_event: IpcRendererEvent, state: LoginState) => callback(state)
    ipcRenderer.on(IPC_CHANNELS.AUTH_LOGIN_STATE, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.AUTH_LOGIN_STATE, handler)
    }
  },
  listConnections: () => ipcRenderer.invoke(IPC_CHANNELS.CONNECTIONS_LIST),
  dingTalkStatus: () => ipcRenderer.invoke(IPC_CHANNELS.DINGTALK_STATUS),
  dingTalkConnect: () => ipcRenderer.invoke(IPC_CHANNELS.DINGTALK_CONNECT),
  dingTalkCancel: () => ipcRenderer.invoke(IPC_CHANNELS.DINGTALK_CANCEL),
  dingTalkReconnect: () => ipcRenderer.invoke(IPC_CHANNELS.DINGTALK_RECONNECT),
  dingTalkDisconnect: () => ipcRenderer.invoke(IPC_CHANNELS.DINGTALK_DISCONNECT),
  dingTalkOpenGuide: () => ipcRenderer.invoke(IPC_CHANNELS.DINGTALK_OPEN_GUIDE),
  feishuStatus: () => ipcRenderer.invoke(IPC_CHANNELS.FEISHU_STATUS),
  feishuBeginConnection: (brand?: 'feishu' | 'lark') =>
    ipcRenderer.invoke(IPC_CHANNELS.FEISHU_BEGIN_CONNECTION, brand),
  feishuConnectManual: (credentials: FeishuManualCredentials) =>
    ipcRenderer.invoke(IPC_CHANNELS.FEISHU_CONNECT_MANUAL, credentials),
  feishuCancelConnection: () => ipcRenderer.invoke(IPC_CHANNELS.FEISHU_CANCEL_CONNECTION),
  feishuBeginRepair: (): Promise<FeishuConnectionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.FEISHU_BEGIN_REPAIR),
  feishuDisconnect: () => ipcRenderer.invoke(IPC_CHANNELS.FEISHU_DISCONNECT),
  feishuOpenUrl: (url: string) => ipcRenderer.invoke(IPC_CHANNELS.FEISHU_OPEN_URL, url),
  tiktokStatus: (): Promise<TikTokAdsConnectionSnapshot> => ipcRenderer.invoke(IPC_CHANNELS.TIKTOK_STATUS),
  tiktokProbe: () => ipcRenderer.invoke(IPC_CHANNELS.TIKTOK_PROBE),
  boardAiWidget: (request: unknown) => ipcRenderer.invoke(IPC_CHANNELS.BOARD_AI_WIDGET, request),
  tiktokBegin: (): Promise<TikTokAdsConnectionSnapshot> => ipcRenderer.invoke(IPC_CHANNELS.TIKTOK_BEGIN),
  tiktokCancel: (): Promise<TikTokAdsConnectionSnapshot> => ipcRenderer.invoke(IPC_CHANNELS.TIKTOK_CANCEL),
  tiktokDisconnect: (): Promise<TikTokAdsConnectionSnapshot> => ipcRenderer.invoke(IPC_CHANNELS.TIKTOK_DISCONNECT),
  tiktokOpenUrl: (url: string) => ipcRenderer.invoke(IPC_CHANNELS.TIKTOK_OPEN_URL, url),
  metaAdsReading: (input) => ipcRenderer.invoke(IPC_CHANNELS.META_ADS_READING, input),
  metaAdsStatus: () => ipcRenderer.invoke(IPC_CHANNELS.META_ADS_STATUS),
  metaAdsBegin: () => ipcRenderer.invoke(IPC_CHANNELS.META_ADS_BEGIN),
  metaAdsCancel: () => ipcRenderer.invoke(IPC_CHANNELS.META_ADS_CANCEL),
  metaAdsDisconnect: () => ipcRenderer.invoke(IPC_CHANNELS.META_ADS_DISCONNECT),
  metaAdsOpenUrl: (url: string) => ipcRenderer.invoke(IPC_CHANNELS.META_ADS_OPEN_URL,
    typeof url === 'string' && url.length <= 16384 ? url : null),
  metaAdsPreparePlugin: () => ipcRenderer.invoke(IPC_CHANNELS.META_ADS_PREPARE_PLUGIN),
  metaAdsTokenStatus: () => ipcRenderer.invoke(IPC_CHANNELS.META_ADS_TOKEN_STATUS),
  metaAdsTokenConnect: (token) => ipcRenderer.invoke(IPC_CHANNELS.META_ADS_TOKEN_CONNECT, typeof token === 'string' && token.length <= 4096 ? token : ''),
  metaAdsTokenDisconnect: () => ipcRenderer.invoke(IPC_CHANNELS.META_ADS_TOKEN_DISCONNECT),
  metaAdsTokenRefresh: () => ipcRenderer.invoke(IPC_CHANNELS.META_ADS_TOKEN_REFRESH),
  metaAdsTokenSelect: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.META_ADS_TOKEN_SELECT, typeof accountId === 'string' ? accountId : ''),
  onMetaAdsStatus: (callback: (snapshot: MetaAdsConnectionSnapshot) => void) => {
    const handler = (_event: IpcRendererEvent, snapshot: MetaAdsConnectionSnapshot) => callback(snapshot)
    ipcRenderer.on(IPC_CHANNELS.META_ADS_STATUS, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.META_ADS_STATUS, handler)
  },
  appsflyerStatus: () => ipcRenderer.invoke(IPC_CHANNELS.APPSFLYER_STATUS),
  appsflyerDatasetRefresh: (request: AppsFlyerDatasetRefreshRequest) =>
    ipcRenderer.invoke(IPC_CHANNELS.APPSFLYER_DATASET_REFRESH, request) as Promise<AppsFlyerDatasetRefreshResult>,
  appsflyerBegin: () => ipcRenderer.invoke(IPC_CHANNELS.APPSFLYER_BEGIN),
  appsflyerCancel: () => ipcRenderer.invoke(IPC_CHANNELS.APPSFLYER_CANCEL),
  appsflyerDisconnect: () => ipcRenderer.invoke(IPC_CHANNELS.APPSFLYER_DISCONNECT),
  appsflyerOpenUrl: (url: string) => ipcRenderer.invoke(IPC_CHANNELS.APPSFLYER_OPEN_URL,
    typeof url === 'string' && url.length <= 16384 ? url : null),
  onAppsFlyerStatus: (callback: (snapshot: AppsFlyerConnectionSnapshot) => void) => {
    const handler = (_event: IpcRendererEvent, snapshot: AppsFlyerConnectionSnapshot) => callback(snapshot)
    ipcRenderer.on(IPC_CHANNELS.APPSFLYER_STATUS, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.APPSFLYER_STATUS, handler)
  },
  onTiktokStatus: (callback: (snapshot: TikTokAdsConnectionSnapshot) => void) => {
    const handler = (_event: IpcRendererEvent, snapshot: TikTokAdsConnectionSnapshot) => callback(snapshot)
    ipcRenderer.on(IPC_CHANNELS.TIKTOK_STATUS, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.TIKTOK_STATUS, handler)
    }
  },
  // TikTok 报表接入 — preload 侧先做一层形状/长度约束（真正校验在 Main），
  // 只放行有界字符串与数字 id，永不接受文件路径。
  tiktokReportSetCredentials: (input: TikTokCredentialInput) =>
    ipcRenderer.invoke(
      IPC_CHANNELS.TIKTOK_CREDENTIALS_SET,
      sanitizeTikTokCredentialInput(input)
    ) as Promise<TikTokCredentialsSetResult>,
  tiktokReportListCredentials: () =>
    ipcRenderer.invoke(IPC_CHANNELS.TIKTOK_CREDENTIALS_LIST) as Promise<TikTokCredentialInfo>,
  tiktokReportRefreshNow: () =>
    ipcRenderer.invoke(IPC_CHANNELS.TIKTOK_REFRESH_NOW) as Promise<TikTokRefreshOutcome>,
  tiktokReportSetAutoRefresh: (enabled: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.TIKTOK_AUTOREFRESH_SET, Boolean(enabled)) as Promise<TikTokReportStatus>,
  tiktokReportStatus: () =>
    ipcRenderer.invoke(IPC_CHANNELS.TIKTOK_REPORT_STATUS) as Promise<TikTokReportStatus>,
  onTiktokReportStatus: (callback: (status: TikTokReportStatus) => void) => {
    const handler = (_event: IpcRendererEvent, status: TikTokReportStatus) => callback(status)
    ipcRenderer.on(IPC_CHANNELS.TIKTOK_REPORT_STATUS, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.TIKTOK_REPORT_STATUS, handler)
    }
  },
  // TT 读数 — same preload posture: bounded strings only, real validation in Main.
  ttReadingSummary: (input: { advertiserIds?: string; range?: string; requestId?: string }) => {
    const bounded = (value: unknown, max: number): string | undefined =>
      typeof value === 'string' && value.length <= max ? value : undefined
    return ipcRenderer.invoke(IPC_CHANNELS.TT_READING_SUMMARY, {
      // Invalid explicit scope must fail Main validation, never become "all".
      ...(input?.advertiserIds !== undefined ? { advertiserIds: bounded(input.advertiserIds, TIKTOK_ADVERTISER_LIST_MAX_LENGTH) ?? '!' } : {}),
      ...(input?.range !== undefined ? { range: bounded(input.range, 3) ?? '' } : {}),
      ...(input?.requestId !== undefined ? { requestId: bounded(input.requestId, 64) ?? '!' } : {})
    }) as Promise<TikTokReadingResult>
  },
  ttReadingToday: (input: TikTokTodayReadingInput) =>
    ipcRenderer.invoke(IPC_CHANNELS.TT_READING_TODAY, {
      ...(input?.range !== undefined ? { range: typeof input.range === 'string' && input.range.length <= 8 ? input.range : '!' } : {}),
      ...(input?.startDate !== undefined ? { startDate: typeof input.startDate === 'string' && input.startDate.length <= 10 ? input.startDate : '!' } : {}),
      ...(input?.endDate !== undefined ? { endDate: typeof input.endDate === 'string' && input.endDate.length <= 10 ? input.endDate : '!' } : {}),
      ...(input?.advertiserId !== undefined ? { advertiserId: typeof input.advertiserId === 'string' && input.advertiserId.length <= 25 ? input.advertiserId : '!' } : {}),
      ...(input?.requestId !== undefined ? { requestId: typeof input.requestId === 'string' && input.requestId.length <= 64 ? input.requestId : '!' } : {})
    }) as Promise<TikTokTodayReadingResult>,
  ttReadingCancel: (requestId: string) => ipcRenderer.invoke(IPC_CHANNELS.TT_READING_CANCEL, typeof requestId === 'string' && requestId.length <= 64 ? requestId : null) as Promise<boolean>,
  onTtReadingProgress: (callback: (value: { requestId: string; completed: number; total: number; succeeded: number; today?: TikTokTodayProgressItem }) => void) => {
    const handler = (_event: IpcRendererEvent, value: { requestId: string; completed: number; total: number; succeeded: number; today?: TikTokTodayProgressItem }) => callback(value)
    ipcRenderer.on(IPC_CHANNELS.TT_READING_PROGRESS, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.TT_READING_PROGRESS, handler)
  },
  onTtReadingDatasetChanged: (callback: () => void) => {
    const handler = () => callback()
    ipcRenderer.on(IPC_CHANNELS.TT_READING_DATASET_CHANGED, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.TT_READING_DATASET_CHANGED, handler)
  },
  ttReadingAdvertisers: () =>
    ipcRenderer.invoke(IPC_CHANNELS.TT_READING_ADVERTISERS_LIST) as Promise<TikTokReadingAdvertisers>,
  // Too-long text goes through as null so Main rejects it; cutting it could save a wrong id.
  ttReadingSetAdvertisers: (input: { advertiserIds: string }) =>
    ipcRenderer.invoke(IPC_CHANNELS.TT_READING_ADVERTISERS_SET, {
      advertiserIds: typeof input?.advertiserIds === 'string' && input.advertiserIds.length <= TIKTOK_ADVERTISER_LIST_MAX_LENGTH ? input.advertiserIds : null
    }) as Promise<TikTokReadingAdvertisersSetResult>,
  googleReportImport: (widgetId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.GOOGLE_REPORT_IMPORT, {
      widgetId: typeof widgetId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(widgetId) ? widgetId : null
    }) as Promise<GoogleReportImportResult>,
  googleReportReadingGet: (widgetId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.GOOGLE_REPORT_READING_GET, {
      widgetId: typeof widgetId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(widgetId) ? widgetId : null
    }) as Promise<GoogleReportStoredReading | null>,
  googleReportAutoFetch: (widgetId: string, reportUrl: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.GOOGLE_REPORT_AUTO_FETCH, {
      widgetId: typeof widgetId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(widgetId) ? widgetId : null,
      reportUrl: typeof reportUrl === 'string' && reportUrl.length <= 12000 ? reportUrl : null
    }) as Promise<GoogleReportReadingResult>,
  // Invalid ids go through as null so Main rejects them; never a guess.
  fbReportImport: (widgetId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.FB_REPORT_IMPORT, {
      widgetId: typeof widgetId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(widgetId) ? widgetId : null
    }) as Promise<FbReportImportResult>,
  fbReportReadingGet: (widgetId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.FB_REPORT_READING_GET, {
      widgetId: typeof widgetId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(widgetId) ? widgetId : null
    }) as Promise<FbReportStoredReading | null>,
  fbReportAutoFetch: (widgetId: string, reportName: string, reportId?: string, range?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.FB_REPORT_AUTO_FETCH, {
      widgetId: typeof widgetId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(widgetId) ? widgetId : null,
      reportName: typeof reportName === 'string' ? reportName.slice(0, 80) : null,
      reportId: typeof reportId === 'string' && reportId.length <= 2000 ? reportId : reportId === undefined ? null : false,
      range: typeof range === 'string' && range.length <= 8 ? range : null
    }) as Promise<FbReportAutoFetchResult>,
  figmaStatus: (): Promise<FigmaConnectionSnapshot> => ipcRenderer.invoke(IPC_CHANNELS.FIGMA_STATUS),
  figmaConnect: (): Promise<FigmaConnectionSnapshot> => ipcRenderer.invoke(IPC_CHANNELS.FIGMA_CONNECT),
  figmaDisconnect: (): Promise<FigmaConnectionSnapshot> => ipcRenderer.invoke(IPC_CHANNELS.FIGMA_DISCONNECT),
  onFigmaStatus: (callback: (snapshot: FigmaConnectionSnapshot) => void) => {
    const handler = (_event: IpcRendererEvent, snapshot: FigmaConnectionSnapshot) => callback(snapshot)
    ipcRenderer.on(IPC_CHANNELS.FIGMA_STATUS, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.FIGMA_STATUS, handler)
    }
  },
  mcpList: () => ipcRenderer.invoke(IPC_CHANNELS.MCP_LIST),
  mcpAdd: (input: McpAddInput) => ipcRenderer.invoke(IPC_CHANNELS.MCP_ADD, input),
  mcpRemove: (name: string) => ipcRenderer.invoke(IPC_CHANNELS.MCP_REMOVE, name),
  mcpTest: (name: string) => ipcRenderer.invoke(IPC_CHANNELS.MCP_TEST, name),
  feishuBeginOAuth: (capability: FeishuCapability | 'all'): Promise<FeishuOAuthBeginResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.FEISHU_OAUTH_BEGIN, capability),
  feishuPollOAuth: (): Promise<FeishuConnectionSnapshot> =>
    ipcRenderer.invoke(IPC_CHANNELS.FEISHU_OAUTH_POLL),
  feishuVerifyScopes: (): Promise<FeishuConnectionSnapshot> =>
    ipcRenderer.invoke(IPC_CHANNELS.FEISHU_VERIFY_SCOPES),
  feishuCancelOAuth: (): Promise<FeishuConnectionSnapshot> =>
    ipcRenderer.invoke(IPC_CHANNELS.FEISHU_OAUTH_CANCEL),
  onFeishuStatus: (callback: (snapshot: FeishuConnectionSnapshot) => void) => {
    const handler = (_event: IpcRendererEvent, snapshot: FeishuConnectionSnapshot) => callback(snapshot)
    ipcRenderer.on(IPC_CHANNELS.FEISHU_STATUS, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.FEISHU_STATUS, handler)
  },
  feishuDirectStatus: () => ipcRenderer.invoke(IPC_CHANNELS.FEISHU_DIRECT_STATUS),
  feishuDirectConnect: () => ipcRenderer.invoke(IPC_CHANNELS.FEISHU_DIRECT_CONNECT),
  feishuDirectCancel: () => ipcRenderer.invoke(IPC_CHANNELS.FEISHU_DIRECT_CANCEL),
  feishuDirectReconnect: () => ipcRenderer.invoke(IPC_CHANNELS.FEISHU_DIRECT_RECONNECT),
  feishuDirectDisconnect: () => ipcRenderer.invoke(IPC_CHANNELS.FEISHU_DIRECT_DISCONNECT),
  onFeishuDirectStatus: (callback: (snapshot: FeishuDirectConnectionSnapshot) => void) => {
    const handler = (_event: IpcRendererEvent, snapshot: FeishuDirectConnectionSnapshot) => callback(snapshot)
    ipcRenderer.on(IPC_CHANNELS.FEISHU_DIRECT_STATUS, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.FEISHU_DIRECT_STATUS, handler)
  },
  onDingTalkStatus: callback => {
    const handler = (_event: IpcRendererEvent, snapshot: DingTalkConnectionSnapshot) => callback(snapshot)
    ipcRenderer.on(IPC_CHANNELS.DINGTALK_STATUS, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.DINGTALK_STATUS, handler)
  },
  readBrowserScreenshot: (filePath: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_SCREENSHOT_DATA, filePath) as Promise<string | null>,
  logRendererError: (message: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.RENDERER_ERROR, message) as Promise<boolean>,
  exportDiagnostics: () =>
    ipcRenderer.invoke(IPC_CHANNELS.DIAGNOSTICS_EXPORT) as Promise<{
      ok: boolean
      path?: string
      error?: string
    }>,
  diagnosticsRun: (bridge) => ipcRenderer.invoke(IPC_CHANNELS.DIAGNOSTICS_RUN, bridge ?? null) as Promise<DiagnosticsReport>,
  diagnosticsChat: (reportId, message) =>
    ipcRenderer.invoke(IPC_CHANNELS.DIAGNOSTICS_CHAT, reportId, typeof message === 'string' ? message.slice(0, 4000) : '') as Promise<DiagnosticsChatResult>,
  diagnosticsMarkdown: (reportId) =>
    ipcRenderer.invoke(IPC_CHANNELS.DIAGNOSTICS_MARKDOWN, typeof reportId === 'string' ? reportId : '') as Promise<string>,
  diagnosticsSaveReport: (reportId) =>
    ipcRenderer.invoke(IPC_CHANNELS.DIAGNOSTICS_SAVE_REPORT, typeof reportId === 'string' ? reportId : '') as Promise<DiagnosticsSaveResult>,
  diagnosticsReset: (reportId) =>
    ipcRenderer.invoke(IPC_CHANNELS.DIAGNOSTICS_RESET, typeof reportId === 'string' ? reportId : '') as Promise<boolean>,
  listTasks: () => ipcRenderer.invoke(IPC_CHANNELS.TASKS_LIST) as Promise<ScheduledTask[]>,
  listTaskFeishuTargets: () => ipcRenderer.invoke(IPC_CHANNELS.TASKS_FEISHU_TARGETS) as Promise<TaskFeishuTarget[]>,
  retryTaskDelivery: (taskId, runId) => ipcRenderer.invoke(IPC_CHANNELS.TASKS_RETRY_DELIVERY, taskId, runId) as Promise<boolean>,
  saveTask: (task) => ipcRenderer.invoke(IPC_CHANNELS.TASKS_SAVE, task) as never,
  deleteTask: (id) => ipcRenderer.invoke(IPC_CHANNELS.TASKS_DELETE, id) as Promise<boolean>,
  toggleTask: (id, enabled) =>
    ipcRenderer.invoke(IPC_CHANNELS.TASKS_TOGGLE, id, enabled) as Promise<ScheduledTask | null>,
  runTaskNow: (id) => ipcRenderer.invoke(IPC_CHANNELS.TASKS_RUN_NOW, id) as Promise<
    'ok' | 'running' | 'not-found' | 'failed'
  >,
  resetTaskReuse: (id) => ipcRenderer.invoke(IPC_CHANNELS.TASKS_RESET_REUSE, id) as Promise<ScheduledTask | null>,
  onTasksStateChanged: (callback: (tasks: ScheduledTask[]) => void) => {
    const handler = (_event: IpcRendererEvent, tasks: ScheduledTask[]) => callback(tasks)
    ipcRenderer.on(IPC_CHANNELS.TASKS_STATE_CHANGED, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.TASKS_STATE_CHANGED, handler)
  },
  readKnowledge: (cwd) => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_READ, cwd) as Promise<string | null>,
  writeKnowledge: (cwd, content) =>
    ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_WRITE, cwd, content) as Promise<boolean>
}

contextBridge.exposeInMainWorld('electronAPI', api)
