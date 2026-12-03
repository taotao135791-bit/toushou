import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import YAML from 'yaml'
import {
  CustomProviderApi,
  CustomProviderError,
  CustomProviderDeleteResult,
  CustomProviderInfo,
  CustomProviderModelSpec,
  CustomProviderSaveResult,
  CustomProviderSpec,
  CustomProvidersListResult,
  RuntimeModelInfo,
  modelInputs
} from '../shared/types'
import { defaultPiAgentDir } from './piSettings'
import { detectCli } from './omp'
import { CliRunner, configPath, makeExecRunner } from './omp/settings/OmpConfigCli'
import { isValidModelSelector, PROVIDER_ID_PATTERN } from './omp/settings/modelSelector'
import { isQianfanV32, listOmpModelCatalog } from './omp/settings/OmpModelCatalog'
import { findCustomCatalogModel, isCustomProviderApi, matchesCatalogEndpoint, modelTokenLimit } from '../shared/modelCatalog'
import { STEP_FUN_API } from '../shared/stepFunPresets'
import { managedApiPreset, type ManagedApiPreset } from '../shared/managedApiPresets'
import { stepFunPresetModels } from './omp/settings/StepFunModelCatalog'
import { kimiModelThinking, kimiOpenPlatformChinaModels } from './omp/settings/KimiModelCatalog'
import { runtimeToolEnv } from './omp/settings/RuntimeRpcClient'
import { modelThinkingEfforts, NativeModelThinking } from './omp/modelThinking'

/**
 * Custom provider management via the active OMP profile's models.yml or models.yaml.
 * This is the opencode-style
 * escape hatch from the built-in provider registry: baseUrl + API key +
 * model list, straight into the runtime's own custom-provider file.
 *
 * Safety contract:
 * - The file has exactly ONE root key (`providers`); anything else is a
 *   shape error we report honestly instead of clobbering.
 * - Upserts preserve every other provider entry (full YAML parse → mutate →
 *   stringify round-trip, never string surgery).
 * - Writes are atomic (tmp + rename) and every save is verified by running
 *   `omp models --json`: omp drops the ENTIRE custom-provider set with
 *   "models.yml validation failed" when the schema is off, so a save the
 *   runtime does not recognize is rolled back to the pre-write bytes.
 *   When the CLI itself is unusable the verification degrades to file-level
 *   only (`verified: false`) — we never roll back on a broken probe.
 * - API keys never leave this module: `listCustomProviders` reports `hasKey`
 *   only.
 */

export interface CustomProvidersDeps {
  /** models.yml path; defaults to <piAgentDir>/models.yml (~/.omp/agent for omp). */
  modelsFile?: string
  /**
   * CLI runner for the post-write `omp models --json` verification. Pass
   * `null` to explicitly skip verification (degraded mode).
   */
  runner?: CliRunner | null
  /** Native model metadata for this provider (loaded from OMP by default). */
  modelCatalog?: RuntimeModelInfo[]
  /** fetch implementation for the live key check (tests inject a stub). */
  fetchImpl?: typeof fetch
}

const MAX_BASE_URL_LENGTH = 500
const MAX_API_KEY_LENGTH = 1000
const MAX_MODELS = 100
const MAX_MODEL_FIELD = 300
const DEFAULT_MANUAL_CONTEXT = 128_000

type ResolvedProviderSpec = CustomProviderSpec & { id: string }

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/

const GENERATION_ENDPOINT_SUFFIX: Partial<Record<CustomProviderApi, string>> = {
  'openai-completions': '/chat/completions',
  'openai-responses': '/responses',
  'anthropic-messages': '/messages'
}

/** Accept API roots and pasted generation URLs while keeping namespace path casing. */
function normalizeBaseUrl(value: string, api: CustomProviderApi): string | undefined {
  const raw = value.trim()
  if (!raw || raw.length > MAX_BASE_URL_LENGTH || /[\s?#\\]/.test(raw) || CONTROL_RE.test(raw)) return
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return
  }
  if (!/^https?:\/\//i.test(raw)) return
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return
  if (url.username || url.password) return
  let pathname = url.pathname.replace(/\/+$/, '')
  const suffix = GENERATION_ENDPOINT_SUFFIX[api]
  if (suffix && pathname.endsWith(suffix)) pathname = pathname.slice(0, -suffix.length)
  return url.origin + pathname
}

export function modelConfigFile(agentDir: string): string {
  const yml = path.join(agentDir, 'models.yml')
  const yaml = path.join(agentDir, 'models.yaml')
  return existsSync(yml) || !existsSync(yaml) ? yml : yaml
}

function defaultModelsFile(): string {
  return modelConfigFile(defaultPiAgentDir())
}

function defaultRunner(): CliRunner | null {
  const cli = detectCli()
  if (!cli.available) return null
  const env = runtimeToolEnv('inherit')
  return makeExecRunner(cli.path ?? cli.command, { cwd: env.HOME, env, timeoutMs: 30_000 })
}

/** Use the active OMP profile, including named profiles and custom agent directories. */
export async function activeCustomProviderConfig(runner = defaultRunner()): Promise<CustomProvidersDeps> {
  const agentDir = runner ? await configPath(runner) : null
  return { modelsFile: agentDir ? modelConfigFile(agentDir) : defaultModelsFile(), runner }
}

function hasMatchingEndpoint(entry: Record<string, unknown> | undefined, spec: Pick<ResolvedProviderSpec, 'baseUrl' | 'api'>): boolean {
  return typeof entry?.baseUrl === 'string' && entry.api === spec.api &&
    normalizeBaseUrl(entry.baseUrl, spec.api) === spec.baseUrl
}

function generatedProviderId(
  spec: Pick<ResolvedProviderSpec, 'baseUrl' | 'api' | 'apiKey' | 'authNone'>,
  providers: Record<string, unknown>
): string {
  const host = new URL(spec.baseUrl).hostname.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28)
  const fingerprint = createHash('sha256').update(JSON.stringify([spec.baseUrl, spec.api])).digest('hex').slice(0, 20)
  const identity = 'relay-' + host + '-' + fingerprint
  const key = spec.apiKey?.trim()
  const matching = Object.entries(providers).filter(([id, value]) => {
    if (id !== identity && !(id.startsWith(identity + '-') && /^\d+$/.test(id.slice(identity.length + 1)))) return false
    const entry = mapping(value)
    if (!entry || !hasMatchingEndpoint(entry, spec)) return false
    if (spec.authNone) return entry.auth === 'none' && entry.apiKey === undefined
    if (entry.auth !== undefined && entry.auth !== 'apiKey') return false
    return typeof entry.apiKey === 'string' && !!entry.apiKey && (key === undefined || entry.apiKey === key)
  })

  // An omitted key can only reuse a credential when the destination is unambiguous.
  if (matching.length === 1 || (matching.length > 1 && (key !== undefined || spec.authNone))) return matching[0][0]

  let id = identity
  for (let suffix = 2; Object.hasOwn(providers, id); suffix++) {
    id = identity + '-' + suffix
  }
  return id
}

type ModelsDoc = { providers: Record<string, unknown> }

interface ReadOk {
  ok: true
  /** Raw file bytes; null when the file does not exist. */
  raw: string | null
  doc: ModelsDoc
}

/** Read + parse models.yml. Missing file → empty doc; bad YAML/shape → honest error. */
function readModelsFile(file: string): ReadOk | { ok: false; error: 'parse' | 'read'; detail?: string } {
  let raw: string
  try {
    raw = readFileSync(file, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: true, raw: null, doc: { providers: {} } }
    }
    return { ok: false, error: 'read', detail: err instanceof Error ? err.message : String(err) }
  }
  let parsed: unknown
  try {
    parsed = YAML.parse(raw)
  } catch (err) {
    return { ok: false, error: 'parse', detail: err instanceof Error ? err.message : String(err) }
  }
  if (parsed === null || parsed === undefined) {
    return { ok: true, raw, doc: { providers: {} } }
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'parse', detail: 'models.yml root must be a mapping' }
  }
  const keys = Object.keys(parsed as Record<string, unknown>)
  if (keys.some((k) => k !== 'providers')) {
    return { ok: false, error: 'parse', detail: `models.yml may only have the root key "providers" (found: ${keys.join(', ')})` }
  }
  const providers = (parsed as Record<string, unknown>).providers
  if (providers === null || providers === undefined) {
    return { ok: true, raw, doc: { providers: {} } }
  }
  if (typeof providers !== 'object' || Array.isArray(providers)) {
    return { ok: false, error: 'parse', detail: 'models.yml "providers" must be a mapping' }
  }
  return { ok: true, raw, doc: { providers: providers as Record<string, unknown> } }
}

/** Atomic write (tmp + rename), same pattern as writePiSettings. */
function writeModelsFile(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${randomUUID()}`
  try {
    writeFileSync(tmp, content, { encoding: 'utf-8', flag: 'wx', mode: 0o600 })
    renameSync(tmp, file)
  } finally {
    try { unlinkSync(tmp) } catch { /* The rename has already removed it. */ }
  }
}

/** Restore the exact pre-write state (bytes or absence). Best-effort. */
function restoreModelsFile(file: string, raw: string | null): void {
  try {
    if (raw === null) {
      unlinkSync(file)
    } else {
      writeModelsFile(file, raw)
    }
  } catch {
    // Rollback failure is reported via the save result, not thrown.
  }
}

/**
 * Structural sanitizer for IPC input: whitelist + re-type every field.
 * Semantic validation (patterns, ranges, mutual exclusion) happens again in
 * validateSpec — the two layers mirror sanitizeScaffoldSpec / scaffoldPlugin.
 */
export function sanitizeCustomProviderSpec(raw: unknown): CustomProviderSpec | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Record<string, unknown>
  if ((s.id !== undefined && typeof s.id !== 'string') || typeof s.baseUrl !== 'string') return null
  if (!isCustomProviderApi(s.api)) return null
  const models: CustomProviderModelSpec[] = []
  if (Array.isArray(s.models)) {
    for (const m of s.models.slice(0, MAX_MODELS)) {
      if (!m || typeof m !== 'object') return null
      const o = m as Record<string, unknown>
      if (typeof o.id !== 'string') return null
      // name is optional — falls back to the id downstream; a non-string name is not.
      if (o.name !== undefined && typeof o.name !== 'string') return null
      const entry: CustomProviderModelSpec = {
        id: o.id,
        name: typeof o.name === 'string' ? o.name : ''
      }
      if (o.reasoning !== undefined) {
        if (typeof o.reasoning !== 'boolean') return null
        entry.reasoning = o.reasoning
      }
      if (o.input !== undefined) {
        if (o.input === null) entry.input = null
        else {
          const input = modelInputs(o.input)
          if (!input) return null
          entry.input = input
        }
      }
      if (o.contextWindow !== undefined) {
        if (typeof o.contextWindow !== 'number' || !Number.isFinite(o.contextWindow)) return null
        entry.contextWindow = o.contextWindow
      }
      if (o.maxTokens !== undefined) {
        if (typeof o.maxTokens !== 'number' || !Number.isFinite(o.maxTokens)) return null
        entry.maxTokens = o.maxTokens
      }
      models.push(entry)
    }
  }
  return {
    ...(typeof s.id === 'string' ? { id: s.id } : {}),
    baseUrl: s.baseUrl,
    api: s.api,
    apiKey: typeof s.apiKey === 'string' ? s.apiKey : undefined,
    authNone: s.authNone === true,
    discovery: s.discovery === true,
    models
  }
}

/** Semantic validation; returns the failure code or null when clean. */
function validateSpec(spec: ResolvedProviderSpec, hasExistingKey: boolean): CustomProviderError | null {
  if (spec.api === 'google-generative-ai' && spec.authNone) return 'invalid-api-key'
  if (spec.api === 'google-generative-ai' && spec.discovery) return 'invalid-models'
  if (spec.apiKey !== undefined) {
    const key = spec.apiKey.trim()
    if (!key || key.length > MAX_API_KEY_LENGTH || CONTROL_RE.test(key)) return 'invalid-api-key'
  }
  if (!spec.authNone && spec.apiKey === undefined && !hasExistingKey) return 'invalid-api-key'
  if (spec.discovery && spec.models.length > 0) return 'invalid-models'
  if (!spec.discovery) {
    if (spec.models.length === 0) return 'invalid-models'
    const modelIds = new Set<string>()
    for (const m of spec.models) {
      const id = m.id.trim()
      if (!id || !isValidModelSelector(spec.id + '/' + id) || modelIds.has(id)) return 'invalid-models'
      modelIds.add(id)
      if (m.input != null && !modelInputs(m.input)) return 'invalid-models'
      if (m.reasoning !== undefined && typeof m.reasoning !== 'boolean') return 'invalid-models'
      if (m.name.length > MAX_MODEL_FIELD) return 'invalid-models'
      if (m.contextWindow !== undefined && !modelTokenLimit(m.contextWindow)) {
        return 'invalid-models'
      }
      if (m.maxTokens !== undefined && !modelTokenLimit(m.maxTokens)) {
        return 'invalid-models'
      }
    }
  }
  return null
}

type CapabilityFields = Pick<RuntimeModelInfo, 'input' | 'contextWindow' | 'maxTokens'>

export function catalogCorrection(stored: { input?: unknown; contextWindow?: unknown; maxTokens?: unknown }, native: CapabilityFields): CapabilityFields {
  const changes: CapabilityFields = {}
  if (native.input && (!Array.isArray(stored.input) || native.input.length !== stored.input.length ||
    native.input.some(input => !(stored.input as unknown[]).includes(input)))) changes.input = native.input
  if (native.contextWindow !== undefined && native.contextWindow !== stored.contextWindow) changes.contextWindow = native.contextWindow
  if (native.maxTokens !== undefined && native.maxTokens !== stored.maxTokens) changes.maxTokens = native.maxTokens
  return changes
}

/** Model-level transport overrides take precedence over the provider endpoint in OMP. */
function modelEndpoint(provider: { id: string; baseUrl: string; api: string }, model?: Record<string, unknown>) {
  return { id: provider.id,
    baseUrl: typeof model?.baseUrl === 'string' ? model.baseUrl : provider.baseUrl,
    api: typeof model?.api === 'string' ? model.api : provider.api }
}

function managedModels(preset: ManagedApiPreset): RuntimeModelInfo[] {
  return 'plan' in preset ? stepFunPresetModels(preset) : kimiOpenPlatformChinaModels()
}

function acceptsManagedEndpoint(entry: Record<string, unknown>, spec: ResolvedProviderSpec): boolean {
  if (!hasMatchingEndpoint(entry, spec) || entry.transport !== undefined) return false
  const rows = Array.isArray(entry.models) ? entry.models : []
  const overrides = Object.values(mapping(entry.modelOverrides) ?? {})
  return [...rows, ...overrides].every(value => {
    const model = mapping(value)
    if (!model || model.transport !== undefined) return false
    const { baseUrl, api } = modelEndpoint(spec, model)
    return api === spec.api && normalizeBaseUrl(baseUrl, spec.api) === spec.baseUrl
  })
}

/** Keep fields managed outside the GUI when editing the same endpoint. */
function buildEntry(
  spec: ResolvedProviderSpec,
  catalog: RuntimeModelInfo[],
  existingKey: string | undefined,
  previous: Record<string, unknown> | undefined,
  appendModels: boolean
): { entry: Record<string, unknown>; reasoningChanges: ReadonlyMap<string, boolean> } {
  const nativeProvider = catalog.some(model => matchesCatalogEndpoint(model, spec))
  const sameEndpoint = previous !== undefined &&
    (previous.baseUrl === undefined ? nativeProvider : typeof previous.baseUrl === 'string' && normalizeBaseUrl(previous.baseUrl, spec.api) === spec.baseUrl) &&
    (previous.api === undefined ? nativeProvider : previous.api === spec.api)
  const entry: Record<string, unknown> = {
    ...(sameEndpoint ? previous : undefined),
    baseUrl: spec.baseUrl,
    api: spec.api
  }
  const reasoningChanges = new Map<string, boolean>()
  if (spec.authNone) {
    delete entry.apiKey
    entry.auth = 'none'
  } else {
    setApiKeyAuth(entry)
    entry.apiKey = spec.apiKey !== undefined ? spec.apiKey.trim() : existingKey
  }
  if (spec.discovery) {
    delete entry.models
    entry.discovery ??= { type: 'openai-models-list', injectV1: false }
  } else {
    delete entry.discovery
    const previousModels = sameEndpoint && Array.isArray(previous?.models) ? previous.models : []
    const overrides = mapping(entry.modelOverrides)
    if (overrides) entry.modelOverrides = { ...overrides }
    const changedModels = spec.models.map((m) => {
      const id = m.id.trim()
      const previousModel = mapping(previousModels.find((model) => mapping(model)?.id === id))
      const native = findCustomCatalogModel(catalog, modelEndpoint(spec, previousModel), id)
      const preserved = m.input === undefined ? modelInputs(previousModel?.input) : undefined
      const previousReasoning = typeof previousModel?.reasoning === 'boolean' ? previousModel.reasoning : undefined
      const override = overrides && Object.hasOwn(overrides, id) ? mapping(overrides[id]) : undefined
      const effectiveReasoning = override?.reasoning ?? previousReasoning
      if (m.reasoning !== undefined && m.reasoning !== effectiveReasoning) reasoningChanges.set(id, m.reasoning)
      const out: Record<string, unknown> = {
        ...previousModel,
        id,
        name: m.name.trim() || id,
        reasoning: m.reasoning ?? previousReasoning ?? native?.reasoning ?? false,
        input: native?.input ?? m.input ?? preserved ?? ['text']
      }
      if (m.contextWindow !== undefined) out.contextWindow = m.contextWindow
      else if (!appendModels) delete out.contextWindow
      else if (!previousModel && !native) out.contextWindow = DEFAULT_MANUAL_CONTEXT
      if (!native && modelEndpoint(spec, previousModel).api === 'openai-completions' &&
        modelInputs(out.input)?.includes('image') && (m.input !== undefined || !previousModel)) {
        out.compat = { ...mapping(out.compat), stripImageInput: false }
      }
      if (m.maxTokens !== undefined) out.maxTokens = m.maxTokens
      if (native) {
        Object.assign(out, catalogCorrection(out, native))
        const preset = managedApiPreset(spec.id)
        if (preset && matchesCatalogEndpoint(native, { id: spec.id, baseUrl: preset.baseUrl, api: STEP_FUN_API })) {
          const kimi = preset.id === 'moonshot-cn'
          const compat = kimi ? {
            maxTokensField: 'max_completion_tokens', supportsSamplingParams: false, nativeKimiK3Reasoning: true,
            clampOutputToModelMax: true, requiresReasoningContentForToolCalls: true, replayReasoningContent: true
          } : { maxTokensField: 'max_tokens' }
          out.compat = { ...mapping(out.compat), ...compat, ...(native.input?.includes('image') ? { stripImageInput: false } : {}) }
          if (native.reasoning) out.thinking = kimi ? kimiModelThinking(native) : { mode: 'effort', efforts: native.thinking }
        }
      }
      if (override) {
        const fields = native
          ? Object.entries(catalogCorrection(override, native)).filter(([key]) => Object.hasOwn(override, key))
          : []
        // A per-model override has precedence over the declaration in OMP.
        const overrideReasoning = m.reasoning !== undefined && override.reasoning !== undefined
        if (fields.length || overrideReasoning) {
          (entry.modelOverrides as Record<string, unknown>)[id] = {
            ...override, ...Object.fromEntries(fields), ...(overrideReasoning ? { reasoning: m.reasoning } : {})
          }
        }
      }
      return out
    })
    const changedIds = new Set(changedModels.map(model => model.id))
    entry.models = appendModels
      ? [...previousModels.filter(model => !changedIds.has(mapping(model)?.id)), ...changedModels]
      : changedModels
  }
  return { entry, reasoningChanges }
}

function setApiKeyAuth(entry: Record<string, unknown>): void {
  if (entry.api === 'anthropic-messages' && entry.auth !== 'oauth') entry.auth = 'apiKey'
  else if (entry.auth === 'none') delete entry.auth
}

/** The provider's models as `omp models --json` reports them. */
async function verifyWithRuntime(
  run: CliRunner,
  providerId: string,
  modelIds?: readonly string[],
  reasoning?: ReadonlyMap<string, boolean>
): Promise<boolean | 'invalid-config' | null> {
  const res = await run(['models', '--json'])
  if (/models\.ya?ml validation failed/i.test(res.stderr)) return 'invalid-config'
  if (!res.ok) return null // CLI unusable — caller degrades instead of rolling back
  try {
    const parsed = JSON.parse(res.stdout) as { models?: unknown }
    if (!Array.isArray(parsed.models)) return null
    const available = new Map<string, Record<string, unknown>>()
    for (const rawModel of parsed.models) {
      const model = mapping(rawModel)
      if (model?.provider === providerId && typeof model.id === 'string') available.set(model.id, model)
    }
    if (!available.size || modelIds?.some(id => !available.has(id))) return false
    for (const [id, enabled] of reasoning ?? []) {
      const model = available.get(id)
      if (model?.reasoning !== enabled || (enabled && modelThinkingEfforts(model.thinking).length === 0)) return false
    }
    return true
  } catch {
    return null
  }
}

/**
 * Best-effort live key check against the provider's model-list endpoint.
 * Presence in `omp models --json` only proves a credential RESOLVED, not that
 * it works — a typo'd key would "save" and then fail every chat turn with a
 * 401. Only definitive rejections (401/403) fail the save; network errors and
 * providers without such an endpoint pass through (never a false negative).
 */
export async function liveKeyCheck(
  baseUrl: string,
  api: string,
  key: string,
  fetchImpl: typeof fetch = fetch
): Promise<'ok' | 'rejected' | 'unknown'> {
  if (!baseUrl || !key) return 'unknown'
  const clean = baseUrl.replace(/\/+$/, '')
  const targets: { url: string; headers: Record<string, string> }[] =
    api === 'anthropic-messages'
      ? [
          {
            url: `${clean.replace(/\/v1$/, '')}/v1/models`,
            headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
          }
        ]
      : api === 'openai-completions' || api === 'openai-responses'
        ? [{ url: `${clean}/models`, headers: { authorization: `Bearer ${key}` } }]
        : []
  if (targets.length === 0) return 'unknown'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8_000)
  try {
    const res = await fetchImpl(targets[0].url, { headers: targets[0].headers, signal: controller.signal, redirect: 'manual' })
    if (res.status === 401 || res.status === 403) return 'rejected'
    return 'ok'
  } catch {
    return 'unknown'
  } finally {
    clearTimeout(timer)
  }
}

// Read-modify-write + verify must never interleave between two saves.
let mutationChain: Promise<unknown> = Promise.resolve()

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = mutationChain.then(fn, fn)
  mutationChain = next.catch(() => {})
  return next
}

function mapping(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Editing an anchored model must not silently change a different provider that reused it. */
function editableModelsDocument(raw: string | null) {
  const yaml = YAML.parseDocument(raw ?? 'providers: {}\n')
  YAML.visit(yaml, { Alias(_key, alias, ancestors) {
    const source = alias.resolve(yaml)
    if (!source || ancestors.includes(source)) throw new Error('Invalid models.yml alias')
    const copy = source.clone()
    if (!YAML.isNode(copy)) throw new Error('Unsupported models.yml alias')
    YAML.visit(copy, { Value(_key, value) { delete value.anchor } })
    return copy
  } })
  return yaml
}

/** Register a newer catalog model on its native endpoint when this OMP build lacks it. */
export function installCatalogModel(
  model: RuntimeModelInfo,
  thinking: NativeModelThinking | undefined,
  { modelsFile, runner, existingRoutes = [] }: {
    modelsFile: string
    runner: CliRunner
    existingRoutes?: readonly RuntimeModelInfo[]
  }
): Promise<'ready' | 'key-required' | 'unsupported' | 'failed'> {
  return enqueue(async () => {
    const { provider, selector, id, api, baseUrl } = model
    if (!id || !PROVIDER_ID_PATTERN.test(provider) || selector !== provider + '/' + id ||
      !isValidModelSelector(selector) || !isCustomProviderApi(api) || !baseUrl) return 'unsupported'
    const endpoint = normalizeBaseUrl(baseUrl, api)
    if (!endpoint || !endpoint.startsWith('https://')) return 'unsupported'

    try {
      if (lstatSync(modelsFile, { throwIfNoEntry: false })?.isSymbolicLink()) return 'unsupported'
    } catch {
      return 'failed'
    }
    const current = readModelsFile(modelsFile)
    if (!current.ok) return 'failed'

    const existing = mapping(current.doc.providers[provider])
    if ((existing?.baseUrl !== undefined && (typeof existing.baseUrl !== 'string' || normalizeBaseUrl(existing.baseUrl, api) !== endpoint)) ||
      (existing?.api !== undefined && existing.api !== api) ||
      existing?.transport !== undefined ||
      (existing?.models !== undefined && !Array.isArray(existing.models))) return 'unsupported'
    // OMP 19.3 applies a newly declared provider URL to built-in models of the same API.
    if (existing?.baseUrl === undefined && existingRoutes.some(route => route.provider === provider && route.api === api &&
      route.baseUrl && normalizeBaseUrl(route.baseUrl, api) !== endpoint)) return 'unsupported'
    const override = mapping(mapping(existing?.modelOverrides)?.[id])
    if ((override?.baseUrl !== undefined && (typeof override.baseUrl !== 'string' || normalizeBaseUrl(override.baseUrl, api) !== endpoint)) ||
      (override?.api !== undefined && override.api !== api)) return 'unsupported'

    if (!(typeof existing?.apiKey === 'string' && existing.apiKey.trim()) && existing?.auth !== 'oauth' && existing?.auth !== 'none') {
      return 'key-required'
    }
    if (Array.isArray(existing?.models) && existing.models.some(row => mapping(row)?.id === id)) {
      return await verifyWithRuntime(runner, provider, [id]) === true ? 'ready' : 'failed'
    }

    try {
      const yaml = editableModelsDocument(current.raw)
      const entry = ['providers', provider]
      if (existing?.baseUrl === undefined) yaml.setIn([...entry, 'baseUrl'], endpoint)
      if (existing?.api === undefined) yaml.setIn([...entry, 'api'], api)
      const row = {
        id,
        name: model.name || id,
        reasoning: model.reasoning,
        ...catalogCorrection({}, model),
        ...(model.input?.includes('image') && api === 'openai-completions' ? { compat: { stripImageInput: false } } : {}),
        ...(thinking ? { thinking } : {})
      }
      if (Array.isArray(existing?.models)) yaml.addIn([...entry, 'models'], row)
      else yaml.setIn([...entry, 'models'], [row])
      writeModelsFile(modelsFile, String(yaml))
    } catch {
      return 'failed'
    }
    try {
      if (await verifyWithRuntime(runner, provider, [id]) === true) return 'ready'
    } catch {
      // Restore the original configuration if the runtime probe fails.
    }
    restoreModelsFile(modelsFile, current.raw)
    return 'failed'
  })
}

/** The CLI has already read these limits. Only persist corrections for matching transports. */
export function repairCatalogModelCapabilities(candidates: readonly (RuntimeModelInfo & { discovered?: CapabilityFields })[], file: string): Promise<boolean> {
  if (candidates.length === 0) return Promise.resolve(false)
  return enqueue(async () => {
    try {
      if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return false
      const current = readModelsFile(file)
      if (!current.ok) return false
      const yaml = editableModelsDocument(current.raw)
      let changed = false
      for (const model of candidates) {
        if (!PROVIDER_ID_PATTERN.test(model.provider) || !model.api || !model.baseUrl) continue
        const config = mapping(current.doc.providers[model.provider])
        const rows = Array.isArray(config?.models) ? config.models : []
        const index = rows.findIndex(row => mapping(row)?.id === model.id)
        const row = mapping(rows[index])
        const provider = { id: model.provider,
          baseUrl: typeof config?.baseUrl === 'string' ? config.baseUrl : model.baseUrl,
          api: typeof config?.api === 'string' ? config.api : model.api }
        if (!matchesCatalogEndpoint(model, modelEndpoint(provider, row))) continue
        // An exact native endpoint can be declared explicitly in models[], or be
        // a stock provider with a per-model override (including a key-only provider).
        const overrides = mapping(config?.modelOverrides)
        if (config?.modelOverrides !== undefined && !overrides) continue
        const rawOverride = overrides && Object.hasOwn(overrides, model.id) ? overrides[model.id] : undefined
        const override = mapping(rawOverride)
        if (rawOverride !== undefined && !override) continue
        const target = ['providers', model.provider]
        const qianfanV32 = isQianfanV32(model)
        if (qianfanV32) {
          if ([config, row, override].some(node => node?.transport !== undefined) ||
            !matchesCatalogEndpoint(model, modelEndpoint(modelEndpoint(provider, row), override))) continue
          if (model.reasoning === false && override?.reasoning !== false) {
            yaml.setIn([...target, 'modelOverrides', model.id, 'reasoning'], false)
            changed = true
          }
        }
        if (row) {
          for (const [key, value] of Object.entries(catalogCorrection(row, model))) {
            yaml.setIn([...target, 'models', index, key], value)
            changed = true
          }
        }
        for (const [key, value] of Object.entries(catalogCorrection(override ?? {}, model))) {
          if (!Object.hasOwn(override ?? {}, key)) {
            if (row) continue // The corrected model declaration already supplies this value.
            const discovered = model.discovered?.[key as keyof CapabilityFields]
            // Preserve newer live capabilities on native models. A stale manual setting
            // on a declared model or override is still reconciled to the exact catalog limit.
            if (!qianfanV32) {
              if (typeof value === 'number' && typeof discovered === 'number' && discovered >= value) continue
              if (Array.isArray(value) && Array.isArray(discovered) && discovered.some(input => !value.includes(input))) continue
            }
          }
          yaml.setIn([...target, 'modelOverrides', model.id, key], value)
          changed = true
        }
      }
      if (!changed) return false
      const latest = readModelsFile(file)
      if (!latest.ok || latest.raw !== current.raw) return false
      writeModelsFile(file, yaml.toString())
      return true
    } catch {
      return false
    }
  })
}

/** Backfill missing reasoning metadata without replacing an explicit opt-out or gateway route. */
export function repairDiscoveredModelThinking(
  models: readonly RuntimeModelInfo[],
  capabilities: ReadonlyMap<string, NativeModelThinking>,
  file: string,
  catalog?: ReadonlyMap<string, RuntimeModelInfo>
): Promise<boolean> {
  const candidates = models.flatMap((model) => {
    if (!PROVIDER_ID_PATTERN.test(model.provider)) return []
    const selector = `${model.provider}/${model.id}`
    const thinking = capabilities.get(selector)
    const live = modelThinkingEfforts(model.thinking)
    return thinking && live.join() !== thinking.efforts.join()
      ? [{ provider: model.provider, id: model.id, thinking, native: catalog?.get(selector), hasLiveEfforts: live.length > 0 }] : []
  })
  if (candidates.length === 0) return Promise.resolve(false)
  return enqueue(async () => {
    try {
      if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return false
      const current = readModelsFile(file)
      if (!current.ok) return false
      const yaml = editableModelsDocument(current.raw)
      let changed = false
      for (const { provider, id, thinking, native, hasLiveEfforts } of candidates) {
        const entry = current.doc.providers[provider]
        const config = mapping(entry)
        if ((entry !== undefined && !config) || (config?.models !== undefined && !Array.isArray(config.models))) continue
        const row = Array.isArray(config?.models) ? config.models.map(mapping).find(model => model?.id === id) : undefined
        // A manually declared model without thinking settings can get the generic
        // OMP ladder. Stock models already reporting efforts keep the live ladder.
        if (hasLiveEfforts && !row) continue
        const overrides = mapping(config?.modelOverrides)
        if (config?.modelOverrides !== undefined && !overrides) continue
        const existing = overrides && Object.hasOwn(overrides, id) ? overrides[id] : undefined
        const override = mapping(existing)
        if ((existing !== undefined && !override) ||
          [config, row, override].some(node => node?.transport !== undefined) ||
          (override?.reasoning !== undefined && override.reasoning !== true) ||
          (row?.reasoning !== undefined && row.reasoning !== true) ||
          override?.thinking !== undefined || row?.thinking !== undefined) continue
        if (row || config?.baseUrl !== undefined || config?.api !== undefined || override?.baseUrl !== undefined || override?.api !== undefined) {
          if (!native?.api || !native.baseUrl) continue
          const route = modelEndpoint({ id: provider, baseUrl: native.baseUrl, api: native.api }, config)
          if (!matchesCatalogEndpoint(native, modelEndpoint(modelEndpoint(route, row), override))) continue
        }
        const target = ['providers', provider, 'modelOverrides', id]
        yaml.setIn([...target, 'reasoning'], true)
        yaml.setIn([...target, 'thinking'], thinking)
        changed = true
      }
      if (!changed) return false
      const latest = readModelsFile(file)
      if (!latest.ok || latest.raw !== current.raw) return false
      writeModelsFile(file, yaml.toString())
      return true
    } catch {
      return false
    }
  })
}

/** List custom providers from models.yml. Keys are NEVER returned — hasKey only. */
export function listCustomProviders(deps: CustomProvidersDeps = {}): CustomProvidersListResult {
  const file = deps.modelsFile ?? defaultModelsFile()
  const read = readModelsFile(file)
  if (!read.ok) return { ok: false, error: read.error, detail: read.detail }
  const providers: CustomProviderInfo[] = []
  for (const [id, value] of Object.entries(read.doc.providers)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const e = value as Record<string, unknown>
    const discovery = e.discovery !== undefined && e.discovery !== null
    const rawModels = Array.isArray(e.models) ? e.models : []
    const overrides = mapping(e.modelOverrides)
    providers.push({
      id,
      baseUrl: typeof e.baseUrl === 'string' ? e.baseUrl : '',
      api: typeof e.api === 'string' ? e.api : '',
      hasKey: typeof e.apiKey === 'string' && e.apiKey.length > 0,
      authNone: e.auth === 'none',
      discovery,
      models: rawModels
        .filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === 'object')
        .map((m) => {
          const override = typeof m.id === 'string' && overrides && Object.hasOwn(overrides, m.id) ? mapping(overrides[m.id]) : undefined
          const reasoning = override?.reasoning ?? m.reasoning
          return {
            id: typeof m.id === 'string' ? m.id : '',
            name: typeof m.name === 'string' ? m.name : '',
            ...((typeof m.baseUrl === 'string' && m.baseUrl.replace(/\/+$/, '') !== String(e.baseUrl ?? '').replace(/\/+$/, '')) ||
                (typeof m.api === 'string' && m.api !== e.api) ? { hasCustomTransport: true } : {}),
            input: modelInputs(m.input),
            ...(typeof reasoning === 'boolean' ? { reasoning } : {}),
            ...(typeof m.contextWindow === 'number' ? { contextWindow: m.contextWindow } : {}),
            ...(typeof m.maxTokens === 'number' ? { maxTokens: m.maxTokens } : {})
          }
        })
        .filter((m) => m.id),
      source: 'custom'
    })
  }
  return { ok: true, providers }
}

/**
 * Upsert one custom provider into models.yml, then verify against the real
 * runtime (`omp models --json` is credential-filtered, so the provider's
 * models appear only when omp accepted the entry AND resolved a credential).
 * A failed verification rolls the file back to its pre-write bytes.
 */
export function saveCustomProvider(
  rawSpec: CustomProviderSpec,
  deps: CustomProvidersDeps = {}
): Promise<CustomProviderSaveResult> {
  return enqueue(async () => {
    const file = deps.modelsFile ?? defaultModelsFile()
    const read = readModelsFile(file)
    if (!read.ok) return { ok: false, error: read.error, detail: read.detail }

    if (rawSpec.id !== undefined && !PROVIDER_ID_PATTERN.test(rawSpec.id)) return { ok: false, error: 'invalid-id' }
    if (!isCustomProviderApi(rawSpec.api)) return { ok: false, error: 'invalid-api' }
    const baseUrl = normalizeBaseUrl(rawSpec.baseUrl, rawSpec.api)
    if (!baseUrl) return { ok: false, error: 'invalid-base-url' }
    const id = rawSpec.id ?? generatedProviderId({ ...rawSpec, baseUrl }, read.doc.providers)
    const spec = { ...rawSpec, id, baseUrl }
    const existing = Object.hasOwn(read.doc.providers, id) ? mapping(read.doc.providers[id]) : undefined
    const existingKey = typeof existing?.apiKey === 'string' ? existing.apiKey : undefined
    const preset = managedApiPreset(id)
    if (preset && (baseUrl !== preset.baseUrl || spec.api !== STEP_FUN_API || spec.authNone || spec.discovery ||
        (existing && !acceptsManagedEndpoint(existing, spec)))) {
      return { ok: false, error: 'invalid-base-url' }
    }

    const invalid = validateSpec(spec, existingKey !== undefined)
    if (invalid) return { ok: false, error: invalid }
    const catalog = preset ? managedModels(preset) : deps.modelCatalog ?? (rawSpec.id ? await listOmpModelCatalog(id) : [])
    if (id === 'google' && spec.api === 'google-generative-ai' &&
        !catalog.some(model => matchesCatalogEndpoint(model, spec))) return { ok: false, error: 'invalid-api' }
    const { entry, reasoningChanges } = buildEntry(spec, catalog, existingKey, existing, rawSpec.id === undefined || !!preset)
    const next: ModelsDoc = { providers: { ...read.doc.providers, [id]: entry } }
    let content: string
    try {
      content = YAML.stringify({ providers: next.providers })
    } catch (err) {
      return { ok: false, error: 'write-failed', detail: err instanceof Error ? err.message : String(err) }
    }
    try {
      writeModelsFile(file, content)
    } catch (err) {
      return { ok: false, error: 'write-failed', detail: err instanceof Error ? err.message : String(err) }
    }

    const run = deps.runner === null ? null : (deps.runner ?? defaultRunner())
    const identity = rawSpec.id === undefined ? { providerId: id } : {}
    if (!run) return { ok: true, verified: false, ...identity }
    const modelIds = rawSpec.id === undefined || preset ? spec.models.map(model => model.id.trim()) : undefined
    const verified = await verifyWithRuntime(run, id, modelIds, reasoningChanges)
    if (verified === null) return { ok: true, verified: false, ...identity }
    if (verified === 'invalid-config' || (!verified && !spec.discovery)) {
      restoreModelsFile(file, read.raw)
      return { ok: false, error: 'verify-failed' }
    }
    if (preset && spec.apiKey && await liveKeyCheck(baseUrl, spec.api, spec.apiKey.trim(), deps.fetchImpl) === 'rejected') {
      restoreModelsFile(file, read.raw)
      return { ok: false, error: 'invalid-api-key', detail: 'plan' in preset ? 'stepfun-key-rejected' : 'moonshot-key-rejected' }
    }
    return { ok: true, verified, ...identity }
  })
}

/**
 * Remove one provider from models.yml. When the last provider is removed the
 * file is kept with an empty `providers: {}` map — deleting the file would be
 * equivalent to omp, but keeping it avoids create/delete churn on re-add and
 * is just as valid.
 */
export function deleteCustomProvider(
  id: string,
  deps: CustomProvidersDeps = {}
): Promise<CustomProviderDeleteResult> {
  return enqueue(async () => {
    if (!PROVIDER_ID_PATTERN.test(id)) return { ok: false }
    const file = deps.modelsFile ?? defaultModelsFile()
    if (!existsSync(file)) return { ok: true }
    const read = readModelsFile(file)
    if (!read.ok) return { ok: false, error: read.error }
    if (!(id in read.doc.providers)) return { ok: true }
    const providers = { ...read.doc.providers }
    delete providers[id]
    try {
      writeModelsFile(file, YAML.stringify({ providers }))
      return { ok: true }
    } catch {
      return { ok: false, error: 'write-failed' }
    }
  })
}

// ---------------------------------------------------------------------------
// API keys for ANY provider (built-in or custom)
//
// The simple, spawn-free credential path: models.yml override-only entries.
// omp's auth resolution puts `providers.<id>.apiKey` above env vars and the
// vault (docs/models.md), and an override-only `{apiKey}` entry is enough to
// make a built-in provider's models available (verified live, omp 17.2.7:
// deepseek with just an apiKey entry lists deepseek/* in `omp models --json`).
// This replaces the RPC login flow for key saving — that flow spawns a
// runtime and drives interactive prompts, which can hang; a file write plus
// a post-write `omp models --json` presence check cannot.
// ---------------------------------------------------------------------------

/**
 * Set/replace a provider's API key in models.yml, preserving the provider's
 * other fields (a custom provider keeps its baseUrl/models). Verified by
 * `omp models --json` (credential-present check) with rollback on rejection.
 */
export function saveProviderKey(
  providerId: string,
  key: string,
  deps: CustomProvidersDeps = {}
): Promise<CustomProviderSaveResult> {
  const preset = managedApiPreset(providerId)
  if (preset) {
    return saveCustomProvider({ id: preset.id, baseUrl: preset.baseUrl, api: STEP_FUN_API, apiKey: key,
      authNone: false, discovery: false, models: managedModels(preset) }, deps)
  }
  return enqueue(async () => {
    if (!PROVIDER_ID_PATTERN.test(providerId)) return { ok: false, error: 'invalid-id' }
    const trimmed = key.trim()
    if (!trimmed || trimmed.length > MAX_API_KEY_LENGTH || CONTROL_RE.test(trimmed)) {
      return { ok: false, error: 'invalid-api-key' }
    }
    const file = deps.modelsFile ?? defaultModelsFile()
    const read = readModelsFile(file)
    if (!read.ok) return { ok: false, error: read.error, detail: read.detail }

    const existing = read.doc.providers[providerId]
    const prev =
      existing && typeof existing === 'object' && !Array.isArray(existing)
        ? { ...(existing as Record<string, unknown>) }
        : {}
    setApiKeyAuth(prev)
    prev.apiKey = trimmed

    let content: string
    try {
      content = YAML.stringify({ providers: { ...read.doc.providers, [providerId]: prev } })
    } catch (err) {
      return { ok: false, error: 'write-failed', detail: err instanceof Error ? err.message : String(err) }
    }
    try {
      writeModelsFile(file, content)
    } catch (err) {
      return { ok: false, error: 'write-failed', detail: err instanceof Error ? err.message : String(err) }
    }

    const run = deps.runner === null ? null : (deps.runner ?? defaultRunner())
    if (!run) return { ok: true, verified: false }
    const verified = await verifyWithRuntime(run, providerId)
    if (verified === null) return { ok: true, verified: false }
    if (verified !== true) {
      restoreModelsFile(file, read.raw)
      return { ok: false, error: 'verify-failed' }
    }
    // Presence ≠ validity: a typo'd key resolves fine and then 401s every
    // turn. Probe the provider's model list when we know its endpoint —
    // only a definitive 401/403 fails the save, everything else passes.
    const endpoint = await endpointForKeyCheck(providerId, prev)
    if (endpoint) {
      const live = await liveKeyCheck(endpoint.baseUrl, endpoint.api, trimmed, deps.fetchImpl)
      if (live === 'rejected') {
        restoreModelsFile(file, read.raw)
        return { ok: false, error: 'invalid-api-key', detail: 'the provider rejected this key (401/403)' }
      }
    }
    return { ok: true, verified: true }
  })
}

/** Endpoint for the live key check: the entry itself (custom), else the catalog. */
async function endpointForKeyCheck(
  providerId: string,
  entry: Record<string, unknown>
): Promise<{ baseUrl: string; api: string } | null> {
  if (typeof entry.baseUrl === 'string' && entry.baseUrl) {
    // A manually declared model uses the generation endpoint, independently of /models access.
    if (Array.isArray(entry.models) && entry.models.length > 0) return null
    return { baseUrl: entry.baseUrl, api: typeof entry.api === 'string' ? entry.api : '' }
  }
  const catalog = await listOmpModelCatalog(providerId)
  const withEndpoint = catalog.find((m) => m.baseUrl)
  return withEndpoint?.baseUrl
    ? { baseUrl: withEndpoint.baseUrl, api: withEndpoint.api ?? '' }
    : null
}

/**
 * Remove a provider's credential: the models.yml apiKey entry (dropping the
 * entry entirely when it held nothing else) plus a best-effort vault logout
 * (`omp auth-broker logout`) for credentials stored by earlier login flows.
 * Verified by disappearance — if the provider's models are still listed
 * afterwards, a credential survives somewhere (e.g. an env var) and we say so.
 */
export function clearProviderKey(
  providerId: string,
  deps: CustomProvidersDeps = {}
): Promise<{ ok: boolean; error?: string }> {
  return enqueue(async () => {
    if (!PROVIDER_ID_PATTERN.test(providerId)) return { ok: false, error: 'invalid-id' }
    const file = deps.modelsFile ?? defaultModelsFile()
    const read = readModelsFile(file)
    if (!read.ok) return { ok: false, error: read.error }
    const existing = read.doc.providers[providerId]
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
      const entry = { ...(existing as Record<string, unknown>) }
      delete entry.apiKey
      const providers = { ...read.doc.providers }
      const preset = managedApiPreset(providerId)
      // A managed model declaration requires a key in OMP. Its catalog can regenerate it on reconnect.
      if (Object.keys(entry).length === 0 || (preset && hasMatchingEndpoint(entry, { baseUrl: preset.baseUrl, api: STEP_FUN_API }))) {
        delete providers[providerId]
      } else providers[providerId] = entry
      try {
        writeModelsFile(file, YAML.stringify({ providers }))
      } catch {
        return { ok: false, error: 'write-failed' }
      }
    }
    // Best-effort vault cleanup; absence of the CLI or the credential is fine.
    const run = deps.runner === null ? null : (deps.runner ?? defaultRunner())
    if (run) await run(['auth-broker', 'logout', providerId])
    return { ok: true }
  })
}
