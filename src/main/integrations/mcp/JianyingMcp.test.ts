import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { probeJianyingMcp } from './JianyingMcp'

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
