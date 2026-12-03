import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app } from 'electron'
import { modelInputs, RuntimeModelInfo } from '../../../shared/types'
import { modelTokenLimit } from '../../../shared/modelCatalog'
import { detectCli } from '../OmpCapabilities'
import { isOpenAiGpt62ThinkingRequired, NativeModelThinking, nativeModelThinking, modelThinkingEfforts, modelThinkingRequired } from '../modelThinking'
import { compactModelRows, isCompactModelCatalog } from './OmpCompactModelCatalog'
import { isFixedKimiCodeThinking, isLegacyKimiOpenPlatformModel, kimiModelThinking, kimiOpenPlatformChinaModels } from './KimiModelCatalog'
import { STEP_FUN_PRESETS } from '../../../shared/stepFunPresets'
import { stepFunPresetModels } from './StepFunModelCatalog'

/**
 * Static model catalog — the preset model names per provider that the
 * Settings dropdowns offer BEFORE any credential exists (omp's own
 * `omp models --json` is credential-filtered and shows nothing keyless).
 *
 * Three layers, in preference order:
 *
 * 1. A recent refresh of the upstream catalog in userData.
 * 2. The app's upstream snapshot projected to the metadata TouShou uses.
 * 3. The installed runtime's catalog, where available. Its connection
 *    details still control models the runtime already knows.
 *
 * An older refresh can supply missing IDs without shadowing the app update.
 */

export const CATALOG_URL =
  'https://raw.githubusercontent.com/can1357/oh-my-pi/main/packages/catalog/src/models.json'

let metadataCache: {
  source: string
  thinking: ReadonlyMap<string, NativeModelThinking>
  models: ReadonlyMap<string, RuntimeModelInfo>
  sorted: RuntimeModelInfo[]
} | undefined

export interface CatalogOrigin {
  origin: 'install' | 'refreshed' | 'bundled'
  path: string
}

interface ParsedCatalog {
  compact: boolean
  updatedAt: number
  models: RuntimeModelInfo[]
  thinking: Map<string, NativeModelThinking>
}

/** userData copy written by refreshModelCatalog; injectable for tests. */
export function refreshedCatalogFile(userDataDir?: string): string | null {
  const dir = userDataDir ?? app?.getPath('userData')
  return dir ? join(dir, 'pi-catalog-models.json') : null
}

/** Snapshot shipped inside the app; injectable for tests. */
export function bundledCatalogFile(appPath?: string): string | null {
  const base = appPath ?? app?.getAppPath()
  return base ? join(base, 'resources', 'pi-catalog', 'models.json') : null
}

/** The installed omp's own catalog, when its node_modules tree exists. */
export function findCatalogFile(): string | null {
  const cli = detectCli()
  if (!cli.available || !cli.path) return null
  const rel = join('node_modules', '@oh-my-pi', 'pi-catalog', 'src', 'models.json')
  try {
    let dir = dirname(realpathSync(cli.path))
    for (let i = 0; i < 8; i++) {
      const candidate = join(dir, rel)
      if (existsSync(candidate)) return candidate
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch {
    // fall through
  }
  return null
}

function catalogLayers(extra: { userDataDir?: string; appPath?: string } = {}): CatalogOrigin[] {
  const layers: CatalogOrigin[] = []
  const refreshed = refreshedCatalogFile(extra.userDataDir)
  if (refreshed) layers.push({ origin: 'refreshed', path: refreshed })
  const bundled = bundledCatalogFile(extra.appPath)
  if (bundled) layers.push({ origin: 'bundled', path: bundled })
  const installed = findCatalogFile()
  if (installed) layers.push({ origin: 'install', path: installed })
  return layers
}

export async function listOmpModelCatalog(
  providerId?: string,
  extra: { userDataDir?: string; appPath?: string } = {}
): Promise<RuntimeModelInfo[]> {
  const models = nativeMetadata(extra).sorted
  return providerId ? models.filter((m) => m.provider === providerId) : models
}

/** Highest-priority catalog source available ('none' when empty). */
export function catalogOrigin(extra: { userDataDir?: string; appPath?: string } = {}): CatalogOrigin['origin'] | 'none' {
  return readCatalogLayers(catalogLayers(extra))[0]?.origin ?? 'none'
}

/** A newer catalog can add capabilities missing from the installed catalog. */
export function listOmpModelThinking(
  extra: { userDataDir?: string; appPath?: string } = {}
): ReadonlyMap<string, NativeModelThinking> {
  return nativeMetadata(extra).thinking
}

/** Supplemental catalog facts for IDs the runtime actually discovered, e.g. a newer provider model. */
export function listOmpModelCapabilities(
  extra: { userDataDir?: string; appPath?: string } = {}
): ReadonlyMap<string, RuntimeModelInfo> {
  return nativeMetadata(extra).models
}

function readCatalogLayers(layers: CatalogOrigin[]) {
  const available = layers.flatMap(layer => {
    const catalog = parseCatalogFile(layer.path)
    return catalog ? [{ ...layer, catalog }] : []
  })
  const bundle = available.find(layer => layer.origin === 'bundled')
  const refresh = available[0]
  if (bundle?.catalog.compact && refresh?.origin === 'refreshed' &&
    (!refresh.catalog.compact || refresh.catalog.updatedAt < bundle.catalog.updatedAt)) {
    available.push(available.shift()!)
  }
  return available
}

function sameTransport(a: RuntimeModelInfo, b: RuntimeModelInfo): boolean {
  return a.api === b.api && a.baseUrl?.replace(/\/+$/, '') === b.baseUrl?.replace(/\/+$/, '')
}

export function isQianfanV32(model: Pick<RuntimeModelInfo, 'provider' | 'id' | 'api' | 'baseUrl'>): boolean {
  return model.provider === 'qianfan' && model.id === 'deepseek-v3.2' &&
    model.api === 'openai-completions' && model.baseUrl?.replace(/\/+$/, '') === 'https://qianfan.baidubce.com/v2'
}

function nativeMetadata(extra: { userDataDir?: string; appPath?: string }) {
  const layers = catalogLayers(extra)
  const source = layers.map(({ path }) => path).join('\0')
  const useCache = Object.keys(extra).length === 0
  if (useCache && metadataCache?.source === source) return metadataCache
  const thinking = new Map<string, NativeModelThinking>()
  const models = new Map<string, RuntimeModelInfo>()
  const available = readCatalogLayers(layers)
  const installed = available.find(layer => layer.origin === 'install')?.catalog.models ?? []
  const installedBySelector = new Map(installed.map(model => [model.selector, model]))
  for (const { catalog, origin } of available) {
    for (const model of catalog.models) {
      const runtimeModel = installedBySelector.get(model.selector)
      // Keep existing models on their runtime route if the upstream endpoint
      // or protocol changed. Capabilities belong to the exact transport.
      if (origin !== 'install' && runtimeModel?.api && runtimeModel.baseUrl && !sameTransport(runtimeModel, model)) continue
      const preferred = models.get(model.selector)
      if (preferred && !sameTransport(preferred, model)) continue
      const current = preferred ?? model
      current.input ??= model.input
      current.contextWindow ??= model.contextWindow
      current.maxContextWindow ??= model.maxContextWindow
      current.maxTokens ??= model.maxTokens
      const config = catalog.thinking.get(model.selector)
      const preferredThinking = thinking.get(model.selector)
      if (config && !preferredThinking) {
        current.reasoning = true
        current.thinking = config.efforts
        current.thinkingRequired = modelThinkingRequired(config)
        thinking.set(model.selector, config)
      } else if (preferredThinking && preferredThinking.requiresEffort === undefined && config?.requiresEffort !== undefined) {
        const merged = { ...preferredThinking, requiresEffort: config.requiresEffort }
        current.thinkingRequired = modelThinkingRequired(merged)
        thinking.set(model.selector, merged)
      }
      if (!preferred) models.set(model.selector, current)
    }
  }
  // StepFun publishes 1M context and 64K output for both Step 5 models.
  // https://platform.stepfun.ai/docs/en/guides/models/step-5
  // https://platform.stepfun.ai/docs/en/guides/models/step-5-preview
  for (const id of ['step-5', 'step-5-preview']) {
    const model = models.get(`stepfun/${id}`)
    if (!model || model.api !== 'openai-completions' ||
      !/^https:\/\/api\.stepfun\.(ai|com)\/v1\/*$/.test(model.baseUrl ?? '')) continue
    const isPreview = id === 'step-5-preview'
    const efforts = isPreview ? ['low', 'medium', 'high'] : ['low', 'medium', 'high', 'xhigh', 'max']
    model.name = isPreview ? 'Step 5 Preview' : 'Step 5'
    model.input = ['text', 'image']
    model.contextWindow = 1_000_000
    model.maxTokens = 64_000
    model.reasoning = true
    model.thinking = efforts
    thinking.set(model.selector, nativeModelThinking({ mode: 'effort', efforts })!)
  }
  // DeepSeek publishes these limits for the official Flash alias, which were
  // already supported by TouShou before pinning OMP 19.3.0.
  const deepseekFlash = models.get('deepseek/deepseek-flash')
  if (deepseekFlash?.api === 'openai-completions' && deepseekFlash.baseUrl?.replace(/\/+$/, '') === 'https://api.deepseek.com') {
    deepseekFlash.name = 'DeepSeek-V4.1-Flash'
    deepseekFlash.input = ['text', 'image']
    deepseekFlash.contextWindow = 1_048_576
    deepseekFlash.maxTokens = 393_216
    const config = nativeModelThinking({ mode: 'effort', efforts: ['low', 'high', 'max'], defaultLevel: 'high' })!
    deepseekFlash.reasoning = true
    deepseekFlash.thinking = modelThinkingEfforts(config)
    thinking.set(deepseekFlash.selector, config)
  }
  // Qianfan assigns thinking to the separate -think model ID. Its regular
  // model accepts 96K input within the 128K total context window.
  // https://cloud.baidu.com/doc/qianfan/s/Imj11954v
  // https://cloud.baidu.com/doc/qianfan-docs/s/7m95lyy43
  const qianfanV32 = models.get('qianfan/deepseek-v3.2')
  if (qianfanV32 && isQianfanV32(qianfanV32)) {
    qianfanV32.input = ['text']
    qianfanV32.contextWindow = 98_304
    qianfanV32.maxContextWindow = 131_072
    qianfanV32.maxTokens = 32_768
    qianfanV32.reasoning = false
    qianfanV32.thinking = []
    delete qianfanV32.thinkingRequired
    thinking.delete(qianfanV32.selector)
  }
  for (const preset of STEP_FUN_PRESETS) {
    for (const row of stepFunPresetModels(preset)) {
      models.set(row.selector, row)
      const config = nativeModelThinking({ mode: 'effort', efforts: row.thinking })
      if (config) thinking.set(row.selector, config)
    }
  }
  for (const row of kimiOpenPlatformChinaModels()) models.set(row.selector, row)
  for (const model of models.values()) {
    if (model.reasoning && isOpenAiGpt62ThinkingRequired(model)) {
      model.thinkingRequired = true
      const config = thinking.get(model.selector)
      if (config) thinking.set(model.selector, { ...config, requiresEffort: true })
    }
    if (isFixedKimiCodeThinking(model)) {
      model.reasoning = true
      model.thinking = []
      model.thinkingRequired = true
      thinking.delete(model.selector)
      continue
    }
    const config = kimiModelThinking(model)
    if (!config) continue
    model.reasoning = true
    model.thinking = config.efforts
    model.thinkingRequired = config.requiresEffort
    thinking.set(model.selector, { ...thinking.get(model.selector), ...config })
  }
  const sorted = Array.from(models.values()).filter(model => !isLegacyKimiOpenPlatformModel(model))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name))
  const result = { source, thinking, models, sorted }
  if (useCache) metadataCache = result
  return result
}

/** Parse a catalog file; null when missing or not the expected shape. */
function parseCatalogFile(file: string): ParsedCatalog | null {
  try {
    return parseCatalogData(JSON.parse(readFileSync(file, 'utf-8')), statSync(file).mtimeMs)
  } catch {
    return null
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function parseCatalogData(parsed: unknown, fileUpdatedAt = 0): ParsedCatalog | null {
  if (!record(parsed)) return null
  const compact = isCompactModelCatalog(parsed)
  const rows = compact ? compactModelRows(parsed) : Object.entries(parsed).flatMap(([providerId, entries]) => {
    if (!record(entries)) return []
    return Object.values(entries).filter(record).map(entry => ({ providerId, entry }))
  })
  if (!rows) return null
  const models: RuntimeModelInfo[] = []
  const thinking = new Map<string, NativeModelThinking>()
  for (const { providerId, entry } of rows) {
    if (typeof entry.id !== 'string' || !entry.id || (entry.kind !== undefined && entry.kind !== 'chat')) continue
    const provider = typeof entry.provider === 'string' ? entry.provider : providerId
    // Older, provider-less snapshots used a fully qualified ID here. Compact
    // rows have the actual wire ID, including any provider namespaces.
    const id = !compact && entry.provider === undefined && entry.id.startsWith(`${provider}/`)
      ? entry.id.slice(provider.length + 1) : entry.id
    const selector = `${provider}/${id}`
    if (entry.reasoning === true) {
      const config = nativeModelThinking(entry.thinking)
      if (config && !thinking.has(selector)) thinking.set(selector, config)
    }
    const input = modelInputs(entry.input)
    const contextWindow = modelTokenLimit(entry.contextWindow)
    const maximum = modelTokenLimit(entry.maxContextWindow)
    models.push({
      provider, id, selector,
      name: typeof entry.name === 'string' ? entry.name : entry.id,
      input: entry.api === 'openai-completions' && record(entry.compat) && entry.compat.stripImageInput === true
        ? input?.filter(modality => modality !== 'image') : input,
      contextWindow,
      maxContextWindow: maximum && maximum > (contextWindow ?? 0) ? maximum : undefined,
      maxTokens: modelTokenLimit(entry.maxTokens),
      reasoning: entry.reasoning === true,
      thinking: modelThinkingEfforts(entry.thinking),
      baseUrl: typeof entry.baseUrl === 'string' ? entry.baseUrl : undefined,
      api: typeof entry.api === 'string' ? entry.api : undefined
    })
  }
  const sourceUpdatedAt = compact && typeof parsed.sourceUpdatedAt === 'string' ? Date.parse(parsed.sourceUpdatedAt) : NaN
  return models.length ? { compact, models, thinking, updatedAt: Number.isFinite(sourceUpdatedAt) ? sourceUpdatedAt : fileUpdatedAt } : null
}

/**
 * Download the latest catalog into userData using the app's metadata parser.
 */
export async function refreshModelCatalog(
  extra: { userDataDir?: string } = {},
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; providers?: number; error?: string }> {
  const target = refreshedCatalogFile(extra.userDataDir)
  if (!target) return { ok: false, error: 'no userData dir' }
  let text: string
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30_000)
  try {
    const res = await fetchImpl(CATALOG_URL, { signal: controller.signal })
    if (!res.ok) return { ok: false, error: `download failed (${res.status})` }
    text = await res.text()
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
  // Validate before replacing the known-good copy using the same parser.
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, error: 'downloaded file is not JSON' }
  }
  const catalog = parseCatalogData(parsed)
  if (!catalog) return { ok: false, error: 'downloaded catalog looks wrong' }
  try {
    mkdirSync(dirname(target), { recursive: true })
    const tmp = `${target}.tmp-${process.pid}`
    writeFileSync(tmp, text, 'utf-8')
    renameSync(tmp, target)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  metadataCache = undefined
  return { ok: true, providers: new Set(catalog.models.map(model => model.provider)).size }
}
