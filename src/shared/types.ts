import { AUTO_COMPACT_THRESHOLD_DEFAULT } from './compaction'
export interface CliInfo {
  command: string
  /** Resolved absolute path to the executable, when found. */
  path?: string
  version?: string
  available: boolean
}

/**
 * Feature surface of the detected CLI, for the settings page. Probed via
 * `--version` plus runtime session bootstrap: the RPC fields are declared
 * by the runtime's `ready` frame and the negotiated protocol (see
 * src/main/omp/OmpHandshake.ts, docs/protocol-facts.md).
 */
export interface CliCapabilities {
  /** Parsed `<cli> --version` output; null when the probe failed. */
  cliVersion: string | null
  /** Negotiated RPC protocol version; 1 until a session bootstraps v2. */
  protocol: number
  /** Runtime family detected at session bootstrap (absent before any session). */
  profile?: 'legacy' | 'current'
  /** RPC versions the runtime advertised in its ready frame. */
  protocolVersions?: number[]
  /** Runtime-declared physical frame limit, bytes. */
  maxFrameBytes?: number
  /** Runtime-declared reassembled logical frame limit, bytes. */
  maxReassembledFrameBytes?: number
  steering: boolean
  followUp: boolean
  images: boolean
  compaction: boolean
  extensionUi: boolean
  fork: boolean
  thinking: boolean
  /**
   * Subagent capabilities, probed from REAL RPC responses — never guessed from
   * the `current` profile. Each is 'unknown' until a live session proves it:
   * - subagents: `get_subagents` answers (roster hydration).
   * - subagentProgress: `set_subagent_subscription` to 'progress' is accepted.
   * - subagentMessages: `get_subagent_messages` answers.
   * - subagentControl: kill/revive/steer-subagent RPC exists (not in 17.2.12).
   */
  subagents: CapabilityState
  subagentProgress: CapabilityState
  subagentMessages: CapabilityState
  subagentControl: CapabilityState
}

/** Subagent subscription levels (`set_subagent_subscription`). */
export type SubagentSubscriptionLevel = 'off' | 'progress' | 'events'

/** Agent definition source. */
export type SubagentAgentSource = 'bundled' | 'user' | 'project'

/** Normalized subagent status (mirrors `AgentProgress.status` + lifecycle). */
export type SubagentStatus = 'pending' | 'running' | 'completed' | 'failed' | 'aborted'

/** Raw lifecycle phase carried by `subagent_lifecycle` payloads. */
export type SubagentLifecyclePhase = 'started' | 'completed' | 'failed' | 'aborted'

/** One entry of the `get_subagents` roster. */
export interface SubagentSnapshot {
  id: string
  index: number
  agent: string
  agentSource: SubagentAgentSource
  description?: string
  status: SubagentStatus
  task?: string
  assignment?: string
  sessionFile?: string
  lastUpdate: number
  parentToolCallId?: string
  /** Aggregated progress, when the runtime supplied it (nested, verbatim). */
  progress?: SubagentTelemetry
}

/**
 * Observability telemetry OMP exposes on `AgentProgress` / `SingleResult`. The
 * GUI preserves these fields rather than throwing them away at the wire edge —
 * future Agent Hub rows render model / duration / tokens / cost / context /
 * retry / intent / current tool from them. All optional, all verbatim shapes.
 */
export interface SubagentTelemetry {
  resolvedModel?: string
  resolvedModelIsFallback?: boolean
  modelRole?: string
  durationMs?: number
  requests?: number
  tokens?: number
  cost?: number
  contextTokens?: number
  contextWindow?: number
  retryState?: { attempt: number; maxAttempts: number; delayMs: number; errorMessage: string; startedAtMs: number }
  retryFailure?: { attempt: number; errorMessage: string }
  lastIntent?: string
  currentTool?: string
  toolCount?: number
  recentTools?: Array<{ tool: string; args: string; endMs: number }>
}

/** Result of an incremental `get_subagent_messages` read. */
export interface SubagentMessagesResult {
  sessionFile: string
  fromByte: number
  nextByte: number
  reset: boolean
  /** Raw session entries (opaque to the GUI; mapped to messages below). */
  entries: unknown[]
  /** Mapped agent messages. */
  messages: unknown[]
}

/** Selector for `get_subagent_messages` (one of subagentId / sessionFile). */
export interface SubagentTranscriptSelector {
  subagentId?: string
  sessionFile?: string
  fromByte?: number
}

/**
 * A subagent reconstructed from OMP's durable task result, async-result
 * delivery, and/or child session artifact (not the live `get_subagents`
 * roster). Lets a resumed session show its historical children even when the
 * live roster is empty. A record is `unknown` when durable data proves the
 * child existed but does not prove a terminal outcome.
 *
 * Timestamp rule: startedAt/endedAt are only populated when the durable runtime
 * record supplies real timestamps. A record that only carries durationMs keeps
 * startedAt/endedAt undefined — never fabricate Date.now() values.
 */
export interface HistoricalAgentRecord {
  id: string
  agent: string
  agentSource: SubagentAgentSource
  status: SubagentStatus | 'unknown'
  index?: number
  source?: 'task-result' | 'async-result' | 'child-session'
  task?: string
  assignment?: string
  description?: string
  lastIntent?: string
  resolvedModel?: string
  resolvedModelIsFallback?: boolean
  modelRole?: string
  /** Real start timestamp (epoch ms) when the runtime recorded one. */
  startedAt?: number
  /** Real end timestamp (epoch ms) when the runtime recorded one. */
  endedAt?: number
  durationMs?: number
  tokens?: number
  requests?: number
  contextTokens?: number
  contextWindow?: number
  cost?: number
  resultSummary?: string
}

/**
 * A Main-owned filesystem capability. The renderer cannot mint one; it can only
 * request activation of a workspace that originated from a trusted source.
 */
export interface WorkspaceGrant {
  /** Stable grant id used by the renderer for workspace-sensitive IPC. */
  id: string
  /** Canonical real path of the workspace (symlinks resolved). This is the path
   * passed to OMP/FsGuard/Git. */
  realPath: string
  /** Path shown in the UI (may be the original selected path before realpath). */
  displayPath: string
  /** How this grant was authorized. 'default' is the app-managed no-project
   * workspace under Documents that the renderer may activate silently. */
  source: 'dialog' | 'recent-project' | 'session' | 'runtime' | 'default'
  /** Epoch ms when the grant was created. */
  createdAt: number
}

/** A Main-registered project; its opaque id, not its displayed path, authorizes operations. */
export interface ProjectRecord {
  id: string
  name: string
  path: string
  archived: boolean
  missing: boolean
  /** Why a registered directory needs attention; no filesystem identity crosses IPC. */
  unavailableReason?: 'missing' | 'access-denied' | 'identity-changed'
  isDefault: boolean
  createdAt: number
}

export type ProjectError = 'cancelled' | 'missing' | 'busy' | 'locked' | 'protected' | 'system-paths-unavailable' | 'invalid-name' | 'path-changed' | 'wrong-folder' | 'partial-failure' | 'failed' | 'not-found' | 'archived'
export type ProjectResult = { ok: true; project: ProjectRecord; grant?: WorkspaceGrant } | { ok: false; error: ProjectError; message?: string }

/** Target app for the chat top bar "Open with" utility menu (workspace:open-in). */
export type OpenWorkspaceTarget = 'finder' | 'terminal' | 'editor'

export interface OpenWorkspaceResult {
  ok: boolean
  /** Stable failure reason: 'invalid-workspace' | 'invalid-target' | 'editor-missing' | 'terminal-missing'. */
  reason?: string
}

/**
 * A short-lived, Main-held capability for one user-approved file operation.
 * The canonical path is deliberately never exposed to the renderer.
 */
export interface FileGrant {
  /** Opaque id; valid only for the declared purpose. */
  id: string
  purpose: 'board-dataset-import' | 'office-open' | 'office-save' | 'skill-import'
  /** Display-only basename supplied by Main after the user picks/drops it. */
  name: string
  createdAt: number
}

/**
 * A short-lived, Main-held capability for one user-approved directory write.
 * Main exposes only a non-authoritative folder label; it resolves the id to
 * its private canonical path immediately before writing.
 */
export interface DirectoryGrant {
  /** Opaque id; valid only for the declared purpose. */
  id: string
  purpose: 'plugin-scaffold'
  /** Display-only basename supplied by Main; never an authorization path. */
  name: string
  createdAt: number
}

/** Main-owned recent workspace entry. The id is opaque to the renderer. */
export interface RecentWorkspaceDescriptor {
  id: string
  displayPath: string
  name?: string
}

/**
 * A normalized outcome of one RPC command round-trip, so capability probing can
 * distinguish "the command exists but this invocation failed" from "the command
 * does not exist":
 *
 * - `success` / `command-error`: the runtime ANSWERED the command → it exists
 *   (supported), regardless of whether this invocation succeeded.
 * - `unsupported`: the runtime answered `Unknown command: …` → not implemented.
 * - `unknown`: no usable answer (timeout, transport failure, process death, or a
 *   malformed response) → capability stays unknown, never "unsupported".
 */
export type RpcOutcome<T> =
  | { kind: 'success'; data: T }
  | { kind: 'command-error'; error: string; code?: string }
  | { kind: 'unsupported'; error?: string; code?: string }
  | { kind: 'unknown'; error?: string }

/**
 * Runtime lifecycle of a session's agent process, driven by RPC events
 * (see src/main/omp/OmpSession.ts for the transition table).
 *
 * The renderer maps these to busy explicitly (working/waiting_for_user/
 * aborting → busy; idle/failed → not busy) and ignores unknown values
 * defensively. The main process currently only emits 'working' and 'idle'.
 */
export type SessionRuntimeState =
  | 'starting'
  | 'idle'
  | 'working'
  | 'waiting_for_user'
  | 'aborting'
  | 'failed'
  | 'closed'

export type SessionTitleSource = 'auto' | 'manual'
export interface SessionTitleMetadata { source: SessionTitleSource; revision: number }
export interface SessionNamingResult extends SessionTitleMetadata { title: string }
export interface SessionNameOptions { source: 'auto'; revision?: number }

export interface Session {
  id: string
  cwd: string
  title: string
  titleSource?: SessionTitleSource
  titleRevision?: number
  createdAt: number
  /**
   * Last REAL interaction (a message the user actually sent). Mere viewing
   * must not refresh recency: a resumed session inherits the original
   * conversation's time and keeps it until the user sends something. Absent
   * → fall back to createdAt.
   */
  lastActivityAt?: number
  status: 'idle' | 'running' | 'error'
  /** Native adaptive effort is active for this session. */
  autoThinking?: boolean
  /** Session file this session was resumed from, if any. */
  resumeFrom?: string
  /** pi's on-disk session file (backfilled after spawn; used to dedup history). */
  sessionFile?: string
  /** Opaque history capability that this renderer session resumed, if any. */
  resumedHistoryId?: string
  /** Durable conversation identity for locating a draft after a runtime restart. */
  draftSessionUuid?: string
  /**
   * Set when the session was created OUTSIDE the direct composer flow (Feishu
   * chat route, scheduled task). Display/badge metadata only — routing
   * details stay Main-owned. Carried by Main's registry so a renderer reload
   * keeps the badge instead of presenting a remote/automated session as a
   * plain local one.
   */
  origin?: 'feishu' | 'task'
  /** Main-reported mode of the live runtime's own tools. */
  nativePermissionMode?: PermissionMode
  /** Legacy approval configuration supports live switching between ask and full. */
  nativePermissionMutable?: boolean
  /** True when Main spawned this live session with a fixed read-only profile. */
  readonly?: boolean
  /** True when Main spawned a remote session with downgraded permissions. */
  remoteReadonly?: boolean
}

/**
 * Path-free announcement of a session created outside the GUI (e.g. by a
 * Feishu chat route) so the renderer can register a live sidebar row. Main
 * deliberately keeps routing details (chat ids, route keys, session files)
 * out of this contract — `workspacePath` is the same cwd the live Session
 * already carries, nothing more.
 */
export interface ExternalSessionDescriptor {
  sessionId: string
  workspacePath: string
  origin: 'feishu' | 'task'
  /** Feishu rows say which chat they mirror; task rows omit it. */
  chatType?: 'p2p' | 'group'
  /**
   * Display fallback for a session that has no title yet. Plain zh string per
   * the existing Main-side convention (connection labels/errors are zh); the
   * renderer may keep it as-is or substitute its own copy.
   */
  suggestedTitle?: string
  createdAt: number
}

export interface ReplyForkTarget {
  key: string
  /** Occurrence and total disambiguate identical replies from legacy transcripts. */
  occurrence: number
  total: number
}

export type SessionEvent =
  | { type: 'reply_completed'; sessionId: string; replyKey?: string; images?: Pick<PromptImage, 'data' | 'mimeType'>[] }
  | { type: 'title_changed'; sessionId: string; title: string; source: SessionTitleSource; revision: number }
  | { type: 'connected'; sessionId: string }
  | {
      type: 'message'
      sessionId: string
      role: 'user' | 'assistant' | 'system'
      content: string
      /** System notices can opt into the quiet informational treatment. */
      variant?: 'info'
    }
  /** Streaming thinking delta of the in-flight assistant message. */
  | { type: 'thinking'; sessionId: string; delta: string }
  /** `id` is pi's stable toolCallId — parallel tool runs must be matched by it. */
  | { type: 'tool_call'; sessionId: string; id?: string; tool: string; input: unknown; output?: unknown }
  | { type: 'tool_result'; sessionId: string; id?: string; tool: string; output: unknown; isError: boolean }
  /**
   * `isTerminal` is only meaningful on agent_end-derived idle events: pi
   * 0.80.3 has no such field (agent_end is always terminal → true); a future
   * upstream may send explicit `false` for non-terminal ends.
   * Main marks a terminal idle caused by a user stop as `aborted`.
   */
  | { type: 'status'; sessionId: string; status: SessionRuntimeState; isTerminal?: boolean; aborted?: boolean }
  | { type: 'compaction'; sessionId: string; phase: 'start' | 'end'; source?: 'manual' | 'auto';
      outcome?: 'compacted' | 'skipped' | 'aborted' | 'failed'; reason?: 'too_small' | 'already_compacted' }
  /** `recoverable: false` marks a dead process. `turnFailed` marks a failed provider reply. */
  | { type: 'error'; sessionId: string; message: string; recoverable?: boolean; turnFailed?: boolean }
  | {
      type: 'ui_request'
      sessionId: string
      id: string
      method: 'select' | 'confirm' | 'input' | 'editor' | 'board_targets'
      title: string
      message?: string
      options?: string[]
      boards?: Array<{ id: string; name: string; description?: string; locked?: boolean; suggested?: boolean }>
      placeholder?: string
      prefill?: string
      timeout?: number
    }
  /** The extension dismissed a pending dialog; drop the matching ui_request. */
  | { type: 'ui_cancel'; sessionId: string; id: string }
  /** Runtime resolved a new thinking level (may differ from the requested one). */
  | { type: 'thinking_level_changed'; sessionId: string; level?: string }
  /** The session's model changed (set_model / fallback); refetch get_state. */
  | { type: 'model_changed'; sessionId: string }
  /**
   * A subagent (child agent) state update, normalized from upstream
   * `subagent_lifecycle` and `subagent_progress` frames onto ONE event surface.
   * Both frame kinds upsert the same node: lifecycle carries the phase
   * (started/completed/failed/aborted), progress carries aggregated task/tool
   * facts. `id` is OMP's stable registry id — never the label or array index.
   * Emitted only when the runtime's subagent subscription is enabled (see
   * `set_subagent_subscription`); the roster is hydrated separately via
   * `get_subagents` so a late-attached GUI still sees agents it missed.
   */
  | {
      type: 'subagent'
      sessionId: string
      id: string
      agent: string
      agentSource: SubagentAgentSource
      description?: string
      /** Normalized status; lifecycle 'started' arrives as 'running'. */
      status: SubagentStatus
      /** Raw lifecycle phase, present on lifecycle-derived events. */
      phase?: SubagentLifecyclePhase
      task?: string
      assignment?: string
      sessionFile?: string
      parentToolCallId?: string
      index?: number
      detached?: boolean
      /** Aggregated progress facts (from `subagent_progress` / `AgentProgress`). */
      lastIntent?: string
      currentTool?: string
      toolCount?: number
      resolvedModel?: string
      resolvedModelIsFallback?: boolean
      modelRole?: string
      durationMs?: number
      requests?: number
      tokens?: number
      cost?: number
      contextTokens?: number
      contextWindow?: number
      retryState?: { attempt: number; maxAttempts: number; delayMs: number; errorMessage: string; startedAtMs: number }
      retryFailure?: { attempt: number; errorMessage: string }
      recentTools?: Array<{ tool: string; args: string; endMs: number }>
    }
  | { type: 'closed'; sessionId: string }

/** Token/context usage of a session, as returned by the RPC get_session_stats command. */
export interface SessionStats {
  userMessages: number
  assistantMessages: number
  toolCalls: number
  tokens: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    total: number
  }
  cost: number
  contextUsage?: {
    tokens: number | null
    contextWindow: number
    percent: number | null
  }
}

/** A slash command the session can run via prompt, from the RPC get_commands command. */
export interface SlashCommand {
  name: string
  description?: string
  source: 'extension' | 'prompt' | 'skill'
}

/**
 * A package-provided capability that can be launched with one click: a new
 * session is created and the command is sent as its first prompt.
 */
export interface LaunchableTool {
  /** Stable id: `<packageName>:<command>`, or `skill:<id>` for SKILL entries. */
  id: string
  packageName: string
  /** Manifest displayName, falling back to the package name. */
  label: string
  /** Slash command, or null for a skill or an extension with native tools. */
  command: string | null
  description?: string
  origin: 'bundled' | 'installed' | 'skill'
  /** Present only for origin 'skill': the SKILL-library entry id to launch. */
  skillId?: string
}

/** Answer to an extension UI dialog, sent back over the session's stdin. */
export type ExtensionUiAnswer = { cancelled: true } | { value: string } | { confirmed: boolean }
/** Local board selection is resolved by Main and never sent to an extension over stdin. */
export type SessionUiAnswer = ExtensionUiAnswer | { boardIds: string[] }

/** pi model/agent configuration, persisted in pi's own settings.json. */
export interface ModelConfig {
  defaultProvider: string
  defaultModel: string
  defaultThinkingLevel: '' | 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  projectTrust: 'ask' | 'always' | 'never'
  /** Providers with stored credentials in auth.json (ids only, never secrets). */
  authProviders: string[]
}

// ---------------------------------------------------------------------------
// Custom providers (~/.omp/agent/models.yml — current Oh My Pi profile only)
// ---------------------------------------------------------------------------

/** Generic dialects plus the native API-key transport supported by OMP's custom-model schema. */
export type CustomProviderApi = 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai'

export type ModelInput = 'text' | 'image'

export function modelInputs(value: unknown): ModelInput[] | undefined {
  return Array.isArray(value) && value.length > 0 && value.every(item => item === 'text' || item === 'image')
    ? [...new Set<ModelInput>(value)] : undefined
}

/** One manually-declared model of a custom provider. */
export interface CustomProviderModelSpec {
  /** List-only: the stored model uses a different endpoint or API from its provider. */
  hasCustomTransport?: boolean
  /** Omitted retains a native declaration, null requests the catalog default. */
  input?: ModelInput[] | null
  /** Omitted preserves the stored setting or uses a known preset's capability. */
  reasoning?: boolean
  id: string
  name: string
  contextWindow?: number
  maxTokens?: number
}

/** Write spec for a custom provider (renderer → main, sanitized + revalidated in main). */
export interface CustomProviderSpec {
  /** Existing provider or catalog preset. Main assigns an ID for a new manual endpoint. */
  id?: string
  baseUrl: string
  api: CustomProviderApi
  /** New API key. Omitted when editing keeps the key already in models.yml. */
  apiKey?: string
  /** No-key local server (models.yml `auth: none`). */
  authNone: boolean
  /** Auto-discover models via GET <baseUrl>/models; mutually exclusive with models. */
  discovery: boolean
  models: CustomProviderModelSpec[]
}

/**
 * A custom provider as listed to the renderer. NEVER carries key material —
 * `hasKey` is all the UI gets to know.
 */
export interface CustomProviderInfo {
  id: string
  baseUrl: string
  api: string
  hasKey: boolean
  authNone: boolean
  discovery: boolean
  /** Manual models with full detail, so the edit form can round-trip them. */
  models: CustomProviderModelSpec[]
  source: 'custom'
}

export type CustomProvidersListResult =
  | { ok: true; providers: CustomProviderInfo[] }
  | { ok: false; error: 'parse' | 'read'; detail?: string }

export type CustomProviderError =
  | 'invalid-spec'
  | 'invalid-id'
  | 'invalid-base-url'
  | 'invalid-api'
  | 'invalid-api-key'
  | 'invalid-models'
  | 'parse'
  | 'read'
  | 'write-failed'
  | 'verify-failed'

export type CustomProviderSaveResult =
  | { ok: true; verified: boolean; providerId?: string }
  | { ok: false; error: CustomProviderError; detail?: string }

export type CustomProviderDeleteResult = { ok: boolean; error?: 'parse' | 'read' | 'write-failed' }

/**
 * A model pi can actually use (credentials present), as returned by the RPC
 * `get_available_models` command — only the fields the GUI needs.
 */
export interface PiModel {
  id: string
  name: string
  provider: string
  reasoning: boolean
}

/** API-key providers pi supports (providers.md), shown in Settings. */
export const PI_PROVIDERS: { id: string; label: string }[] = [
  { id: 'anthropic', label: 'Anthropic' },
  { id: 'openai', label: 'OpenAI' },
  { id: 'google', label: 'Google Gemini' },
  { id: 'deepseek', label: 'DeepSeek' },
  { id: 'kimi-coding', label: 'Kimi For Coding' },
  { id: 'minimax', label: 'MiniMax' },
  { id: 'minimax-cn', label: 'MiniMax (China)' },
  { id: 'zai', label: 'ZAI Coding Plan' },
  { id: 'zai-coding-cn', label: 'ZAI Coding (China)' },
  { id: 'openrouter', label: 'OpenRouter' },
  { id: 'xai', label: 'xAI' },
  { id: 'groq', label: 'Groq' },
  { id: 'mistral', label: 'Mistral' },
  { id: 'cerebras', label: 'Cerebras' },
  { id: 'nvidia', label: 'NVIDIA NIM' },
  { id: 'together', label: 'Together AI' },
  { id: 'fireworks', label: 'Fireworks' },
  { id: 'huggingface', label: 'Hugging Face' },
  { id: 'vercel-ai-gateway', label: 'Vercel AI Gateway' },
  { id: 'azure-openai-responses', label: 'Azure OpenAI' },
  { id: 'opencode', label: 'OpenCode Zen' },
  { id: 'opencode-go', label: 'OpenCode Go' },
  { id: 'ant-ling', label: 'Ant Ling' },
  { id: 'xiaomi', label: 'Xiaomi MiMo' },
  { id: 'cloudflare-ai-gateway', label: 'Cloudflare AI Gateway' },
  { id: 'cloudflare-workers-ai', label: 'Cloudflare Workers AI' }
]

/**
 * Concrete session effort, including the session-scoped `off` setting.
 */
export type SessionThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** Current OMP also accepts per-turn auto classification over RPC and at spawn. */
export type SessionThinkingSelection = SessionThinkingLevel | 'auto'

/** Ordered session levels (least to most intensive). */
export const SESSION_THINKING_LEVELS: readonly SessionThinkingLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
]

/**
 * Config `defaultThinkingLevel` enum, verified against current Oh My Pi
 * 17.2.12 (`omp config set defaultThinkingLevel`): `auto` is valid and `off`
 * is NOT — the default is a reasoning-depth setting, not an on/off switch.
 * Exact accepted set: minimal, low, medium, high, xhigh, max, auto.
 */
export type DefaultThinkingLevel = 'auto' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** Ordered config default levels (auto first, then least to most intensive). */
export const DEFAULT_THINKING_LEVELS: readonly DefaultThinkingLevel[] = [
  'auto',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
]

// ---------------------------------------------------------------------------
// Runtime settings / auth / models (normalized; never upstream-internal schema)
// ---------------------------------------------------------------------------

/** Which runtime family the detected CLI belongs to. */
export type RuntimeProfile = 'current' | 'legacy'

export type CapabilityState = 'supported' | 'unsupported' | 'unknown'

/**
 * A login provider as the settings overview reports it: identity from the
 * CLI registry (`omp auth-broker list`), `authenticated` layered on from the
 * RPC probe (or the credential-filtered `omp models --json` fallback).
 */
export interface RuntimeProvider {
  id: string
  name: string
  available: boolean
  authenticated: boolean
}

/** A model as the runtime catalogs it (credential-filtered availability). */
export interface RuntimeModelInfo {
  input?: ModelInput[]
  provider: string
  id: string
  /** provider/id — the form config and set_model take. */
  selector: string
  name: string
  contextWindow?: number
  /** Published extended window. Effective context is reported separately by the runtime. */
  maxContextWindow?: number
  maxTokens?: number
  reasoning: boolean
  /** Per-model supported thinking efforts, excluding Off. */
  thinking: string[]
  /** The runtime keeps thinking enabled on this model. */
  thinkingRequired?: boolean
  /** Provider endpoint metadata (catalog only) — used for live key checks. */
  baseUrl?: string
  api?: string
}

/** Runtime-resolved default model/thinking state (new sessions). */
export interface RuntimeModelState {
  /**
   * Default model selector, read from `modelRoles.default` (never
   * `enabledModels[0]`). '' = runtime automatic resolution.
   */
  defaultModel: string
  /** True when `modelRoles.default` is explicitly set; false = automatic. */
  defaultModelExplicit: boolean
  defaultThinkingLevel: string
}

export interface RuntimeCapabilities {
  providers: CapabilityState
  nativeLogin: CapabilityState
  logout: CapabilityState
  modelCatalog: CapabilityState
  defaultModelConfig: CapabilityState
  defaultThinkingConfig: CapabilityState
  machineSkillsConfig: CapabilityState
}

/**
 * Runtime-reported machine-skills toggle state. `unknown` covers a missing /
 * non-boolean read-back; it must never render as an explicit ON toggle.
 */
export type MachineSkillsState = 'enabled' | 'disabled' | 'unknown'

/** Settings-page overview: everything is runtime-reported, nothing assumed. */
export interface RuntimeOverview {
  profile: RuntimeProfile
  capabilities: RuntimeCapabilities
  providers: RuntimeProvider[]
  modelState: RuntimeModelState
  /**
   * `skills.enableAgentsUser` read-back as a truth value. Capability
   * (whether this OMP version exposes the key at all) lives separately in
   * `capabilities.machineSkillsConfig`.
   */
  machineSkillsState: MachineSkillsState
}

/**
 * Login flow state machine. Interactive prompts arrive as part of the state
 * (input/select/confirm); the renderer answers them via auth:answerLogin.
 */
export type LoginState =
  | { status: 'idle' }
  | { status: 'starting'; providerId: string }
  | {
      status: 'waiting_for_browser'
      providerId: string
      instructions?: string
      /** The URL the runtime asked to open (never auto-opened — user-initiated). */
      url?: string
      launchUrl?: string
    }
  | {
      status: 'waiting_for_input'
      providerId: string
      requestId: string
      title: string
      placeholder?: string
      timeoutMs?: number
    }
  | {
      status: 'waiting_for_select'
      providerId: string
      requestId: string
      title: string
      options: string[]
      timeoutMs?: number
    }
  | {
      status: 'waiting_for_confirm'
      providerId: string
      requestId: string
      title: string
      message?: string
      timeoutMs?: number
    }
  | { status: 'verifying'; providerId: string; message?: string }
  | { status: 'connected'; providerId: string }
  | { status: 'failed'; providerId: string; message: string }
  | { status: 'cancelled'; providerId: string }

/** Answer to a login prompt (mirrors the extension UI answer shapes). */
export type LoginAnswer = { value: string } | { confirmed: boolean } | { cancelled: true }

/** An image attached to a prompt/steer/follow_up RPC command. */
export interface PromptImage {
  type: 'image'
  /** base64-encoded image bytes */
  data: string
  mimeType: string
}

/** Visual class of a non-image attachment chip in the composer (persisted form). */
export type ComposerFileKind = 'folder' | 'archive' | 'file'

/** Draft-persisted form of an attachment chip: identity-free and structured. */
export interface ComposerDraftFile {
  path: string
  name: string
  isDirectory: boolean
  kind: ComposerFileKind
}

/**
 * Unsent composer state that belongs to one runtime session (or the
 * new-chat sentinel key — see composerDraft.ts). Shared with Main, which
 * validates the shape before persisting it to disk.
 */
export interface SessionComposerDraft {
  text: string
  images: PromptImage[]
  /** Optional so drafts written before attachment chips existed still load. */
  files?: ComposerDraftFile[]
}

/** Drafts keyed by runtime session id (plus the new-chat sentinel). */
export type ComposerDrafts = Record<string, SessionComposerDraft>

/** Each changed key replaces its draft. Null removes the persisted draft. */
export type ComposerDraftChanges = Record<string, SessionComposerDraft | null>

/**
 * Result of the image picker dialog: the image bytes as base64, or a
 * categorized failure. `null` means the user cancelled the dialog.
 */
export type SelectImageResult =
  | { ok: true; name: string; data: string; mimeType: string }
  | { ok: false; error: 'tooLarge' | 'notImage' | 'readFailed' }
  | null

/** How a prompt sent mid-stream is queued by pi. */
export type StreamingBehavior = 'steer' | 'followUp'

/**
 * A chat message as rendered by the GUI. Mirrors the renderer's MessageLike;
 * defined here so the main process can rebuild transcripts for resumed sessions.
 */
export interface ChatMessage {
  images?: Pick<PromptImage, 'data' | 'mimeType'>[]
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  replyKey?: string
  /** system messages only: 'info' renders neutral instead of the error style. */
  variant?: 'info'
  /** Thinking text of an assistant message (collapsible block in the UI). */
  thinking?: string
  /** Per-turn runtime model selector (`provider/id`) this user turn dispatched under. */
  runtimeModel?: string
  /** Per-turn session thinking level at dispatch. */
  runtimeThinking?: string
  /** Interaction kind of a user message: a steered message, or a normal prompt. */
  kind?: 'prompt' | 'steer'
  toolCall?: {
    tool: string
    input: unknown
    output?: unknown
    isError?: boolean
  }
}

/**
 * A persisted session exposed to the renderer through a Main-owned capability.
 *
 * `id` is opaque and bound to the requesting renderer plus its workspace
 * grant. Durable session-file paths and header cwd values intentionally never
 * cross this boundary.
 */
/** Read-only cross-project history row (no capability — metadata only). */
export interface HistorySessionRow {
  /** Session uuid from the file header, for dedupulation only. */
  uuid: string
  /** Persisted title record if the file has one, else the first user message. */
  title: string
  /** Session start time, epoch ms. */
  timestamp: number
  /** The cwd recorded in the session header (canonical real path or ''). */
  cwd: string
  /**
   * Present when Main's origin index ties this durable file to a Feishu chat
   * route or a scheduled task, so a restart-surviving row keeps its badge.
   */
  origin?: 'feishu' | 'task'
  importedFrom?: import('./sessionImport').SessionImportSource
}

export type MoveConversationResult =
  | { ok: true; row: HistorySessionRow; retiredSessionIds: string[] }
  | { ok: false; error: 'not-found' | 'conflict' | 'busy' | 'failed'; retiredSessionIds?: string[] }

export interface HistorySessionDescriptor {
  /** Opaque Main-issued capability id for resume/delete operations. */
  id: string
  /** Session uuid from the file header, for display/deduplication only. */
  uuid: string
  /** Persisted title record if the file has one, else the first user message. */
  title: string
  /** Session start time, epoch ms. */
  timestamp: number
  /** Same restart-stable origin marker as HistorySessionRow, when known. */
  origin?: 'feishu' | 'task'
  importedFrom?: import('./sessionImport').SessionImportSource
}

/**
 * Legacy three-tier tool access, still used by the current renderer UI.
 * Subset of PermissionMode — mirrored into it on write (see ipc.ts).
 */
export type ToolAccess = 'full' | 'no-bash' | 'readonly'

/**
 * Permission mode applied when a session is created:
 * 'full'/'no-bash'/'readonly' map to --exclude-tools; 'ask' leaves every tool
 * enabled and gates each call through the bundled approval extension.
 */
export type PermissionMode = 'full' | 'no-bash' | 'readonly' | 'ask'

/** Plugin source flavor. Legacy Pi derives this from settings.json; current OMP reports it natively. */
export type PackageSourceKind = 'npm' | 'git' | 'local' | 'marketplace'

/** The CLI profile that owns the plugin surface currently shown in the GUI. */
export type PackageManagerProfile = 'current' | 'legacy' | 'unavailable'

/** Native plugin operations that are actually available for the detected CLI. */
export interface PackageManagerCapabilities {
  profile: PackageManagerProfile
  /** Current OMP exposes native enable/disable commands for the active CLI. */
  canToggle: boolean
  /** Current OMP exposes native marketplace upgrades for the active CLI. */
  canUpdate: boolean
}

export type PackageScope = 'user' | 'project'

export interface PackageResource {
  type: 'extension' | 'skill' | 'prompt' | 'theme'
  name: string
}

export interface PackageInfo {
  /** Stable GUI row id. Legacy Pi uses its settings.json source verbatim. */
  source: string
  /** Native CLI target when the stable GUI row id is profile/scope-qualified. */
  commandSource?: string
  /** Current OMP marketplace install scope, when relevant. */
  scope?: PackageScope
  kind: PackageSourceKind
  name: string
  description?: string
  version?: string
  enabled: boolean
  /** Resolved install location (dir or single file); undefined if not found on disk. */
  path?: string
  resources: PackageResource[]
  /** Versioned npm specs and git refs are pinned; `pi update` skips them. */
  pinned: boolean
  /** Whether this individual plugin has a real update action in its owning CLI. */
  canUpdate?: boolean
}

/**
 * A package row exposed to the renderer through a short-lived Main-owned
 * capability. The id is the only valid input for a row mutation. Command
 * targets, install paths and scopes stay in Main because they can contain
 * private filesystem locations or credential-bearing URLs.
 */
export interface PackageDescriptor {
  /** Opaque, renderer-bound capability for one listed package row. */
  id: string
  kind: PackageSourceKind
  name: string
  description?: string
  version?: string
  enabled: boolean
  resources: PackageResource[]
  pinned: boolean
  /** Whether Main reports a real update operation for this row. */
  canUpdate?: boolean
  /**
   * A deliberately sanitized marketplace identity (for example
   * `npm:pkg` or `github:owner/repo`) used only to display an Installed
   * badge. It is never a CLI argument or a filesystem path.
   */
  marketplaceKey?: string
}

/**
 * One short-lived, Main-held local source selected for package installation.
 * The renderer sees a display label only; the canonical source remains in
 * Main until the user confirms installation through a native dialog.
 */
export interface PackageLocalSourceGrant {
  id: string
  purpose: 'package-local-install'
  name: string
  kind: 'file' | 'directory'
  createdAt: number
}

export interface PackageActionResult {
  ok: boolean
  log: string
}

// ---------------------------------------------------------------------------
export interface ComputerUseStatus {
  readiness: 'ready' | 'observation-ready' | 'permission-required' | 'screen-permission-required' | 'driver-unavailable' | 'not-available' | 'unsupported-platform'
  /** Windows can verify its driver and its window listing without requesting OS permissions. */
  windowsProbe?: { driverResponding: boolean; windowEnumeration: 'verified' | 'failed' | 'unknown' }
  /** Short, user-facing cause for anything that is not ready. */
  detail?: string
  /** Cua driver version inside the installed helper app. */
  version?: string
  /** Version shipped by the running build; newer than `version` means the helper can be updated. */
  latestVersion?: string
  accessibilityGranted?: boolean
  screenRecordingGranted?: boolean
  /** False when the fixed-identity helper app has not been installed yet. */
  helperInstalled?: boolean
  /**
   * True when the last readiness probe could not run (spawn/permission probe
   * failure). The grant flags stay undefined in that case — a probe failure is
   * not evidence that the user denied a permission.
   */
  permissionProbeFailed?: boolean
  /** Main-side loopback bridge is listening; tools can be offered to new sessions. */
  bridgeReady?: boolean
}

export type ComputerUsePermission = 'accessibility' | 'screen'

/**
 * Live Computer Use surface pushed from Main to the owning renderer while a
 * local turn holds computer input. Frames are bounded JPEG previews collected
 * for the user's eyes only — they are never fed back to the model.
 */
export type ComputerUsePhase = 'observing' | 'acting' | 'handed_off' | 'stopped' | 'completed' | 'failed'

/** The app/window/tab the agent is actually bound to (verified in Main). */
export interface ComputerUseTarget {
  kind: 'browser' | 'window'
  /** Product name for external apps; the in-app browser is labeled by the renderer. */
  appName: string
  /** Window title or page title, bounded and control-character free. */
  title: string
  /** Browser-only: hostname of the bound page; never the full URL. */
  site?: string
}

export type ComputerUseCursorPhase = 'locating' | 'dispatched' | 'failed' | 'unavailable'

/** Agent action indicator, positioned in the LATEST preview frame's pixels. */
export interface ComputerUseCursor {
  phase: ComputerUseCursorPhase
  action: string
  /** Present only when Main could prove a position on the current frame. */
  x?: number
  y?: number
  /** True when the position is unavailable; the UI shows the action name instead. */
  positionUnavailable?: boolean
  at: number
}

export interface ComputerUsePreview {
  /** Base64 JPEG bytes (no data: prefix). Absent until a frame exists. */
  data?: string
  width?: number
  height?: number
  capturedAt?: number
  /** Monotonic frame ordering inside one run. */
  seq?: number
  /** False once the run ended, was handed off, or capture failed. */
  live: boolean
  /** Precise user-facing reason when no live frame is available. */
  unavailable?: string
}

export interface ComputerUseState {
  sessionId: string
  /** Increments on every new trusted run; late events from older runs are dropped. */
  runEpoch: number
  /** Monotonic emission counter within one run. */
  seq: number
  phase: ComputerUsePhase
  target: ComputerUseTarget | null
  detail?: string
  preview: ComputerUsePreview
  cursor?: ComputerUseCursor
  /** Present while the user holds control of the target. */
  handoff?: { reason: string; instructions?: string; canContinue: boolean }
}

// Kimi Computer Use bridge — Kimi CU stays a separate, user-installed local
// runtime. These are deliberately status/configuration records only: raw
// executable paths, MCP traffic and desktop screenshots never cross preload.
// ---------------------------------------------------------------------------

export type KimiComputerUseReadiness =
  | 'ready'
  | 'not-installed'
  | 'unsupported-platform'
  | 'service-unavailable'
  | 'permission-required'
  | 'bridge-unreachable'
  | 'configuration-error'

export interface KimiComputerUseStatus {
  readiness: KimiComputerUseReadiness
  /** Kimi CU app bundle exists and is executable on this machine. */
  installed: boolean
  /** Its background XPC service answered the official status probe. */
  serviceRunning: boolean
  accessibilityGranted: boolean
  screenRecordingGranted: boolean
  /** OMP GUI's explicitly managed MCP registration is present and enabled. */
  configured: boolean
  /** A short-lived, read-only MCP initialize/tools-list probe succeeded. */
  bridgeReachable: boolean
  /** Number of MCP tools reported by the local runtime; no schemas leave Main. */
  toolCount: number
  version?: string
  /** Bounded, non-sensitive diagnostic appropriate for the renderer. */
  detail?: string
  /** Official documentation/install page; users install Kimi CU themselves. */
  downloadUrl: string
}

export interface KimiComputerUseMutationResult {
  ok: boolean
  status: KimiComputerUseStatus
  error?: string
}

// ---------------------------------------------------------------------------
// OMP GUI-managed handwritten plugins. The source tree lives under userData
// and only its opaque id/metadata/code cross preload; a renderer never chooses
// a filesystem path or invokes a runtime command directly.
// ---------------------------------------------------------------------------

export interface ManagedPluginDraft {
  id?: string
  name: string
  displayName?: string
  description: string
  version: string
  /** Contents of the generated package's extensions/index.ts file. */
  code: string
}

export interface ManagedPluginDescriptor {
  id: string
  name: string
  displayName?: string
  description: string
  version: string
  createdAt: number
  updatedAt: number
  /** The most recent successful OMP link/sync time, if any. */
  syncedAt?: number
  /** Bounded, redacted runtime error from the latest sync attempt. */
  lastSyncError?: string
}

export interface ManagedPluginDetail extends ManagedPluginDescriptor {
  code: string
}

export type ManagedPluginSaveResult =
  | { ok: true; plugin: ManagedPluginDetail }
  | { ok: false; error: string }

export type ManagedPluginActionResult =
  | { ok: true; plugin?: ManagedPluginDescriptor; log: string }
  | { ok: false; error: string; log: string }

/** Category buckets used by the curated marketplace list. */
export type CuratedPackageCategory = 'web' | 'mcp' | 'agents' | 'quality' | 'safety' | 'productivity'

/** A hand-picked GitHub-hosted pi package featured in the marketplace. */
export interface CuratedPackageInfo {
  name: string
  /** GitHub `owner/repo`; installed via `git:github.com/<repo>`. */
  repo: string
  description: string
  category: CuratedPackageCategory
}

/** A pi package found on the npm registry (community/curated lists). */
export interface CommunityPackageInfo {
  name: string
  description: string
  version: string
  /** GitHub `owner/repo` when the package installs from git instead of npm. */
  repo?: string
  category?: CuratedPackageCategory
}

/** Extension skeleton offered by the plugin scaffold form. */
export type PluginTemplate = 'blank' | 'command' | 'tool-guard'

/** Main-internal scaffold spec after a DirectoryGrant has been resolved. */
export interface PluginScaffoldSpec {
  name: string
  displayName?: string
  description: string
  version: string
  author?: string
  /** Existing parent directory; the package is created in <parentDir>/<name>. */
  parentDir: string
  extension: boolean
  skill: boolean
  prompt: boolean
  template: PluginTemplate
}

/**
 * Renderer-facing plugin scaffold request. Unlike PluginScaffoldSpec it never
 * carries a filesystem path: Main resolves parentGrantId to the selected
 * directory after validation.
 */
export interface PluginScaffoldRequest {
  name: string
  displayName?: string
  description: string
  version: string
  author?: string
  parentGrantId: string
  extension: boolean
  skill: boolean
  prompt: boolean
  template: PluginTemplate
}

/** Stable error codes from plugin scaffolding; the renderer maps them to i18n. */
export type PluginScaffoldError =
  | 'invalid-spec'
  | 'invalid-grant'
  | 'invalid-name'
  | 'invalid-version'
  | 'no-resources'
  | 'dir-missing'
  | 'unsafe-path'
  | 'dir-not-empty'
  | 'write-failed'

/**
 * Opaque Main-held handle for the directory produced by a successful
 * scaffold. Its canonical path never crosses into the renderer; install and
 * reveal each take this id and resolve it in Main.
 */
export interface PluginScaffoldOutput {
  id: string
  name: string
  createdAt: number
}

/** Main-internal filesystem result; not exposed over preload. */
export type PluginScaffoldInternalResult =
  | { ok: true; dir: string; files: string[] }
  | { ok: false; error: PluginScaffoldError; detail?: string }

/** Renderer-facing result — deliberately contains no absolute path. */
export type PluginScaffoldResult =
  | { ok: true; output: PluginScaffoldOutput; files: string[] }
  | { ok: false; error: PluginScaffoldError; detail?: string }

// ---------------------------------------------------------------------------
// Kanban boards v2 — local-only widget-grid dashboards, persisted under
// userData/kanban-boards.json (v1 column/card files are migrated on read,
// see migrateBoard in shared/boards.ts).
// ---------------------------------------------------------------------------

export type WidgetType =
  | 'clock'
  | 'note'
  | 'counter'
  | 'fb-reading'
  | 'fb-reading-summary'
  | 'fb-report-reading'
  | 'google-report-reading'
  | 'tt-reading'
  | 'meta-reading'
  | 'reading-snapshot'
  | 'reading-module'
  | 'gauge'
  | 'chart-line'
  | 'chart-bar'
  | 'table'
  | 'funnel'
  | 'analysis'
  | 'todo'
  | 'link'
  | 'file'

export interface BoardWidgetLayout {
  /** Grid units on a 12-column grid: x 0-11, w 1-12 (x + w ≤ 12), h 1-20, y ≥ 0. */
  x: number
  y: number
  w: number
  h: number
}

/**
 * Deliberately bounded visual controls for a widget. They provide a rich
 * appearance surface without persisting arbitrary CSS (which would make the
 * local board file an unsafe renderer input).
 */
export interface BoardWidgetStyle {
  /** Six-digit hex colors selected in the appearance panel. */
  accent?: string
  surface?: string
  text?: string
  border?: string
  /** Pixel values, clamped by shared board validation. */
  radius?: number
  padding?: number
  titleAlign?: 'left' | 'center' | 'right'
  shadow?: 'none' | 'soft' | 'strong'
}

/** Canvas-level appearance, shared by all widgets on a board. */
export interface BoardStyle {
  background?: string
  grid?: 'none' | 'dots' | 'lines'
}

export interface BoardWidget {
  id: string
  type: WidgetType
  title: string
  layout: BoardWidgetLayout
  /** Type-specific settings, whitelisted per widget type (see shared/boards). */
  config: Record<string, unknown>
  /** Optional bounded appearance overrides; see BoardWidgetStyle. */
  style?: BoardWidgetStyle
  /** Omitted follows the report; absolute dates still use live queries. */
  dateScope?: import('./boardWindows').BoardWidgetDateScope
}

/**
 * Board-level master scope for reading modules: a shared date window and
 * metric set. Absent on legacy boards — it only materializes when the user
 * first sets it from the board toolbar, which is also what unifies every
 * reading module onto it. Modules that diverge carry `independent` in their
 * own config until the next master adjustment re-unifies them.
 */
export interface BoardMasterScope {
  range: 'yesterday' | 'today' | 'last3' | 'last7' | 'last30'
  metrics: string[]
}

export interface KanbanBoard {
  id: string
  name: string
  description?: string
  widgets: BoardWidget[]
  /** Optional canvas appearance, stored separately from widget data. */
  style?: BoardStyle
  /** Optional master date+metric scope governing the reading modules. */
  masterScope?: BoardMasterScope
  /** Gaps in the last saved draft when its verified subset was published. */
  partialDelivery?: { missing: string[]; issues: string[] }
  /** Locked boards refuse deletion until unlocked from the board tab. */
  locked?: boolean
  createdAt: number
  updatedAt: number
}

/** Narrow chat → board mutation: Main appends one note to the latest board. */
export interface BoardNoteAppendRequest {
  boardId: string
  title: string
  text: string
}

export type BoardNoteAppendResult =
  | { ok: true; board: KanbanBoard }
  | {
      ok: false
      error: 'invalid-request' | 'not-found' | 'board-full' | 'board-store-unreadable' | 'write-failed'
    }

// ---------------------------------------------------------------------------
// Board design (userData/board-design.md) — a line-based, strictly bounded
// markdown document supplying appearance DEFAULTS for every board. A widget's
// own style overrides the design; fields the design omits fall back to the
// built-in defaults. Parse/validate lives in shared/boardDesign.ts and reuses
// the BoardStyle / BoardWidgetStyle validators, so the value domain here is
// exactly the no-arbitrary-CSS token model above.
// ---------------------------------------------------------------------------

export interface BoardDesignSpec {
  board: BoardStyle
  widget: BoardWidgetStyle
}

/** One parse finding; `error` findings block a save, `warning` ones do not. */
export interface BoardDesignIssue {
  level: 'error' | 'warning'
  /** 1-based line in the markdown source. */
  line: number
  message: string
}

/** Read payload: file contents plus their parsed meaning. */
export interface BoardDesignDocument {
  path: string
  markdown: string
  spec: BoardDesignSpec
  issues: BoardDesignIssue[]
}

export type BoardDesignSaveResult =
  | { ok: true; spec: BoardDesignSpec; issues: BoardDesignIssue[] }
  | { ok: false; error: 'invalid-request' | 'invalid-design' | 'write-failed'; issues: BoardDesignIssue[] }

/** Push payload after the design file changes on disk (any source). */
export interface BoardDesignChange {
  spec: BoardDesignSpec
  issues: BoardDesignIssue[]
}

// ---------------------------------------------------------------------------
// Board cards proposal (```board-cards fences in chat) — a versioned JSON
// protocol by which the agent PROPOSES data cards; nothing reaches a board
// until the person clicks Apply and Main re-parses + re-validates the raw
// fence text (same trust direction as the board-design protocol). Parse and
// validate live in shared/boardCards.ts; the value domain is deliberately
// bounded and maps onto existing board widget types.
// ---------------------------------------------------------------------------

/** One parse/apply finding; `error` blocks applying, `warning` does not. */
export interface BoardCardsIssue {
  level: 'error' | 'warning'
  /** 0-based index of the offending card in the proposed array (null = envelope). */
  card: number | null
  message: string
}

/** A live-file card: bound to a workspace-relative path (.png/.jpg/.html). */
export type BoardCardsCard =
  | {
      type: 'metric'
      title: string
      value: number
      unit?: string
      delta?: number
      deltaLabel?: string
    }
  | { type: 'list'; title: string; items: string[] }
  | { type: 'note'; title: string; text: string }
  | { type: 'file'; title: string; /** Workspace-relative path, re-validated in Main against the grant. */ filePath: string }

export interface BoardCardsProposal {
  version: 1
  cards: BoardCardsCard[]
}

export type BoardCardsParseResult =
  | { ok: true; proposal: BoardCardsProposal; issues: BoardCardsIssue[] }
  | { ok: false; issues: BoardCardsIssue[] }

/** Renderer → Main apply request. `raw` is the untouched fence text. */
export interface BoardCardsApplyRequest {
  boardId: string
  /** The raw ```board-cards fence body; Main re-parses it — renderer
   * structures are never trusted. */
  raw: string
  /** Required when the proposal contains file cards: Main resolves them
   * against this workspace grant and never reads outside it. */
  workspaceGrantId?: string
}

export type BoardCardsApplyResult =
  | { ok: true; board: KanbanBoard; widgetIds: string[]; issues: BoardCardsIssue[] }
  | {
      ok: false
      error:
        | 'invalid-request'
        | 'invalid-proposal'
        | 'not-found'
        | 'board-full'
        | 'board-store-unreadable'
        | 'no-workspace'
        | 'write-failed'
      issues: BoardCardsIssue[]
    }

/** Renderer → Main read request for a file widget's bound content. The path
 * itself is resolved from the persisted board, not from this payload. */
export interface BoardWidgetFileReadRequest {
  boardId: string
  widgetId: string
  /** Active workspace grant whose root the bound path resolves against. */
  workspaceGrantId: string
}

export type BoardWidgetFileReadResult =
  | { ok: true; kind: 'image'; dataUrl: string; mtime: number }
  | { ok: true; kind: 'html'; html: string; mtime: number }
  | {
      ok: false
      error:
        | 'invalid-request'
        | 'no-workspace'
        | 'not-found'
        | 'no-file'
        | 'outside-workspace'
        | 'unsupported-type'
        | 'too-large'
        | 'read-failed'
    }

/** Native picker outcome for binding a workspace file to a file widget.
 * The renderer only ever sees a workspace-relative path (it can already
 * enumerate those through the workspace grant); Main re-validates every read. */
export type BoardWidgetFilePickResult =
  | { ok: true; name: string; relativePath: string }
  | { ok: false; error: 'no-workspace' | 'outside-workspace' | 'unsupported-type' }

/** Push payload after a bound file-widget file changes on disk. */
export interface BoardFileChange {
  boardId: string
  widgetId: string
  mtime: number
}

// ---------------------------------------------------------------------------
// Office edit proposal (```office-edit fences in chat) — the workbook sibling
// of the board-cards protocol: the agent PROPOSES bounded cell edits for the
// workbook open in the Office panel; the chat UI renders them as a preview
// card, and only an explicit user confirmation (chat handoff → panel Apply)
// writes values into the renderer's in-memory Univer instance. Nothing here
// touches the filesystem — persistence still flows exclusively through the
// user's own open/save-as FileGrants. Parsing lives in shared/officeEdit.ts.
// ---------------------------------------------------------------------------

/** One proposed cell edit after validation. `value` is deliberately limited
 * to Univer's plain `CellValue` scalar domain (string/number/boolean). */
export interface OfficeEditCell {
  /** Target sheet name (exact match against the open workbook). */
  sheet: string
  /** A1-style cell reference (e.g. "B2"), already format-validated. */
  cell: string
  /** Plain scalar value. Strings starting with "=" are rejected at parse
   * time so a proposal can never smuggle a formula into the sheet. */
  value: string | number | boolean
}

export interface OfficeEditProposal {
  version: 1
  edits: OfficeEditCell[]
  /** Optional human-readable reason; shown in the preview and confirm bar. */
  note?: string
}

/** One parse finding; `error` blocks applying, `warning` does not. */
export interface OfficeEditIssue {
  level: 'error' | 'warning'
  /** 0-based index of the offending edit in the proposed array (null = envelope). */
  edit: number | null
  message: string
}

export type OfficeEditParseResult =
  | { ok: true; proposal: OfficeEditProposal; issues: OfficeEditIssue[] }
  | { ok: false; issues: OfficeEditIssue[] }

// ---------------------------------------------------------------------------
// SKILL 目录 — a flat userData/skills folder the team fills with self-made,
// self-contained assets: Markdown playbooks / prompt docs and single-file
// HTML tools. Files are data only. Markdown renders through the app's
// sandboxed renderer; HTML is served read-only over loopback for the
// hardened browser panel. The file basename doubles as the id, validated by
// isValidSkillId, so no path component ever crosses the IPC boundary.
// ---------------------------------------------------------------------------

export type SkillKind = 'markdown' | 'html'

export interface SkillEntry {
  /** The sanitized basename inside the skills folder (also the id). */
  id: string
  kind: SkillKind
  /** Display name: front-matter `name`, else the file stem. */
  name: string
  /** Optional front-matter `author`. */
  author: string
  /** Front-matter `description` or the first meaningful line. */
  description: string
  sizeBytes: number
  updatedAtMillis: number
}

export type SkillListResult =
  | { ok: true; entries: SkillEntry[] }
  | { ok: false; error: 'skills-unreadable' }

/** A skill shipped inside an installed toolkit/plugin package. Read-only for
 * the GUI (no delete/import) — the package owns it; the library page shows
 * it alongside personal entries and can copy its invocation prompt. */
export interface BundledSkillEntry {
  /** `${packageName}/${skillStem}` — built Main-side, never a renderer path. */
  id: string
  name: string
  description: string
  /** Owning package name (e.g. toushou-material-research). */
  packageName: string
  /** SKILL.md body for the in-page viewer. */
  content: string
  /** Ready-to-paste invocation: the package's matching prompts/<stem>.md when
   * it declares one, else the full SOP wrapped as a chat message. */
  prompt: string
}

export type SkillBundledListResult =
  | { ok: true; entries: BundledSkillEntry[] }
  | { ok: false; error: 'unavailable' }

export type SkillReadResult =
  | { ok: true; entry: SkillEntry; content: string }
  | { ok: false; error: 'invalid-request' | 'not-found' | 'too-large' | 'read-failed' }

export type SkillDeleteResult =
  | { ok: true }
  | { ok: false; error: 'invalid-request' | 'not-found' | 'delete-failed' }

export type SkillImportResult =
  | { ok: true; entry: SkillEntry }
  | { ok: false; error: 'invalid-path' | 'invalid-file' | 'too-large' | 'library-full' | 'write-failed' }

export type SkillOpenHtmlResult =
  | { ok: true; url: string }
  | { ok: false; error: 'invalid-request' | 'not-found' | 'server-failed' }

// ---------------------------------------------------------------------------
// SKILL 目录 — GitHub import. The renderer supplies only a URL (parsed and
// re-validated in shared/skillsGithub.ts); all network fetching happens in
// Main against fixed github.com/raw.githubusercontent.com hosts.
// ---------------------------------------------------------------------------

export interface GithubSkillSource {
  kind: 'repo' | 'file'
  owner: string
  repo: string
  /** Branch/tag. Resolved from the API for repo links; from the URL for files. */
  ref: string
}

export interface GithubSkillFile {
  path: string
  kind: SkillKind
  sizeBytes: number
  /** True when auto-recognition thinks this is a real skill/tool (pre-checked). */
  recommended: boolean
  /** Why a file is not recommended: repo docs or a nested page of a multi-file site. */
  reason?: 'doc' | 'nested'
}

export type SkillGithubPreviewResult =
  | { ok: true; source: GithubSkillSource; files: GithubSkillFile[] }
  | {
      ok: false
      error:
        | 'invalid-url'
        | 'repo-not-found'
        | 'rate-limited'
        | 'network-failed'
        | 'no-files'
    }

export interface GithubSkillImportRequest {
  source: GithubSkillSource
  paths: string[]
}

export type SkillGithubImportResult =
  | {
      ok: true
      imported: SkillEntry[]
      skipped: { path: string; reason: 'too-large' | 'fetch-failed' | 'invalid-file' }[]
    }
  | { ok: false; error: 'invalid-request' | 'rate-limited' | 'network-failed' }

// ---------------------------------------------------------------------------
// Board datasets — imported ad-backend CSV/XLSX exports that counter/chart
// widgets can bind to. Persisted under userData/board-datasets.json; parsing
// and aggregation live in shared/datasets.ts.
// ---------------------------------------------------------------------------

export interface BoardDatasetColumn {
  name: string
  type: 'number' | 'date' | 'text'
}

export interface BoardDataset {
  id: string
  name: string
  columns: BoardDatasetColumn[]
  /** Parsed values; number columns hold numbers, everything else strings. */
  rows: (string | number)[][]
  createdAt: number
  /** Verified row or column limits cut this import short. */
  truncated?: true
  /** Last successful write (pull/refresh/import). The board header shows this
   *  as the data's actual freshness — one honest timestamp instead of
   *  new-vs-backup guessing games. Absent on datasets written by older builds. */
  refreshedAt?: number
  /** Query status and the exact period represented by an AppsFlyer dataset. */
  appsflyer?: import('./appsflyerDataset').AppsFlyerDatasetState
}

export type Language = 'zh' | 'en'

/** Sidebar session-list ordering preference. */
export type SessionSortOrder = 'recent' | 'name' | 'manual'

export interface RecentChatPreferences {
  model: string | null
  thinking: SessionThinkingSelection | null
}

export interface AppSettings {
  recentChatPreferences: RecentChatPreferences
  autoCompactThresholdPercent: number
  /** Settings-file schema version; bumped only when a migration is required. */
  schemaVersion: number
  theme: 'dark' | 'light'
  language: Language
  windowWidth: number
  windowHeight: number
  recentProjects: string[]
  setupComplete: boolean
  /** Legacy three-tier setting kept for the current renderer UI. */
  toolAccess: ToolAccess
  /** Effective per-session permission mode; supersedes toolAccess. */
  permissionMode: PermissionMode
  /** Load machine-local ~/.agents/skills into sessions (default off — they belong to other agents). */
  machineSkills: boolean
  /** Desktop notification when an agent turn finishes while the window is unfocused. */
  notifications: boolean
  /** Show a preview of the assistant response in turn-finished notifications. */
  notificationPreviews: boolean
  /** Let the composer's send control follow a nearby mouse pointer. */
  composerSendMagnetism: boolean
  /** 思维链展示策略：模型思考时自动展开推理内容（默认开）。 */
  thinkingAutoExpand: boolean
  /** 思维链折叠时机：本轮结束即折（默认）或保留到下一条用户消息。 */
  thinkingCollapseTiming: 'on-complete' | 'until-next-input'
  /** Sidebar: sessions pinned to the top of the list. */
  pinnedSessionIds: string[]
  /** Sidebar: sessions folded away into the archived group. */
  archivedSessionIds: string[]
  /**
   * Conversations locked against deletion (durable uuids). Main refuses
   * every delete path for a locked uuid — the sidebar row only mirrors the
   * state; the enforcement is server-side of the renderer.
   */
  lockedSessionIds: string[]
  /** Enable the assistant's use of long-term memory. */
  memoryEnabled: boolean
  /**
   * 长期记忆的存储根目录；空串 = 默认（userData/memory）。自定义目录由
   * 用户在设置页指定，切换时 Main 负责迁移既有记忆文件。
   */
  memoryStoragePath: string
  /** 主题来源：manual = 用户手动选深/浅；system = 跟随系统深浅色实时切换。 */
  themeSource: 'manual' | 'system'
  /** Sidebar: session list ordering (durable uuids or live ids for archives). */
  /** Sidebar filing only. The workspace and transcript stay with the original session. */
  sidebarSessionProjects: Record<string, string>
  sidebarProjectOrder: string[]
  sidebarSessionOrder: string[]
  sessionSort: SessionSortOrder
  /** Sidebar: last drag-chosen width in px; the renderer clamps it on read. */
  sidebarWidth: number
  /** Managed links. version is also a compatibility stamp for older apps. */
  bundledPackages: Record<string, { version: string; userRemoved: boolean; manifestVersion?: string; resourcePath?: string }>
  /** Experimental one-click Feishu PersonalAgent registration. */
  feishuExperimentalPersonalAgentRegistration: boolean
  /** Show developer chrome in the chat header (Git branch chip). Default off. */
  showDevChrome: boolean
  /** Chrome 桥总开关：关闭时停止命名管道监听并拒绝一切桥接动作。 */
  chromeBridgeEnabled: boolean
  /** Chrome 桥站点白名单（空数组 = 不启用白名单）。 */
  chromeBridgeAllowedHosts: string[]
  /** Chrome 桥站点黑名单（优先于白名单）。 */
  chromeBridgeBlockedHosts: string[]
  /** User-defined scheduled task definitions. */
  scheduledTasks: ScheduledTask[]
  /**
   * TikTok 报表自动刷新开关（TikTokRefreshService 每 30 分钟拉一次并覆写
   * "TikTok 报表" 数据集）。与 prompt 式定时任务无关，只是这一个轻量开关。
   */
  tiktokAutoRefresh: boolean
  /**
   * Durable session titles keyed by omp session-file path. omp flushes its
   * own title line late (if at all), so renames and first-message auto
   * names are persisted here and overlaid onto history scans.
   */
  sessionTitles: Record<string, string>
  sessionTitleMetadata: Record<string, SessionTitleMetadata>
  /**
   * 会话设定（学 kimi 的会话设定）：用户为某个对话手写的长期指令，
   * 按 sessionId 存储。保存时作为一条设定消息发给模型（写入会话历史，
   * resume 后模型依然可见），同时留存于此供编辑和恢复。
   */
  sessionInstructions: Record<string, string>
}

// --- Scheduled tasks --------------------------------------------------------

export type TaskSchedule =
  | { type: 'daily'; time: string }          // "09:30"
  | { type: 'weekly'; dayOfWeek: number; time: string }  // 0=Sun .. 6=Sat
  | { type: 'weekdays'; time: string }       // Mon–Fri at time
  | { type: 'interval'; hours?: number; minutes?: number }  // every N hours, or every N minutes

/** One completed (or failed) firing of a task. */
export interface TaskRunEntry {
  /** Stable identity for this firing; survives renderer reloads and app restarts. */
  runId?: string
  /** Explicit lifecycle state. Older entries may omit it and are migrated on read. */
  status?: 'preparing' | 'running' | 'waiting_user' | 'blocked' | 'cancelled' | 'failed' | 'completed' | 'interrupted'
  startedAt: number
  finishedAt?: number
  /** Kept for compatibility with the v0.21 ledger; absent while a run is open. */
  outcome?: 'success' | 'failed'
  /** Machine-readable failure reason (spawn-stage or run-stage). */
  reason?: TaskFailureReason
  /** Runtime session id of this firing (navigation link). */
  sessionId?: string
  /** Opaque durable transcript identity, used to reopen a run after restart. */
  historyUuid?: string
  /** Human-readable recovery action, never a substitute for the machine state. */
  recovery?: string
  /** Recipient frozen at run start, never inferred from later task edits. */
  feishuChatId?: string
  /** Feishu delivery choice frozen with the run. */
  feishuDeliveryRequested?: boolean
  /** Delivery is separate from the task's execution outcome. */
  delivery?: { status: 'sending' | 'sent' | 'failed' | 'unknown'; error?: string; attemptedAt: number }
}

export interface TaskFeishuTarget {
  chatId: string
  chatType: 'p2p' | 'group'
  updatedAt: number
  /** Group name returned by the existing Feishu connection, when available. */
  name?: string
}

export type TaskFailureReason =
  | 'engine-unavailable'
  | 'spawn-failed'
  | 'threw'
  | 'run-error'
  | 'timeout'
  | 'cancelled'
  | 'interrupted'
  | 'skill-unavailable'
  | 'project-unavailable'

export interface ScheduledTask {
  id: string
  name: string
  prompt: string
  /** Workspace real path this task runs in. */
  cwd: string
  schedule: TaskSchedule
  enabled: boolean
  createdAt: number
  lastRunAt?: number
  notifyOnComplete: boolean
  /**
   * Where the completion notice lands: the OS notification center (default)
   * or the explicitly selected Feishu chat.
   */
  notifyChannel?: 'system' | 'feishu'
  /** Fixed destination. Legacy tasks may lack a destination and must not auto-send. */
  feishuChatId?: string
  /** Consecutive execution failures; resets after success or manual re-enable. */
  consecutiveFailures?: number
  /** Machine-readable reason of the last failure (diagnostics only). */
  lastFailureReason?: string
  /** Runtime id of the most recent firing's session (navigation link). */
  lastRunSessionId?: string
  /** Stable id of the most recent firing. */
  lastRunId?: string
  /** Durable lifecycle projection for the most recent firing. */
  lastRunStatus?: TaskRunEntry['status']
  /** Recent run ledger, engine-owned, newest first, capped. */
  runs?: TaskRunEntry[]
  /**
   * Optional skill injected as the firing session's system prompt — the
   * playbook is the single source of truth shared with interactive runs.
   */
  skillId?: string
  /**
   * Unattended sessions default to the workspace's global permission mode;
   * 'readonly' opts a task down to read-only execution.
   */
  permissionMode?: 'default' | 'readonly'
  /**
   * Reuse mode: firings resume the previous run's session instead of opening
   * a new conversation, so a recurring "refresh then report" task keeps one
   * context. The user can reset it at any time (UI control or a message in
   * the task's own conversation); the next firing then opens fresh. The
   * engine clears this automatically when the previous session is gone.
   */
  reuseSession?: boolean
  /** Durable transcript file the next reuse firing resumes from. Engine-owned. */
  reuseSessionFile?: string
}

// --- Project knowledge -------------------------------------------------------

export interface ProjectKnowledgeInfo {
  /** Workspace real path. */
  cwd: string
  /** True when 投手.md exists in the project root. */
  exists: boolean
  /** File content (only when exists), truncated for sidebar display. */
  excerpt?: string
}

export type InstallStatus =
  | { type: 'idle' }
  | { type: 'downloading'; progress: number; message: string }
  | { type: 'installing'; message: string; stage?: 'checking' | 'verifying' | 'preparing' }
  | { type: 'success' }
  | { type: 'error'; message: string }

export type ReadFileResult =
  | { ok: true; content: string }
  | { ok: false; error: string }

export const DEFAULT_SETTINGS: AppSettings = {
  recentChatPreferences: { model: null, thinking: null },
  autoCompactThresholdPercent: AUTO_COMPACT_THRESHOLD_DEFAULT,
  schemaVersion: 1,
  theme: 'light',
  language: 'en',
  windowWidth: 1280,
  windowHeight: 800,
  recentProjects: [],
  setupComplete: false,
  toolAccess: 'full',
  permissionMode: 'ask',
  machineSkills: false,
  notifications: true,
  notificationPreviews: false,
  composerSendMagnetism: true,
  thinkingAutoExpand: true,
  thinkingCollapseTiming: 'on-complete',
  pinnedSessionIds: [],
  archivedSessionIds: [],
  lockedSessionIds: [],
  sidebarSessionProjects: {},
  sidebarProjectOrder: [],
  sidebarSessionOrder: [],
  memoryEnabled: true,
  memoryStoragePath: '',
  themeSource: 'manual',
  sessionSort: 'recent',
  sidebarWidth: 240,
  bundledPackages: {},
  feishuExperimentalPersonalAgentRegistration: true,
  showDevChrome: false,
  chromeBridgeEnabled: false,
  chromeBridgeAllowedHosts: [],
  chromeBridgeBlockedHosts: [],
  scheduledTasks: [],
  tiktokAutoRefresh: false,
  sessionTitles: {},
  sessionInstructions: {},
  sessionTitleMetadata: {}
}

/** Snapshot of a live session, from the RPC get_state command. */
export interface SessionState {
  isStreaming: boolean
  isCompacting: boolean
  pendingMessageCount: number
  sessionId: string
  draftSessionUuid?: string
  sessionName?: string
  /** pi's on-disk session JSONL path. */
  sessionFile?: string
  messageCount: number
  thinkingLevel: string
  autoThinking?: boolean
  model?: unknown
  /** Thinking capabilities reported by the live model, when exposed by the runtime. */
  modelThinking?: { reasoning?: boolean; thinking: string[]; thinkingRequired?: boolean; effortsReported?: true }
  autoCompactionEnabled?: boolean
}

/**
 * What a stored checkpoint represents. `turn` snapshots are minted before an
 * agent turn dispatches and power the per-turn change chips; `pre-undo`
 * snapshots are minted by Main immediately before a restore overwrites the
 * worktree, which is what makes every undo reversible (redo). Optional on
 * disk: entries written before this field existed are `turn` checkpoints.
 */
export type CheckpointKind = 'turn' | 'pre-undo'

/** A git snapshot of the project worktree, taken before an agent turn. */
export interface CheckpointInfo {
  id: string
  sessionId: string
  /** Dangling commit sha holding the full tree (never referenced by a branch). */
  sha: string
  /** Untracked files present at checkpoint time (restore keeps these). */
  untracked: string[]
  promptPreview: string
  /** Index of the user message this checkpoint precedes. */
  msgIndex: number
  createdAt: number
  /** Absent (legacy store entries) means 'turn'. */
  kind?: CheckpointKind
}

/** Result of restoring a checkpoint (the worktree was rewound to it). */
export interface CheckpointRestoreResult {
  ok: boolean
  log: string
  /**
   * Checkpoint id of the snapshot Main took of the worktree immediately
   * before this restore — the redo target that makes an undo reversible.
   * Absent when no snapshot was possible (e.g. the project is no longer a
   * git repo) or the restore failed.
   */
  preUndoCheckpointId?: string
}

/** One path that differs between a checkpoint snapshot and the worktree now. */
export interface CheckpointDiffFile {
  path: string
  status: 'added' | 'modified' | 'deleted'
  /** null for binary files (and renames, where numstat paths don't line up) */
  additions: number | null
  deletions: number | null
}

/** Per-turn change summary: checkpoint snapshot vs the current worktree. */
export interface CheckpointDiff {
  files: CheckpointDiffFile[]
  additions: number
  deletions: number
}

export interface GitFileChange {
  path: string
  status: 'M' | 'A' | 'D' | 'untracked'
  /** null for binary files and untracked entries */
  additions: number | null
  deletions: number | null
}

export interface GitInfo {
  branch: string
  files: GitFileChange[]
  totalAdditions: number
  totalDeletions: number
}

/** Auto-update state machine, broadcast to the renderer on every change. */
export type UpdaterStatus =
  | { status: 'idle' }
  | { status: 'checking' }
  /** A check completed and found nothing newer. */
  | { status: 'none' }
  | { status: 'available'; version: string }
  | { status: 'downloading' }
  | { status: 'progress'; percent: number }
  | { status: 'downloaded'; version: string }
  | { status: 'error'; message: string; operation?: 'check' | 'download' | 'install' }
  /** Dev builds have no updater; returned by updaterCheck only. */
  | { status: 'dev' }

/**
 * In-app browser panel (a Main-owned WebContentsView layered over the
 * renderer). Bounds are CSS-pixel rectangles in window coordinates, mirrored
 * from a renderer placeholder element; Main revalidates every value.
 */
export interface BrowserPanelBounds {
  x: number
  y: number
  width: number
  height: number
}

/** Toolbar/navigation verbs the renderer may send to the browser panel. */
export type BrowserNavigateAction = 'back' | 'forward' | 'reload' | 'go'

/** Live state of the browser panel, pushed to the renderer on every change. */
export interface BrowserPanelState {
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
}

/**
 * A runtime extension's request to open an in-app panel (`open_panel`).
 * `browser` requires a validated http(s) `url`; `office` carries a bounded
 * `path` at the protocol boundary. Main resolves an office path to a
 * Main-minted FileGrant before broadcasting, so the renderer-facing payload
 * carries `office` (never the raw path).
 */
export interface PanelOpenRequest {
  panel: 'browser' | 'office'
  url?: string
  /** Board-refresh opens keep the current route instead of jumping home. */
  keepRoute?: boolean
  path?: string
  /** Renderer-facing office payload: one read grant + display basename. */
  office?: { grant: FileGrant; name: string }
}
