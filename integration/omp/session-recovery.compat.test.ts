import { createServer } from 'node:http'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import YAML from 'yaml'
import { spawnCommand } from '../../src/main/command'
import { OmpSession, type OmpProcessLike } from '../../src/main/omp/OmpSession'
import { configPath, makeExecRunner } from '../../src/main/omp/settings/OmpConfigCli'
import type { ProjectRecord, RuntimeModelInfo } from '../../src/shared/types'
import { binaryAvailable, createIsolatedOmpEnvironment, requireBinary } from './isolated-runtime'

vi.mock('../../src/main/omp', () => ({ detectCli: () => ({ command: 'omp' }) }))
import { defaultPiAgentDir } from '../../src/main/piSettings'
import { SessionRecovery } from '../../src/main/sessionRecovery'
import { listSessionHistory, ompSessionDirCandidatesFor } from '../../src/main/sessionHistory'
import { canonicalExistingPath } from '../../src/main/canonicalPath'
import { defaultRecoveryRoots, discoverRecoverySources } from '../../src/main/sessionRecoverySources'

it.each([
  { configuration: 'independent default profile', namedProfile: false },
  { configuration: 'named profile with a copied Windows journal', namedProfile: true }
])('repairs an unavailable model and continues across restart in a $configuration', async ({ namedProfile }) => {
  const bin = process.env.OMP_BIN || 'omp'
  if (!binaryAvailable(bin)) { requireBinary(bin); return }
  const iso = createIsolatedOmpEnvironment()
  for (const key of ['OMP_PROFILE', 'PI_PROFILE', 'OMP_CODING_AGENT_DIR', 'OMP_CONFIG_PATH', 'PI_CONFIG_DIR',
    'PI_CODING_AGENT_SESSION_DIR']) delete iso.env[key]
  Object.assign(iso.env, {
    USERPROFILE: iso.homeDir, APPDATA: iso.homeDir, LOCALAPPDATA: iso.homeDir,
    XDG_CONFIG_HOME: iso.homeDir, XDG_DATA_HOME: iso.homeDir, XDG_CACHE_HOME: iso.homeDir,
    NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1'
  })
  if (namedProfile) Object.assign(iso.env, { OMP_PROFILE: 'portable-recovery', PI_CONFIG_DIR: '.config/portable' })
  const requests: { model: string; messages: unknown[] }[] = []
  const server = createServer(async (req, res) => {
    const endpoint = (req.url || '').split('?')[0]
    if (endpoint !== '/v1/chat/completions' && endpoint !== '/v1/messages') { res.writeHead(404).end(); return }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    requests.push(body)
    const reply = 'Synthetic continuation with ' + body.model + '.'
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (endpoint === '/v1/messages') {
      const usage = { input_tokens: 4, output_tokens: 1 }
      const events = [
        { type: 'message_start', message: { type: 'message', id: 'fixture', role: 'assistant', content: [], model: body.model, stop_reason: null, usage } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } },
        { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage }, { type: 'message_stop' }
      ]
      res.end(events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join(''))
      return
    }
    const choice = { index: 0, delta: { content: reply }, finish_reason: 'stop' }
    res.end('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model: body.model, created: 1, choices: [choice] }) + '\n\ndata: [DONE]\n\n')
  })
  try {
    const longWindowsSource = namedProfile && process.platform === 'win32'
    const longProject = path.join(iso.homeDir, ...Array.from({ length: 6 }, (_, i) => `client-${i}-${'x'.repeat(48)}`), '项目 with spaces')
    const shortProject = path.join(iso.homeDir, '项目 with spaces')
    const project = namedProfile && !longWindowsSource ? longProject : shortProject
    await mkdir(project, { recursive: true })
    const workspace = await realpath(project)
    if (longWindowsSource) await mkdir(longProject, { recursive: true })
    const sourceWorkspace = longWindowsSource ? await realpath(longProject) : workspace
    for (const key of ['HOME', 'USERPROFILE', 'PI_CODING_AGENT_DIR', 'OMP_PROFILE', 'PI_PROFILE', 'PI_CONFIG_DIR',
      'PI_CODING_AGENT_SESSION_DIR']) vi.stubEnv(key, iso.env[key])
    const agentDir = defaultPiAgentDir('omp')
    const runtimeConfigDir = await configPath(makeExecRunner(bin, { env: iso.env, envMode: 'replace', cwd: workspace }))
    if (!runtimeConfigDir) throw new Error('OMP returned no config directory')
    expect(path.relative(agentDir, runtimeConfigDir)).toBe('')
    await mkdir(agentDir, { recursive: true })
    const launch = (file: string) => spawnCommand(bin,
      ['--mode', 'rpc', '--session-dir', path.dirname(file), '--session', file, '--no-tools', '--no-skills', '--no-extensions', '--no-rules', '--no-title'],
      { cwd: workspace, env: iso.env, stdio: ['pipe', 'pipe', 'pipe'] })
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('loopback-port-unavailable')
    const baseUrl = `http://127.0.0.1:${address.port}/v1`
    const localProvider = (api: string, id: string) => ({ api, baseUrl, apiKey: 'synthetic',
      models: [{ id, name: id, input: ['text'], contextWindow: 32000, maxTokens: 1024 }] })
    await writeFile(path.join(agentDir, 'models.yml'), YAML.stringify({ providers: {
      localtest: localProvider('openai-completions', 'first'), otherlocal: localProvider('anthropic-messages', 'second')
    } }))
    const [, old] = ompSessionDirCandidatesFor(sourceWorkspace, agentDir, canonicalExistingPath)
    await mkdir(old, { recursive: true })
    const sourceFile = path.join(await realpath(old), 'fixture.jsonl')
    const sourceUuid = 'a6bc87c8-19a7-4da1-b14c-af30ecb2559a'
    const original = [
      JSON.stringify({ type: 'session', version: 2, id: sourceUuid, cwd: namedProfile && !longWindowsSource ? 'C:\\Old Workspace\\示例' : sourceWorkspace }),
      JSON.stringify({ type: 'model_change', role: 'default', model: 'missing-provider/old-model', id: 'm', parentId: null }),
      JSON.stringify({ type: 'message', id: 'q', parentId: 'm', message: { role: 'user', content: 'Original question.' } }),
      JSON.stringify({ type: 'message', id: 'a', parentId: 'q', message: { role: 'assistant', provider: 'missing-provider', model: 'old-model', content: 'Original answer.' } }),
      JSON.stringify({ type: 'message', id: 'b', activeLeafId: 'a', parentId: 'q', message: { role: 'assistant', content: 'Inactive branch.' } }),
      '{torn'
    ].join('\n')
    await writeFile(sourceFile, original)
    // The Windows recovery path reads an overlong workspace as an archive.
    // The app does not start OMP in that workspace before scanning it.
    if (!longWindowsSource) {
      const unavailable = launch(sourceFile)
      const unavailableClosed = new Promise<number | null>((resolve, reject) => {
        unavailable.once('error', reject)
        unavailable.once('close', resolve)
      })
      let failure = ''
      unavailable.stdout?.resume()
      unavailable.stderr?.on('data', chunk => { failure += String(chunk) })
      try {
        await vi.waitFor(() => expect(unavailable.exitCode).toBe(1), { timeout: 15000 })
        await unavailableClosed
        expect(failure).toContain('Could not restore model missing-provider/old-model')
      } finally {
        if (unavailable.exitCode === null) unavailable.kill()
        await unavailableClosed
      }
    }
    expect(await readFile(sourceFile, 'utf8')).toBe(original)
    const models: RuntimeModelInfo[] = [['localtest', 'first'], ['otherlocal', 'second']].map(([provider, id]) => ({
      provider, id, selector: `${provider}/${id}`, name: id, reasoning: false, thinking: []
    }))
    const projects: ProjectRecord[] = [workspace, ...(longWindowsSource ? [sourceWorkspace] : [])].map((target, index) => ({
      id: 'fixture-' + index, name: 'Fixture ' + index, path: target, archived: false, missing: false, isDefault: index === 0, createdAt: 0
    }))
    const recovery = new SessionRecovery({
      agentDir: () => agentDir, projects: () => projects, project: id => projects.find(item => item.id === id) ?? null,
      models: async () => models, titles: () => () => undefined
    })
    let copy: { uuid: string; filePath: string }
    if (longWindowsSource) {
      const owner = {}
      const scan = await recovery.scan(owner)
      if (!scan.ok) throw new Error(scan.error)
      if (scan.candidates.length !== 1) {
        const roots = await defaultRecoveryRoots(agentDir)
        const direct = await discoverRecoverySources([path.dirname(sourceFile)])
        const auto = await discoverRecoverySources(roots, roots)
        throw new Error(JSON.stringify({
          sourceDirectory: path.relative(agentDir, path.dirname(sourceFile)), roots: roots.map(root => path.relative(agentDir, root)),
          direct: direct.sources.length, automatic: auto.sources.length, unreadable: auto.unreadableDirectories, warnings: scan.warnings
        }))
      }
      const restored = await recovery.restore(owner, [scan.candidates[0].id], models[0].selector)
      if (!restored.ok) throw new Error(restored.error)
      expect(restored.items[0]).toMatchObject({ status: 'restored', cwd: workspace, detail: expect.stringContaining('已放入默认工作区') })
      const saved = (await listSessionHistory(workspace, agentDir)).find(item => item.uuid === restored.items[0].uuid)
      if (!saved?.uuid) throw new Error('No restored conversation in the default workspace')
      copy = { uuid: saved.uuid, filePath: saved.filePath }
    } else {
      const result = await recovery.repairHistory(sourceFile, sourceUuid, workspace, models[0].selector)
      if (!result.ok) throw new Error(result.error)
      copy = result
    }
    for (const expectedModel of ['first', 'second']) {
      // Reopen with the file and its directory. No model override may mask a broken journal.
      const child = launch(copy.filePath)
      const closed = new Promise(resolve => child.once('close', resolve))
      child.stderr?.resume()
      const session = new OmpSession({ id: copy.uuid, cwd: workspace, title: 'fixture', createdAt: 0, status: 'idle' },
        child as unknown as OmpProcessLike, { label: bin, onEvent: () => {} })
      try {
        await vi.waitFor(() => expect(session.handshakeOutcome?.profile).toBe('current'), { timeout: 15000 })
        expect((await session.query({ type: 'get_state' }))?.data).toMatchObject({
          model: { provider: expectedModel === 'first' ? 'localtest' : 'otherlocal', id: expectedModel }
        })
        const history = JSON.stringify((await session.query({ type: 'get_messages' }))?.data)
        expect(history).toContain('Original answer.')
        expect(history).not.toContain('Inactive branch.')
        if (expectedModel === 'second') expect(history).toContain('Continue with first.')
        expect(session.sendPrompt(`Continue with ${expectedModel}.`)).toBe(true)
        await vi.waitFor(async () => {
          const payload = requests.at(-1)
          expect(payload?.model).toBe(expectedModel)
          expect(JSON.stringify(payload?.messages)).toContain('Original question.')
          expect(JSON.stringify(payload?.messages)).toContain('Original answer.')
          expect(JSON.stringify(payload?.messages)).not.toContain('Inactive branch.')
          expect(JSON.stringify((await session.query({ type: 'get_messages' }))?.data)).toContain('Synthetic continuation with ' + expectedModel + '.')
        }, { timeout: 15000 })
        if (expectedModel === 'first') expect((await session.query({ type: 'set_model', provider: 'otherlocal', modelId: 'second' }))?.success).toBe(true)
      } finally { session.kill(); await closed }
    }
    expect(await readFile(sourceFile, 'utf8')).toBe(original)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    vi.unstubAllEnvs()
    iso.cleanup()
  }
}, 55000)
