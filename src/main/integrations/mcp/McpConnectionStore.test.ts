import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const proxyFetchFor = vi.hoisted(() => vi.fn())
const hooks = vi.hoisted(() => ({ afterWrite: undefined as undefined | ((file: string) => void) }))
const jianying = vi.hoisted(() => ({
  config: (cwd: string) => ({ type: 'stdio', command: '/synthetic/bin/npx', args: ['pinned-jianying'], cwd }),
  probe: vi.fn(async () => ({ ok: true, detail: 'Synthetic MCP handshake' })),
  localLauncherAvailable: true
}))
vi.mock('electron', () => ({ app: { getPath: () => '/synthetic-profile' } }))
vi.mock('./JianyingMcp', async (importOriginal) => ({
  ...await importOriginal<typeof import('./JianyingMcp')>(),
  jianyingMcpConfig: (cwd: string) => jianying.localLauncherAvailable
    ? { ok: true, entry: jianying.config(cwd) } : { ok: false, error: 'Synthetic Node/npm unavailable' },
  probeJianyingMcp: jianying.probe
}))
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
    fs.writeFileSync(...args)
    hooks.afterWrite?.(String(args[0]))
  } }
})
vi.mock('../tiktok/proxyFetch', () => ({ proxyFetchFor }))
import {
  addMcpConnection,
  defaultMcpStorePaths,
  listMcpConnections,
  McpStorePaths,
  parseMcpAddInput,
  removeMcpConnection,
  testMcpConnection,
  upsertManagedServer
} from './McpConnectionStore'

const roots: string[] = []

function makePaths(prefillOmp?: string): McpStorePaths {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcp-store-'))
  roots.push(dir)
  const paths = { mcpJson: path.join(dir, 'mcp.json'), registry: path.join(dir, 'registry.json') }
  if (prefillOmp) writeFileSync(paths.mcpJson, prefillOmp)
  return paths
}

afterEach(() => {
  hooks.afterWrite = undefined
  jianying.localLauncherAvailable = true
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  proxyFetchFor.mockReset()
  jianying.probe.mockClear()
  while (roots.length > 0) {
    const dir = roots.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function makeLegacyJianyingProfile() {
  const paths = makePaths()
  const directory = path.dirname(paths.registry)
  const appData = path.join(directory, 'toushou')
  const historicalAppData = path.join(directory, 'TouShou')
  mkdirSync(appData)
  if (!existsSync(historicalAppData)) symlinkSync(appData, historicalAppData)
  paths.registry = path.join(appData, 'mcp-connections.json')
  const entry = {
    type: 'stdio', command: '/usr/local/bin/npx', cwd: historicalAppData,
    args: ['--yes', '--ignore-scripts', '--package=@capcut/jianying-mcp@0.8.87',
      '--registry=https://registry.npmjs.org/', 'jianying-mcp']
  }
  const registry = { managed: ['jianying', 'other'], keep: { version: 1 } }
  const other = { type: 'http', url: 'https://example.test/mcp' }
  const config = { mcpServers: { jianying: entry, other }, disabledServers: ['other'], keep: true }
  const originalConfig = JSON.stringify(config)
  const originalRegistry = JSON.stringify(registry)
  writeFileSync(paths.mcpJson, originalConfig)
  writeFileSync(paths.registry, originalRegistry)
  return { paths, appData, originalConfig, originalRegistry, config, registry }
}

describe('managed Jianying connector', () => {
  it('registers the fixed preset and sends a probe only after an explicit test', async () => {
    const paths = makePaths()
    expect(addMcpConnection({ preset: 'jianying', rawJson: 'ignored' }, paths)).toEqual({ ok: true, name: 'jianying' })
    expect(jianying.probe).not.toHaveBeenCalled()
    expect(listMcpConnections(paths)).toMatchObject([{ name: 'jianying', managed: true, enabled: true, preset: 'jianying' }])
    expect(await testMcpConnection('jianying', paths)).toEqual({ ok: true, detail: 'Synthetic MCP handshake' })
    expect(jianying.probe).toHaveBeenCalledWith(jianying.config(path.dirname(paths.registry)))
    expect(removeMcpConnection('jianying', paths)).toEqual({ ok: true })
    expect(listMcpConnections(paths)).toEqual([])
  })

  it('recognizes an identical entry saved through the previous generic app form', async () => {
    const paths = makePaths()
    const { type, ...fields } = jianying.config(path.dirname(paths.registry))
    expect(addMcpConnection({ rawJson: JSON.stringify({ mcpServers: { jianying: { ...fields, type } } }) }, paths).ok).toBe(true)
    expect(listMcpConnections(paths)[0]?.preset).toBe('jianying')
    expect(await testMcpConnection('jianying', paths)).toMatchObject({ ok: true })
    expect(addMcpConnection({ preset: 'jianying' }, paths).ok).toBe(true)
    expect(listMcpConnections(paths)[0]?.preset).toBe('jianying')
  })

  it.skipIf(process.platform !== 'darwin')('recovers the older macOS profile after a successful canonical probe', async () => {
    const { paths, appData, originalConfig, originalRegistry, config, registry } = makeLegacyJianyingProfile()
    jianying.localLauncherAvailable = false
    expect(listMcpConnections(paths).find(entry => entry.name === 'jianying')).toMatchObject({ preset: 'jianying', enabled: true })
    expect(await testMcpConnection('jianying', paths)).toEqual({ ok: false, detail: 'Synthetic Node/npm unavailable' })
    expect(jianying.probe).not.toHaveBeenCalled()
    jianying.localLauncherAvailable = true
    jianying.probe.mockResolvedValueOnce({ ok: false, detail: 'Synthetic probe failure' })
    expect(await testMcpConnection('jianying', paths)).toEqual({ ok: false, detail: 'Synthetic probe failure' })
    expect(readFileSync(paths.mcpJson, 'utf8')).toBe(originalConfig)
    expect(readFileSync(paths.registry, 'utf8')).toBe(originalRegistry)

    expect(await testMcpConnection('jianying', paths)).toEqual({ ok: true, detail: 'Synthetic MCP handshake' })
    const expected = jianying.config(appData)
    expect(jianying.probe.mock.calls).toEqual([[expected], [expected]])
    expect(JSON.parse(readFileSync(paths.mcpJson, 'utf8'))).toMatchObject({
      ...config, mcpServers: { ...config.mcpServers, jianying: expected }
    })
    expect(JSON.parse(readFileSync(paths.registry, 'utf8'))).toMatchObject({
      ...registry, jianyingPreset: expect.stringMatching(/^[a-f0-9]{64}$/)
    })
  })

  it.skipIf(process.platform !== 'darwin')('preserves settings changed during the upgrade probe', async () => {
    const { paths, originalRegistry, config } = makeLegacyJianyingProfile()
    const concurrentFile = JSON.stringify({ ...config, keep: 'external-change' })
    jianying.probe.mockImplementationOnce(async () => {
      writeFileSync(paths.mcpJson, concurrentFile)
      return { ok: true, detail: 'Synthetic MCP handshake' }
    })
    expect(await testMcpConnection('jianying', paths)).toEqual({
      ok: false, detail: expect.stringContaining('已被其他程序修改')
    })
    expect(readFileSync(paths.mcpJson, 'utf8')).toBe(concurrentFile)
    expect(readFileSync(paths.registry, 'utf8')).toBe(originalRegistry)
  })

  it.skipIf(process.platform !== 'darwin')('does not adopt the old recipe without matching ownership', async () => {
    const { paths, originalConfig, registry } = makeLegacyJianyingProfile()
    for (const ownership of [{ managed: ['other'] }, { ...registry, jianyingPreset: 'stale-fingerprint' }]) {
      writeFileSync(paths.registry, JSON.stringify(ownership))
      expect(listMcpConnections(paths).find(entry => entry.name === 'jianying')?.preset).toBeUndefined()
      expect(addMcpConnection({ preset: 'jianying' }, paths).ok).toBe(false)
      await testMcpConnection('jianying', paths)
      expect(jianying.probe).not.toHaveBeenCalled()
      expect(readFileSync(paths.mcpJson, 'utf8')).toBe(originalConfig)
    }
  })

  it('preserves a conflicting custom connection and refuses to run it as the official connector', async () => {
    const paths = makePaths()
    expect(addMcpConnection({ rawJson: '{"mcpServers":{"jianying":{"command":"custom"}}}' }, paths).ok).toBe(true)
    const previous = readFileSync(paths.mcpJson, 'utf8')
    expect(addMcpConnection({ preset: 'jianying' }, paths).ok).toBe(false)
    expect(readFileSync(paths.mcpJson, 'utf8')).toBe(previous)
    expect(listMcpConnections(paths)[0]?.preset).toBeUndefined()
    await testMcpConnection('jianying', paths)
    expect(jianying.probe).not.toHaveBeenCalled()
  })

  it('preserves a preset entry later edited outside the app', async () => {
    const paths = makePaths()
    expect(addMcpConnection({ preset: 'jianying' }, paths).ok).toBe(true)
    const modified = readFileSync(paths.mcpJson, 'utf8').replace('pinned-jianying', 'external-edit')
    writeFileSync(paths.mcpJson, modified)
    expect(listMcpConnections(paths)[0]?.preset).toBeUndefined()
    expect(addMcpConnection({ preset: 'jianying' }, paths).ok).toBe(false)
    expect(removeMcpConnection('jianying', paths).ok).toBe(false)
    await testMcpConnection('jianying', paths)
    expect(jianying.probe).not.toHaveBeenCalled()
    expect(readFileSync(paths.mcpJson, 'utf8')).toBe(modified)
  })
})

describe('parseMcpAddInput', () => {
  it('builds an http entry from the simple form and wraps plain tokens in Bearer', () => {
    const parsed = parseMcpAddInput({
      name: 'socialpeta',
      url: 'https://mcp.socialpeta.com/mcp',
      token: 'sk-test'
    })
    expect(parsed).toEqual({
      ok: true,
      name: 'socialpeta',
      entry: {
        type: 'http',
        url: 'https://mcp.socialpeta.com/mcp',
        headers: { Authorization: 'Bearer sk-test' }
      }
    })
  })

  it('keeps a custom header name verbatim and never Bearer-wraps it', () => {
    const parsed = parseMcpAddInput({
      name: 'svc',
      url: 'https://example.com/mcp',
      token: 'abc',
      headerName: 'X-Api-Key'
    })
    expect(parsed.ok && (parsed.entry.headers as Record<string, string>)['X-Api-Key']).toBe('abc')
  })

  it('accepts a pasted {"mcpServers": {...}} block with exactly one server', () => {
    const parsed = parseMcpAddInput({
      rawJson: '{"mcpServers":{"socialpeta":{"type":"http","url":"https://a.b/mcp","headers":{"Authorization":"Bearer t"}}}}'
    })
    expect(parsed.ok).toBe(true)
    expect(parsed.ok && parsed.name).toBe('socialpeta')
  })

  it('rejects multi-server pastes and malformed input with actionable errors', () => {
    expect(parseMcpAddInput({ rawJson: '{"mcpServers":{"a":{"command":"x"},"b":{"command":"y"}}}' }).ok).toBe(false)
    expect(parseMcpAddInput({ rawJson: 'not json' }).ok).toBe(false)
    expect(parseMcpAddInput({ rawJson: '{"type":"http","url":"https://a.b"}' }).ok).toBe(false) // 单条缺名称
    expect(parseMcpAddInput({ name: 'Bad Name', url: 'https://a.b' }).ok).toBe(false)
    expect(parseMcpAddInput({ name: 'x', url: 'ftp://a.b' }).ok).toBe(false)
  })
})

describe('McpConnectionStore files', () => {
  it('honors an explicit absolute runtime profile without changing the default or accepting relative overrides', () => {
    vi.stubEnv('PI_CODING_AGENT_DIR', '')
    vi.stubEnv('OMP_PROFILE', '')
    vi.stubEnv('PI_PROFILE', '')
    const normal = defaultMcpStorePaths()
    const isolated = path.join(tmpdir(), 'synthetic-agent', '..', 'isolated-agent')
    vi.stubEnv('PI_CODING_AGENT_DIR', isolated)
    expect(defaultMcpStorePaths().mcpJson).toBe(path.join(path.normalize(isolated), 'mcp.json'))
    expect(defaultMcpStorePaths().registry).toBe(normal.registry)
    vi.stubEnv('PI_CODING_AGENT_DIR', 'relative-agent')
    expect(defaultMcpStorePaths()).toEqual(normal)
    vi.stubEnv('PI_CODING_AGENT_DIR', isolated)
    vi.stubEnv('OMP_PROFILE', 'named-profile')
    expect(defaultMcpStorePaths()).toEqual(normal)
  })
  it('does not overwrite malformed or invalid-shape configuration on a managed restore', () => {
    for (const original of ['{"mcpServers":{"other":', '[]', 'null', '{"mcpServers":[]}', '{"mcpServers":{"other":null}}', '{"disabledServers":"other"}']) {
      const paths = makePaths(original)
      const result = upsertManagedServer('tiktok-ads', { type: 'http', url: 'https://example.test/mcp' }, paths)
      expect(result.ok).toBe(false)
      expect(readFileSync(paths.mcpJson, 'utf8')).toBe(original)
      expect(() => readFileSync(paths.registry)).toThrow()
    }
  })

  it('rejects a damaged registry without changing the valid MCP file', () => {
    const original = JSON.stringify({ mcpServers: { other: { command: 'x' } } })
    for (const registry of ['{', '{"managed": "wrong"}', '{"managed":[1]}']) {
      const paths = makePaths(original)
      writeFileSync(paths.registry, registry)
      expect(addMcpConnection({ name: 'new', url: 'https://example.test' }, paths).ok).toBe(false)
      expect(readFileSync(paths.mcpJson, 'utf8')).toBe(original)
      expect(readFileSync(paths.registry, 'utf8')).toBe(registry)
    }
  })

  it('refuses to overwrite a same-name unmanaged entry while an identical restore is a no-op', () => {
    const entry = { type: 'http', url: 'https://example.test/mcp' }
    const original = JSON.stringify({ mcpServers: { 'tiktok-ads': entry, other: { command: 'x' } } })
    const paths = makePaths(original)
    expect(upsertManagedServer('tiktok-ads', entry, paths)).toEqual({ ok: true })
    expect(upsertManagedServer('tiktok-ads', { ...entry, url: 'https://different.test/mcp' }, paths).ok).toBe(false)
    expect(readFileSync(paths.mcpJson, 'utf8')).toBe(original)
  })

  it.skipIf(process.platform === 'win32')('rejects an unsafe filesystem entry and keeps its target untouched', () => {
    const paths = makePaths()
    const target = path.join(path.dirname(paths.mcpJson), 'target.json')
    writeFileSync(target, '{"mcpServers":{}}')
    symlinkSync(target, paths.mcpJson)
    expect(addMcpConnection({ name: 'new', url: 'https://example.test' }, paths).ok).toBe(false)
    expect(readFileSync(target, 'utf8')).toBe('{"mcpServers":{}}')
  })

  it('detects another writer changing the config before replacement', () => {
    const paths = makePaths('{"mcpServers":{"old":{"command":"old"}}}')
    const otherWrite = '{"mcpServers":{"other":{"command":"new"}}}'
    hooks.afterWrite = file => {
      if (file.startsWith(`${paths.mcpJson}.`) && file.endsWith('.tmp')) {
        hooks.afterWrite = undefined
        writeFileSync(paths.mcpJson, otherWrite)
      }
    }
    const result = upsertManagedServer('tiktok-ads', { type: 'http', url: 'https://example.test/mcp' }, paths)
    expect(result.ok).toBe(false)
    expect(readFileSync(paths.mcpJson, 'utf8')).toBe(otherWrite)
    expect(() => readFileSync(paths.registry)).toThrow()
  })

  it('reports a partial update if the registry changes during its write', () => {
    const paths = makePaths('{"mcpServers":{"other":{"command":"x"}}}')
    writeFileSync(paths.registry, '{"managed":[]}')
    const otherRegistry = '{"managed":["external"]}'
    hooks.afterWrite = file => {
      if (file.startsWith(`${paths.registry}.`) && file.endsWith('.tmp')) {
        hooks.afterWrite = undefined
        writeFileSync(paths.registry, otherRegistry)
      }
    }
    const result = upsertManagedServer('tiktok-ads', { type: 'http', url: 'https://example.test/mcp' }, paths)
    expect(result).toEqual({ ok: false, error: expect.stringContaining('管理记录未能保存') })
    expect(readFileSync(paths.registry, 'utf8')).toBe(otherRegistry)
    expect(JSON.parse(readFileSync(paths.mcpJson, 'utf8')).mcpServers.other).toEqual({ command: 'x' })
  })

  it('writes new sensitive configuration with owner-only POSIX permissions', () => {
    const paths = makePaths()
    expect(addMcpConnection({ name: 'new', url: 'https://example.test', token: 'synthetic' }, paths).ok).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(paths.mcpJson).mode & 0o777).toBe(0o600)
      expect(statSync(paths.registry).mode & 0o777).toBe(0o600)
    }
  })

  it('adds a managed entry and preserves hand-written neighbors', () => {
    const paths = makePaths(
      JSON.stringify({ mcpServers: { mine: { command: 'npx', args: ['-y', 's'] } }, disabledServers: ['mine'], customSetting: { unchanged: true } })
    )
    writeFileSync(paths.registry, JSON.stringify({ managed: [], customMetadata: { unchanged: true } }))
    const result = addMcpConnection({ name: 'socialpeta', url: 'https://mcp.example.com/mcp', token: 't' }, paths)
    expect(result.ok).toBe(true)

    const onDisk = JSON.parse(readFileSync(paths.mcpJson, 'utf-8'))
    expect(onDisk.mcpServers.mine).toBeDefined()
    expect(onDisk.mcpServers.socialpeta.type).toBe('http')
    expect(onDisk.disabledServers).toEqual(['mine'])
    expect(onDisk.customSetting).toEqual({ unchanged: true })
    expect(JSON.parse(readFileSync(paths.registry, 'utf8')).customMetadata).toEqual({ unchanged: true })

    const list = listMcpConnections(paths)
    const mine = list.find((c) => c.name === 'mine')
    const sp = list.find((c) => c.name === 'socialpeta')
    expect(mine?.managed).toBe(false)
    expect(sp?.managed).toBe(true)
    expect(sp?.endpointMasked).toBe('https://mcp.example.com/mcp')
  })

  it('masks query strings out of the endpoint view', () => {
    const paths = makePaths()
    addMcpConnection({ name: 'q', url: 'https://a.b/mcp?key=SECRET', token: 't' }, paths)
    expect(listMcpConnections(paths)[0].endpointMasked).toBe('https://a.b/mcp')
  })

  it('removes managed entries only; hand-written entries are refused', () => {
    const paths = makePaths(
      JSON.stringify({ mcpServers: { mine: { command: 'x' } } })
    )
    addMcpConnection({ name: 'svc', url: 'https://a.b' }, paths)
    expect(removeMcpConnection('mine', paths).ok).toBe(false)
    expect(removeMcpConnection('svc', paths).ok).toBe(true)
    const onDisk = JSON.parse(readFileSync(paths.mcpJson, 'utf-8'))
    expect(onDisk.mcpServers.mine).toBeDefined()
    expect(onDisk.mcpServers.svc).toBeUndefined()
  })

  it('re-adding the same name replaces its entry without duplicating', () => {
    const paths = makePaths()
    addMcpConnection({ name: 'svc', url: 'https://a.b/1' }, paths)
    addMcpConnection({ name: 'svc', url: 'https://a.b/2' }, paths)
    const onDisk = JSON.parse(readFileSync(paths.mcpJson, 'utf-8'))
    expect(Object.keys(onDisk.mcpServers)).toEqual(['svc'])
    expect(onDisk.mcpServers.svc.url).toBe('https://a.b/2')
  })
})

describe('testMcpConnection', () => {
  it('reports stdio servers as runtime-verified', async () => {
    const paths = makePaths(
      JSON.stringify({ mcpServers: { local: { command: 'npx' } } })
    )
    const result = await testMcpConnection('local', paths)
    expect(result.ok).toBe(true)
  })

  it('uses the proxy and a complete session, including paginated SSE tool discovery', async () => {
    const paths = makePaths()
    addMcpConnection({ name: 'remote', url: 'https://mcp.example.com/mcp', token: 'fixture-token' }, paths)
    const calls: Array<{ body: Record<string, unknown>; headers: Record<string, string> }> = []
    const transport = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      const headers = Object.fromEntries(new Headers(init.headers).entries())
      calls.push({ body, headers })
      if (body.method === 'initialize') return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), { headers: { 'Mcp-Session-Id': 'synthetic-session' } })
      expect(headers['mcp-session-id']).toBe('synthetic-session')
      expect(headers['mcp-protocol-version']).toBe('2025-03-26')
      if (body.method === 'notifications/initialized') { expect(body.id).toBeUndefined(); return new Response(null, { status: 202 }) }
      const cursor = (body.params as Record<string, unknown>).cursor
      const result = cursor ? { tools: [{ name: 'b' }] } : { tools: [{ name: 'a' }], nextCursor: 'next' }
      return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })
    proxyFetchFor.mockResolvedValue(transport)
    expect(await testMcpConnection('remote', paths)).toEqual({ ok: true, detail: '握手成功，发现 2 个工具' })
    expect(calls.map(call => call.body.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/list'])
    expect(proxyFetchFor).toHaveBeenCalledWith('https://mcp.example.com/mcp', 'mcp-probe')
    expect(calls.every(call => call.headers.authorization === 'Bearer fixture-token')).toBe(true)
  })

  it('rejects HTTP errors, RPC errors, wrong ids and missing tool lists without leaking secrets', async () => {
    const paths = makePaths()
    addMcpConnection({ name: 'remote', url: 'https://mcp.example.com/mcp?secret=private-url', token: 'private-token' }, paths)
    const cases: Array<(body: Record<string, unknown>) => Response> = [
      () => new Response('private-token', { status: 401 }),
      body => new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { message: 'private-token' } })),
      () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 999, result: { protocolVersion: '2025-03-26' } })),
      body => new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
    ]
    for (const build of cases) {
      proxyFetchFor.mockResolvedValue(async (_url: string, init: RequestInit) => build(JSON.parse(String(init.body))))
      const result = await testMcpConnection('remote', paths)
      expect(result.ok).toBe(false)
      expect(result.detail).not.toContain('private-token')
      expect(result.detail).not.toContain('private-url')
    }
    proxyFetchFor.mockRejectedValue(new Error('private-token private-url'))
    const failed = await testMcpConnection('remote', paths)
    expect(failed).toEqual({ ok: false, detail: 'MCP 检测失败，请检查网络或服务配置' })
  })

  it('fails when a post-initialization tool request fails or pagination cycles', async () => {
    const paths = makePaths()
    addMcpConnection({ name: 'remote', url: 'https://mcp.example.com/mcp' }, paths)
    for (const cycle of [false, true]) {
      let pages = 0
      proxyFetchFor.mockResolvedValue(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
        if (body.method === 'initialize') return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }))
        pages++
        if (!cycle) return new Response('failure', { status: 503 })
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [], nextCursor: 'again' } }))
      })
      const result = await testMcpConnection('remote', paths)
      expect(result.ok).toBe(false)
      expect(pages).toBe(cycle ? 2 : 1)
    }
  })

  it('rejects a failed initialized notification and caps endless pagination', async () => {
    const paths = makePaths()
    addMcpConnection({ name: 'remote', url: 'https://mcp.example.com/mcp' }, paths)
    for (const failNotification of [true, false]) {
      let pages = 0
      proxyFetchFor.mockResolvedValue(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        if (body.method === 'initialize') return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }))
        if (body.method === 'notifications/initialized') return new Response(null, { status: failNotification ? 403 : 202 })
        pages++
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [], nextCursor: `page-${pages}` } }))
      })
      expect((await testMcpConnection('remote', paths)).ok).toBe(false)
      expect(pages).toBe(failNotification ? 0 : 20)
    }
  })

  it('validates Adzviser API keys with a read-only workspace listing after the public handshake', async () => {
    const paths = makePaths()
    addMcpConnection({ name: 'adzviser_mcp', url: 'https://mcp.adzviser.com/api/http', token: 'synthetic-adzviser-key', headerName: 'X-API-Key' }, paths)
    const calls: Array<{ method: string; key: string | null }> = []
    const respond = (body: Record<string, unknown>, keyValid: boolean, headers: Headers) => {
      calls.push({ method: String(body.method), key: headers.get('x-api-key') })
      if (body.method === 'initialize') return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }))
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (body.method === 'tools/list') return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'list_workspace' }, { name: 'retrieve_reporting_data' }] } }))
      if (body.method === 'tools/call' && (body.params as Record<string, unknown>)?.name === 'list_workspace') {
        if (!keyValid) return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32603, message: '401 {"detail":"Invalid or inactive API key."}' } }))
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: '{"workspaces":[]}' }] } }))
      }
      return new Response('unexpected', { status: 500 })
    }
    proxyFetchFor.mockResolvedValue(async (_url: string, init: RequestInit) =>
      respond(JSON.parse(String(init.body)) as Record<string, unknown>, false, new Headers(init.headers)))
    expect(await testMcpConnection('adzviser_mcp', paths)).toEqual({ ok: false, detail: 'Adzviser API Key 无效或已停用，请重新生成后再试' })
    expect(calls.map(call => call.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call'])
    expect(calls.every(call => call.key === 'synthetic-adzviser-key')).toBe(true)

    calls.length = 0
    proxyFetchFor.mockResolvedValue(async (_url: string, init: RequestInit) =>
      respond(JSON.parse(String(init.body)) as Record<string, unknown>, true, new Headers(init.headers)))
    expect(await testMcpConnection('adzviser_mcp', paths)).toEqual({ ok: true, detail: '连接成功，发现 2 个工具' })
  })

})
