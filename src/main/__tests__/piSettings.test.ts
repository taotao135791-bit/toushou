import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { listAllSessions } from '../sessionHistory'

// piSettings.ts imports ./omp for defaultPiAgentDir's CLI detection — the
// tests always pass an explicit dir, so stub it out electron-free.
vi.mock('../omp', () => ({
  detectCli: () => ({ command: 'pi', path: '/usr/local/bin/pi', available: true }),
  executableSearchDirs: () => []
}))

import {
  defaultPiAgentDir,
  getModelConfig,
  setModelConfig,
  setApiKey,
  clearApiKey,
  listAuthProviders,
  readPiSettings,
  syncMachineSkills
} from '../piSettings'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'omp-pi-settings-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

function readJson(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(dir, name), 'utf-8'))
}

describe('agent directory override', () => {
  beforeEach(() => {
    vi.stubEnv('PI_CONFIG_DIR', '')
    vi.stubEnv('OMP_PROFILE', undefined)
    vi.stubEnv('PI_PROFILE', undefined)
  })

  it('uses an absolute override for omp and pi without requiring the directory to exist', () => {
    const override = path.join(dir, 'isolated', '..', 'future-agent')
    vi.stubEnv('PI_CODING_AGENT_DIR', override)
    vi.stubEnv('OMP_PROFILE', '')
    expect(defaultPiAgentDir('omp')).toBe(path.normalize(override))
    expect(defaultPiAgentDir('pi')).toBe(path.normalize(override))
  })
  it('uses the runtime directory for Main configuration reads', () => {
    vi.stubEnv('PI_CODING_AGENT_DIR', dir)
    vi.stubEnv('OMP_PROFILE', '')
    writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({defaultProvider:'synthetic-provider'}))
    expect(getModelConfig().defaultProvider).toBe('synthetic-provider')
  })
  it('uses the legacy CLI-specific fallback for unset or empty override', () => {
    for (const value of [undefined, '']) {
      vi.stubEnv('PI_CODING_AGENT_DIR', value)
      expect(defaultPiAgentDir('omp')).toBe(path.join(homedir(), '.omp', 'agent'))
      expect(defaultPiAgentDir('pi')).toBe(path.join(homedir(), '.pi', 'agent'))
    }
  })
  it('lists global history from the override without scanning the default agent directory', async () => {
    vi.stubEnv('PI_CODING_AGENT_DIR', dir)
    vi.stubEnv('OMP_PROFILE', '')
    const sessionDir = path.join(dir, 'sessions', 'synthetic-layout')
    mkdirSync(sessionDir, { recursive: true })
    writeFileSync(path.join(sessionDir, 'fixture.jsonl'), JSON.stringify({type:'session', id:'synthetic-session', cwd:dir, timestamp:1}) + '\n')
    const rows = await listAllSessions()
    expect(rows).toHaveLength(1)
    expect(rows[0].uuid).toBe('synthetic-session')
    expect(rows[0].filePath).toContain('synthetic-layout')
  })
  it('retains the existing fallback for relative or invalid overrides', () => {
    for (const value of ['relative/agent', '   ', 'bad\0path']) {
      vi.stubEnv('PI_CODING_AGENT_DIR', value)
      expect(defaultPiAgentDir('omp')).toBe(path.join(homedir(), '.omp', 'agent'))
    }
  })
  it('uses the named OMP profile even with an absolute agent override, while pi keeps that override', () => {
    vi.stubEnv('PI_CODING_AGENT_DIR', dir)
    vi.stubEnv('PI_PROFILE', 'secondary')
    vi.stubEnv('OMP_PROFILE', 'fixture')
    expect(defaultPiAgentDir('omp')).toBe(path.join(homedir(), '.omp', 'profiles', 'fixture', 'agent'))
    expect(defaultPiAgentDir('pi')).toBe(dir)
    vi.stubEnv('OMP_PROFILE', ' default ')
    expect(defaultPiAgentDir('omp')).toBe(dir)
    vi.stubEnv('OMP_PROFILE', '')
    expect(defaultPiAgentDir('omp')).toBe(dir)
    vi.stubEnv('OMP_PROFILE', undefined)
    expect(defaultPiAgentDir('omp')).toBe(path.join(homedir(), '.omp', 'profiles', 'secondary', 'agent'))
  })
  it('honors a HOME-relative OMP configuration folder and refuses invalid profile path components', () => {
    vi.stubEnv('PI_CODING_AGENT_DIR', dir)
    vi.stubEnv('PI_CONFIG_DIR', '.settings/toushou')
    vi.stubEnv('OMP_PROFILE', 'fixture.a-1_2')
    const root = path.join(homedir(), '.settings', 'toushou')
    expect(defaultPiAgentDir('omp')).toBe(path.join(root, 'profiles', 'fixture.a-1_2', 'agent'))
    for (const profile of ['../outside', 'nested/profile', 'BadCase', 'com1.x', 'name.', 'a'.repeat(65)]) {
      vi.stubEnv('OMP_PROFILE', profile)
      expect(defaultPiAgentDir('omp')).toBe(path.join(root, 'agent'))
    }
    vi.stubEnv('OMP_PROFILE', 'fixture')
    vi.stubEnv('PI_CONFIG_DIR', '../outside')
    expect(defaultPiAgentDir('omp')).toBe(path.join(homedir(), '.omp', 'profiles', 'fixture', 'agent'))
  })
})

describe('getModelConfig', () => {
  it('returns defaults when no settings file exists', () => {
    const cfg = getModelConfig(dir)
    expect(cfg).toEqual({
      defaultProvider: '',
      defaultModel: '',
      defaultThinkingLevel: '',
      projectTrust: 'ask',
      authProviders: []
    })
  })

  it('ignores unknown thinking levels and trust modes', () => {
    writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ defaultThinkingLevel: 'ludicrous', defaultProjectTrust: 'yolo' })
    )
    const cfg = getModelConfig(dir)
    expect(cfg.defaultThinkingLevel).toBe('')
    expect(cfg.projectTrust).toBe('ask')
  })
})

describe('setModelConfig', () => {
  it('writes provider/model/thinking and preserves other keys', () => {
    writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ packages: ['npm:x'] }))
    const result = setModelConfig(
      { defaultProvider: 'anthropic', defaultModel: 'claude-sonnet-4-5', defaultThinkingLevel: 'high' },
      dir
    )
    expect(result.ok).toBe(true)
    const settings = readJson('settings.json')
    expect(settings.defaultProvider).toBe('anthropic')
    expect(settings.defaultModel).toBe('claude-sonnet-4-5')
    expect(settings.defaultThinkingLevel).toBe('high')
    expect(settings.packages).toEqual(['npm:x'])
  })

  it('deletes keys when the value is an empty string', () => {
    writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ defaultProvider: 'anthropic', defaultModel: 'x' })
    )
    setModelConfig({ defaultProvider: '', defaultModel: '' }, dir)
    const settings = readJson('settings.json')
    expect('defaultProvider' in settings).toBe(false)
    expect('defaultModel' in settings).toBe(false)
  })

  it('rejects invalid trust modes', () => {
    const result = setModelConfig({ projectTrust: 'sometimes' as never }, dir)
    expect(result.ok).toBe(false)
  })
})

describe('api keys', () => {
  it('stores a key with api_key type and 0600 permissions', () => {
    const result = setApiKey('anthropic', 'sk-test-123', dir)
    expect(result.ok).toBe(true)
    const auth = readJson('auth.json')
    expect(auth.anthropic).toEqual({ type: 'api_key', key: 'sk-test-123' })
    // POSIX chmod 0600 is not representable on win32 (mode reads 0666);
    // the writer must still produce a user-only file wherever it applies.
    const expectedMode = process.platform === 'win32' ? 0o666 : 0o600
    expect(statSync(path.join(dir, 'auth.json')).mode & 0o777).toBe(expectedMode)
    expect(listAuthProviders(dir)).toEqual(['anthropic'])
  })

  it('merges into an existing auth file without touching other providers', () => {
    writeFileSync(
      path.join(dir, 'auth.json'),
      JSON.stringify({ openai: { type: 'api_key', key: 'sk-openai' } })
    )
    setApiKey('anthropic', 'sk-ant', dir)
    const auth = readJson('auth.json')
    expect(auth.openai).toEqual({ type: 'api_key', key: 'sk-openai' })
    expect(auth.anthropic).toEqual({ type: 'api_key', key: 'sk-ant' })
  })

  it('refuses to overwrite OAuth credentials', () => {
    writeFileSync(
      path.join(dir, 'auth.json'),
      JSON.stringify({ anthropic: { type: 'oauth', access: 'tok', refresh: 'ref' } })
    )
    const result = setApiKey('anthropic', 'sk-ant', dir)
    expect(result.ok).toBe(false)
    expect(readJson('auth.json').anthropic).toEqual({ type: 'oauth', access: 'tok', refresh: 'ref' })
  })

  it('rejects invalid provider ids and empty keys', () => {
    expect(setApiKey('Anthropic!', 'sk-x', dir).ok).toBe(false)
    expect(setApiKey('anthropic', '   ', dir).ok).toBe(false)
  })

  it('clearApiKey removes only the target provider', () => {
    writeFileSync(
      path.join(dir, 'auth.json'),
      JSON.stringify({
        anthropic: { type: 'api_key', key: 'a' },
        openai: { type: 'api_key', key: 'b' }
      })
    )
    expect(clearApiKey('anthropic', dir).ok).toBe(true)
    const auth = readJson('auth.json')
    expect('anthropic' in auth).toBe(false)
    expect(auth.openai).toEqual({ type: 'api_key', key: 'b' })
    expect(listAuthProviders(dir)).toEqual(['openai'])
    // clearing twice is a no-op success
    expect(clearApiKey('anthropic', dir).ok).toBe(true)
  })
})

describe('readPiSettings', () => {
  it('returns an empty object for a missing or corrupt file', () => {
    expect(readPiSettings(dir)).toEqual({})
    writeFileSync(path.join(dir, 'settings.json'), '{broken')
    expect(readPiSettings(dir)).toEqual({})
  })
})

describe('syncMachineSkills', () => {
  let skillsDir: string

  beforeEach(() => {
    skillsDir = mkdtempSync(path.join(tmpdir(), 'omp-machine-skills-'))
    mkdirSync(path.join(skillsDir, 'skill-a'))
    mkdirSync(path.join(skillsDir, 'skill-b'))
    mkdirSync(path.join(skillsDir, '.hidden'))
    writeFileSync(path.join(skillsDir, 'a-file.txt'), 'not a skill')
  })

  afterEach(() => {
    rmSync(skillsDir, { recursive: true, force: true })
  })

  it('writes !name exclusions for every skill dir when disabled', () => {
    const excluded = syncMachineSkills(false, dir, skillsDir)
    expect(excluded).toEqual(['skill-a', 'skill-b'])
    expect(readJson('settings.json').skills).toEqual(['!skill-a', '!skill-b'])
  })

  it('preserves user-written overrides alongside managed exclusions', () => {
    writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ skills: ['!other-agent', 'my-skill'] })
    )
    syncMachineSkills(false, dir, skillsDir)
    expect(readJson('settings.json').skills).toEqual([
      '!other-agent',
      'my-skill',
      '!skill-a',
      '!skill-b'
    ])
  })

  it('removes exactly the managed exclusions when re-enabled', () => {
    writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ skills: ['!skill-a', '!skill-b', '!other-agent', 42] })
    )
    const excluded = syncMachineSkills(true, dir, skillsDir)
    expect(excluded).toEqual([])
    // 42 is dropped by the string filter; the user pattern survives
    expect(readJson('settings.json').skills).toEqual(['!other-agent'])
  })

  it('deletes the skills key when nothing remains', () => {
    syncMachineSkills(false, dir, skillsDir)
    syncMachineSkills(true, dir, skillsDir)
    expect('skills' in readJson('settings.json')).toBe(false)
  })

  it('is a no-op when no machine skills exist', () => {
    const empty = mkdtempSync(path.join(tmpdir(), 'omp-no-skills-'))
    try {
      expect(syncMachineSkills(false, dir, empty)).toEqual([])
      expect('skills' in (readPiSettings(dir) as Record<string, unknown>)).toBe(false)
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })
})
