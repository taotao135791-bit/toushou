import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import YAML from 'yaml'
import { CustomProviderSpec, RuntimeModelInfo } from '../../shared/types'
import { CliRunner } from '../omp/settings/OmpConfigCli'
import { NativeModelThinking } from '../omp/modelThinking'

// customProviders.ts imports ./omp for the default runner's CLI detection —
// the tests always inject an explicit modelsFile + runner, so stub it out.
vi.mock('../omp', () => ({
  detectCli: () => ({ command: 'omp', path: '/usr/local/bin/omp', available: true })
}))

import {
  clearProviderKey,
  deleteCustomProvider,
  installCatalogModel,
  listCustomProviders,
  modelConfigFile,
  repairCatalogModelCapabilities,
  repairDiscoveredModelThinking,
  sanitizeCustomProviderSpec,
  saveCustomProvider,
  saveProviderKey
} from '../customProviders'

let dir: string
let modelsFile: string

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'omp-custom-providers-'))
  modelsFile = path.join(dir, 'models.yml')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

type ExplicitProviderSpec = CustomProviderSpec & { id: string }

function spec(patch: Partial<ExplicitProviderSpec> = {}): ExplicitProviderSpec {
  return {
    id: 'my-gateway',
    baseUrl: 'https://api.example.com/v1',
    api: 'openai-completions',
    apiKey: 'sk-test-123',
    authNone: false,
    discovery: false,
    models: [{ id: 'model-a', name: 'Model A', contextWindow: 128000, maxTokens: 16384 }],
    ...patch
  }
}

/** Runner that reports the given provider ids in `omp models --json`. */
function verifyRunner(providers: string[], ok = true): CliRunner {
  return async (args) => {
    expect(args).toEqual(['models', '--json'])
    return {
      ok,
      stdout: ok ? JSON.stringify({ models: providers.map((p) => ({ provider: p, id: 'm' })) }) : '',
      stderr: ok ? '' : 'boom'
    }
  }
}

function readDoc(): Record<string, Record<string, unknown>> {
  const parsed = YAML.parse(readFileSync(modelsFile, 'utf-8')) as {
    providers: Record<string, Record<string, unknown>>
  }
  return parsed.providers
}

describe('save → list round-trip', () => {
  it('preserves native inputs and can explicitly upgrade a saved text model', async () => {
    const provider = spec()
    const model = provider.models[0]
    const deps = { modelsFile, runner: null, modelCatalog: [] }
    await saveCustomProvider(provider, deps)
    const stored = listCustomProviders(deps)
    expect(stored).toMatchObject({ providers: [{ models: [{ input: ['text'] }] }] })
    await saveCustomProvider({ ...provider, models: [{ ...model, input: ['text', 'image'] }] }, deps)
    await saveCustomProvider(provider, deps)
    expect(readDoc()[provider.id].models).toMatchObject([{ input: ['text', 'image'] }])
    await saveCustomProvider({ ...provider, models: [{ ...model, input: ['text'] }] }, deps)
    expect(readDoc()[provider.id].models).toMatchObject([{ input: ['text'] }])
    expect(sanitizeCustomProviderSpec({ ...provider, models: [{ ...model, input: ['audio'] }] })).toBeNull()
  })

  it('takes inputs from an exact native endpoint + model, never from a similarly named gateway', async () => {
    const provider = spec()
    const model = provider.models[0]
    const catalog: RuntimeModelInfo[] = [{ ...model, provider: provider.id, selector: provider.id + '/' + model.id,
      api: provider.api, baseUrl: provider.baseUrl, reasoning: false, thinking: [], input: ['text', 'image'] }]
    const deps = { modelsFile, runner: null, modelCatalog: catalog }
    await saveCustomProvider(provider, deps)
    expect(readDoc()[provider.id].models).toMatchObject([{ input: ['text', 'image'] }])
    await saveCustomProvider({ ...provider, baseUrl: 'https://other.example/v1', models: [{ ...model, input: null }] }, deps)
    expect(readDoc()[provider.id].models).toMatchObject([{ input: ['text'] }])
  })

  it('keeps a catalog-native API for a new Google model only on the verified provider endpoint', async () => {
    const specGoogle = spec({ id: 'google', api: 'google-generative-ai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      models: [{ id: 'new-id', name: 'New', contextWindow: 500000 }] })
    const catalog: RuntimeModelInfo[] = [{ id: 'published-id', name: 'Published', selector: 'google/published-id', provider: 'google',
      api: specGoogle.api, baseUrl: specGoogle.baseUrl, input: ['text', 'image'], reasoning: false, thinking: [], contextWindow: 1048576 }]
    const deps = { modelsFile, runner: null, modelCatalog: catalog }
    writeFileSync(modelsFile, YAML.stringify({ providers: { google: { apiKey: 'old', headers: { 'X-Header': 'keep' },
      modelOverrides: { 'another-id': { name: 'keep' } } } } }))
    expect(sanitizeCustomProviderSpec(specGoogle)?.api).toBe('google-generative-ai')
    expect(await saveCustomProvider(specGoogle, deps)).toMatchObject({ ok: true })
    expect(readDoc().google).toMatchObject({ api: specGoogle.api, headers: { 'X-Header': 'keep' }, modelOverrides: { 'another-id': { name: 'keep' } },
      models: [{ id: 'new-id', input: ['text'], contextWindow: 500000 }] })
    expect(await saveCustomProvider({ ...specGoogle, baseUrl: 'https://other.example/v1beta' }, deps)).toMatchObject({ ok: false, error: 'invalid-api' })
    expect(await saveCustomProvider({ ...specGoogle, id: 'relay', baseUrl: 'https://other.example/v1beta' }, deps)).toMatchObject({ ok: true })
    expect(await saveCustomProvider({ ...specGoogle, authNone: true }, deps)).toMatchObject({ ok: false, error: 'invalid-api-key' })
    expect(await saveCustomProvider({ ...specGoogle, discovery: true, models: [] }, deps)).toMatchObject({ ok: false, error: 'invalid-models' })
    expect(sanitizeCustomProviderSpec({ ...specGoogle, api: 'openrouter' })).toBeNull()
  })

  it('replaces stale manual limits and preserves native transport, siblings and custom metadata', async () => {
    const provider = spec()
    const model = { id: 'team/pro', name: 'My label', contextWindow: 200000, maxTokens: 1000, input: ['text'] as ['text'] }
    const native: RuntimeModelInfo = { id: model.id, name: 'Official', selector: provider.id + '/' + model.id,
      provider: provider.id, api: provider.api, baseUrl: provider.baseUrl, reasoning: false, thinking: [],
      contextWindow: 1050000, maxTokens: 96000, input: ['text', 'image'] }
    const headers = { 'X-Fixture': 'preserved' }
    writeFileSync(modelsFile, YAML.stringify({ providers: { [provider.id]: {
      apiKey: 'fixture', baseUrl: provider.baseUrl, api: provider.api, headers,
      models: [{ ...model, supportsTools: false }],
      modelOverrides: { [model.id]: { contextWindow: 8000, input: ['text'], name: 'Custom override' } }
    }, sibling: { auth: 'none' } } }))
    const deps = { modelsFile, runner: null, modelCatalog: [native] }
    expect(await saveCustomProvider({ ...provider, models: [model], apiKey: undefined }, deps)).toMatchObject({ ok: true })
    expect(readDoc()).toMatchObject({ [provider.id]: { headers, apiKey: 'fixture',
      models: [{ ...model, input: native.input, contextWindow: native.contextWindow, maxTokens: native.maxTokens, supportsTools: false }],
      modelOverrides: { [model.id]: { contextWindow: native.contextWindow, input: native.input, name: 'Custom override' } }
    }, sibling: { auth: 'none' } })

    const custom = { ...model, baseUrl: 'https://relay.example/v1', maxTokens: 2000 }
    writeFileSync(modelsFile, YAML.stringify({ providers: { [provider.id]: { ...readDoc()[provider.id], models: [custom] } } }))
    expect(listCustomProviders(deps)).toMatchObject({ providers: [{ models: [{ hasCustomTransport: true }] }] })
    await saveCustomProvider({ ...provider, models: [model] }, deps)
    expect(readDoc()[provider.id].models).toMatchObject([{ ...model, baseUrl: custom.baseUrl }])
  })

  it('repairs existing model declarations and overrides idempotently, scoped to the full native ID and endpoint', async () => {
    const provider = spec()
    const native = { provider: provider.id, baseUrl: provider.baseUrl, api: provider.api, id: 'family/pro', name: 'Pro',
      selector: provider.id + '/family/pro', reasoning: false, thinking: [], input: ['text', 'image'] as ['text', 'image'],
      contextWindow: 640000, maxTokens: 12000 }
    const unrelated = { id: 'other/pro', input: ['text'], contextWindow: 200000 }
    const original = { api: provider.api, baseUrl: provider.baseUrl, models: [
      { id: native.id, contextWindow: 256000, input: ['text'], headers: { 'X-Preserve': 'ok' } }, unrelated
    ], modelOverrides: { [native.id]: { contextWindow: 128000, reasoning: false } } }
    const wrongEndpoint = { ...original, baseUrl: 'https://relay.example/v1' }
    const wrongApi = { ...original, api: 'openai-responses' }
    writeFileSync(modelsFile, '# Keep this comment\n' + YAML.stringify({ providers: { [provider.id]: original, relay: wrongEndpoint, dialect: wrongApi } }))
    const candidates = [native, { ...native, provider: 'relay' }, { ...native, provider: 'dialect' }]
    expect(await repairCatalogModelCapabilities(candidates, modelsFile)).toBe(true)
    expect(await repairCatalogModelCapabilities(candidates, modelsFile)).toBe(false)
    expect(readFileSync(modelsFile, 'utf8')).toContain('# Keep this comment')
    expect(readDoc()).toMatchObject({
      [provider.id]: { models: [{ id: native.id, input: native.input, contextWindow: native.contextWindow, maxTokens: native.maxTokens,
        headers: { 'X-Preserve': 'ok' } }, unrelated], modelOverrides: { [native.id]: { contextWindow: native.contextWindow, reasoning: false } } },
      relay: wrongEndpoint, dialect: wrongApi
    })
  })

  it('keeps richer live capabilities on a stock provider while correcting its explicit stale overrides', async () => {
    const native = { provider: 'sample', id: 'v2', name: 'V2', selector: 'sample/v2', api: 'openai-responses',
      baseUrl: 'https://sample.example/v1', input: ['text'] as ['text'], contextWindow: 500000, maxTokens: 10000,
      reasoning: false, thinking: [], discovered: { input: ['text', 'image'] as ['text','image'], contextWindow: 640000, maxTokens: 12000 } }
    const original = '# Credential-only provider\nproviders:\n  sample:\n    apiKey: fixture\n'
    writeFileSync(modelsFile, original)
    expect(await repairCatalogModelCapabilities([native], modelsFile)).toBe(false)
    expect(readFileSync(modelsFile, 'utf8')).toBe(original)
    writeFileSync(modelsFile, YAML.stringify({ providers: { sample: { apiKey: 'fixture', modelOverrides: {
      v2: { maxTokens: 12000 } } } } }))
    expect(await repairCatalogModelCapabilities([native], modelsFile)).toBe(true)
    expect(readDoc().sample.modelOverrides).toEqual({ v2: { maxTokens: 10000 } })
  })

  it('disables an inherited Qianfan V3.2 ladder only on the exact native route', async () => {
    const baseUrl = 'https://qianfan.baidubce.com/v2'
    const id = 'deepseek-v3.2'
    const model: RuntimeModelInfo = {
      provider: 'qianfan', id, selector: `qianfan/${id}`, name: id, baseUrl, api: 'openai-completions',
      input: ['text'], contextWindow: 98_304, maxTokens: 32_768, reasoning: false, thinking: []
    }
    const row = { id, reasoning: true }
    for (const route of [
      { baseUrl: 'https://relay.example/v1', models: [row] },
      { baseUrl, models: [{ ...row, api: 'openai-responses' }] },
      { baseUrl, models: [{ ...row, transport: { baseUrl: 'https://relay.example/v1' } }] },
      { baseUrl, models: [row], modelOverrides: { [id]: { baseUrl: 'https://relay.example/v1' } } }
    ]) {
      const original = YAML.stringify({ providers: { qianfan: route } })
      writeFileSync(modelsFile, original)
      expect(await repairCatalogModelCapabilities([model], modelsFile)).toBe(false)
      expect(readFileSync(modelsFile, 'utf8')).toBe(original)
    }
    writeFileSync(modelsFile, YAML.stringify({ providers: { qianfan: { baseUrl, models: [row,
      { id: 'deepseek-v3.2-think', reasoning: true }
    ] } } }))
    expect(await repairCatalogModelCapabilities([model], modelsFile)).toBe(true)
    expect(await repairCatalogModelCapabilities([model], modelsFile)).toBe(false)
    expect(readDoc().qianfan).toMatchObject({
      models: [{ id, contextWindow: 98_304 }, { id: 'deepseek-v3.2-think', reasoning: true }],
      modelOverrides: { [id]: { reasoning: false } }
    })

    writeFileSync(modelsFile, YAML.stringify({ providers: { qianfan: { apiKey: 'fixture' } } }))
    expect(await repairCatalogModelCapabilities([{
      ...model, discovered: { contextWindow: 131_072, maxTokens: 65_536, input: ['text', 'image'] }
    }], modelsFile)).toBe(true)
    expect(readDoc().qianfan).toMatchObject({ modelOverrides: {
      [id]: { reasoning: false, input: ['text'], contextWindow: 98_304, maxTokens: 32_768 }
    } })
  })

  it('retains native capability declarations when editing the same custom model', async () => {
    const thinking = { mode: 'effort', efforts: ['low', 'high'] }
    const provider = spec()
    writeFileSync(modelsFile, YAML.stringify({ providers: { [provider.id]: {
      baseUrl: provider.baseUrl, api: provider.api,
      models: [{ id: 'model-a', reasoning: true, thinking }]
    } } }))
    expect(await saveCustomProvider(provider, { modelsFile, runner: null })).toMatchObject({ ok: true })
    expect(readDoc()[provider.id].models).toMatchObject([{ id: 'model-a', reasoning: true, thinking }])
  })

  it('persists a thinking toggle without replacing existing mode or effort settings', async () => {
    const provider = spec()
    const thinking = { mode: 'effort', efforts: ['low', 'high'] }
    const runner: CliRunner = async () => {
      const entry = readDoc()[provider.id]
      const override = (entry.modelOverrides as Record<string, { reasoning: boolean }>)['model-a']
      return { ok: true, stderr: '', stdout: JSON.stringify({ models: [{
        provider: provider.id, id: 'model-a', reasoning: override.reasoning,
        thinking: override.reasoning ? thinking.efforts : null
      }] }) }
    }
    writeFileSync(modelsFile, YAML.stringify({ providers: { [provider.id]: {
      baseUrl: provider.baseUrl, api: provider.api, apiKey: provider.apiKey,
      models: [{ id: 'model-a', reasoning: false, thinking }],
      modelOverrides: { 'model-a': { reasoning: false, name: 'Existing model' } }
    } } }))
    for (const reasoning of [true, false]) {
      const models = [{ ...provider.models[0], reasoning }]
      expect(await saveCustomProvider({ ...provider, models }, { modelsFile, runner })).toEqual({ ok: true, verified: true })
      expect(readDoc()[provider.id]).toMatchObject({
        models: [{ id: 'model-a', reasoning, thinking }],
        modelOverrides: { 'model-a': { reasoning, name: 'Existing model' } }
      })
      expect(listCustomProviders({ modelsFile })).toMatchObject({ ok: true, providers: [{ models: [{ id: 'model-a', reasoning }] }] })
    }
  })

  it('rolls back when OMP does not report any configured thinking levels', async () => {
    const provider = spec({ models: [{ id: 'model-a', name: 'Model A', reasoning: true }] })
    const runner: CliRunner = async () => ({ ok: true, stderr: '', stdout: JSON.stringify({ models: [{
      provider: provider.id, id: 'model-a', reasoning: true, thinking: null
    }] }) })
    expect(await saveCustomProvider(provider, { modelsFile, runner })).toEqual({ ok: false, error: 'verify-failed' })
    expect(existsSync(modelsFile)).toBe(false)
  })
  it('saves a provider and lists it back without the key material', async () => {
    const r = await saveCustomProvider(spec(), { modelsFile, runner: verifyRunner(['my-gateway']) })
    expect(r).toEqual({ ok: true, verified: true })

    const entry = readDoc()['my-gateway']
    expect(entry.baseUrl).toBe('https://api.example.com/v1')
    expect(entry.api).toBe('openai-completions')
    expect(entry.apiKey).toBe('sk-test-123')
    expect(entry.models).toEqual([
      { id: 'model-a', name: 'Model A', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 16384 }
    ])

    const list = listCustomProviders({ modelsFile })
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect(list.providers).toHaveLength(1)
    const p = list.providers[0]
    expect(p).toMatchObject({
      id: 'my-gateway',
      baseUrl: 'https://api.example.com/v1',
      api: 'openai-completions',
      hasKey: true,
      authNone: false,
      discovery: false,
      models: [{ id: 'model-a', name: 'Model A', contextWindow: 128000, maxTokens: 16384 }],
      source: 'custom'
    })
    // The key must NEVER leave the main process.
    expect(JSON.stringify(list.providers)).not.toContain('sk-test-123')
  })

  it('defaults a missing model name to the id', async () => {
    const r = await saveCustomProvider(
      spec({ models: [{ id: 'model-b', name: '' }] }),
      { modelsFile, runner: verifyRunner(['my-gateway']) }
    )
    expect(r).toEqual({ ok: true, verified: true })
    expect(readDoc()['my-gateway'].models).toEqual([
      { id: 'model-b', name: 'model-b', reasoning: false, input: ['text'] }
    ])
  })

  it('round-trips a no-key local provider with discovery', async () => {
    const r = await saveCustomProvider(
      spec({ id: 'local-llm', baseUrl: 'http://127.0.0.1:8080/v1', apiKey: undefined, authNone: true, discovery: true, models: [] }),
      { modelsFile, runner: verifyRunner(['local-llm']) }
    )
    expect(r).toEqual({ ok: true, verified: true })
    const entry = readDoc()['local-llm']
    expect(entry.auth).toBe('none')
    expect(entry.apiKey).toBeUndefined()
    expect(entry.discovery).toEqual({ type: 'openai-models-list', injectV1: false })
    expect(entry.models).toBeUndefined()
    const list = listCustomProviders({ modelsFile })
    if (list.ok) {
      expect(list.providers[0]).toMatchObject({ hasKey: false, authNone: true, discovery: true, models: [] })
    } else {
      expect.unreachable()
    }
  })

  it('upserts one provider while preserving other entries verbatim', async () => {
    writeFileSync(
      modelsFile,
      YAML.stringify({
        providers: {
          'other-one': { baseUrl: 'https://other.example.com', apiKey: 'sk-other', models: [{ id: 'x', name: 'X' }] }
        }
      })
    )
    const r = await saveCustomProvider(spec(), { modelsFile, runner: verifyRunner(['my-gateway', 'other-one']) })
    expect(r.ok).toBe(true)
    const doc = readDoc()
    expect(doc['other-one']).toEqual({
      baseUrl: 'https://other.example.com',
      apiKey: 'sk-other',
      models: [{ id: 'x', name: 'X' }]
    })
    expect(doc['my-gateway']).toBeDefined()
  })

  it('keeps the existing key when editing without a new one', async () => {
    await saveCustomProvider(spec(), { modelsFile, runner: verifyRunner(['my-gateway']) })
    const r = await saveCustomProvider(
      spec({ apiKey: undefined, baseUrl: 'https://api2.example.com/v1' }),
      { modelsFile, runner: verifyRunner(['my-gateway']) }
    )
    expect(r.ok).toBe(true)
    const entry = readDoc()['my-gateway']
    expect(entry.apiKey).toBe('sk-test-123')
    expect(entry.baseUrl).toBe('https://api2.example.com/v1')
  })
})

describe('native model thinking repair', () => {
  const effort: NativeModelThinking = { mode: 'effort', efforts: ['low', 'max'] }
  const budget: NativeModelThinking = { mode: 'budget', efforts: ['high'] }
  const model = (provider: string, id: string, thinking: string[] = []): RuntimeModelInfo => ({
    provider, id, selector: `${provider}/${id}`, name: id, reasoning: thinking.length > 0, thinking
  })

  it('uses exact provider and model metadata, including distinct native modes', async () => {
    writeFileSync(modelsFile, '# provider settings\nproviders:\n  cloud-a:\n    apiKey: synthetic\n')
    const models = [model('cloud-a', 'same'), model('cloud-b', 'same'), model('unknown', 'same'), model('cloud-a', 'ready', ['high'])]
    const metadata = new Map([['cloud-a/same', effort], ['cloud-b/same', budget], ['cloud-a/ready', effort]])
    expect(await repairDiscoveredModelThinking(models, metadata, modelsFile)).toBe(true)
    expect(readDoc()).toEqual({
      'cloud-a': { apiKey: 'synthetic', modelOverrides: { same: { reasoning: true, thinking: effort } } },
      'cloud-b': { modelOverrides: { same: { reasoning: true, thinking: budget } } }
    })
    const saved = readFileSync(modelsFile, 'utf8')
    expect(saved).toContain('# provider settings')
    expect(await repairDiscoveredModelThinking(models, metadata, modelsFile)).toBe(false)
    expect(readFileSync(modelsFile, 'utf8')).toBe(saved)
  })

  it('preserves a configured opt-out, explicit models, and a different endpoint', async () => {
    const config = YAML.stringify({ providers: {
      'opted-out': { modelOverrides: { same: { reasoning: false } } },
      explicit: { models: [{ id: 'same', reasoning: false }] },
      gateway: { baseUrl: 'https://example.invalid/v1' }
    } })
    writeFileSync(modelsFile, config)
    const models = [model('opted-out', 'same'), model('explicit', 'same'), model('gateway', 'same')]
    const metadata = new Map(models.map(({ selector }) => [selector, effort]))
    expect(await repairDiscoveredModelThinking(models, metadata, modelsFile)).toBe(false)
    expect(readFileSync(modelsFile, 'utf8')).toBe(config)
  })

  it('repairs missing thinking on an exact catalog route while retaining custom choices', async () => {
    const provider = { baseUrl: 'https://api.example.com/v1', api: 'openai-completions' }
    const overrides = { optedOut: { reasoning: false }, custom: { reasoning: true, thinking: budget } }
    const rows = [
      { id: 'published', reasoning: true },
      { id: 'optedOut' },
      { id: 'custom' },
      { id: 'differentRoute', baseUrl: 'https://other.example.com/v1' }
    ]
    writeFileSync(modelsFile, YAML.stringify({ providers: {
      'cloud-a': { ...provider, apiKey: 'synthetic', models: rows, modelOverrides: overrides }
    } }))
    const models = rows.map(({ id }) => model('cloud-a', id))
    const metadata = new Map(models.map(({ selector }) => [selector, effort]))
    const catalog = new Map(models.map(native => [native.selector, { ...native, ...provider }]))
    expect(await repairDiscoveredModelThinking(models, metadata, modelsFile, catalog)).toBe(true)
    expect(readDoc()['cloud-a']).toEqual({ ...provider, apiKey: 'synthetic', models: rows, modelOverrides: {
      ...overrides, published: { reasoning: true, thinking: effort }
    } })
  })
})

describe('manual provider registration', () => {
  it('keeps multiple exact model IDs under a canonical endpoint and never infers their capabilities by name', async () => {
    const deps = { modelsFile, runner: null, modelCatalog: [] }
    const manual: CustomProviderSpec = {
      ...spec(), id: undefined, baseUrl: 'HTTPS://API.EXAMPLE.COM:443/Tenant/v1/chat/completions/',
      models: [{ id: 'team/model-a', name: 'Model A', input: ['text', 'image'] }]
    }
    const saved = await saveCustomProvider(manual, deps)
    expect(saved).toMatchObject({ ok: true, providerId: expect.stringMatching(/^relay-api-example-com-/) })
    if (!saved.ok || !saved.providerId) throw new Error('Missing generated ID')
    const second = await saveCustomProvider({ ...manual, baseUrl: 'https://api.example.com/Tenant/v1',
      apiKey: undefined, models: [{ id: 'team/model-b', name: 'Model B' }] }, deps)
    expect(second).toEqual({ ok: true, verified: false, providerId: saved.providerId })
    expect(readDoc()[saved.providerId]).toMatchObject({ baseUrl: 'https://api.example.com/Tenant/v1',
      apiKey: 'sk-test-123', models: [
        { id: 'team/model-a', contextWindow: 128000, input: ['text', 'image'], compat: { stripImageInput: false } },
        { id: 'team/model-b', contextWindow: 128000, input: ['text'] }
      ]
    })
    const differentPath = await saveCustomProvider({ ...manual, baseUrl: 'https://api.example.com/tenant/v1' }, deps)
    const differentApi = await saveCustomProvider({ ...manual, api: 'openai-responses', baseUrl: 'https://api.example.com/Tenant/v1' }, deps)
    expect(differentPath).toMatchObject({ ok: true })
    expect(differentApi).toMatchObject({ ok: true })
    expect(Object.keys(readDoc())).toHaveLength(3)
  })

  it('keeps separate relay credentials and finds an existing match even after deleting the first entry', async () => {
    const deps = { modelsFile, runner: null, modelCatalog: [] }
    const request: CustomProviderSpec = { ...spec(), id: undefined }
    const first = await saveCustomProvider(request, deps)
    const second = await saveCustomProvider({ ...request, apiKey: 'sk-second',
      models: [{ id: 'model-b', name: 'Model B' }] }, deps)
    if (!first.ok || !first.providerId || !second.ok || !second.providerId) throw new Error('Missing generated ID')
    expect(second.providerId).toBe(first.providerId + '-2')
    expect(await saveCustomProvider({ ...request, apiKey: undefined }, deps))
      .toEqual({ ok: false, error: 'invalid-api-key' })
    expect(readDoc()).toMatchObject({
      [first.providerId]: { apiKey: request.apiKey, models: [{ id: 'model-a' }] },
      [second.providerId]: { apiKey: 'sk-second', models: [{ id: 'model-b' }] }
    })
    expect(await deleteCustomProvider(first.providerId, deps)).toEqual({ ok: true })
    const added = await saveCustomProvider({ ...request, apiKey: 'sk-second', models: [{ id: 'model-c', name: 'Model C' }] }, deps)
    expect(added).toMatchObject({ ok: true, providerId: second.providerId })
    expect(readDoc()).toMatchObject({
      [second.providerId]: { apiKey: 'sk-second', models: [{ id: 'model-b' }, { id: 'model-c' }] }
    })
    expect(Object.keys(readDoc())).toEqual([second.providerId])
  })

  it('preserves an existing entry if a generated identifier is already occupied', async () => {
    const deps = { modelsFile, runner: null, modelCatalog: [] }
    const manual = { ...spec(), id: undefined }
    const initial = await saveCustomProvider(manual, deps)
    if (!initial.ok || !initial.providerId) throw new Error('Missing generated ID')
    const old = { baseUrl: 'https://unrelated.example/v1', api: 'openai-completions', apiKey: 'different-key' }
    writeFileSync(modelsFile, YAML.stringify({ providers: { [initial.providerId]: old } }))
    const created = await saveCustomProvider(manual, deps)
    expect(created).toMatchObject({ ok: true, providerId: initial.providerId + '-2' })
    expect(readDoc()[initial.providerId]).toEqual(old)
  })

  it('keeps a discovery configuration when no models are currently available, but rolls back schema rejection', async () => {
    const discovery = spec({ discovery: true, models: [] })
    expect(await saveCustomProvider(discovery, { modelsFile, runner: verifyRunner([]) }))
      .toEqual({ ok: true, verified: false })
    const before = readFileSync(modelsFile, 'utf8')
    const runner: CliRunner = async () => ({ ok: true, stdout: '{"models":[]}', stderr: 'models.yaml validation failed:' })
    expect(await saveCustomProvider(discovery, { modelsFile, runner }))
      .toEqual({ ok: false, error: 'verify-failed' })
    expect(readFileSync(modelsFile, 'utf8')).toBe(before)
  })

  it('uses the existing models.yaml rather than creating a higher-precedence models.yml', () => {
    const alternate = path.join(dir, 'models.yaml')
    expect(modelConfigFile(dir)).toBe(modelsFile)
    writeFileSync(alternate, 'providers: {}\n')
    expect(modelConfigFile(dir)).toBe(alternate)
    writeFileSync(modelsFile, 'providers: {}\n')
    expect(modelConfigFile(dir)).toBe(modelsFile)
  })

  it('rotates a manually declared relay key without requiring /models privileges', async () => {
    await saveCustomProvider(spec(), { modelsFile, runner: verifyRunner(['my-gateway']) })
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error('unexpected discovery'))
    expect(await saveProviderKey('my-gateway', 'sk-rotation', {
      modelsFile, runner: verifyRunner(['my-gateway']), fetchImpl
    })).toEqual({ ok: true, verified: true })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(readDoc()['my-gateway'].apiKey).toBe('sk-rotation')
  })
})

describe('catalog model registration', () => {
  const model: RuntimeModelInfo = {
    id: 'step-5', name: 'Step 5', selector: 'stepfun/step-5', provider: 'stepfun',
    baseUrl: 'https://api.stepfun.ai/v1', api: 'openai-completions',
    reasoning: true, thinking: [], input: ['text', 'image'], contextWindow: 256000, maxTokens: 64000
  }

  it('preserves credentials, legacy models and comments while registering the exact native model', async () => {
    const before = 'providers:\n  stepfun:\n    apiKey: example # keep this note\n    models:\n      - id: step-previous\n'
    writeFileSync(modelsFile, before)
    const runner: CliRunner = async () => ({ ok: true, stderr: '', stdout: JSON.stringify({ models: [model] }) })
    expect(await installCatalogModel(model, undefined, { modelsFile, runner })).toBe('ready')
    expect(readFileSync(modelsFile, 'utf8')).toContain('# keep this note')
    expect(readDoc().stepfun).toMatchObject({ baseUrl: model.baseUrl, api: model.api, apiKey: 'example', models: [
      { id: 'step-previous' },
      { id: model.id, input: model.input, contextWindow: model.contextWindow, maxTokens: model.maxTokens,
        compat: { stripImageInput: false } }
    ] })
  })

  it('keeps a configured route and rejects a misleading registration when OMP only reports another model', async () => {
    const before = 'providers:\n  stepfun:\n    apiKey: example\n'
    writeFileSync(modelsFile, before)
    const runner = verifyRunner(['stepfun'])
    expect(await installCatalogModel(model, undefined, { modelsFile, runner })).toBe('failed')
    expect(readFileSync(modelsFile, 'utf8')).toBe(before)
    const relay = before + '    baseUrl: https://unrelated.example/v1\n'
    writeFileSync(modelsFile, relay)
    expect(await installCatalogModel(model, undefined, { modelsFile, runner })).toBe('unsupported')
    expect(readFileSync(modelsFile, 'utf8')).toBe(relay)
  })

  it('requires a configured key instead of inventing a credential for the user', async () => {
    expect(await installCatalogModel(model, undefined, { modelsFile, runner: verifyRunner([]) })).toBe('key-required')
    expect(existsSync(modelsFile)).toBe(false)
  })

  it('does not replace the working route of another native model using the same API', async () => {
    const before = 'providers:\n  stepfun:\n    apiKey: example\n'
    writeFileSync(modelsFile, before)
    const runner = vi.fn(verifyRunner(['stepfun']))
    expect(await installCatalogModel(model, undefined, { modelsFile, runner, existingRoutes: [
      { ...model, id: 'step-legacy', selector: 'stepfun/step-legacy', baseUrl: 'https://another-route.example/v1' }
    ] })).toBe('unsupported')
    expect(readFileSync(modelsFile, 'utf8')).toBe(before)
    expect(runner).not.toHaveBeenCalled()
  })
})

describe('spec validation', () => {
  const rejects: Array<[string, CustomProviderSpec, string]> = [
    ['bad id', spec({ id: 'My Gateway!' }), 'invalid-id'],
    ['flag-shaped id', spec({ id: '-evil' }), 'invalid-id'],
    ['remote http baseUrl', spec({ baseUrl: 'http://api.example.com/v1' }), 'invalid-base-url'],
    ['non-url baseUrl', spec({ baseUrl: 'api.example.com' }), 'invalid-base-url'],
    ['baseUrl with spaces', spec({ baseUrl: 'https://api.exam ple.com' }), 'invalid-base-url'],
    ['unknown api', spec({ api: 'unknown-api' as never }), 'invalid-api'],
    ['baseUrl with URL credentials', spec({ baseUrl: 'https://user:pass@api.example.com' }), 'invalid-base-url'],
    ['baseUrl with URL query', spec({ baseUrl: 'https://api.example.com/v1?api_key=example' }), 'invalid-base-url'],
    ['model ID with spaces', spec({ models: [{ id: 'provider/a b', name: 'A' }] }), 'invalid-models'],
    ['empty key', spec({ apiKey: '   ' }), 'invalid-api-key'],
    ['key over 1000 chars', spec({ apiKey: 'k'.repeat(1001) }), 'invalid-api-key'],
    ['key with newline', spec({ apiKey: 'sk-a\nb' }), 'invalid-api-key'],
    ['no key and not auth-none', spec({ apiKey: undefined }), 'invalid-api-key'],
    ['no models without discovery', spec({ models: [] }), 'invalid-models'],
    ['discovery AND models', spec({ discovery: true, models: [{ id: 'a', name: 'A' }] }), 'invalid-models'],
    ['model without id', spec({ models: [{ id: ' ', name: 'A' }] }), 'invalid-models'],
    ['zero contextWindow', spec({ models: [{ id: 'a', name: 'A', contextWindow: 0 }] }), 'invalid-models'],
    ['negative maxTokens', spec({ models: [{ id: 'a', name: 'A', maxTokens: -1 }] }), 'invalid-models'],
    ['fractional contextWindow', spec({ models: [{ id: 'a', name: 'A', contextWindow: 1.5 }] }), 'invalid-models']
  ]

  it.each(rejects)('rejects %s before touching disk', async (_name, bad, code) => {
    const r = await saveCustomProvider(bad, { modelsFile, runner: verifyRunner(['my-gateway']) })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toBe(code)
    expect(existsSync(modelsFile)).toBe(false)
  })

  it('accepts loopback http baseUrls', async () => {
    for (const baseUrl of ['http://127.0.0.1:11434/v1', 'http://localhost:8080']) {
      const r = await saveCustomProvider(
        spec({ id: 'local-llm', baseUrl, apiKey: undefined, authNone: true }),
        { modelsFile, runner: verifyRunner(['local-llm']) }
      )
      expect(r.ok).toBe(true)
    }
  })
})

describe('runtime verification', () => {
  it('rolls back to the pre-write bytes when omp does not list the provider', async () => {
    writeFileSync(modelsFile, YAML.stringify({ providers: { 'keep-me': { baseUrl: 'https://k.example.com', apiKey: 'k' } } }))
    const before = readFileSync(modelsFile, 'utf-8')
    const r = await saveCustomProvider(spec(), { modelsFile, runner: verifyRunner(['keep-me']) })
    expect(r).toEqual({ ok: false, error: 'verify-failed' })
    expect(readFileSync(modelsFile, 'utf-8')).toBe(before)
  })

  it('removes the file again when a first-time save fails verification', async () => {
    const r = await saveCustomProvider(spec(), { modelsFile, runner: verifyRunner([]) })
    expect(r).toEqual({ ok: false, error: 'verify-failed' })
    expect(existsSync(modelsFile)).toBe(false)
  })

  it('degrades to verified:false without rollback when the CLI fails', async () => {
    const r = await saveCustomProvider(spec(), { modelsFile, runner: verifyRunner([], false) })
    expect(r).toEqual({ ok: true, verified: false })
    expect(readDoc()['my-gateway']).toBeDefined()
  })

  it('degrades to verified:false when verification is explicitly skipped', async () => {
    const r = await saveCustomProvider(spec(), { modelsFile, runner: null })
    expect(r).toEqual({ ok: true, verified: false })
    expect(readDoc()['my-gateway']).toBeDefined()
  })
})

describe('list honesty', () => {
  it('reports a parse error for broken YAML instead of throwing', () => {
    writeFileSync(modelsFile, 'providers:\n  - [unbalanced')
    const r = listCustomProviders({ modelsFile })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toBe('parse')
  })

  it('reports a shape error for foreign root keys', () => {
    writeFileSync(modelsFile, YAML.stringify({ providers: {}, somethingElse: 1 }))
    const r = listCustomProviders({ modelsFile })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toBe('parse')
  })

  it('returns an empty list when the file does not exist', () => {
    expect(listCustomProviders({ modelsFile })).toEqual({ ok: true, providers: [] })
  })

  it('refuses to overwrite an unparseable file on save', async () => {
    writeFileSync(modelsFile, '{{{')
    const r = await saveCustomProvider(spec(), { modelsFile, runner: verifyRunner(['my-gateway']) })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toBe('parse')
    expect(readFileSync(modelsFile, 'utf-8')).toBe('{{{')
  })
})

describe('delete', () => {
  it('removes only the target provider and keeps an empty map at zero', async () => {
    await saveCustomProvider(spec(), { modelsFile, runner: verifyRunner(['my-gateway']) })
    await saveCustomProvider(spec({ id: 'second', baseUrl: 'https://s.example.com' }), {
      modelsFile,
      runner: verifyRunner(['my-gateway', 'second'])
    })
    expect((await deleteCustomProvider('my-gateway', { modelsFile })).ok).toBe(true)
    let doc = readDoc()
    expect(doc['my-gateway']).toBeUndefined()
    expect(doc['second']).toBeDefined()

    // Last provider out: file stays with an empty providers map (valid for omp).
    expect((await deleteCustomProvider('second', { modelsFile })).ok).toBe(true)
    doc = readDoc()
    expect(doc).toEqual({})
    expect(existsSync(modelsFile)).toBe(true)
  })

  it('is a no-op success for unknown ids and missing files', async () => {
    expect((await deleteCustomProvider('nope', { modelsFile })).ok).toBe(true)
    await saveCustomProvider(spec(), { modelsFile, runner: verifyRunner(['my-gateway']) })
    expect((await deleteCustomProvider('nope', { modelsFile })).ok).toBe(true)
    expect(readDoc()['my-gateway']).toBeDefined()
  })

  it('rejects invalid ids', async () => {
    expect((await deleteCustomProvider('Bad Id', { modelsFile })).ok).toBe(false)
  })
})

describe('sanitizeCustomProviderSpec (IPC boundary)', () => {
  it('whitelists fields and re-types the payload', () => {
    const s = sanitizeCustomProviderSpec({
      id: 'a',
      baseUrl: 'https://x.example.com',
      api: 'openai-completions',
      apiKey: 42, // wrong type — dropped
      authNone: 'yes', // wrong type — coerced false
      discovery: true,
      models: [{ id: 'm', name: 'M', contextWindow: 1000, extra: 'dropped' }],
      hacker: 'ignored'
    })
    expect(s).toEqual({
      id: 'a',
      baseUrl: 'https://x.example.com',
      api: 'openai-completions',
      apiKey: undefined,
      authNone: false,
      discovery: true,
      models: [{ id: 'm', name: 'M', contextWindow: 1000 }]
    })
  })

  it('rejects structurally invalid payloads', () => {
    expect(sanitizeCustomProviderSpec(null)).toBeNull()
    expect(sanitizeCustomProviderSpec('x')).toBeNull()
    expect(sanitizeCustomProviderSpec({ id: 1, baseUrl: 'https://x' })).toBeNull()
    expect(sanitizeCustomProviderSpec({ id: 'a', baseUrl: 'https://x', api: 'nope' })).toBeNull()
    // name is optional (falls back to the id) — but a non-string name is not.
    expect(
      sanitizeCustomProviderSpec({ id: 'a', baseUrl: 'https://x', api: 'openai-completions', models: [{ id: 'm', name: 1 }] })
    ).toBeNull()
    expect(
      sanitizeCustomProviderSpec({ id: 'a', baseUrl: 'https://x', api: 'openai-completions', models: [{ id: 'm' }] })
    ).toMatchObject({ models: [{ id: 'm', name: '' }] })
    expect(sanitizeCustomProviderSpec({
      baseUrl: 'https://x', api: 'openai-completions', models: [{ id: 'm', reasoning: 'yes' }]
    })).toBeNull()
    expect(
      sanitizeCustomProviderSpec({
        id: 'a',
        baseUrl: 'https://x',
        api: 'openai-completions',
        models: [{ id: 'm', name: 'M', contextWindow: NaN }]
      })
    ).toBeNull()
  })
})

describe('saveProviderKey / clearProviderKey', () => {
  /** Runner that serves both `models --json` verification and logout cleanup. */
  function keyRunner(providers: string[], calls: string[][]): CliRunner {
    return async (args) => {
      calls.push(args)
      if (args[0] === 'auth-broker') return { ok: true, stdout: '', stderr: '' }
      return {
        ok: true,
        stdout: JSON.stringify({ models: providers.map((p) => ({ provider: p, id: 'm' })) }),
        stderr: ''
      }
    }
  }

  it('writes an override-only apiKey entry for a built-in provider', async () => {
    const r = await saveProviderKey('deepseek', 'sk-live-1', {
      modelsFile,
      runner: keyRunner(['deepseek'], [])
    })
    expect(r).toEqual({ ok: true, verified: true })
    expect(readDoc().deepseek).toEqual({ apiKey: 'sk-live-1' })
  })

  it('preserves a custom provider’s other fields when setting its key', async () => {
    await saveCustomProvider(spec(), { modelsFile, runner: verifyRunner(['my-gateway']) })
    const r = await saveProviderKey('my-gateway', 'sk-new', {
      modelsFile,
      runner: keyRunner(['my-gateway'], []),
      fetchImpl: (() => Promise.resolve({ status: 200 })) as unknown as typeof fetch
    })
    expect(r.ok).toBe(true)
    const entry = readDoc()['my-gateway']
    expect(entry.apiKey).toBe('sk-new')
    expect(entry.baseUrl).toBe('https://api.example.com/v1')
    expect(entry.models).toHaveLength(1)
  })

  it('replaces a keyless marker with the real key', async () => {
    await saveCustomProvider(spec({ apiKey: undefined, authNone: true }), {
      modelsFile,
      runner: verifyRunner(['my-gateway'])
    })
    await saveProviderKey('my-gateway', 'sk-new', { modelsFile, runner: keyRunner(['my-gateway'], []), fetchImpl: (() => Promise.resolve({ status: 200 })) as unknown as typeof fetch })
    const entry = readDoc()['my-gateway']
    expect(entry.apiKey).toBe('sk-new')
    expect(entry.auth).toBeUndefined()
  })

  it('rolls back when the runtime does not recognize the credential', async () => {
    const r = await saveProviderKey('deepseek', 'sk-x', { modelsFile, runner: keyRunner([], []) })
    expect(r).toMatchObject({ ok: false, error: 'verify-failed' })
    expect(existsSync(modelsFile)).toBe(false)
  })

  it('rejects invalid input without touching disk', async () => {
    expect(await saveProviderKey('BAD ID', 'sk', { modelsFile, runner: null })).toMatchObject({
      ok: false,
      error: 'invalid-id'
    })
    expect(await saveProviderKey('deepseek', '  ', { modelsFile, runner: null })).toMatchObject({
      ok: false,
      error: 'invalid-api-key'
    })
    expect(existsSync(modelsFile)).toBe(false)
  })

  it('clear removes the key and drops an entry that held nothing else', async () => {
    const calls: string[][] = []
    await saveProviderKey('deepseek', 'sk-live-1', { modelsFile, runner: keyRunner(['deepseek'], calls) })
    const r = await clearProviderKey('deepseek', { modelsFile, runner: keyRunner([], calls) })
    expect(r.ok).toBe(true)
    expect(readDoc().deepseek).toBeUndefined()
    // Vault cleanup ran too (earlier login flows may have stored a credential).
    expect(calls.some((c) => c[0] === 'auth-broker' && c[1] === 'logout' && c[2] === 'deepseek')).toBe(true)
  })

  it('clear keeps a custom provider entry, minus the key', async () => {
    await saveCustomProvider(spec(), { modelsFile, runner: verifyRunner(['my-gateway']) })
    const r = await clearProviderKey('my-gateway', { modelsFile, runner: keyRunner([], []) })
    expect(r.ok).toBe(true)
    const entry = readDoc()['my-gateway']
    expect(entry.apiKey).toBeUndefined()
    expect(entry.baseUrl).toBe('https://api.example.com/v1')
  })

  it('clear is a no-op when nothing is stored', async () => {
    const r = await clearProviderKey('deepseek', { modelsFile, runner: keyRunner([], []) })
    expect(r.ok).toBe(true)
  })
})

describe('live key check', () => {
  const fetchAs = (status: number): typeof fetch =>
    (() => Promise.resolve({ status })) as unknown as typeof fetch

  it('rejects a key the provider actively refuses, rolling the file back', async () => {
    await saveCustomProvider(spec({ discovery: true, models: [] }), { modelsFile, runner: verifyRunner(['my-gateway']) })
    const before = readFileSync(modelsFile, 'utf-8')
    const r = await saveProviderKey('my-gateway', 'sk-wrong', {
      modelsFile,
      runner: keyRunnerForLive(['my-gateway']),
      fetchImpl: fetchAs(401)
    })
    expect(r).toMatchObject({ ok: false, error: 'invalid-api-key' })
    expect(readFileSync(modelsFile, 'utf-8')).toBe(before)
  })

  it('saves when the provider answers 200', async () => {
    await saveCustomProvider(spec({ discovery: true, models: [] }), { modelsFile, runner: verifyRunner(['my-gateway']) })
    const r = await saveProviderKey('my-gateway', 'sk-right', {
      modelsFile,
      runner: keyRunnerForLive(['my-gateway']),
      fetchImpl: fetchAs(200)
    })
    expect(r).toEqual({ ok: true, verified: true })
    expect(readDoc()['my-gateway'].apiKey).toBe('sk-right')
  })

  it('never false-negatives: a network error during the live check still saves', async () => {
    await saveCustomProvider(spec({ discovery: true, models: [] }), { modelsFile, runner: verifyRunner(['my-gateway']) })
    const r = await saveProviderKey('my-gateway', 'sk-maybe', {
      modelsFile,
      runner: keyRunnerForLive(['my-gateway']),
      fetchImpl: (() => Promise.reject(new Error('network down'))) as unknown as typeof fetch
    })
    expect(r.ok).toBe(true)
    expect(readDoc()['my-gateway'].apiKey).toBe('sk-maybe')
  })
})

/** Runner for live-check tests (models verification only). */
function keyRunnerForLive(providers: string[]): CliRunner {
  return async () => ({
    ok: true,
    stdout: JSON.stringify({ models: providers.map((p) => ({ provider: p, id: 'm' })) }),
    stderr: ''
  })
}
