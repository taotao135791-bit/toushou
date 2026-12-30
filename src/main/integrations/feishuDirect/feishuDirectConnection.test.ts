import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { FeishuDirectConnectionSnapshot } from '../../../shared/connections'

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => '/synthetic/userdata' }
}))

import {
  bundledFeishuDirectAvailable,
  defaultFeishuDirectPaths,
  feishuDirectAgentPrompt,
  feishuDirectCliEnv,
  findNodeRuntime,
  installFeishuDirectSkill,
  parseFlsJson,
  parseNodeVersion,
  uninstallFeishuDirectSkill,
  type FeishuDirectPaths,
  type NodeRuntime
} from './feishuDirectRuntime'
import { FeishuDirectConnectionManager } from './FeishuDirectConnectionManager'

const directories: string[] = []
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'feishu-direct-'))
  directories.push(root)
  const paths: FeishuDirectPaths = {
    userRoot: path.join(root, 'user'),
    skillRoot: path.join(root, 'user', 'skill'),
    binDir: path.join(root, 'user', 'bin'),
    sessionFile: path.join(root, 'user', 'toushou-session.json'),
    flatSkillFile: path.join(root, 'library', 'feishu-direct.md'),
    loginProfileDirs: [path.join(root, 'profiles', 'login-profile-toushou-session'), path.join(root, 'profiles', 'login-profile-toushou-session-headless')]
  }
  const sourceRoot = path.join(root, 'bundled')
  mkdirSync(path.join(sourceRoot, 'scripts'), { recursive: true })
  mkdirSync(path.join(sourceRoot, 'references'), { recursive: true })
  writeFileSync(path.join(sourceRoot, 'SKILL.md'), '---\nname: feishu-direct\n---\n\n# Feishu Direct\n\n读 references/im.md，脚本在 <skill目录>/scripts/fls.mjs。\n')
  writeFileSync(path.join(sourceRoot, 'references', 'im.md'), '# IM\n')
  writeFileSync(path.join(sourceRoot, 'scripts', 'fls.mjs'), '// synthetic fls entry\n')
  return { root, paths, sourceRoot }
}

const node: NodeRuntime = { path: 'C:/synthetic/node/node.exe', version: 'v24.22.2', major: 24, supported: true }
const oldNode: NodeRuntime = { path: 'C:/synthetic/node/node.exe', version: 'v20.18.3', major: 20, supported: false }

describe('feishu-direct runtime', () => {
  it('installs the skill tree, rewrites reference paths and creates launchers bound to the app session', () => {
    const { root, paths, sourceRoot } = fixture()
    expect(installFeishuDirectSkill(paths, node, sourceRoot)).toEqual({ ok: true })
    const flat = readFileSync(paths.flatSkillFile, 'utf-8')
    expect(flat.startsWith('<!-- installed-by: toushou-feishu-direct-connector')).toBe(true)
    expect(flat).toContain(paths.skillRoot.replaceAll('\\', '/') + '/references/im.md')
    expect(flat).toContain(paths.skillRoot.replaceAll('\\', '/') + '/scripts/fls.mjs')
    expect(existsSync(path.join(paths.binDir, 'fls.cmd'))).toBe(true)
    expect(existsSync(path.join(paths.binDir, 'fls'))).toBe(true)
    expect(readFileSync(path.join(paths.binDir, 'fls.cmd'), 'utf-8')).toContain(`--session-file "${paths.sessionFile}"`)
    expect(feishuDirectAgentPrompt(paths)).toBeUndefined()
    mkdirSync(path.dirname(paths.sessionFile), { recursive: true })
    writeFileSync(paths.sessionFile, '{"cookies":[]}')
    expect(feishuDirectAgentPrompt(paths)).toContain('feishu-direct')
    expect(feishuDirectAgentPrompt(paths)).toContain('--task-mode read')

    const other = path.join(root, 'library', 'other.md')
    writeFileSync(other, 'keep me')
    uninstallFeishuDirectSkill(paths)
    expect(existsSync(paths.flatSkillFile)).toBe(false)
    expect(existsSync(paths.skillRoot)).toBe(false)
    expect(existsSync(paths.binDir)).toBe(false)
    expect(existsSync(other)).toBe(true)
  })

  it('keeps proxy variables and isolates the session file for CLI children', () => {
    const { paths } = fixture()
    const env = feishuDirectCliEnv(paths)
    expect(env.FLS_SESSION_FILE).toBe(paths.sessionFile)
    expect(env.PATH?.split(path.delimiter)[0]).toBe(paths.binDir)
    expect(env.OPENAI_API_KEY).toBeUndefined()
  })

  it('parses CLI JSON and prefers Node 22+ over an older runtime', () => {
    expect(parseFlsJson('{"ok":true,"user":{"name":"测试"}}')?.ok).toBe(true)
    expect(parseFlsJson('log line\n{"ok":false,"error":"NO_SESSION"}\n')).toMatchObject({ error: 'NO_SESSION' })
    expect(parseFlsJson('not json')).toBeNull()
    expect(parseNodeVersion('v24.22.2')).toMatchObject({ major: 24, supported: true })
    expect(parseNodeVersion('v20.18.3')).toMatchObject({ major: 20, supported: false })
    const { root } = fixture()
    const oldDir = path.join(root, 'old')
    const newDir = path.join(root, 'new')
    const name = process.platform === 'win32' ? 'node.exe' : 'node'
    const runtimes: Record<string, NodeRuntime | null> = {
      [path.join(oldDir, name)]: { ...oldNode, path: path.join(oldDir, name) },
      [path.join(newDir, name)]: { ...node, path: path.join(newDir, name) }
    }
    expect(findNodeRuntime([oldDir, newDir], candidate => runtimes[candidate] ?? null)).toMatchObject({ path: path.join(newDir, name), major: 24 })
    expect(findNodeRuntime([oldDir], candidate => runtimes[candidate] ?? null)).toMatchObject({ path: path.join(oldDir, name), supported: false })
  })

  it('default paths stay inside userData and never target the standalone CLI session', () => {
    const paths = defaultFeishuDirectPaths('/synthetic/home')
    expect(paths.sessionFile).toContain('toushou-session.json')
    expect(paths.sessionFile).not.toContain(path.join('.feishu-direct', 'session.json'))
    expect(bundledFeishuDirectAvailable()).toBe(true)
  })
})

describe('FeishuDirectConnectionManager', () => {
  const makeRun = (handlers: ((args: string[], signal: AbortSignal) => Promise<{ exitCode: number; stdout: string; stderr: string }>)[]) => {
    const calls: string[][] = []
    const run = vi.fn(async (_executable: string, args: string[], options: { signal: AbortSignal }) => {
      calls.push(args)
      const next = handlers.shift()
      if (!next) throw new Error('unexpected call')
      return next(args.slice(1), options.signal)
    })
    return { run, calls }
  }

  it('logs in, verifies identity and never exposes cookies in the snapshot', async () => {
    const { paths, sourceRoot } = fixture()
    const { run, calls } = makeRun([
      async (args) => {
        expect(args[0]).toBe('login')
        expect(args).toContain('--session-file')
        expect(args).toContain(paths.sessionFile)
        expect(args).not.toContain('--headless')
        mkdirSync(path.dirname(paths.sessionFile), { recursive: true })
        writeFileSync(paths.sessionFile, JSON.stringify({ cookies: [{ name: 'session', value: 'synthetic-secret-cookie' }] }))
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, sessionFile: paths.sessionFile }), stderr: '' }
      },
      async (args) => {
        expect(args[0]).toBe('whoami')
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, user: { id: 'u1', name: '测试用户', tenantName: '测试组织' } }), stderr: '' }
      }
    ])
    const manager = new FeishuDirectConnectionManager({
      paths,
      run,
      findNode: () => node,
      install: (target, runtime) => installFeishuDirectSkill(target, runtime, sourceRoot),
      now: () => 1_700_000_000_000
    })
    const events: FeishuDirectConnectionSnapshot[] = []
    manager.setStatusListener(snapshot => events.push(snapshot))
    const result = await manager.connect()
    expect(result.ok).toBe(true)
    expect(result.snapshot).toMatchObject({
      connected: true,
      state: 'connected',
      status: 'connected',
      configured: true,
      skillInstalled: true,
      accountName: '测试用户',
      tenantName: '测试组织',
      lastConnectedAt: 1_700_000_000_000
    })
    expect(JSON.stringify(result.snapshot)).not.toContain('synthetic-secret-cookie')
    expect(calls).toHaveLength(2)
    expect(events.at(-1)?.state).toBe('connected')
  })

  it('rejects missing or old Node runtimes without starting a browser', async () => {
    const { paths, sourceRoot } = fixture()
    const run = vi.fn()
    const missing = new FeishuDirectConnectionManager({ paths, run, findNode: () => null, install: (target, runtime) => installFeishuDirectSkill(target, runtime, sourceRoot) })
    await expect(missing.connect()).resolves.toMatchObject({ ok: false, error: 'node-unavailable', snapshot: { state: 'error', lastError: 'node-unavailable' } })
    const old = new FeishuDirectConnectionManager({ paths, run, findNode: () => oldNode, install: (target, runtime) => installFeishuDirectSkill(target, runtime, sourceRoot) })
    await expect(old.connect()).resolves.toMatchObject({ ok: false, error: 'node-too-old', snapshot: { lastError: 'node-too-old', nodeVersion: 'v20.18.3' } })
    expect(run).not.toHaveBeenCalled()
  })

  it('maps login timeouts and cancellation cleanly', async () => {
    const { paths, sourceRoot } = fixture()
    const { run } = makeRun([async () => ({ exitCode: 1, stdout: JSON.stringify({ ok: false, error: 'LOGIN_TIMEOUT_OR_INCOMPLETE' }), stderr: '' })])
    const manager = new FeishuDirectConnectionManager({ paths, run, findNode: () => node, install: (target, runtime) => installFeishuDirectSkill(target, runtime, sourceRoot) })
    await expect(manager.connect()).resolves.toMatchObject({ ok: false, error: 'login-timeout', snapshot: { state: 'error', lastError: 'login-timeout' } })

    const pending = new FeishuDirectConnectionManager({
      paths,
      run: (_exe, _args, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      }),
      findNode: () => node,
      install: (target, runtime) => installFeishuDirectSkill(target, runtime, sourceRoot)
    })
    const connecting = pending.connect()
    await vi.waitFor(() => expect(pending.getSnapshot().state).toBe('authorizing'))
    expect(pending.cancel().snapshot).toMatchObject({ state: 'idle', connected: false })
    await connecting
    expect(pending.getSnapshot()).toMatchObject({ state: 'idle', connected: false, lastError: undefined })
  })

  it('renews stored sessions headlessly and reports expiry without deleting the session', async () => {
    const { paths, sourceRoot } = fixture()
    mkdirSync(path.dirname(paths.sessionFile), { recursive: true })
    writeFileSync(paths.sessionFile, JSON.stringify({ cookies: [] }))
    const { run, calls } = makeRun([
      async (args) => {
        expect(args.slice(0, 3)).toEqual(['login', '--headless', '--timeout'])
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, headless: true }), stderr: '' }
      },
      async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, user: { name: '续期用户' } }), stderr: '' })
    ])
    const manager = new FeishuDirectConnectionManager({ paths, run, findNode: () => node, install: (target, runtime) => installFeishuDirectSkill(target, runtime, sourceRoot), now: () => 42 })
    await expect(manager.reconnect()).resolves.toMatchObject({ ok: true, snapshot: { connected: true, accountName: '续期用户', lastConnectedAt: 42 } })
    expect(calls[1][1]).toBe('whoami')

    const expired = new FeishuDirectConnectionManager({
      paths,
      run: async () => ({ exitCode: 1, stdout: JSON.stringify({ ok: false, error: 'HEADLESS_REFRESH_FAILED' }), stderr: '' }),
      findNode: () => node,
      install: (target, runtime) => installFeishuDirectSkill(target, runtime, sourceRoot)
    })
    await expect(expired.reconnect()).resolves.toMatchObject({ ok: false, error: 'not-authorized', snapshot: { configured: true, lastError: 'not-authorized' } })
    expect(existsSync(paths.sessionFile)).toBe(true)
  })

  it('disconnects by removing only its session, skill copy and launch profile', async () => {
    const { root, paths, sourceRoot } = fixture()
    installFeishuDirectSkill(paths, node, sourceRoot)
    mkdirSync(path.dirname(paths.sessionFile), { recursive: true })
    writeFileSync(paths.sessionFile, '{}')
    writeFileSync(`${paths.sessionFile}.lock`, 'lock')
    writeFileSync(`${paths.sessionFile}.123.tmp`, 'tmp')
    for (const dir of paths.loginProfileDirs) mkdirSync(dir, { recursive: true })
    const userSkill = path.join(root, 'library', 'keep.md')
    writeFileSync(userSkill, 'user skill')
    const standalone = path.join(root, 'standalone-session.json')
    writeFileSync(standalone, 'standalone')
    const manager = new FeishuDirectConnectionManager({ paths, run: vi.fn(), findNode: () => node, install: (target, runtime) => installFeishuDirectSkill(target, runtime, sourceRoot) })
    const result = await manager.disconnect()
    expect(result.snapshot).toMatchObject({ state: 'idle', configured: false, skillInstalled: false, connected: false })
    expect(existsSync(paths.sessionFile)).toBe(false)
    expect(existsSync(`${paths.sessionFile}.lock`)).toBe(false)
    expect(existsSync(`${paths.sessionFile}.123.tmp`)).toBe(false)
    for (const dir of paths.loginProfileDirs) expect(existsSync(dir)).toBe(false)
    expect(existsSync(paths.flatSkillFile)).toBe(false)
    expect(existsSync(userSkill)).toBe(true)
    expect(existsSync(standalone)).toBe(true)
  })
})
