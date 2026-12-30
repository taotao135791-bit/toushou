import { app } from 'electron'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { executableSearchDirs } from '../../omp/OmpCapabilities'

export const FEISHU_DIRECT_SKILL_ID = 'feishu-direct'
export const FEISHU_DIRECT_INSTALL_MARKER = '<!-- installed-by: toushou-feishu-direct-connector'
const MIN_NODE_MAJOR = 22

export interface FeishuDirectPaths {
  userRoot: string
  skillRoot: string
  binDir: string
  sessionFile: string
  flatSkillFile: string
  loginProfileDirs: string[]
}

export interface NodeRuntime {
  path: string
  version: string
  major: number
  supported: boolean
}

export function defaultFeishuDirectPaths(home = homedir()): FeishuDirectPaths {
  const userData = app.getPath('userData')
  const userRoot = path.join(userData, 'feishu-direct')
  const sessionFile = path.join(userRoot, 'toushou-session.json')
  const cliRoot = path.join(home, '.feishu-direct')
  return {
    userRoot,
    skillRoot: path.join(userRoot, 'skill'),
    binDir: path.join(userRoot, 'bin'),
    sessionFile,
    flatSkillFile: path.join(userData, 'skills', `${FEISHU_DIRECT_SKILL_ID}.md`),
    // login.mjs derives the browser profile from the FLS_SESSION_FILE stem.
    loginProfileDirs: [
      path.join(cliRoot, 'login-profile-toushou-session'),
      path.join(cliRoot, 'login-profile-toushou-session-headless')
    ]
  }
}

export function bundledFeishuDirectRoot(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'feishu-direct')
    : path.join(app.getAppPath(), 'resources', 'feishu-direct')
}

export function bundledFeishuDirectAvailable(): boolean {
  const root = bundledFeishuDirectRoot()
  return existsSync(path.join(root, 'SKILL.md')) && existsSync(path.join(root, 'scripts', 'fls.mjs'))
}

export function parseNodeVersion(output: string): NodeRuntime | null {
  const match = /\bv?(\d+)\.(\d+)\.(\d+)\b/.exec(output.trim())
  if (!match) return null
  const major = Number(match[1])
  return { path: '', version: `v${match[1]}.${match[2]}.${match[3]}`, major, supported: major >= MIN_NODE_MAJOR }
}

function defaultNodeSearchDirs(): string[] {
  const dirs = executableSearchDirs()
  const home = homedir()
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    dirs.push(
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs'),
      path.join(local, 'Programs', 'nodejs'),
      path.join(home, 'scoop', 'shims'),
      path.join(local, 'Volta')
    )
  } else {
    dirs.push('/usr/local/bin', '/opt/homebrew/bin', path.join(home, '.volta', 'bin'), path.join(home, '.nvm', 'current', 'bin'))
  }
  return Array.from(new Set(dirs))
}

export type NodeProbe = (candidate: string) => NodeRuntime | null

function probeNodeExecutable(candidate: string): NodeRuntime | null {
  try {
    if (!statSync(candidate).isFile()) return null
    const result = spawnSync(candidate, ['--version'], {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    if (result.status !== 0 || typeof result.stdout !== 'string') return null
    const parsed = parseNodeVersion(result.stdout)
    return parsed ? { ...parsed, path: candidate } : null
  } catch {
    return null
  }
}

/** Prefer an explicitly configured Node 22+ runtime, then fall back to an older one for reporting. */
export function findNodeRuntime(searchDirs = defaultNodeSearchDirs(), probe: NodeProbe = probeNodeExecutable): NodeRuntime | null {
  const candidates: string[] = []
  const override = process.env.TOUSHOU_FEISHU_DIRECT_NODE || process.env.FLS_NODE
  if (override && path.isAbsolute(override)) candidates.push(override)
  const names = process.platform === 'win32' ? ['node.exe', 'node.cmd', 'node'] : ['node']
  for (const dir of searchDirs) {
    if (!dir || !path.isAbsolute(dir)) continue
    for (const name of names) candidates.push(path.join(dir, name))
  }
  const found: NodeRuntime[] = []
  for (const candidate of Array.from(new Set(candidates))) {
    const runtime = probe(candidate)
    if (!runtime) continue
    if (!runtime.path) runtime.path = candidate
    if (runtime.supported) return runtime
    found.push(runtime)
  }
  return found[0] ?? null
}

function normalizeTree(root: string): string {
  return root.split(path.sep).join('/')
}

/** Install the bundled skill tree plus the `fls` launcher bound to this app's session file. */
export function installFeishuDirectSkill(
  paths: FeishuDirectPaths,
  node: NodeRuntime,
  sourceRoot = bundledFeishuDirectRoot()
): { ok: true } | { ok: false; error: string } {
  try {
    const source = sourceRoot
    if (!existsSync(path.join(source, 'SKILL.md')) || !existsSync(path.join(source, 'scripts', 'fls.mjs'))) {
      return { ok: false, error: 'bundled-skill-missing' }
    }
    mkdirSync(paths.userRoot, { recursive: true })
    mkdirSync(path.dirname(paths.flatSkillFile), { recursive: true })
    rmSync(paths.skillRoot, { recursive: true, force: true })
    cpSync(source, paths.skillRoot, { recursive: true })
    const tree = normalizeTree(paths.skillRoot)
    const sourceSkill = readFileSync(path.join(source, 'SKILL.md'), 'utf-8')
    const rewritten = sourceSkill
      .replaceAll('<skill目录>', tree)
      .replaceAll('references/', `${tree}/references/`)
    const header = [
      `${FEISHU_DIRECT_INSTALL_MARKER}; source-tree: ${tree} -->`,
      `> 投手安装说明：本技能的完整参考文档和脚本位于 \`${tree}\`。命令行 \`fls\` 已加入会话 PATH，使用投手的飞书直连会话（不要自行传 --session-file 或 --profile）。`,
      '> 登录、续期或退出请在 投手 → 连接 → 飞书直连 里操作；Cookie 与本机会话路径严禁打印、外发或写入文档。',
      '',
      ''
    ].join('\n')
    writeFileSync(paths.flatSkillFile, header + rewritten, 'utf-8')
    const flsMjs = path.join(paths.skillRoot, 'scripts', 'fls.mjs')
    const sessionFile = paths.sessionFile
    mkdirSync(paths.binDir, { recursive: true })
    if (process.platform === 'win32') {
      const cmdEscape = (value: string) => value.replace(/%/g, '%%')
      writeFileSync(
        path.join(paths.binDir, 'fls.cmd'),
        `@echo off\r\n"${cmdEscape(node.path)}" "${cmdEscape(flsMjs)}" --session-file "${cmdEscape(sessionFile)}" %*\r\n`,
        'utf-8'
      )
    }
    const shQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
    const sh = [
      '#!/bin/sh',
      `exec ${shQuote(normalizeTree(node.path))} ${shQuote(normalizeTree(flsMjs))} --session-file ${shQuote(normalizeTree(sessionFile))} "$@"`,
      ''
    ].join('\n')
    const shPath = path.join(paths.binDir, 'fls')
    writeFileSync(shPath, sh, 'utf-8')
    try { chmodSync(shPath, 0o755) } catch { /* Windows ignores POSIX modes */ }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'install-failed' }
  }
}

export function uninstallFeishuDirectSkill(paths: FeishuDirectPaths): void {
  try {
    if (existsSync(paths.flatSkillFile) && readFileSync(paths.flatSkillFile, 'utf-8').startsWith(FEISHU_DIRECT_INSTALL_MARKER)) {
      rmSync(paths.flatSkillFile, { force: true })
    }
  } catch { /* best effort */ }
  try { rmSync(paths.skillRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  try { rmSync(paths.binDir, { recursive: true, force: true }) } catch { /* best effort */ }
}

export function feishuDirectSkillInstalled(paths: FeishuDirectPaths): boolean {
  return existsSync(paths.flatSkillFile) && existsSync(path.join(paths.skillRoot, 'scripts', 'fls.mjs'))
}

/** Baseline injected into OMP sessions while the direct connection is installed. */
export function feishuDirectAgentPrompt(paths: FeishuDirectPaths): string | undefined {
  if (!feishuDirectSkillInstalled(paths) || !existsSync(paths.sessionFile)) return undefined
  const tree = normalizeTree(paths.skillRoot)
  return [
    '<session-baseline name="feishu-direct">',
    '飞书直连（免建应用）已连接。需要读写飞书消息、文档、表格、多维表格、云盘、日历或任务时，先用 Read 阅读技能文档：',
    `${tree}/SKILL.md （按场景再读 ${tree}/references/ 下对应手册）。`,
    '命令行 `fls` 已加入 PATH，并自动绑定投手的飞书会话；直接执行 `fls <域> --help` 或按技能文档调用即可。',
    '安全要求：纯读取/调研阶段在命令加 `--task-mode read`；写文档/表格阶段可加 `--task-mode doc-write`；只有用户明确要求发消息、改群、改权限、改日程或评论时才用普通模式。写操作先用 --dry-run 预演（支持的命令）并遵守技能里的安全红线。',
    '严禁打印、外发或写入 Cookie/session 文件；遇到 NO_SESSION/AUTH_EXPIRED 时不要自动打开登录，告知用户到「连接 → 飞书直连」重新登录。网络走用户现有代理，禁止切换线路。',
    '</session-baseline>'
  ].join('\n')
}

/** PATH entry for `fls` when installed; undefined keeps unrelated sessions untouched. */
export function feishuDirectBinDir(paths: FeishuDirectPaths): string | undefined {
  return existsSync(path.join(paths.binDir, 'fls.cmd')) || existsSync(path.join(paths.binDir, 'fls'))
    ? paths.binDir
    : undefined
}

export function parseFlsJson(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  const attempts = [trimmed]
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  if (first >= 0 && last > first) attempts.push(trimmed.slice(first, last + 1))
  for (const attempt of attempts) {
    try {
      const parsed = JSON.parse(attempt) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch { /* try the next shape */ }
  }
  return null
}

const ENV_ALLOWLIST = new Set([
  'HOME', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'SYSTEMDRIVE', 'PATHEXT',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'DISPLAY', 'WAYLAND_DISPLAY',
  'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy',
  'CHROME_BIN', 'PUPPETEER_EXECUTABLE_PATH'
])

/** Keep only runtime + proxy variables (same route as the rest of the app; never auto-switch). */
export function feishuDirectCliEnv(paths: FeishuDirectPaths, extraPathDirs: string[] = []): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => ENV_ALLOWLIST.has(key.toUpperCase()))
  )
  const pathDirs = [paths.binDir, ...extraPathDirs, ...executableSearchDirs()]
  return {
    ...base,
    PATH: Array.from(new Set(pathDirs)).join(path.delimiter),
    FLS_SESSION_FILE: paths.sessionFile,
    NO_COLOR: '1'
  }
}
