import { homedir } from 'node:os'
import path from 'node:path'
import { realpathSync, statSync } from 'node:fs'
import { spawnCommand } from '../../command'
import { executableSearchDirs, findExecutableInDirs } from '../../omp/OmpCapabilities'
import { LineReader, serializeCommand } from '../../omp/OmpTransport'

export const JIANYING_MCP_NAME = 'jianying'

// The publisher specifies an exact package version and the public npm registry.
const CONNECTOR_ARGS = [
  '--yes', '--ignore-scripts', '--package=@capcut/jianying-mcp@0.8.87',
  '--registry=https://registry.npmjs.org/', 'jianying-mcp'
]

export interface JianyingMcpConfig {
  type: 'stdio'
  command: string
  args: string[]
  cwd: string
}

export function matchesJianyingMcpConfig(entry: Record<string, unknown>, expected: JianyingMcpConfig): boolean {
  const { args } = entry
  return Object.keys(entry).length === 4
    && entry.type === expected.type
    && entry.command === expected.command
    && entry.cwd === expected.cwd
    && Array.isArray(args)
    && args.length === expected.args.length
    && expected.args.every((arg, index) => args[index] === arg)
}

/** Before the built-in preset, the app saved the official macOS recipe
 * through its generic MCP form. Accept both historical spellings of the
 * profile name only when they refer to the same directory. */
export function isLegacyJianyingMcpConfig(
  entry: Record<string, unknown>,
  cwd: string,
  platform = process.platform
): boolean {
  if (platform !== 'darwin' || (entry.command !== '/usr/local/bin/npx' && entry.command !== '/opt/homebrew/bin/npx')) return false
  const expected: JianyingMcpConfig = { type: 'stdio', command: entry.command, args: CONNECTOR_ARGS, cwd }
  if (matchesJianyingMcpConfig(entry, expected)) return true
  const name = path.posix.basename(cwd)
  const alternate = name === 'toushou' ? 'TouShou' : name === 'TouShou' ? 'toushou' : undefined
  if (!alternate) return false
  const historicalCwd = path.posix.join(path.posix.dirname(cwd), alternate)
  if (!matchesJianyingMcpConfig(entry, { ...expected, cwd: historicalCwd })) return false
  try { return realpathSync.native(cwd) === realpathSync.native(historicalCwd) }
  catch { return false }
}

export function jianyingMcpConfig(cwd: string): { ok: true; entry: JianyingMcpConfig } | { ok: false; error: string } {
  const { platform, arch } = process
  if (!(platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) && !(platform === 'win32' && arch === 'x64')) {
    return { ok: false, error: '剪映官方连接器支持 macOS Apple Silicon、macOS Intel 和 Windows x64。' }
  }
  const dirs = executableSearchDirs()
  if (platform === 'win32') {
    // OMP versions differ in their handling of Windows npx.cmd quoting.
    // Use the Node installer’s real CLI directly, without a shell wrapper.
    if (process.env.ProgramFiles) dirs.push(path.join(process.env.ProgramFiles, 'nodejs'))
    for (const dir of dirs) {
      const node = findExecutableInDirs('node', [dir])
      if (!node || path.extname(node).toLowerCase() !== '.exe') continue
      const npxCli = path.join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js')
      try {
        if (statSync(npxCli).isFile()) return { ok: true, entry: { type: 'stdio', command: node, args: [npxCli, ...CONNECTOR_ARGS], cwd } }
      } catch { /* A node.exe shim or installation may not include npm. */ }
    }
  } else if (findExecutableInDirs('node', dirs)) {
    const npx = findExecutableInDirs('npx', dirs)
    if (npx) return { ok: true, entry: { type: 'stdio', command: npx, args: [...CONNECTOR_ARGS], cwd } }
  }
  return { ok: false, error: '找不到可运行剪映连接器的 Node.js 和 npm。请安装官方 Node.js 18.17 或更新版本后重试。' }
}

function probeEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: executableSearchDirs().join(path.delimiter),
    HOME: homedir(),
    LANG: process.env.LANG,
    TMPDIR: process.env.TMPDIR,
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    USERPROFILE: process.env.USERPROFILE,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    APPDATA: process.env.APPDATA,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    FORCE_COLOR: '0'
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Only called for the fixed, app-owned launch entry. Never calls editing tools. */
export function probeJianyingMcp(entry: JianyingMcpConfig): Promise<{ ok: boolean; detail: string }> {
  const failure = { ok: false, detail: '剪映连接器启动或握手失败。请确认 Node.js、npm 和剪映专业版可用后重试。' }
  return new Promise(resolve => {
    let process: ReturnType<typeof spawnCommand>
    try {
      process = spawnCommand(entry.command, entry.args, {
        cwd: entry.cwd, env: probeEnvironment(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true
      })
    } catch { resolve(failure); return }
    const reader = new LineReader()
    let settled = false
    let requestId = 1
    let count = 0
    const cursors = new Set<string>()
    const finish = (result = failure) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.stdin?.end()
      if (process.exitCode === null && process.signalCode === null) {
        try { process.kill() } catch { /* The child already exited. */ }
      }
      resolve(result)
    }
    const timer = setTimeout(() => finish({ ok: false, detail: '等待剪映连接器超时。首次连接需要从 npm 下载，请检查网络后重试。' }), 45_000)
    const send = (message: Record<string, unknown>) => process.stdin?.write(serializeCommand({ jsonrpc: '2.0', ...message }))
    const listTools = (cursor?: string) => send({ id: ++requestId, method: 'tools/list', params: cursor ? { cursor } : {} })
    process.on('error', () => finish())
    process.once('close', () => finish())
    process.stdin?.on('error', () => finish())
    process.stdout?.on('error', () => finish())
    process.stdout?.on('data', (chunk: Buffer) => {
      for (const event of reader.push(chunk)) {
        if (settled) return
        if (event.kind === 'error') { finish(); return }
        let response: Record<string, unknown> | undefined
        try { response = record(JSON.parse(event.line)) } catch { continue }
        if (response?.jsonrpc !== '2.0' || response.id !== requestId) continue
        const result = record(response.result)
        if (response.error || !result) { finish(); return }
        if (requestId === 1) {
          if (typeof result.protocolVersion !== 'string' || !record(result.capabilities)?.tools) { finish(); return }
          send({ method: 'notifications/initialized', params: {} })
          listTools()
          continue
        }
        const { tools, nextCursor } = result
        if (!Array.isArray(tools) || tools.some(tool => typeof record(tool)?.name !== 'string')) { finish(); return }
        count += tools.length
        if (!nextCursor) { finish(count > 0 ? { ok: true, detail: `剪映连接器握手成功，发现 ${count} 个工具。` } : failure); return }
        if (typeof nextCursor !== 'string' || cursors.has(nextCursor)) { finish(); return }
        cursors.add(nextCursor)
        listTools(nextCursor)
      }
    })
    send({
      id: requestId, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'toushou-jianying-probe', version: '1.0' } }
    })
  })
}
