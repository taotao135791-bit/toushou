import { describe, it, expect, beforeAll, vi } from 'vitest'
import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { makeExecRunner, configGet, configPath, configSet, configReset } from '../../src/main/omp/settings/OmpConfigCli'
import { RuntimeSettings } from '../../src/main/omp/settings/RuntimeSettings'
import { RuntimeRpcClient } from '../../src/main/omp/settings/RuntimeRpcClient'
import { listOmpModelCapabilities, listOmpModelThinking } from '../../src/main/omp/settings/OmpModelCatalog'
import { defaultPiAgentDir } from '../../src/main/piSettings'
import type { RuntimeModelInfo } from '../../src/shared/types'
import { createIsolatedOmpEnvironment, binaryAvailable, requireBinary, runOmp } from './isolated-runtime'

vi.mock('../../src/main/omp', () => ({ detectCli: () => ({ available: false }) }))

/**
 * Settings schema fidelity tests against the real current Oh My Pi binary —
 * always in an isolated temp environment. These verify the OFFICIAL config
 * semantics (modelRoles.default vs enabledModels, defaultThinkingLevel enum,
 * skills.enableAgentsUser state), never the developer's real config.
 *
 * Credential-free: no live provider inference happens here. `omp models --json`
 * and config read/write are local-only.
 */

const DEFAULT_THINKING_VALUES = ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

function makeService(iso: ReturnType<typeof createIsolatedOmpEnvironment>): RuntimeSettings {
  return new RuntimeSettings({
    cli: { command: 'omp', path: iso.ompBin, available: true },
    env: iso.env
  })
}

describe('current OMP — settings schema fidelity (isolated)', () => {
  let available = false
  let bin = 'omp'

  beforeAll(() => {
    bin = process.env.OMP_BIN || 'omp'
    available = binaryAvailable(bin)
    if (!available) requireBinary(bin)
    else console.log(`[test:omp] '${bin}' found — running settings schema suite`)
  })

  it('modelRoles is a record and nested keys are not CLI-addressable', () => {
    if (!available) return
    const iso = createIsolatedOmpEnvironment()
    try {
      const record = runOmp(iso.env, bin, ['config', 'get', 'modelRoles', '--json'])
      expect(record).toContain('"modelRoles"')
      // Nested set is rejected as "Unknown setting" — official behavior.
      const nested = runOmp(iso.env, bin, ['config', 'set', 'modelRoles.default', 'x/y', '--json'])
      expect(nested).toMatch(/Unknown setting|error/i)
    } finally {
      iso.cleanup()
    }
  })

  it('defaultThinkingLevel enum accepts auto and rejects off', () => {
    if (!available) return
    const iso = createIsolatedOmpEnvironment()
    try {
      expect(runOmp(iso.env, bin, ['config', 'set', 'defaultThinkingLevel', 'auto', '--json'])).toContain('auto')
      expect(runOmp(iso.env, bin, ['config', 'set', 'defaultThinkingLevel', 'off', '--json'])).toMatch(/Invalid value/i)
    } finally {
      iso.cleanup()
    }
  })

  it('enabledModels is preserved when Default Model changes (P0)', async () => {
    if (!available) return
    const iso = createIsolatedOmpEnvironment()
    try {
      const run = makeExecRunner(bin, { env: iso.env, envMode: 'replace' })
      // Fixture: explicit initial state in the isolated env.
      expect(await configSet(run, 'enabledModels', ['model-a', 'model-b', 'model-c'])).toBe(true)
      expect(await configSet(run, 'modelRoles', { default: 'model-a' })).toBe(true)

      const svc = makeService(iso)
      const res = await svc.setDefaultModel('model-b')
      expect(res.ok).toBe(true)

      const enabled = await configGet(run, 'enabledModels')
      expect(enabled?.value).toEqual(['model-a', 'model-b', 'model-c'])

      const roles = await configGet(run, 'modelRoles')
      expect((roles?.value as Record<string, string>).default).toBe('model-b')
    } finally {
      iso.cleanup()
    }
  })

  it('modelRoles.default mutation preserves smol/slow (P0)', async () => {
    if (!available) return
    const iso = createIsolatedOmpEnvironment()
    try {
      const run = makeExecRunner(bin, { env: iso.env, envMode: 'replace' })
      expect(await configSet(run, 'modelRoles', { default: 'A', smol: 'B', slow: 'C' })).toBe(true)

      const svc = makeService(iso)
      expect((await svc.setDefaultModel('D')).ok).toBe(true)

      const roles = (await configGet(run, 'modelRoles'))?.value as Record<string, string>
      expect(roles.default).toBe('D')
      expect(roles.smol).toBe('B')
      expect(roles.slow).toBe('C')
    } finally {
      iso.cleanup()
    }
  })

  it('missing modelRoles.default reads as automatic (never enabledModels[0])', async () => {
    if (!available) return
    const iso = createIsolatedOmpEnvironment()
    try {
      const run = makeExecRunner(bin, { env: iso.env, envMode: 'replace' })
      expect(await configSet(run, 'enabledModels', ['model-a', 'model-b'])).toBe(true)
      expect(await configSet(run, 'modelRoles', {})).toBe(true)

      const overview = await makeService(iso).getOverview(true)
      expect(overview.modelState.defaultModel).toBe('')
      expect(overview.modelState.defaultModelExplicit).toBe(false)
    } finally {
      iso.cleanup()
    }
  })

  it('keeps named-profile model settings separate from the default agent directory', async () => {
    if (!available) return
    const iso = createIsolatedOmpEnvironment()
    try {
      const env = { ...iso.env, USERPROFILE: iso.homeDir, PI_CONFIG_DIR: '.config/omp', OMP_PROFILE: 'compat-settings', PI_PROFILE: 'other-profile' }
      const run = makeExecRunner(bin, { env, envMode: 'replace', cwd: iso.homeDir })
      const dir = await configPath(run)
      const relative = path.relative(iso.homeDir, dir ?? iso.agentDir)
      expect(relative).toContain('compat-settings')
      expect(path.isAbsolute(relative) || relative.startsWith('..')).toBe(false)
      for (const key of ['HOME', 'USERPROFILE', 'PI_CONFIG_DIR', 'OMP_PROFILE', 'PI_PROFILE', 'PI_CODING_AGENT_DIR']) {
        vi.stubEnv(key, (env as NodeJS.ProcessEnv)[key])
      }
      expect(defaultPiAgentDir('omp')).toBe(dir)
      const service = new RuntimeSettings({ cli: { command: 'omp', path: bin, available: true }, env })
      expect(await service.setDefaultModel('test/profile-model')).toEqual({ ok: true })
      expect((await configGet(run, 'modelRoles'))?.value).toEqual({ default: 'test/profile-model' })
      const defaultRunner = makeExecRunner(bin, { env: { ...env, OMP_PROFILE: 'default' }, envMode: 'replace' })
      expect((await configGet(defaultRunner, 'modelRoles'))?.value).toEqual({})
    } finally {
      vi.unstubAllEnvs()
      iso.cleanup()
    }
  })

  it('multi-slash selectors round-trip through config and read-back', async () => {
    if (!available) return
    const iso = createIsolatedOmpEnvironment()
    try {
      const selectors = [
        'openrouter/deepseek/deepseek-v4-flash-0731',
        'openrouter/z-ai/glm-5.2',
        'foo/bar/baz/qux'
      ]
      for (const selector of selectors) {
        const run = makeExecRunner(bin, { env: iso.env, envMode: 'replace' })
        expect(await configSet(run, 'modelRoles', { default: selector })).toBe(true)
        const roles = (await configGet(run, 'modelRoles'))?.value as Record<string, string>
        expect(roles.default).toBe(selector)
      }
    } finally {
      iso.cleanup()
    }
  })

  it('registers a catalog model missing from the current runtime before saving the default', async () => {
    if (!available) return
    const iso = createIsolatedOmpEnvironment()
    try {
      const modelsFile = path.join(iso.agentDir, 'models.yml')
      writeFileSync(modelsFile, 'providers:\n  stepfun:\n    apiKey: synthetic-stepfun-key\n')
      const catalog = { appPath: path.resolve(__dirname, '../..') }
      const svc = new RuntimeSettings({
        cli: { command: 'omp', path: iso.ompBin, available: true },
        env: iso.env, modelsFile,
        capabilityCatalog: () => listOmpModelCapabilities(catalog),
        thinkingCatalog: () => listOmpModelThinking(catalog)
      })
      const selector = 'stepfun/step-5'
      expect(await svc.setDefaultModel(selector)).toEqual({ ok: true })
      expect(await svc.listModels()).toEqual(expect.arrayContaining([
        expect.objectContaining({ selector, input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 64_000 })
      ]))
      const run = makeExecRunner(bin, { env: iso.env, envMode: 'replace' })
      expect((await configGet(run, 'modelRoles'))?.value).toEqual({ default: selector })
    } finally {
      iso.cleanup()
    }
  })

  it('restores omitted thinking on a previously saved declaration of a known model', async () => {
    if (!available) return
    const iso = createIsolatedOmpEnvironment()
    let client: RuntimeRpcClient | null = null
    try {
      const modelsFile = path.join(iso.agentDir, 'models.yml')
      const baseUrl = 'http://127.0.0.1:1/v1'
      writeFileSync(modelsFile, [
        'providers:', '  fixture-cloud:', `    baseUrl: ${baseUrl}`, '    api: openai-completions',
        '    apiKey: synthetic-fixture', '    models:', '      - id: published-model', '      - id: opted-out',
        '        reasoning: false', ''
      ].join('\n'))
      const ids = ['published-model', 'opted-out']
      const models = ids.map((id): RuntimeModelInfo => ({
        provider: 'fixture-cloud', id, selector: `fixture-cloud/${id}`, name: id, baseUrl, api: 'openai-completions',
        reasoning: true, thinking: ['low', 'high']
      }))
      const catalog = new Map(models.map(model => [model.selector, model]))
      const cli = { command: 'omp' as const, path: iso.ompBin, available: true }
      const svc = new RuntimeSettings({
        cli, env: iso.env, modelsFile,
        capabilityCatalog: () => catalog,
        thinkingCatalog: () => new Map(ids.map(id => [`fixture-cloud/${id}`, { mode: 'effort', efforts: ['low', 'high'] }]))
      })
      expect(await svc.listModels()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'published-model', reasoning: true, thinking: ['low', 'high'] }),
        expect.objectContaining({ id: 'opted-out', reasoning: false, thinking: [] })
      ]))
      client = await RuntimeRpcClient.spawn(cli, {
        args: ['--model', 'fixture-cloud/published-model', '--no-session', '--no-extensions', '--no-skills'],
        cwd: iso.agentDir, env: iso.env, envMode: 'replace'
      })
      expect(client).not.toBeNull()
      expect(await client?.query({ type: 'set_thinking_level', level: 'high' })).toMatchObject({ success: true })
      expect(await client?.query({ type: 'get_state' })).toMatchObject({ data: { thinkingLevel: 'high' } })
    } finally {
      client?.kill()
      iso.cleanup()
    }
  }, 30_000)

  it('clears the Qianfan V3.2 reasoning flag and preserves its safe input budget', async () => {
    if (!available) return
    const iso = createIsolatedOmpEnvironment()
    const cli = { command: 'omp' as const, path: iso.ompBin, available: true }
    const env = { ...iso.env, QIANFAN_API_KEY: '' }
    const modelsFile = path.join(iso.agentDir, 'models.yml')
    const baseUrl = 'https://qianfan.baidubce.com/v2'
    const id = 'deepseek-v3.2'
    const selector = 'qianfan/deepseek-v3.2'
    let client: RuntimeRpcClient | null = null
    try {
      writeFileSync(modelsFile, [
        'providers:', '  qianfan:', `    baseUrl: ${baseUrl}`, '    api: openai-completions',
        '    auth: none', '    models:', `      - id: ${id}`, '        reasoning: true',
        '        contextWindow: 131072', '        maxTokens: 65536', ''
      ].join('\n'))
      const model: RuntimeModelInfo = {
        provider: 'qianfan', id, selector, name: id, baseUrl, api: 'openai-completions',
        reasoning: false, thinking: [], input: ['text'], contextWindow: 98_304,
        maxContextWindow: 131_072, maxTokens: 32_768
      }
      const svc = new RuntimeSettings({
        cli, env, modelsFile, capabilityCatalog: () => new Map([[selector, model]]), thinkingCatalog: () => new Map()
      })
      expect((await svc.listModels()).find(row => row.selector === selector)).toMatchObject({
        reasoning: false, thinking: [], contextWindow: 98_304, maxTokens: 32_768
      })
      client = await RuntimeRpcClient.spawn(cli, {
        args: ['--model', selector, '--no-session', '--no-extensions', '--no-skills'],
        cwd: iso.agentDir, env, envMode: 'replace'
      })
      expect(await client?.query({ type: 'get_state' })).toMatchObject({
        success: true, data: { model: { provider: 'qianfan', id, reasoning: false }, thinkingLevels: [] }
      })
    } finally {
      client?.kill()
      iso.cleanup()
    }
  }, 30_000)

  it('default thinking covers the full verified config enum (write + read-back)', async () => {
    if (!available) return
    const iso = createIsolatedOmpEnvironment()
    try {
      const svc = makeService(iso)
      for (const level of DEFAULT_THINKING_VALUES) {
        const res = await svc.setDefaultThinking(level as 'auto' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max')
        expect(res.ok).toBe(true)
        const overview = await svc.getOverview(true)
        expect(overview.modelState.defaultThinkingLevel).toBe(level)
      }
    } finally {
      iso.cleanup()
    }
  })

  it('machine skills read-back maps to enabled/disabled/unknown, not a fake ON', async () => {
    if (!available) return
    const iso = createIsolatedOmpEnvironment()
    try {
      const overview = await makeService(iso).getOverview(true)
      expect(['enabled', 'disabled', 'unknown']).toContain(overview.machineSkillsState)
    } finally {
      iso.cleanup()
    }
  })

  it('zero legacy writes: current OMP never creates auth.json/settings.json', async () => {
    if (!available) return
    const iso = createIsolatedOmpEnvironment()
    try {
      const run = makeExecRunner(bin, { env: iso.env, envMode: 'replace' })
      const authBefore = existsSync(path.join(iso.agentDir, 'auth.json'))
      const settingsBefore = existsSync(path.join(iso.agentDir, 'settings.json'))

      await configSet(run, 'defaultThinkingLevel', 'high')
      await configReset(run, 'defaultThinkingLevel')
      await configSet(run, 'modelRoles', { default: 'x/y' })

      expect(existsSync(path.join(iso.agentDir, 'auth.json'))).toBe(authBefore)
      expect(existsSync(path.join(iso.agentDir, 'settings.json'))).toBe(settingsBefore)
    } finally {
      iso.cleanup()
    }
  })

  it('isolated env never matches the real user agent dir and has no credentials', () => {
    const iso = createIsolatedOmpEnvironment()
    try {
      expect(iso.agentDir).not.toBe(path.join(process.env.HOME ?? '', '.omp', 'agent'))
      const leaked = Object.keys(iso.env).filter((k) => /API_KEY|TOKEN/i.test(k))
      expect(leaked).toEqual([])
    } finally {
      iso.cleanup()
    }
  })
})
