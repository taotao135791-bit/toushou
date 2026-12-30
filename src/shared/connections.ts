/** Public, secret-free connection contracts shared by Main and Renderer. */

export type ConnectionKind = 'mcp' | 'channel' | 'oauth' | 'native'

export type ConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'waiting_for_user'
  | 'connected'
  | 'degraded'
  | 'needs_attention'
  | 'failed'

export type FeishuConnectState =
  | 'idle'
  | 'starting_registration'
  | 'waiting_for_scan'
  | 'registration_confirmed'
  | 'storing_credentials'
  | 'configuring_app'
  | 'starting_channel'
  | 'probing'
  | 'connected'
  | 'degraded'
  | 'needs_admin_approval'
  | 'unsupported_registration'
  | 'failed'

export type LarkBrand = 'feishu' | 'lark'

export type FeishuCapability =
  | 'messaging'
  | 'search'
  | 'docs.read'
  | 'docs.write'
  | 'docs.media'
  | 'sheets.read'
  | 'sheets.write'
  | 'bitable.read'
  | 'bitable.write'
  | 'calendar.read'
  | 'calendar.write'
  | 'tasks'
  | 'drive'

/** Single source of truth for the OAuth scope of each capability and its
 * zh display name — the Feishu developer console searches by the raw scope,
 * while the connections page shows the zh label (permission-gap guidance). */
export const FEISHU_CAPABILITY_SCOPES: Record<
  Exclude<FeishuCapability, 'messaging'>,
  { scope: string; label: string }
> = {
  'docs.read': { scope: 'docx:document:readonly', label: '查看新版文档' },
  'docs.write': { scope: 'docx:document', label: '创建及编辑新版文档' },
  'docs.media': { scope: 'docs:document.media:upload', label: '上传并插入新版文档附件' },
  'sheets.read': { scope: 'sheets:spreadsheet:readonly', label: '查看、评论和导出电子表格' },
  'sheets.write': { scope: 'sheets:spreadsheet', label: '查看、评论、编辑和管理电子表格' },
  'bitable.read': { scope: 'bitable:app:readonly', label: '查看、评论和导出多维表格' },
  'bitable.write': { scope: 'bitable:app', label: '查看、评论、编辑和管理多维表格' },
  'calendar.read': { scope: 'calendar:calendar:readonly', label: '获取日历、日程及忙闲信息' },
  'calendar.write': { scope: 'calendar:calendar', label: '更新日历及日程信息' },
  tasks: { scope: 'task:task:readonly', label: '查看任务详情' },
  drive: { scope: 'drive:drive:readonly', label: '查看、评论和下载云空间中所有文件' },
  // /search/v2/message only accepts user_access_token with this scope; a
  // tenant-token call is rejected with an opaque 400 that agents then retry.
  search: { scope: 'search:message', label: '获取搜索结果中的消息' }
}

export interface ConnectionDefinition {
  id: string
  kind: ConnectionKind
  label: string
  description: string
  capabilities: FeishuCapability[] | string[]
}

export interface FeishuRegistrationView {
  verificationUri: string
  verificationUriComplete: string
  userCode?: string
  expiresAt: number
}

export interface FeishuConnectionSnapshot {
  definition: ConnectionDefinition
  status: ConnectionStatus
  state: FeishuConnectState
  connected: boolean
  /** Which flow a pending registration belongs to: 'repair' re-scans the
   * stored app in update mode to patch missing scopes. */
  registrationMode?: 'connect' | 'repair'
  appIdMasked?: string
  /** Feishu developer console → this app's permission page (for gap guidance). */
  consoleAuthUrl?: string
  tenantBrand?: LarkBrand
  botName?: string
  botOpenId?: string
  lastError?: string
  lastConnectedAt?: number
  lastMessageAt?: number
  lastReconnectAt?: number
  websocketState?: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed'
  authorizedCapabilities: FeishuCapability[]
}

export type FeishuConnectionResult =
  | { ok: true; snapshot: FeishuConnectionSnapshot; registration?: FeishuRegistrationView }
  | { ok: false; error: string; snapshot: FeishuConnectionSnapshot }

export interface FeishuOAuthAuthorizationView {
  verificationUri: string
  verificationUriComplete: string
  expiresAt: number
  /** 'all' 表示一次性申请全部可选权限。 */
  capability: FeishuCapability | 'all'
}

export type FeishuOAuthBeginResult =
  | { ok: true; authorization: FeishuOAuthAuthorizationView; snapshot: FeishuConnectionSnapshot }
  | { ok: false; error: string; snapshot: FeishuConnectionSnapshot }

export interface FeishuManualCredentials {
  appId: string
  appSecret: string
  brand: LarkBrand
}

export type FeishuDirectConnectionState = 'idle' | 'checking' | 'authorizing' | 'connected' | 'error'

export type FeishuDirectConnectionError =
  | 'node-unavailable'
  | 'node-too-old'
  | 'browser-unavailable'
  | 'login-timeout'
  | 'login-failed'
  | 'not-authorized'
  | 'skill-install-failed'
  | 'connection-failed'

/** Direct Feishu (feishu-direct) status. Never carries cookies, user ids or paths. */
export interface FeishuDirectConnectionSnapshot {
  definition: ConnectionDefinition
  state: FeishuDirectConnectionState
  status: ConnectionStatus
  connected: boolean
  /** A saved session file exists (may still be expired). */
  configured: boolean
  accountName?: string
  tenantName?: string
  lastConnectedAt?: number
  lastError?: FeishuDirectConnectionError
  nodeVersion?: string
  skillInstalled: boolean
}

export interface FeishuDirectConnectionResult {
  ok: boolean
  snapshot: FeishuDirectConnectionSnapshot
  error?: FeishuDirectConnectionError
}

export type DingTalkConnectionState = 'idle' | 'checking' | 'installing' | 'authorizing' | 'connected' | 'error'

export type DingTalkConnectionError =
  | 'cli-unavailable'
  | 'install-failed'
  | 'authorization-failed'
  | 'organization-access-required'
  | 'network'
  | 'not-authorized'
  | 'connection-failed'

export interface DingTalkConnectionSnapshot {
  definition: ConnectionDefinition
  state: DingTalkConnectionState
  status: ConnectionStatus
  configured: boolean
  cliInstalled: boolean
  accountName?: string
  organizationName?: string
  lastConnectedAt?: number
  lastError?: DingTalkConnectionError
}

export interface DingTalkConnectionResult {
  ok: boolean
  snapshot: DingTalkConnectionSnapshot
  error?: DingTalkConnectionError
}

export type DingTalkWriteRequest =
  | { action: 'create_document'; title: string; content?: string; folderId?: string }
  | { action: 'append_document'; documentId: string; content: string }
  | { action: 'workspace_write'; operation: string; args: Record<string, unknown> }

export type DingTalkToolRequest =
  | { action: 'search_messages' | 'search_documents'; query: string }
  | { action: 'read_document'; documentId: string }
  | { action: 'workspace_catalog'; service?: string; operation?: string; cursor?: number }
  | { action: 'workspace_read'; operation: string; args: Record<string, unknown> }
  | DingTalkWriteRequest

export type DingTalkToolError = 'not-connected' | 'invalid-input' | 'cli-unavailable' | 'organization-access-required' | 'not-authorized' | 'permission-denied' | 'network' | 'read-failed' | 'write-failed' | 'write-outcome-unknown' | 'write-forbidden' | 'cancelled'

export type DingTalkToolResult = { ok: true; data: unknown } | { ok: false; error: DingTalkToolError; nodeId?: string }

export interface FeishuToolRequest {
  action:
    | 'message_send'
    | 'message_reply'
    | 'message_read'
    | 'message_search'
    | 'doc_list'
    | 'doc_search'
    | 'doc_read'
    | 'doc_create'
    | 'doc_append'
    | 'doc_blocks'
    | 'doc_insert_blocks'
    | 'doc_update_block'
    | 'doc_delete_block'
    | 'doc_table_fill'
    | 'doc_file_attach'
    | 'sheets_read'
    | 'sheets_write'
    | 'sheets_create'
    | 'bitable_read'
    | 'bitable_upsert'
    | 'bitable_query'
    | 'doc_blocks'
    | 'doc_insert_blocks'
    | 'doc_table_fill'
    | 'doc_delete_block'
    | 'doc_file_attach'
    | 'doc_update_block'
  [key: string]: unknown
}

export interface FeishuToolResult {
  ok: boolean
  data?: unknown
  error?: string
  authorizationRequired?: FeishuCapability
}

/* ---------- TikTok Ads 官方 MCP 连接（投手侧 OAuth，写入运行时 mcp.json） ---------- */

/**
 * Renderer-facing projection of the TikTok Ads MCP connection. No secrets:
 * the bearer lives only in Main's encrypted envelope plus the runtime's own
 * mcp.json entry.
 */
export interface TikTokAdsConnectionSnapshot {
  definition: ConnectionDefinition
  status: ConnectionStatus
  connected: boolean
  lastError?: string
  lastConnectedAt?: number
  tokenExpiresAt?: number
  /** Present while waiting for the browser round-trip; lets the card offer a manual open. */
  authorizationUrl?: string
}

export const CHATGPT_PLUGINS_URL = 'https://chatgpt.com/plugins'
export const META_ADS_MCP_URL = 'https://mcp.facebook.com/ads'
export const META_ADS_TOKEN_HELP_URL = 'https://developers.facebook.com/tools/explorer/'
export type MetaAdsPluginSetupResult = 'ready-for-confirmation' | 'needs-user' | 'unavailable' | 'cancelled'

/** Official Meta Ads connection. Credentials remain in Main. */
export interface MetaAdsConnectionSnapshot {
  definition: ConnectionDefinition
  status: ConnectionStatus
  connected: boolean
  lastError?: string
  lastConnectedAt?: number
  tokenExpiresAt?: number
  authorizationUrl?: string
  source?: 'codex'
  accountCount?: number
  setup?: 'install' | 'update' | 'chatgpt' | 'meta' | 'meta_settings'
}

export interface MetaAdsTokenAccount {
  id: string
  name: string
  status?: string
  currency?: string
  timezoneName?: string
}

/** Meta Marketing API 直连（自有 Access Token，只读）。Token 只保存在 Main。 */
export interface MetaAdsTokenSnapshot {
  status: ConnectionStatus
  connected: boolean
  lastError?: string
  lastConnectedAt?: number
  accountCount: number
  accounts: MetaAdsTokenAccount[]
  selectedAccountId?: string
  source: 'api-token'
}

/** AppsFlyer official OAuth connection. Credentials remain in Main. */
export interface AppsFlyerConnectionSnapshot {
  definition: ConnectionDefinition
  status: ConnectionStatus
  connected: boolean
  lastError?: string
  lastConnectedAt?: number
  tokenExpiresAt?: number
  authorizationUrl?: string
  appCount?: number
}

/* ---------- Figma Dev Mode MCP 连接（本地端点，零凭据，只花代码 token） ---------- */

/**
 * Renderer-facing projection of the Figma Dev Mode MCP connection. The local
 * endpoint (127.0.0.1:3845, served by the Figma desktop app) carries no
 * credentials at all, so this snapshot has no secret-shaped fields by design.
 */
export interface FigmaConnectionSnapshot {
  definition: ConnectionDefinition
  status: ConnectionStatus
  connected: boolean
  /** Tools discovered on the last successful probe (e.g. use_figma et al). */
  toolCount?: number
  lastError?: string
  lastConnectedAt?: number
}

/* ---------- MCP 服务连接（投手作为配置管家写入运行时原生 mcp.json） ---------- */

export type McpTransport = 'http' | 'sse' | 'stdio'

/** 渲染层可见的 MCP 服务器条目（端点脱敏，令牌永不出主进程）。 */
export interface McpConnectionInfo {
  name: string
  transport: McpTransport
  endpointMasked: string
  /** true = 由投手连接页添加（可在此移除）；false = 用户手写，投手不碰。 */
  managed: boolean
  enabled: boolean
  preset?: 'jianying'
}

/** 添加输入：粘贴整段 JSON，或表单三件套（名称 + 地址 + 令牌）。 */
export interface McpAddInput {
  preset?: 'jianying'
  name?: string
  url?: string
  token?: string
  headerName?: string
  rawJson?: string
}

export type McpMutationResult = { ok: true; name: string } | { ok: false; error: string }

export interface McpTestOutcome {
  ok: boolean
  detail: string
}
