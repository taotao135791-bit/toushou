import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import YAML from 'yaml'
import { describe, expect, it, vi } from 'vitest'
import { kimiModelThinking, kimiOpenPlatformChinaModels } from '../../src/main/omp/settings/KimiModelCatalog'
import { makeExecRunner } from '../../src/main/omp/settings/OmpConfigCli'
import { RuntimeSettings } from '../../src/main/omp/settings/RuntimeSettings'
import { binaryAvailable, createIsolatedOmpEnvironment, requireBinary } from './isolated-runtime'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }))
vi.mock('../../src/main/omp', () => ({ detectCli: () => ({ available: false }) }))
import { activeCustomProviderConfig, saveProviderKey } from '../../src/main/customProviders'

describe('Kimi Open Platform mainland route', () => {
  it('validates the regional key and sends native K3.1 Pro reasoning through the pinned runtime', async () => {
    const bin = process.env.OMP_BIN || 'omp'
    if (!binaryAvailable(bin)) { requireBinary(bin); return }
    const isolated = createIsolatedOmpEnvironment()
    delete isolated.env.OMP_PROFILE
    delete isolated.env.PI_PROFILE
    Object.assign(isolated.env, {
      OMP_CODING_AGENT_DIR: isolated.agentDir,
      USERPROFILE: isolated.homeDir, APPDATA: isolated.homeDir, LOCALAPPDATA: isolated.homeDir,
      XDG_CONFIG_HOME: isolated.homeDir, XDG_DATA_HOME: isolated.homeDir, XDG_CACHE_HOME: isolated.homeDir
    })
    const modelId = 'kimi-k3.1-pro'
    const fixtureKey = 'synthetic-kimi-mainland-key'
    const responseText = 'Kimi mainland fixture response'
    const requests: Array<{ path?: string; auth?: string; model?: string; effort?: string; extraFields: string[] }> = []
    const server = createServer(async (request, response) => {
      if (request.method !== 'POST') { response.writeHead(404).end(); return }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      requests.push({ path: request.url, auth: request.headers.authorization, model: body.model, effort: body.reasoning_effort,
        extraFields: ['thinking', 'max_tokens', 'temperature'].filter(field => Object.hasOwn(body, field)) })
      const chunk = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: modelId,
        choices: [{ index: 0, delta: { content: responseText }, finish_reason: 'stop' }] }
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Missing loopback port')
      const runner = makeExecRunner(bin, { cwd: isolated.agentDir, env: isolated.env, envMode: 'replace', timeoutMs: 20_000 })
      const config = await activeCustomProviderConfig(runner)
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'))
      expect(await saveProviderKey('moonshot-cn', fixtureKey, { ...config, fetchImpl })).toMatchObject({ ok: true, verified: true })
      expect(fetchImpl).toHaveBeenCalledWith('https://api.moonshot.cn/v1/models', expect.objectContaining({
        headers: { authorization: `Bearer ${fixtureKey}` }, redirect: 'manual'
      }))

      const listed = await runner(['models', '--json'])
      expect(listed.ok, listed.stderr).toBe(true)
      const { models } = JSON.parse(listed.stdout)
      expect(models).toContainEqual(expect.objectContaining({
        provider: 'moonshot-cn', id: modelId, input: ['text', 'image'], contextWindow: 1_048_576, maxTokens: 131_072,
        reasoning: true, thinking: ['low', 'high', 'max']
      }))

      const modelsFile = config.modelsFile!
      const catalog = new Map(kimiOpenPlatformChinaModels().map(model => [model.selector, model]))
      const runtimeSettings = new RuntimeSettings({ cli: { command: 'omp', path: bin, available: true }, env: isolated.env,
        runner, modelsFile, capabilityCatalog: () => catalog,
        thinkingCatalog: () => new Map([...catalog].map(([selector, model]) => [selector, kimiModelThinking(model)!])) })
      const runtimeModel = (await runtimeSettings.listModels()).find(model => model.selector === `moonshot-cn/${modelId}`)
      expect(runtimeModel?.thinkingRequired).toBe(true)

      const yaml = YAML.parse(readFileSync(modelsFile, 'utf8'))
      const mainland = yaml.providers['moonshot-cn']
      expect(mainland.baseUrl).toBe('https://api.moonshot.cn/v1')
      expect(mainland.models.find((model: { id: string }) => model.id === modelId)?.thinking).toMatchObject({
        mode: 'effort', efforts: ['low', 'high', 'max'], defaultLevel: 'max', requiresEffort: true
      })
      // Substitute only the origin. The synthetic key never leaves loopback.
      mainland.baseUrl = `http://127.0.0.1:${address.port}${new URL(mainland.baseUrl).pathname}`
      writeFileSync(modelsFile, YAML.stringify(yaml))
      const result = await runner(['--model', `moonshot-cn/${modelId}`, '--thinking=high', '--no-tools', '--no-skills',
        '--no-extensions', '--no-rules', '--no-title', '--no-session', '--print', 'Kimi fixture prompt'])
      expect(result.stdout, result.stderr).toContain(responseText)
      expect(requests).toEqual([{
        path: '/v1/chat/completions', auth: `Bearer ${fixtureKey}`, model: modelId, effort: 'high', extraFields: []
      }])
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      isolated.cleanup()
    }
  }, 30_000)
})
