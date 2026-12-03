import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import YAML from 'yaml'
import { describe, expect, it, vi } from 'vitest'
import { makeExecRunner } from '../../src/main/omp/settings/OmpConfigCli'
import { binaryAvailable, createIsolatedOmpEnvironment, requireBinary } from './isolated-runtime'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }))
vi.mock('../../src/main/omp', () => ({ detectCli: () => ({ available: false }) }))
import { activeCustomProviderConfig, saveProviderKey } from '../../src/main/customProviders'

const presets = [
  { id: 'stepfun-cn', apiPath: '/v1', key: 'synthetic-step-open-platform' },
  { id: 'step-plan-cn', apiPath: '/step_plan/v1', key: 'synthetic-step-plan' }
] as const

describe('mainland StepFun presets', () => {
  it('registers both routes in pinned OMP and sends the highest Step 5 effort', async () => {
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
    const requests: Array<{ path?: string; auth?: string; body: string }> = []
    const responseText = 'Synthetic Step 5 replied'
    const server = createServer(async (request, response) => {
      if (request.method !== 'POST') { response.writeHead(404).end(); return }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      requests.push({ path: request.url, auth: request.headers.authorization, body: Buffer.concat(chunks).toString('utf8') })
      const chunk = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'step-5',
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
      for (const { id, key } of presets) {
        expect(await saveProviderKey(id, key, { ...config, fetchImpl })).toMatchObject({ ok: true, verified: true })
      }
      const listed = await runner(['models', '--json'])
      const { models } = JSON.parse(listed.stdout)
      for (const { id } of presets) {
        expect(models).toEqual(expect.arrayContaining([expect.objectContaining({
          provider: id, id: 'step-5', input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 64_000,
          reasoning: true, thinking: ['low', 'medium', 'high', 'xhigh', 'max']
        })]))
      }
      expect(models.filter((model: { id: string }) => model.id === 'step-router-v1')).toEqual([
        expect.objectContaining({ provider: 'step-plan-cn', reasoning: false })
      ])

      // Leave the prefix installed by the production preset intact and substitute only the origin.
      // Neither credential validation nor generation sends these synthetic keys to StepFun.
      const modelsFile = config.modelsFile!
      const yaml = YAML.parse(readFileSync(modelsFile, 'utf8'))
      for (const { id, apiPath } of presets) {
        expect(yaml.providers[id].baseUrl).toBe(`https://api.stepfun.com${apiPath}`)
        yaml.providers[id].baseUrl = `http://127.0.0.1:${address.port}${new URL(yaml.providers[id].baseUrl).pathname}`
      }
      writeFileSync(modelsFile, YAML.stringify(yaml))
      for (const { id } of presets) {
        const result = await runner(['--model', `${id}/step-5`, '--thinking=max', '--no-tools', '--no-skills',
          '--no-extensions', '--no-rules', '--no-title', '--no-session', '--print', 'Step 5 fixture prompt'])
        expect(result.stdout, result.stderr).toContain(responseText)
      }
      expect(requests.map(({ path, auth, body }) => ({ path, auth, body: JSON.parse(body) }))).toEqual(presets.map(({ apiPath, key }) => ({
        path: `${apiPath}/chat/completions`, auth: `Bearer ${key}`,
        body: expect.objectContaining({ model: 'step-5', reasoning_effort: 'max', max_tokens: expect.any(Number) })
      })))
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      isolated.cleanup()
    }
  }, 30000)
})
