import { desktopCompactionPolicy } from '../../shared/compaction'
import { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { app } from 'electron'
import { CliInfo, Language, PermissionMode, SessionThinkingSelection } from '../../shared/types'
import { getStore } from '../store'
import { buildAgentArgs } from '../languageArgs'
import { executableSearchDirs } from './OmpCapabilities'
import { EnvMode, resolveSubprocessEnv } from './env'
import { spawnCommand } from '../command'
import { browserUseEnv } from '../browserUse'
import { chromeBridgeEnv } from '../chromeBridge'
import { computerUseEnv } from '../computerUseBridge'
import { feishuBridgeEnv } from '../integrations/feishu/feishuBridge'
import { defaultFeishuDirectPaths, feishuDirectAgentPrompt, feishuDirectBinDir } from '../integrations/feishuDirect/feishuDirectRuntime'
import { dingTalkBridgeEnv } from '../dingTalkBridge'
import { tasksBridgeEnv } from '../tasksBridge'
import { tiktokBridgeEnv } from '../tiktokBridge'
import { appsFlyerToolEnv } from '../appsflyerConnection'
import { adjustBridgeEnv } from '../integrations/adjust/adjustBridge'
import { bundledMediaToolDirectory } from '../mediaTools'
import { boardsBridgeEnv } from '../boardsBridge'
import { memoryBridgeEnv } from '../memoryBridge'
import { adsCopyBridgeEnv } from '../adsCopyBridge'
import { sessionTopicBridgeEnv } from '../sessionTopicBridge'

/**
 * Process assembly for `pi --mode rpc` sessions: CLI argument construction
 * (permission-mode flags, approval extension, session resume, language
 * steering), the spawn environment, per-session approval config files, and
 * the bounded stderr capture used for crash diagnostics.
 */

/** Path of the bundled per-tool approval extension shipped with the GUI. */
function approvalExtensionPath(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'omp-approval', 'index.ts')
    : path.join(app.getAppPath(), 'resources', 'omp-approval', 'index.ts')
}

function sessionTopicExtensionPath(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'session-topic', 'index.ts')
    : path.join(app.getAppPath(), 'resources', 'session-topic', 'index.ts')
}

export interface ApprovalConfig {
  mode: 'off' | 'writes' | 'all'
  locale?: 'zh' | 'en'
}

const contextPolicyPath = () => path.join(app.getPath('userData'), 'omp-context-policy.json')

export function writeContextPolicy(value: unknown): string {
  const file = contextPolicyPath()
  const content = JSON.stringify(desktopCompactionPolicy(value))
  if (existsSync(file) && readFileSync(file, 'utf8') === content) return file
  mkdirSync(path.dirname(file), { recursive: true })
  const temp = file + '.' + process.pid + '.tmp'
  writeFileSync(temp, content, { mode: 0o600 })
  renameSync(temp, file)
  return file
}

/** Per-session approval config file path (one per session — see below). */
export function approvalConfigPath(sessionId: string): string {
  return path.join(app.getPath('userData'), `omp-approval-config-${sessionId}.json`)
}

/**
 * Write the approval extension config for a new session. Each session gets
 * its own file so concurrently running sessions with different modes never
 * clobber each other; the extension re-reads it (mtime-cached) on every
 * tool call.
 */
export function writeApprovalConfig(sessionId: string, config: ApprovalConfig): string {
  const file = approvalConfigPath(sessionId)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(config, null, 2))
  return file
}

/** Drop a session's approval config file (already gone is fine). */
export function removeApprovalConfig(sessionId: string): void {
  try {
    unlinkSync(approvalConfigPath(sessionId))
  } catch {
    // already gone — fine
  }
}

/**
 * Map the permission mode to CLI flags plus an approval config:
 * - full:      every tool enabled, approval extension inert
 * - no-bash:   bash excluded, approval extension inert
 * - readonly:  bash/edit/write excluded, approval extension inert
 * - ask:       every tool enabled, extension asks before bash/edit/write
 */
export function resolvePermissionMode(mode: PermissionMode): {
  excludeTools: string | null
  approval: ApprovalConfig
} {
  switch (mode) {
    case 'no-bash':
      return { excludeTools: 'bash', approval: { mode: 'off' } }
    case 'readonly':
      return { excludeTools: 'bash,edit,write', approval: { mode: 'off' } }
    case 'ask':
      return { excludeTools: null, approval: { mode: 'writes', locale: getStore('language') } }
    case 'full':
    default:
      return { excludeTools: null, approval: { mode: 'off' } }
  }
}

/**
 * Current Oh My Pi dropped `--exclude-tools`; the equivalents are the
 * `--tools` allowlist and the native approval modes (`--approval-mode`).
 * Verified against omp 17.2.12 (docs/protocol-facts.md):
 * - always-ask auto-approves read-only tools, prompts for write+exec —
 *   that is exactly the GUI's 'ask' mode;
 * - yolo auto-approves everything — the GUI's 'full' mode (passed
 *   explicitly so a user's own config.yml cannot turn prompts on);
 * - tool tiers without an upstream approval equivalent go through the
 *   allowlist: no-bash drops every execution-tier tool (bash and python),
 *   readonly keeps navigation/inspection only. `task` is excluded from both
 *   (subagent tool inheritance is not verified) and `computer` stays off
 *   (upstream default).
 */
/**
 * omp 18.1 removed the `inspect_image` tool: its CLI now rejects any
 * --tools allowlist mentioning it with a usage error, which kills the
 * process before the RPC handshake (surfaced by the OMP latest canary
 * job). Keep the list valid across both runtime generations.
 */
const OMP_READONLY_TOOLS = ['read', 'grep', 'glob', 'lsp', 'web_search', 'todo']
const OMP_NO_BASH_TOOLS = [...OMP_READONLY_TOOLS, 'edit', 'write']

export interface CurrentPermissionPlan {
  tools?: string
  approvalMode?: 'always-ask' | 'write' | 'yolo'
}

export function resolvePermissionModeCurrent(mode: PermissionMode): CurrentPermissionPlan {
  switch (mode) {
    case 'no-bash':
      return { tools: OMP_NO_BASH_TOOLS.join(','), approvalMode: 'yolo' }
    case 'readonly':
      return { tools: OMP_READONLY_TOOLS.join(','), approvalMode: 'yolo' }
    case 'ask':
      return { approvalMode: 'always-ask' }
    case 'full':
    default:
      return { approvalMode: 'yolo' }
  }
}

export interface SpawnOptions {
  permissionMode: PermissionMode
  language: Language
  /** Persisted session file to resume (history panel). */
  resumeSessionPath?: string
  /** Trusted storage directory for a GUI history open. */
  resumeSessionDir?: string
  /** One-shot session-scoped model override (--model spawn arg). */
  modelSelector?: string
  /** One-shot session-scoped thinking override (--thinking spawn arg). */
  thinkingLevel?: SessionThinkingSelection
  /** One-shot session-scoped team-skill SOP appended to the system prompt. */
  skillSystemPrompt?: string
  /** `inherit` (production default) or `replace` (test isolation). */
  envMode?: EnvMode
}

export interface SpawnPlan {
  /** Resolved executable path (falls back to the bare command name). */
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  /** Side effect of planning: the config file written for this session. */
  approvalConfigFile: string
}

/**
 * Assemble everything needed to spawn a session process. Planning writes
 * the per-session approval config file as a side effect (the path goes into
 * the environment).
 */
export function planSpawn(sessionId: string, cli: CliInfo, opts: SpawnOptions): SpawnPlan {
  // pi loads installed packages (settings.json) and auto-discovered extension
  // dirs itself on startup; the GUI manages them through the Packages page.
  const args = ['--mode', 'rpc']
  // Host-owned metadata, independent of user package installation/removal.
  // This extension does not call a provider or gain workspace write access.
  const topicExtension = sessionTopicExtensionPath()
  if (existsSync(topicExtension)) args.push('-e', topicExtension)
  // Tool gating is profile-specific: legacy pi takes --exclude-tools plus the
  // bundled approval extension; current omp takes --tools / --approval-mode
  // (its native prompts arrive as ordinary extension_ui_request dialogs).
  const isCurrent = cli.command === 'omp'
  let contextPolicyFile: string | undefined
  let approval: ApprovalConfig = { mode: 'off' }
  if (isCurrent) {
    contextPolicyFile = writeContextPolicy(getStore('autoCompactThresholdPercent'))
    const contextExtension = app.isPackaged
      ? path.join(process.resourcesPath, 'context-policy', 'index.ts')
      : path.join(app.getAppPath(), 'resources', 'context-policy', 'index.ts')
    args.push('--config', contextPolicyFile)
    if (existsSync(contextExtension)) args.push('-e', contextExtension)
    const mediaHistory = app.isPackaged
      ? path.join(process.resourcesPath, 'chat-media-history', 'index.ts')
      : path.join(app.getAppPath(), 'resources', 'chat-media-history', 'index.ts')
    if (existsSync(mediaHistory)) args.push('-e', mediaHistory)
    const plan = resolvePermissionModeCurrent(opts.permissionMode)
    // Restricted runtime profiles keep their fixed tool allowlist.
    if (!plan.tools) {
      const mentionExtension = app.isPackaged
        ? path.join(process.resourcesPath, 'mcp-mention', 'index.ts')
        : path.join(app.getAppPath(), 'resources', 'mcp-mention', 'index.ts')
      if (existsSync(mentionExtension)) args.push('-e', mentionExtension)
    }
    if (plan.tools) args.push('--tools', plan.tools)
    if (plan.approvalMode) args.push('--approval-mode', plan.approvalMode)
  } else {
    const legacy = resolvePermissionMode(opts.permissionMode)
    approval = legacy.approval
    if (legacy.excludeTools) {
      args.push('--exclude-tools', legacy.excludeTools)
    }
    const approvalExtension = approvalExtensionPath()
    if (existsSync(approvalExtension)) {
      args.push('-e', approvalExtension)
    }
  }
  // Resume a persisted session file when requested (history panel).
  if (opts.resumeSessionPath) {
    if (isCurrent && opts.resumeSessionDir) args.push('--session-dir', opts.resumeSessionDir)
    args.push('--session', opts.resumeSessionPath)
  }
  // One-shot session-scoped overrides from the composer pickers. These are
  // spawn args of exactly this session — the runtime default stays untouched.
  if (opts.modelSelector) {
    args.push('--model', opts.modelSelector)
  }
  if (opts.thinkingLevel && (isCurrent || opts.thinkingLevel !== 'auto')) {
    args.push('--thinking', opts.thinkingLevel)
  }
  // Inject the 投手 ad-optimizer persona and steer the reply language.
  // A SKILL launch appends its SOP inside the same system prompt.
  let feishuDirectBin: string | undefined
  let feishuDirectPrompt: string | undefined
  try {
    const directPaths = defaultFeishuDirectPaths()
    feishuDirectBin = feishuDirectBinDir(directPaths)
    feishuDirectPrompt = feishuDirectAgentPrompt(directPaths)
  } catch {
    // Missing userData (early tests/headless tools) simply means no direct bridge.
  }
  const sessionPrompt = [opts.skillSystemPrompt, feishuDirectPrompt].filter(Boolean).join('\n\n') || undefined
  args.push(...buildAgentArgs(opts.language, sessionPrompt))

  const desktopToolkit = path.join(app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources'),
    'computer-use-toolkit', 'extensions', 'index.ts')
  const desktopEnv = existsSync(desktopToolkit) ? computerUseEnv(sessionId) : {}
  if (desktopEnv.TOUSHOU_COMPUTER_USE) args.push('-e', desktopToolkit)

  const approvalConfigFile = writeApprovalConfig(sessionId, approval)
  const mediaTools = bundledMediaToolDirectory()
  const searchDirectories = executableSearchDirs()
  return {
    command: cli.path ?? cli.command,
    args,
    env: resolveSubprocessEnv(opts.envMode ?? 'inherit', {
      PATH: [
        ...(feishuDirectBin ? [feishuDirectBin] : []),
        ...searchDirectories,
        ...(mediaTools ? [mediaTools] : [])
      ].join(path.delimiter),
      HOME: homedir(),
      FORCE_COLOR: '0',
      OMP_APPROVAL_CONFIG: approvalConfigFile,
      ...(contextPolicyFile && { TOUSHOU_CONTEXT_POLICY: contextPolicyFile }),
      // Loopback bridge for the bundled browser-use tools (absent when the
      // bridge could not start; the tools then report a clear error). The
      // per-session token binds bridge actions to this session.
      ...browserUseEnv(sessionId),
      ...chromeBridgeEnv(sessionId),
      ...desktopEnv,
      ...feishuBridgeEnv(sessionId),
      ...dingTalkBridgeEnv(sessionId),
      ...tasksBridgeEnv(sessionId),
      ...tiktokBridgeEnv(sessionId),
      ...appsFlyerToolEnv(),
      ...adjustBridgeEnv(sessionId),
      ...boardsBridgeEnv(sessionId),
      ...memoryBridgeEnv(sessionId),
      ...adsCopyBridgeEnv(sessionId),
      ...sessionTopicBridgeEnv(sessionId)
    }),
    approvalConfigFile
  }
}

/** Spawn the session process described by a SpawnPlan. */
export function spawnProcess(plan: SpawnPlan, cwd: string): ChildProcess {
  return spawnCommand(plan.command, plan.args, { cwd, env: plan.env })
}
