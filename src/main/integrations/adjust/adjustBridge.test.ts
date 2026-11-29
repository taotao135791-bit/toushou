import { afterEach, describe, expect, it, vi } from 'vitest'
import { adjustBridgeEnv, initAdjustBridge, runAdjustTool } from './adjustBridge'
import registerToolkit from '../../../../resources/adjust-toolkit/extensions'

vi.mock('electron', () => ({ app: {}, net: {}, shell: {}, safeStorage: {} }))

const params = { action: 'call', name: 'reporting_tool', arguments: { date_period: '2026-11-22:2026-11-28' } }
const access = { cwd: '/example-project', remoteReadonly: false }
const report = { ok: true, source: 'Adjust MCP', content: ['date,installs\n2026-11-22,12'], data: null }

function dependencies() {
  return {
    access: vi.fn<(_: string) => typeof access | null>(() => access),
    connection: { query: vi.fn(async () => report) }
  }
}

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

describe('Adjust Agent tool', () => {
  it('allows the official read tool and rejects unexpected destinations and write operations', async () => {
    const deps = dependencies()
    expect(await runAdjustTool('session', params, deps)).toEqual(report)
    expect(deps.connection.query).toHaveBeenCalledWith(params, undefined)
    expect(await runAdjustTool('session', { ...params, name: 'delete_report' }, deps)).toEqual({ ok: false, error: 'invalid-query' })
    expect(await runAdjustTool('session', { ...params, url: 'https://example.test/' }, deps)).toEqual({ ok: false, error: 'invalid-query' })
    expect(deps.connection.query).toHaveBeenCalledTimes(1)
  })

  it('rejects remote and ended sessions and discards data after the workspace changes', async () => {
    const deps = dependencies()
    deps.access.mockReturnValueOnce({ ...access, remoteReadonly: true }).mockReturnValueOnce(null)
    expect(await runAdjustTool('remote', params, deps)).toMatchObject({ ok: false, error: 'permission-denied' })
    expect(await runAdjustTool('ended', params, deps)).toMatchObject({ ok: false, error: 'permission-denied' })
    expect(deps.connection.query).not.toHaveBeenCalled()
    deps.access.mockReturnValueOnce(access).mockReturnValueOnce({ ...access, cwd: '/new-project' })
    expect(await runAdjustTool('moved', params, deps)).toEqual({ ok: false, error: 'permission-denied' })
  })

  it('exposes a separate loopback capability and rejects a missing token', async () => {
    await initAdjustBridge()
    const first = JSON.parse(adjustBridgeEnv('first').TOUSHOU_ADJUST)
    const second = JSON.parse(adjustBridgeEnv('second').TOUSHOU_ADJUST)
    expect(first.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/query$/)
    expect(first.token).not.toBe(second.token)
    expect((await fetch(first.url, { method: 'POST', body: JSON.stringify(params), signal: AbortSignal.timeout(2_000) })).status).toBe(403)
  })

  it('registers a read-only tool and sends the query only to its loopback bridge', async () => {
    const registerTool = vi.fn<Parameters<typeof registerToolkit>[0]['registerTool']>()
    registerToolkit({ registerTool })
    const [tool] = registerTool.mock.calls[0]
    expect(tool).toMatchObject({ name: 'toushou_adjust_reporting', approval: 'read' })
    const fetch_ = vi.fn(async () => Response.json(report))
    vi.stubGlobal('fetch', fetch_)
    const token = 'a'.repeat(64)
    vi.stubEnv('TOUSHOU_ADJUST', JSON.stringify({ url: 'https://example.test/query', token }))
    await tool.execute('id', params)
    expect(fetch_).not.toHaveBeenCalled()
    vi.stubEnv('TOUSHOU_ADJUST', JSON.stringify({ url: 'http://127.0.0.1:12345/query', token }))
    expect(await tool.execute('id', params)).toEqual({ content: [{ type: 'text', text: JSON.stringify(report) }] })
    expect(fetch_).toHaveBeenCalledTimes(1)
    expect(fetch_).toHaveBeenCalledWith('http://127.0.0.1:12345/query', expect.objectContaining({
      method: 'POST', body: JSON.stringify(params), headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
    }))
  })
})
