import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import YAML from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CliRunner } from '../omp/settings/OmpConfigCli'

vi.mock('../omp', () => ({ detectCli: () => ({ available: false }) }))
import { clearProviderKey, saveProviderKey } from '../customProviders'

const stepFive = {
  id: 'step-5', reasoning: true, input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 64_000,
  thinking: { mode: 'effort', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  compat: { maxTokensField: 'max_tokens', stripImageInput: false }
}

let dir: string
let modelsFile: string

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'step-fun-presets-'))
  modelsFile = path.join(dir, 'models.yml')
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

function modelsYaml() {
  return YAML.parse(readFileSync(modelsFile, 'utf8')) as { providers: Record<string, {
    apiKey: string; baseUrl: string; api: string; models?: Array<{ id: string; reasoning: boolean; thinking?: { efforts: string[] } }>
  }> }
}

const runner: CliRunner = async args => {
  if (args[0] === 'auth-broker') return { ok: true, stdout: '', stderr: '' }
  expect(args).toEqual(['models', '--json'])
  const models = Object.entries(modelsYaml().providers).flatMap(([provider, entry]) =>
    entry.models?.map(model => ({ provider, ...model, thinking: model.thinking?.efforts })) ?? [])
  return { ok: true, stdout: JSON.stringify({ models }), stderr: '' }
}

describe('StepFun mainland credentials', () => {
  it('registers and validates each preset using its own domestic endpoint and key', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'))
    expect(await saveProviderKey('stepfun-cn', ' synthetic-open-platform ', { modelsFile, runner, fetchImpl })).toEqual({ ok: true, verified: true })
    expect(await saveProviderKey('step-plan-cn', 'synthetic-step-plan', { modelsFile, runner, fetchImpl })).toEqual({ ok: true, verified: true })
    expect(fetchImpl.mock.calls).toEqual([
      ['https://api.stepfun.com/v1/models', expect.objectContaining({ headers: { authorization: 'Bearer synthetic-open-platform' }, redirect: 'manual' })],
      ['https://api.stepfun.com/step_plan/v1/models', expect.objectContaining({ headers: { authorization: 'Bearer synthetic-step-plan' }, redirect: 'manual' })]
    ])
    const { providers } = modelsYaml()
    expect(providers['stepfun-cn']).toMatchObject({ api: 'openai-completions', baseUrl: 'https://api.stepfun.com/v1',
      apiKey: 'synthetic-open-platform', models: expect.arrayContaining([expect.objectContaining(stepFive)]) })
    expect(providers['stepfun-cn'].models?.some(model => model.id === 'step-router-v1')).toBe(false)
    expect(providers['step-plan-cn']).toMatchObject({ api: 'openai-completions', baseUrl: 'https://api.stepfun.com/step_plan/v1',
      apiKey: 'synthetic-step-plan', models: expect.arrayContaining([expect.objectContaining(stepFive), expect.objectContaining({ id: 'step-router-v1', reasoning: false })]) })
  })

  it('restores the same bytes on rejected key rotation and removes only the chosen preset', async () => {
    writeFileSync(modelsFile, 'providers:\n  stepfun:\n    apiKey: synthetic-international\n')
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'))
    const deps = { modelsFile, runner, fetchImpl }
    expect((await saveProviderKey('stepfun-cn', 'synthetic-open-platform', deps)).ok).toBe(true)
    expect((await saveProviderKey('step-plan-cn', 'synthetic-step-plan', deps)).ok).toBe(true)
    const previous = readFileSync(modelsFile)
    fetchImpl.mockResolvedValueOnce(new Response('{}', { status: 401 }))
    expect(await saveProviderKey('step-plan-cn', 'wrong-fixture-key', deps)).toMatchObject({ ok: false, error: 'invalid-api-key' })
    expect(readFileSync(modelsFile)).toEqual(previous)

    expect(await clearProviderKey('step-plan-cn', deps)).toEqual({ ok: true })
    const { providers } = modelsYaml()
    expect(providers['step-plan-cn']).toBeUndefined()
    expect(providers['stepfun-cn'].apiKey).toBe('synthetic-open-platform')
    expect(providers.stepfun.apiKey).toBe('synthetic-international')
  })
})
