import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { spawnCommand } from '../../command'

const mocks = vi.hoisted(() => ({ prompt: vi.fn(), guide: vi.fn(), open: vi.fn(), owner: {}, profile: '' }))
vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => mocks.profile },
  BrowserWindow: { fromWebContents: () => mocks.owner, getAllWindows: () => [] },
  dialog: { showMessageBox: mocks.prompt },
  shell: { openExternal: mocks.open }
}))
vi.mock('../../computerUseBridge', () => ({ prepareMetaAdsPluginInChrome: mocks.guide }))
vi.mock('../../store', () => ({ getStore: () => 'en' }))
vi.mock('../../boardRefresh', () => ({ invalidateBoardRefreshSource: vi.fn() }))
vi.mock('../../command', () => ({ spawnCommand: vi.fn() }))
vi.mock('../../omp/OmpCapabilities', () => ({
  executableSearchDirs: () => ['/synthetic'],
  findExecutableInDirs: () => process.execPath
}))

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const renderer = pathToFileURL(path.join(__dirname, '../renderer/index.html')).href
const route = renderer + '#/connections?connection=meta'

beforeEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  mocks.profile = mkdtempSync(path.join(tmpdir(), 'meta-guide-'))
})

afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  rmSync(mocks.profile, { recursive: true, force: true })
})

function request(url = route, top = true) {
  const frame = { url }
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false })
  const event = { sender, senderFrame: top ? frame : { url } } as unknown as IpcMainInvokeEvent
  return { event, sender }
}

it('declines other pages, child frames, other documents and a cancelled native confirmation', async () => {
  const { requestMetaAdsPluginSetup } = await import('./CodexMetaPluginSetup')
  for (const test of [
    request(renderer + '#/connections?connection=tiktok'),
    request(renderer + '#//['),
    request(route, false),
    request('file:///synthetic/untrusted.html#/connections?connection=meta')
  ]) expect(await requestMetaAdsPluginSetup(test.event)).toBe('unavailable')
  expect(mocks.prompt).not.toHaveBeenCalled()

  mocks.prompt.mockResolvedValue({ response: 0 })
  expect(await requestMetaAdsPluginSetup(request().event)).toBe('cancelled')
  expect(mocks.prompt).toHaveBeenCalledWith(mocks.owner, expect.objectContaining({ defaultId: 0, cancelId: 0 }))
  expect(mocks.guide).not.toHaveBeenCalled()
})

it('cancels the native confirmation when the originating window leaves the Meta page', async () => {
  const { requestMetaAdsPluginSetup } = await import('./CodexMetaPluginSetup')
  const { event, sender } = request()
  mocks.prompt.mockImplementation((_owner, { signal }: { signal: AbortSignal }) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve({ response: 1 }), { once: true })
  }))
  const operation = requestMetaAdsPluginSetup(event)
  sender.emit('did-start-navigation', {
    url: renderer + '#/connections?connection=tiktok', isMainFrame: true, isSameDocument: true
  })
  await expect(operation).resolves.toBe('cancelled')
  expect(mocks.guide).not.toHaveBeenCalled()
  expect(sender.listenerCount('did-start-navigation')).toBe(0)
})

it('stops a confirmed guide if the Meta page reloads and rejects concurrent setup requests', async () => {
  const { requestMetaAdsPluginSetup } = await import('./CodexMetaPluginSetup')
  const { event, sender } = request()
  mocks.prompt.mockResolvedValue({ response: 1 })
  mocks.guide.mockImplementation((signal: AbortSignal) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve('unavailable'), { once: true })
  }))
  const operation = requestMetaAdsPluginSetup(event)
  await vi.waitFor(() => expect(mocks.guide).toHaveBeenCalledOnce())
  expect(await requestMetaAdsPluginSetup(request().event)).toBe('unavailable')
  expect(mocks.prompt).toHaveBeenCalledOnce()
  sender.emit('did-start-navigation', { url: route, isMainFrame: true, isSameDocument: false })
  await expect(operation).resolves.toBe('cancelled')
  expect(sender.listenerCount('destroyed')).toBe(0)
})

it('lets a new connection read its first report only after the user completes authorization', async () => {
  const { requestMetaAdsPluginSetup } = await import('./CodexMetaPluginSetup')
  const { getCodexMetaConnectionStatus } = await import('./CodexMetaConnection')
  const { readCodexMetaBoard } = await import('./CodexMetaBoardReader')
  let authorized = false
  const calls: Array<{ server: string; tool: string }> = []
  vi.mocked(spawnCommand).mockImplementation(() => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const child = Object.assign(new EventEmitter(), { stdin, stdout, kill: vi.fn() })
    stdin.on('data', chunk => {
      const request = JSON.parse(String(chunk))
      if (!request.id) return
      let reply: object = { result: {} }
      if (request.method === 'account/read') reply = { result: { account: { type: 'chatgpt' } } }
      if (request.method === 'thread/start') reply = { result: { thread: { id: 'synthetic-thread' } } }
      if (request.method === 'mcpServer/tool/call') {
        const { server, tool } = request.params
        calls.push({ server, tool })
        if (!authorized) reply = { error: { code: -32000, message: 'not connected' } }
        else if (tool === 'meta_ads.ads_get_ad_accounts') reply = {
          result: { structuredContent: { ad_accounts: [{ ad_account_id: '123', ad_account_name: 'Example Ad Account', is_queryable: true, currency: 'USD' }] } }
        }
        else if (tool === 'meta_ads.ads_get_field_context') reply = {
          result: { structuredContent: { fields: ['amount_spent', 'impressions', 'clicks', 'ctr'].map(name => ({ name, levels: ['ad_account'], is_metric: true })) } }
        }
        else if (tool === 'meta_ads.ads_get_ad_entities') reply = {
          result: { structuredContent: { ad_entities: JSON.stringify([{
            id: '123', name: 'Example Ad Account', date_start: '2026-11-27', date_stop: '2026-11-27',
            timezone_name: 'UTC', amount_spent: { value: '10.5', unit: 'USD' }, impressions: '100', clicks: '5'
          }]) } }
        }
      }
      queueMicrotask(() => stdout.write(JSON.stringify({ id: request.id, ...reply }) + '\n'))
    })
    return child as unknown as ReturnType<typeof spawnCommand>
  })
  mocks.prompt.mockResolvedValue({ response: 1 })
  mocks.guide.mockResolvedValue('ready-for-confirmation')
  const query = { action: 'summary', accountId: 'act_123', range: 'last7', window: { start: '2026-11-27', end: '2026-11-27' } }

  expect(await requestMetaAdsPluginSetup(request().event)).toBe('ready-for-confirmation')
  expect(spawnCommand).not.toHaveBeenCalled()
  expect(await getCodexMetaConnectionStatus()).toMatchObject({
    connected: false, status: 'waiting_for_user', authorizationUrl: 'https://chatgpt.com/#settings/Apps'
  })
  expect(await readCodexMetaBoard(query)).toMatchObject({ ok: false })
  expect(mocks.open).not.toHaveBeenCalled()

  authorized = true
  expect(await getCodexMetaConnectionStatus()).toMatchObject({ connected: true, accountCount: 1 })
  expect(await readCodexMetaBoard(query)).toMatchObject({
    ok: true, data: { rows: [{ spend: 10.5, impressions: 100, clicks: 5 }] }
  })
  expect(calls.map(({ server }) => server)).toEqual(Array(calls.length).fill('codex_apps'))
  expect(calls.at(-1)?.tool).toBe('meta_ads.ads_get_ad_entities')
})
