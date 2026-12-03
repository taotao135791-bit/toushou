import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import YAML from 'yaml'
import { OmpSession, type OmpProcessLike } from '../../src/main/omp/OmpSession'
import { binaryAvailable, createIsolatedOmpEnvironment, requireBinary } from './isolated-runtime'

vi.mock('../../src/main/omp', () => ({ detectCli: () => ({ command: 'omp' }) }))
import { discoverRecoverySources } from '../../src/main/sessionRecoverySources'
import { recoverSessionFile } from '../../src/main/recoverSessionFile'

it('recovers an unavailable model, continues the actual branch through RPC and restores a subsequent model change after restart', async () => {
  const bin = process.env.OMP_BIN || 'omp'
  if (!binaryAvailable(bin)) { requireBinary(bin); return }
  const iso = createIsolatedOmpEnvironment()
  for (const key of ['OMP_PROFILE', 'PI_PROFILE', 'OMP_CODING_AGENT_DIR', 'OMP_CONFIG_PATH']) delete iso.env[key]
  Object.assign(iso.env, {
    USERPROFILE: iso.homeDir, APPDATA: iso.homeDir, LOCALAPPDATA: iso.homeDir,
    XDG_CONFIG_HOME: iso.homeDir, XDG_DATA_HOME: iso.homeDir, XDG_CACHE_HOME: iso.homeDir,
    NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1'
  })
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
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('loopback-port-unavailable')
    const baseUrl = `http://127.0.0.1:${address.port}/v1`
    const localProvider = (api: string, id: string) => ({ api, baseUrl, apiKey: 'synthetic',
      models: [{ id, name: id, input: ['text'], contextWindow: 32000, maxTokens: 1024 }] })
    await writeFile(path.join(iso.agentDir, 'models.yml'), YAML.stringify({ providers: {
      localtest: localProvider('openai-completions', 'first'), otherlocal: localProvider('anthropic-messages', 'second')
    } }))
    const old = path.join(iso.root, 'old')
    await mkdir(old)
    const sourceFile = path.join(old, 'fixture.jsonl')
    const original = [
      JSON.stringify({ type: 'session', version: 2, id: 'old-session', cwd: '/moved-workspace' }),
      JSON.stringify({ type: 'model_change', role: 'default', model: 'missing-provider/old-model', id: 'm', parentId: null }),
      JSON.stringify({ type: 'message', id: 'q', parentId: 'm', message: { role: 'user', content: 'Original question.' } }),
      JSON.stringify({ type: 'message', id: 'a', parentId: 'q', message: { role: 'assistant', provider: 'missing-provider', model: 'old-model', content: 'Original answer.' } }),
      JSON.stringify({ type: 'message', id: 'b', activeLeafId: 'a', parentId: 'q', message: { role: 'assistant', content: 'Inactive branch.' } }),
      '{torn'
    ].join('\n')
    await writeFile(sourceFile, original)
    const { sources: [source] } = await discoverRecoverySources([old])
    const copy = await recoverSessionFile({ source, model: { provider: 'localtest', modelId: 'first' }, workspace: iso.root, agentDir: iso.agentDir })
    for (const expectedModel of ['first', 'second']) {
      // The app's normal resume path passes only the file. No --model override may mask a broken journal.
      const child = iso.spawnRpc(bin, ['--session', copy.filePath, '--no-tools', '--no-skills', '--no-extensions', '--no-rules', '--no-title'])
      const closed = new Promise(resolve => child.once('close', resolve))
      child.stderr?.resume()
      const session = new OmpSession({ id: copy.uuid, cwd: iso.root, title: 'fixture', createdAt: 0, status: 'idle' },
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
    iso.cleanup()
  }
})
