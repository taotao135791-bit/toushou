import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { detectCli } from '../omp/OmpCapabilities'
import {
  bundledCatalogFile,
  catalogOrigin,
  listOmpModelCatalog,
  listOmpModelCapabilities,
  listOmpModelThinking,
  refreshModelCatalog,
  refreshedCatalogFile
} from '../omp/settings/OmpModelCatalog'

vi.mock('../omp/OmpCapabilities', () => ({ detectCli: vi.fn(() => ({ available: false, command: 'omp' })) }))

let root: string
let appPath: string
let userDataDir: string

const CATALOG = {
  'test-prov': {
    'model-a': { id: 'model-a', name: 'Model A', provider: 'test-prov', reasoning: true },
    'test-prov/model-b': { id: 'test-prov/model-b', name: 'Model B' }
  }
}

function compact(provider = 'gateway', id = `${provider}/vision`, baseUrl = 'https://gateway.example/v1') {
  return {
    version: 1,
    keys: ['api', 'baseUrl', 'input', 'contextWindow', 'maxTokens', 'reasoning', 'thinking', 'mode', 'efforts', 'kind'],
    booleanShapes: [[], [5]],
    nodes: [
      [0, [0, 'openai-completions', 1, baseUrl], 1, [1]],
      [1, ['text', 'image']],
      [1, ['low', 'high']],
      [0, [7, 'effort', 8, [2]], 0, []],
      [0, [2, [1], 3, 1_000_000, 4, 384_000, 6, [3]], 0, []],
      [0, [2, [1], 9, 'image'], 0, []]
    ],
    compat: [],
    providers: [[provider, [0], [[id, [4]], ['render-image', [5]]]]]
  }
}

function writeBundled(catalog: unknown = CATALOG): void {
  const dir = path.join(appPath, 'resources', 'pi-catalog')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'models.json'), JSON.stringify(catalog))
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'omp-catalog-test-'))
  appPath = path.join(root, 'app')
  userDataDir = path.join(root, 'userData')
  mkdirSync(appPath, { recursive: true })
  mkdirSync(userDataDir, { recursive: true })
})

afterEach(() => {
  vi.mocked(detectCli).mockReset()
  vi.mocked(detectCli).mockReturnValue({ available: false, command: 'omp' })
  rmSync(root, { recursive: true, force: true })
})

describe('layered catalog loading', () => {
  it('falls back to the bundled snapshot', async () => {
    writeBundled()
    const models = await listOmpModelCatalog(undefined, { appPath, userDataDir })
    const ids = models.filter((m) => m.provider === 'test-prov').map((m) => m.id)
    expect(ids).toEqual(['model-a', 'model-b'])
    expect(catalogOrigin({ appPath, userDataDir })).toBe('bundled')
  })

  it('decodes compact model rows and retains provider-level fields and exact chat IDs', async () => {
    writeBundled(compact())
    const models = await listOmpModelCatalog('gateway', { appPath, userDataDir })
    expect(models).toEqual([expect.objectContaining({
      selector: 'gateway/gateway/vision', id: 'gateway/vision', provider: 'gateway',
      input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 384_000,
      reasoning: true, thinking: ['low', 'high'], api: 'openai-completions', baseUrl: 'https://gateway.example/v1'
    })])
  })

  it('uses a bundled compact entry ahead of stale refreshed metadata and accepts newer compact catalogs', () => {
    writeBundled(compact())
    writeFileSync(refreshedCatalogFile(userDataDir)!, JSON.stringify({ gateway: {
      old: { id: 'gateway/vision', provider: 'gateway', input: ['text'] },
      unlisted: { id: 'additional' }
    } }))
    expect(catalogOrigin({ appPath, userDataDir })).toBe('bundled')
    expect(listOmpModelCapabilities({ appPath, userDataDir }).get('gateway/gateway/vision')?.input).toEqual(['text', 'image'])
    expect(listOmpModelCapabilities({ appPath, userDataDir }).has('gateway/additional')).toBe(true)

    writeFileSync(refreshedCatalogFile(userDataDir)!, JSON.stringify(compact('gateway', 'gateway/vision', 'https://new.example/v1')))
    expect(catalogOrigin({ appPath, userDataDir })).toBe('refreshed')
    expect(listOmpModelCapabilities({ appPath, userDataDir }).get('gateway/gateway/vision')?.baseUrl).toBe('https://new.example/v1')
  })

  it('prefers a dated app snapshot to a pre-upgrade compact refresh', () => {
    const options = { appPath, userDataDir }
    writeBundled({ ...compact(), sourceUpdatedAt: '2026-12-02T21:15:21Z' })
    const cached = refreshedCatalogFile(userDataDir)!
    writeFileSync(cached, JSON.stringify(compact('gateway', 'gateway/vision', 'https://old.example/v1')))

    const before = new Date('2026-11-20T10:00:00Z')
    utimesSync(cached, before, before)
    expect(catalogOrigin(options)).toBe('bundled')
    expect(listOmpModelCapabilities(options).get('gateway/gateway/vision')?.baseUrl).toBe('https://gateway.example/v1')

    const after = new Date('2026-12-03T10:00:00Z')
    utimesSync(cached, after, after)
    expect(catalogOrigin(options)).toBe('refreshed')
    expect(listOmpModelCapabilities(options).get('gateway/gateway/vision')?.baseUrl).toBe('https://old.example/v1')
  })

  it('takes newer input and context facts while respecting runtime connection details', () => {
    const opts = { appPath, userDataDir }
    const cli = path.join(root, 'omp')
    writeFileSync(cli, '')
    const installed = path.join(root, 'node_modules', '@oh-my-pi', 'pi-catalog', 'src')
    mkdirSync(installed, { recursive: true })
    const api = 'openai-completions'
    writeFileSync(path.join(installed, 'models.json'), JSON.stringify({ gateway: {
      vision: { id: 'vision', api, baseUrl: 'https://gateway.example/v1/', input: ['text'], contextWindow: 32_000 },
      previous: { id: 'previous', api, baseUrl: 'https://previous.example/v1', input: ['text'], contextWindow: 16_000 }
    } }))
    vi.mocked(detectCli).mockReturnValue({ available: true, command: 'omp', path: cli })
    writeBundled({ gateway: {
      vision: { id: 'vision', api, baseUrl: 'https://gateway.example/v1', input: ['text', 'image'], contextWindow: 1_000_000 },
      previous: {
        id: 'previous', api, baseUrl: 'https://elsewhere.example/v1', input: ['text', 'image'], contextWindow: 1_000_000,
        reasoning: true, thinking: { mode: 'effort', efforts: ['high'] }
      },
      latest: { id: 'latest', api, baseUrl: 'https://gateway.example/v1', input: ['text', 'image'], contextWindow: 1_000_000 }
    } })

    const models = listOmpModelCapabilities(opts)
    expect(models.get('gateway/vision')).toMatchObject({ input: ['text', 'image'], contextWindow: 1_000_000 })
    expect(models.get('gateway/latest')).toMatchObject({ input: ['text', 'image'], contextWindow: 1_000_000 })
    expect(models.get('gateway/previous')).toMatchObject({
      baseUrl: 'https://previous.example/v1', input: ['text'], contextWindow: 16_000
    })
    expect(listOmpModelThinking(opts).has('gateway/previous')).toBe(false)
  })

  it('ships official Step 5 and Preview input, token budgets, and reasoning options', async () => {
    const appPath = path.resolve(import.meta.dirname, '../../..')
    const models = await listOmpModelCatalog('stepfun', { appPath, userDataDir })
    expect(models.find(model => model.id === 'step-5')).toMatchObject({
      name: 'Step 5', input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 64_000,
      thinking: ['low', 'medium', 'high', 'xhigh', 'max']
    })
    expect(models.find(model => model.id === 'step-5-preview')).toMatchObject({
      name: 'Step 5 Preview', input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 64_000,
      thinking: ['low', 'medium', 'high']
    })
  })

  it('keeps extended context specs and the image inputs supported on each route', () => {
    const appPath = path.resolve(import.meta.dirname, '../../..')
    const models = listOmpModelCapabilities({ appPath, userDataDir })
    expect(models.get('openai-codex/gpt-6.2-sol')).toMatchObject({ contextWindow: 500_000, maxContextWindow: 872_000 })
    expect(models.get('openai-codex/gpt-5.6-sol')?.maxContextWindow).toBeUndefined()
    expect(models.get('fireworks/deepseek-v4-flash')?.input).toEqual(['text'])
    expect(models.get('deepseek/deepseek-flash')?.input).toEqual(['text', 'image'])
  })

  it('retains required thinking from the bundled catalog across supported protocols', () => {
    const options = { appPath: path.resolve(import.meta.dirname, '../../..'), userDataDir }
    const capabilities = listOmpModelCapabilities(options)
    const thinking = listOmpModelThinking(options)
    expect(capabilities.get('google/gemini-3.1-pro-preview')).toMatchObject({
      api: 'google-generative-ai', thinking: ['low', 'high'], thinkingRequired: true
    })
    expect(thinking.get('azure/o1')).toMatchObject({ mode: 'effort', requiresEffort: true })
    expect(capabilities.get('stepfun/step-5')?.thinkingRequired).toBeUndefined()
  })

  it('keeps direct OpenAI GPT-6.2 reasoning enabled only on the verified API route', () => {
    const options = { appPath: path.resolve(import.meta.dirname, '../../..'), userDataDir }
    const capabilities = listOmpModelCapabilities(options)
    expect(capabilities.get('openai/gpt-6.2-astra')?.thinkingRequired).toBe(true)
    expect(capabilities.get('openai/gpt-6.2-sol')?.thinkingRequired).toBe(true)
    expect(capabilities.get('openai-codex/gpt-6.2-sol')?.thinkingRequired).toBeUndefined()

    writeBundled(compact('openai', 'gpt-6.2-sol', 'https://relay.example/v1'))
    expect(listOmpModelCapabilities({ appPath, userDataDir }).get('openai/gpt-6.2-sol')?.thinkingRequired).toBeUndefined()
  })

  it('fills a missing thinking requirement from the same transport only', () => {
    const options = { appPath, userDataDir }
    const api = 'openai-completions'
    const baseUrl = 'https://native.example/v1'
    const native = { api, baseUrl, reasoning: true, thinking: { mode: 'effort', efforts: ['low', 'high'], requiresEffort: true } }
    const refreshed = { api, baseUrl, reasoning: true, thinking: { mode: 'effort', efforts: ['low', 'high'] } }
    writeBundled({ vendor: { original: { ...native, id: 'original' }, overridden: { ...native, id: 'overridden' } } })
    writeFileSync(refreshedCatalogFile(userDataDir)!, JSON.stringify({ vendor: {
      original: { ...refreshed, id: 'original' },
      overridden: { ...refreshed, id: 'overridden', baseUrl: 'https://relay.example/v1' }
    } }))
    const capabilities = listOmpModelCapabilities(options)
    expect(capabilities.get('vendor/original')?.thinkingRequired).toBe(true)
    expect(capabilities.get('vendor/overridden')?.thinkingRequired).toBeUndefined()
  })

  it('keeps Step 5 capabilities specific to the documented StepFun connection', () => {
    writeBundled(compact('stepfun', 'step-5', 'https://gateway.example/v1'))
    const capabilities = listOmpModelCapabilities({ appPath, userDataDir })
    expect(capabilities.get('stepfun/step-5')).toMatchObject({ maxTokens: 384_000, thinking: ['low', 'high'] })
  })

  it('keeps Kimi Open Platform regions separate and does not suggest retired IDs to new users', async () => {
    const options = { appPath: path.resolve(import.meta.dirname, '../../..'), userDataDir }
    const china = await listOmpModelCatalog('moonshot-cn', options)
    const global = await listOmpModelCatalog('moonshot', options)
    const currentIds = ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed']
    expect(china.map(model => model.id)).toEqual(currentIds)
    expect(global.map(model => model.id)).toEqual(currentIds)
    expect(china[0]).toMatchObject({ selector: 'moonshot-cn/kimi-k3', baseUrl: 'https://api.moonshot.cn/v1',
      api: 'openai-completions', input: ['text', 'image'], contextWindow: 1_048_576, maxTokens: 131_072,
      reasoning: true, thinking: ['low', 'high', 'max'], thinkingRequired: true })
    expect(global[0]).toMatchObject({ baseUrl: 'https://api.moonshot.ai/v1', thinkingRequired: true })
    expect(listOmpModelCapabilities(options).has('moonshot/kimi-k2.7-code')).toBe(true)
    const thinking = listOmpModelThinking(options)
    expect(thinking.get('moonshot-cn/kimi-k3.1-pro')).toMatchObject({ defaultLevel: 'max', requiresEffort: true })
    expect(thinking.get('moonshot/kimi-k3.1-pro')).toMatchObject({ defaultLevel: 'max', requiresEffort: true })
  })

  it('keeps Kimi Code regions and effort defaults separate from Kimi Open Platform', async () => {
    const options = { appPath: path.resolve(import.meta.dirname, '../../..'), userDataDir }
    const catalog = listOmpModelCapabilities(options)
    const thinking = listOmpModelThinking(options)
    expect(catalog.get('kimi-code/k3.1-pro')).toMatchObject({
      baseUrl: 'https://api.kimi.com/coding/v1', api: 'openai-completions', input: ['text', 'image'],
      contextWindow: 1_048_576, thinking: ['low', 'high', 'max'], thinkingRequired: true
    })
    expect(catalog.get('kimi-code-global/k3-256k')).toMatchObject({
      baseUrl: 'https://api.kimi.ai/coding/v1', input: ['text', 'image'], contextWindow: 262_144, thinkingRequired: true
    })
    expect(thinking.get('kimi-code/k3.1-pro')?.defaultLevel).toBe('high')
    expect(thinking.get('kimi-code-global/kimi-for-coding')?.defaultLevel).toBe('max')
    expect(thinking.has('kimi-code/kimi-for-coding-highspeed')).toBe(false)
    expect(catalog.get('kimi-code/kimi-for-coding-highspeed')).toMatchObject({ reasoning: true, thinking: [], thinkingRequired: true })

    writeBundled(compact('kimi-code', 'k3.1-pro', 'https://gateway.example/v1'))
    expect(listOmpModelCapabilities({ appPath, userDataDir }).get('kimi-code/k3.1-pro')).toMatchObject({
      thinking: ['low', 'high'], baseUrl: 'https://gateway.example/v1'
    })
    expect(listOmpModelThinking({ appPath, userDataDir }).get('kimi-code/k3.1-pro')?.requiresEffort).toBeUndefined()
  })

  it('preserves published DeepSeek Flash limits and default thinking only on the official endpoint', () => {
    const paths = { appPath, userDataDir }
    writeBundled(compact('deepseek', 'deepseek-flash', 'https://api.deepseek.com'))
    expect(listOmpModelCapabilities(paths).get('deepseek/deepseek-flash')).toMatchObject({
      input: ['text', 'image'], contextWindow: 1_048_576, maxTokens: 393_216, thinking: ['low', 'high', 'max']
    })
    expect(listOmpModelThinking(paths).get('deepseek/deepseek-flash')?.defaultLevel).toBe('high')
    writeBundled(compact('deepseek', 'deepseek-flash'))
    expect(listOmpModelCapabilities(paths).get('deepseek/deepseek-flash')).toMatchObject({
      contextWindow: 1_000_000, maxTokens: 384_000, thinking: ['low', 'high']
    })
  })

  it('treats Qianfan DeepSeek V3.2 as text-only and non-thinking on the official API', () => {
    const paths = { appPath, userDataDir }
    const selector = 'qianfan/deepseek-v3.2'
    writeBundled(compact('qianfan', 'deepseek-v3.2', 'https://qianfan.baidubce.com/v2/'))
    expect(listOmpModelCapabilities(paths).get(selector)).toMatchObject({
      input: ['text'], contextWindow: 98_304, maxContextWindow: 131_072, maxTokens: 32_768,
      reasoning: false, thinking: []
    })
    expect(listOmpModelThinking(paths).has(selector)).toBe(false)

    writeBundled(compact('qianfan', 'deepseek-v3.2'))
    expect(listOmpModelCapabilities(paths).get(selector)).toMatchObject({ reasoning: true, thinking: ['low', 'high'] })
    expect(listOmpModelThinking(paths).has(selector)).toBe(true)
  })

  it('prefers the refreshed userData copy over the bundled snapshot', async () => {
    writeBundled()
    writeFileSync(
      refreshedCatalogFile(userDataDir)!,
      JSON.stringify({ 'refreshed-prov': { m: { id: 'm', name: 'M' } } })
    )
    const models = await listOmpModelCatalog(undefined, { appPath, userDataDir })
    expect(models.filter(m => m.provider.endsWith('-prov')).map(m => m.provider)).toEqual(['refreshed-prov', 'test-prov', 'test-prov'])
    expect(catalogOrigin({ appPath, userDataDir })).toBe('refreshed')
  })

  it('normalizes bare ids into provider/id selectors', async () => {
    writeBundled()
    const models = await listOmpModelCatalog('test-prov', { appPath, userDataDir })
    expect(models.map((m) => m.selector)).toEqual(['test-prov/model-a', 'test-prov/model-b'])
    expect(models[0].reasoning).toBe(true)
  })

  it('retains exact nested wire IDs and positive token limits without guessing unsupported values', async () => {
    writeBundled({ gateway: {
      a: { provider: 'gateway', id: 'vendor-a/pro', input: ['text', 'image'], contextWindow: 1048576, maxTokens: 98304 },
      b: { provider: 'gateway', id: 'vendor-b/pro', contextWindow: 0, maxTokens: 1.5 },
      auto: { provider: 'gateway', id: 'gateway/auto' }
    } })
    const rows = new Map((await listOmpModelCatalog('gateway', { appPath, userDataDir })).map(m => [m.id, m]))
    expect(rows.get('vendor-a/pro')).toMatchObject({ selector: 'gateway/vendor-a/pro', input: ['text', 'image'], contextWindow: 1048576, maxTokens: 98304 })
    expect(rows.get('vendor-b/pro')).toMatchObject({ selector: 'gateway/vendor-b/pro', input: undefined, contextWindow: undefined, maxTokens: undefined })
    expect(rows.get('gateway/auto')?.selector).toBe('gateway/gateway/auto')
  })

  it('fills a discovered model from a lower catalog only for the identical transport', () => {
    const base = { provider: 'vendor', api: 'openai-responses', baseUrl: 'https://vendor.example/v1', input: ['text', 'image'], maxTokens: 1000 }
    writeBundled({ vendor: { one: { ...base, id: 'one', contextWindow: 9000 }, two: { ...base, id: 'two' }, three: { ...base, id: 'three' } } })
    writeFileSync(refreshedCatalogFile(userDataDir)!, JSON.stringify({ vendor: {
      one: { id: 'one', api: base.api, baseUrl: base.baseUrl, contextWindow: 10000 },
      two: { id: 'two', api: base.api, baseUrl: 'https://other.example/v1' }
    } }))
    const catalog = listOmpModelCapabilities({ appPath, userDataDir })
    expect(catalog.get('vendor/one')).toMatchObject({ input: base.input, contextWindow: 10000, maxTokens: 1000 })
    expect(catalog.get('vendor/two')?.input).toBeUndefined()
    expect(catalog.get('vendor/three')?.input).toEqual(base.input)
  })

  it('keeps the embedded presets available even when no catalog file exists', async () => {
    expect(await listOmpModelCatalog('test-prov', { appPath, userDataDir })).toEqual([])
    expect((await listOmpModelCatalog('moonshot-cn', { appPath, userDataDir })).length).toBe(3)
    expect(catalogOrigin({ appPath, userDataDir })).toBe('none')
    expect(bundledCatalogFile(appPath)).toContain('resources')
  })

  it('skips a corrupt layer and uses the next one', async () => {
    writeBundled()
    writeFileSync(refreshedCatalogFile(userDataDir)!, 'not json')
    const models = await listOmpModelCatalog('test-prov', { appPath, userDataDir })
    expect(models.length).toBe(2)
    expect(catalogOrigin({ appPath, userDataDir })).toBe('bundled')
  })
})

describe('refreshModelCatalog', () => {
  const fakeFetch = (body: string, status = 200): typeof fetch =>
    (() =>
      Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        text: () => Promise.resolve(body)
      })) as unknown as typeof fetch

  it('downloads, validates and atomically writes the userData copy', async () => {
    const catalog = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`p${i}`, { m: { id: 'm', name: 'M' } }])
    )
    const r = await refreshModelCatalog({ userDataDir }, fakeFetch(JSON.stringify(catalog)))
    expect(r).toEqual({ ok: true, providers: 12 })
    const written = JSON.parse(readFileSync(refreshedCatalogFile(userDataDir)!, 'utf-8'))
    expect(Object.keys(written)).toHaveLength(12)
  })

  it('rejects invalid JSON without touching the existing copy', async () => {
    writeFileSync(refreshedCatalogFile(userDataDir)!, JSON.stringify(CATALOG))
    const r = await refreshModelCatalog({ userDataDir }, fakeFetch('garbage'))
    expect(r.ok).toBe(false)
    expect(JSON.parse(readFileSync(refreshedCatalogFile(userDataDir)!, 'utf-8'))).toEqual(CATALOG)
  })

  it('accepts a compact refresh and preserves it if a later compact response is malformed', async () => {
    const catalog = compact()
    const original = JSON.stringify(catalog)
    const file = refreshedCatalogFile(userDataDir)!
    expect(await refreshModelCatalog({ userDataDir }, fakeFetch(original))).toEqual({ ok: true, providers: 1 })
    const cycle = { ...catalog, nodes: [...catalog.nodes] }
    cycle.nodes[1] = [1, [[1]]]
    for (const invalid of [{ ...catalog, version: 2 }, { ...catalog, nodes: [] }, cycle]) {
      expect(await refreshModelCatalog({ userDataDir }, fakeFetch(JSON.stringify(invalid)))).toMatchObject({ ok: false })
      expect(readFileSync(file, 'utf-8')).toBe(original)
    }
  })

  it('rejects a JSON payload that is not a provider catalog', async () => {
    const r = await refreshModelCatalog({ userDataDir }, fakeFetch('{"a":1}'))
    expect(r.ok).toBe(false)
    expect(existsSync(refreshedCatalogFile(userDataDir)!)).toBe(false)
  })

  it('reports HTTP failures', async () => {
    const r = await refreshModelCatalog({ userDataDir }, fakeFetch('', 500))
    expect(r).toMatchObject({ ok: false, error: 'download failed (500)' })
  })
})
