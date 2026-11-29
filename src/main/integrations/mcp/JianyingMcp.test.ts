import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { isLegacyJianyingMcpConfig, probeJianyingMcp } from './JianyingMcp'

const { spawnCommand } = vi.hoisted(() => ({ spawnCommand: vi.fn() }))
vi.mock('../../command', () => ({ spawnCommand }))

function spawnMock() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, signalCode: null, kill: vi.fn()
  })
  const requests: Record<string, unknown>[] = []
  child.stdin.on('data', (chunk: Buffer) => requests.push(JSON.parse(chunk.toString())))
  spawnCommand.mockReturnValueOnce(child)
  const reply = (id: number, result: Record<string, unknown>) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
  const outcome = probeJianyingMcp({ type: 'stdio', command: '/synthetic/bin/npx', args: ['pinned-package'], cwd: '/synthetic' })
  return { child, requests, outcome, reply }
}

describe('Jianying stdio health probe', () => {
  it('checks initialization and paginated tool discovery without calling a business tool', async () => {
    const { child, requests, outcome, reply } = spawnMock()
    expect(requests[0]).toMatchObject({ jsonrpc: '2.0', id: 1, method: 'initialize' })
    reply(1, { protocolVersion: '2025-03-26', capabilities: { tools: {} } })
    reply(2, { tools: [{ name: 'first' }], nextCursor: 'next' })
    expect(requests[3]).toMatchObject({ id: 3, method: 'tools/list', params: { cursor: 'next' } })
    reply(3, { tools: [{ name: 'second' }] })
    await expect(outcome).resolves.toMatchObject({ ok: true, detail: expect.stringContaining('2') })
    expect(requests.map(item => item.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/list'])
    expect(child.kill).toHaveBeenCalledTimes(1)
  })

  it('reports fixed diagnostics when the launch fails', async () => {
    const { child, outcome } = spawnMock()
    child.emit('error', new Error('unexpected private path or credential'))
    const result = await outcome
    expect(result.ok).toBe(false)
    expect(result.detail).not.toContain('credential')
    expect(child.kill).toHaveBeenCalledTimes(1)
  })
})

it('accepts only the pinned legacy macOS recipe for the app profile', () => {
  const cwd = '/synthetic/Application Support/toushou'
  const args = ['--yes', '--ignore-scripts', '--package=@capcut/jianying-mcp@0.8.87',
    '--registry=https://registry.npmjs.org/', 'jianying-mcp']
  const legacy = { type: 'stdio', command: '/usr/local/bin/npx', args, cwd }
  expect(isLegacyJianyingMcpConfig(legacy, cwd, 'darwin')).toBe(true)
  expect(isLegacyJianyingMcpConfig({ ...legacy, command: '/opt/homebrew/bin/npx', cwd }, cwd, 'darwin')).toBe(true)
  expect(isLegacyJianyingMcpConfig(legacy, cwd, 'win32')).toBe(false)
  for (const custom of [
    { ...legacy, command: '/synthetic/bin/npx' },
    { ...legacy, cwd: '/unrelated/Application Support/TouShou' },
    { ...legacy, cwd: '/synthetic/Application Support/TouShou' },
    { ...legacy, cwd: '/synthetic/Application Support/TOUSHOU' },
    { ...legacy, args: [...args, '--extra'] },
    { ...legacy, env: { HOME: '/unrelated' } }
  ]) expect(isLegacyJianyingMcpConfig(custom, cwd, 'darwin')).toBe(false)
})
