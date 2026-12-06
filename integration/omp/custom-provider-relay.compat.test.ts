import { createServer, IncomingHttpHeaders } from 'node:http'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { CustomProviderApi } from '../../src/shared/types'
import { makeExecRunner } from '../../src/main/omp/settings/OmpConfigCli'
import { binaryAvailable, createIsolatedOmpEnvironment, requireBinary } from './isolated-runtime'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }))
vi.mock('../../src/main/omp', () => ({ detectCli: () => ({ available: false }) }))
import { activeCustomProviderConfig, saveCustomProvider, sanitizeCustomProviderSpec } from '../../src/main/customProviders'

const token = 'synthetic-relay-api-key'
const modelId = 'relay-model'
const reply = 'Relay fixture replied'

function sse(payload: Record<string, unknown>, name?: string): string {
  return (name ? 'event: ' + name + '\n' : '') + 'data: ' + JSON.stringify(payload) + '\n\n'
}

function fixtureStream(api: CustomProviderApi): string {
  if (api === 'openai-completions') {
    return sse({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: modelId,
      choices: [{ index: 0, delta: { content: reply }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n'
  }
  if (api === 'openai-responses') {
    const item = { id: 'msg-fixture', type: 'message', role: 'assistant', status: 'in_progress', content: [] }
    const finalItem = { ...item, status: 'completed', content: [{ type: 'output_text', text: reply, annotations: [] }] }
    const response = { id: 'resp-fixture', object: 'response', model: modelId, output: [finalItem], status: 'completed',
      usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 } }
    return sse({ type: 'response.created', response: { ...response, output: [], status: 'in_progress' } }) +
      sse({ type: 'response.output_item.added', output_index: 0, item }) +
      sse({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: reply }) +
      sse({ type: 'response.output_item.done', output_index: 0, item: finalItem }) +
      sse({ type: 'response.completed', response })
  }
  if (api === 'anthropic-messages') {
    const events = [
      { type: 'message_start', message: { id: 'fixture', type: 'message', role: 'assistant', model: modelId, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
      { type: 'message_stop' }
    ]
    return events.map(event => sse(event, event.type)).join('')
  }
  return sse({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: reply }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 } })
}

const cases = [
  { api: 'openai-completions', pastedPath: '/Gateway/v1/chat/completions', generationPath: '/Gateway/v1/chat/completions',
    header: 'authorization', value: 'Bearer ' + token, reasoning: { reasoning_effort: 'high' } },
  { api: 'openai-responses', pastedPath: '/Gateway/v1/responses', generationPath: '/Gateway/v1/responses',
    header: 'authorization', value: 'Bearer ' + token, reasoning: { reasoning: { effort: 'high' } } },
  { api: 'anthropic-messages', pastedPath: '/Gateway/v1/messages', generationPath: '/Gateway/v1/messages',
    header: 'authorization', value: 'Bearer ' + token, reasoning: { thinking: { type: 'enabled', budget_tokens: expect.any(Number) } } },
  { api: 'google-generative-ai', pastedPath: '/Gateway/v1beta', generationPath: '/Gateway/v1beta/models/' + modelId + ':streamGenerateContent',
    header: 'x-goog-api-key', value: token, reasoning: { generationConfig: { thinkingConfig: { thinkingBudget: expect.any(Number) } } } }
] as const

describe('manual API connections', () => {
  it.each(cases)('sends the configured model and thinking level over $api without model discovery', async ({ api, pastedPath, generationPath, header, value, reasoning }) => {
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
    const requests: { method?: string; path: string; headers: IncomingHttpHeaders; body: string }[] = []
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const path = (request.url ?? '').split('?')[0]
      requests.push({ method: request.method, path, headers: request.headers, body: Buffer.concat(chunks).toString('utf8') })
      if (request.method !== 'POST' || path !== generationPath) {
        response.writeHead(404).end()
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(fixtureStream(api))
    })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Missing loopback port')
      const runner = makeExecRunner(bin, { cwd: isolated.agentDir, env: isolated.env, envMode: 'replace', timeoutMs: 20_000 })
      const alternate = path.join(isolated.agentDir, 'models.yaml')
      writeFileSync(alternate, 'providers: {}')
      const config = await activeCustomProviderConfig(runner)
      expect(config.modelsFile).toBe(alternate)
      const spec = sanitizeCustomProviderSpec({
        api, baseUrl: 'http://127.0.0.1:' + address.port + pastedPath, apiKey: token,
        models: [{ id: modelId, reasoning: true }]
      })
      expect(spec).not.toBeNull()
      const saved = await saveCustomProvider(spec!, config)
      expect(saved).toMatchObject({ ok: true, verified: true, providerId: expect.stringMatching(/^relay-/) })
      if (!saved.ok) throw new Error(saved.error)
      const result = await runner(['--model', saved.providerId + '/' + modelId, '--thinking=high',
        '--no-tools', '--no-skills', '--no-extensions', '--no-rules', '--no-title', '--no-session', '--print', 'Relay fixture prompt'])
      expect(requests.map(request => ({ method: request.method, path: request.path })), result.stderr)
        .toEqual([{ method: 'POST', path: generationPath }])
      expect(requests[0].headers[header]).toBe(value)
      if (api === 'anthropic-messages') expect(String(requests[0].headers['anthropic-beta'] ?? '')).not.toContain('oauth-')
      expect(requests[0].body).toContain('Relay fixture prompt')
      expect(JSON.parse(requests[0].body)).toMatchObject(reasoning)
      expect(result.stdout, result.stderr).toContain(reply)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      isolated.cleanup()
    }
  }, 30000)
})
