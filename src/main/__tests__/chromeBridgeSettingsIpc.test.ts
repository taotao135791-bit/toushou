import { EventEmitter } from 'node:events'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { IpcMainInvokeEvent } from 'electron'
import { beforeEach, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '../../shared/constants'
import { DEFAULT_SETTINGS } from '../../shared/types'
import { isChromeBridgeManagedPreference, registerChromeBridgeSettingsIpc } from '../chromeBridgeSettingsIpc'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  owner: {},
  prompt: vi.fn(),
  install: vi.fn(),
  enable: vi.fn(),
  policySet: vi.fn(),
  policy: { enabled: false, allowedHosts: [], blockedHosts: [] }
}))

vi.mock('electron', () => ({
  app: { isPackaged: true },
  BrowserWindow: { fromWebContents: () => mocks.owner },
  dialog: { showMessageBox: mocks.prompt },
  ipcMain: { handle: (key: string, fn: (...args: unknown[]) => unknown) => mocks.handlers.set(key, fn) }
}))

vi.mock('../store', () => ({ getStore: () => 'en' }))
vi.mock('../chromeBridge', () => ({
  chromeBridgeEnvironment: () => ({ supported: true }),
  normalizeHostEntry: (input: string) => input === 'invalid rule' ? '' : input,
  chromeBridgePolicy: () => mocks.policy,
  chromeBridgeInstallInfo: () => ({ connected: false }),
  chromeBridgeSetupTargets: () => [],
  openChromeBridgeAudit: () => undefined,
  openChromeBridgeExtensionPage: () => ({ opened: true }),
  prepareChromeBridgeExtension: mocks.install,
  probeChromeBridge: () => [],
  revealChromeBridgeExtension: () => undefined,
  setChromeBridgeEnabled: mocks.enable,
  setChromeBridgeHostPolicy: mocks.policySet
}))

const renderer = pathToFileURL(path.join(__dirname, '../../renderer/index.html')).href

function caller(url = renderer + '#/settings', isTop = true) {
  const frame = { url }
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false })
  const event = { sender, senderFrame: isTop ? frame : { url } } as unknown as IpcMainInvokeEvent
  return { event, sender }
}

function invoke(key: string, ...args: unknown[]): Promise<unknown> {
  return Promise.resolve().then(() => mocks.handlers.get(key)!(...args))
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.handlers.clear()
  mocks.policy.enabled = false
  registerChromeBridgeSettingsIpc()
})

it('protects bridge-owned preferences and leaves the bridge disabled by default', () => {
  for (const key of ['chromeBridgeEnabled', 'chromeBridgeAllowedHosts', 'chromeBridgeBlockedHosts', 'chromeBridgeAllowedHosts.0']) {
    expect(isChromeBridgeManagedPreference(key)).toBe(true)
  }
  expect(isChromeBridgeManagedPreference('language')).toBe(false)
  expect(DEFAULT_SETTINGS.chromeBridgeEnabled).toBe(false)
})

it('rejects controls from child frames and other routes while retaining the banner status query', async () => {
  const chat = caller(renderer + '#/').event
  for (const event of [chat, caller(renderer + '#/settings', false).event, caller('https://elsewhere.test/#/settings').event]) {
    await expect(invoke(IPC_CHANNELS.CHROME_BRIDGE_SET_ENABLED, event, true)).rejects.toThrow('local app window')
    await expect(invoke(IPC_CHANNELS.CHROME_BRIDGE_POLICY_SET, event, [], [])).rejects.toThrow('local app window')
    await expect(invoke(IPC_CHANNELS.CHROME_BRIDGE_PREPARE_EXTENSION, event, 'chrome')).rejects.toThrow('local app window')
  }
  expect(mocks.prompt).not.toHaveBeenCalled()
  await expect(invoke(IPC_CHANNELS.CHROME_BRIDGE_POLICY_GET, chat)).resolves.toEqual(mocks.policy)
  await expect(invoke(IPC_CHANNELS.CHROME_BRIDGE_INFO, chat)).rejects.toThrow('local app window')
})

it('requires one native confirmation before enabling, changing rules or preparing an extension', async () => {
  const { event } = caller()
  mocks.prompt.mockResolvedValue({ response: 0 })
  await expect(invoke(IPC_CHANNELS.CHROME_BRIDGE_SET_ENABLED, event, true)).resolves.toBeNull()
  await expect(invoke(IPC_CHANNELS.CHROME_BRIDGE_POLICY_SET, event, [], [])).resolves.toBeNull()
  await expect(invoke(IPC_CHANNELS.CHROME_BRIDGE_PREPARE_EXTENSION, event, 'firefox')).resolves.toBeNull()
  expect(mocks.enable).not.toHaveBeenCalled()
  expect(mocks.policySet).not.toHaveBeenCalled()
  expect(mocks.install).not.toHaveBeenCalled()

  mocks.prompt.mockResolvedValue({ response: 1 })
  await invoke(IPC_CHANNELS.CHROME_BRIDGE_SET_ENABLED, event, true)
  await invoke(IPC_CHANNELS.CHROME_BRIDGE_POLICY_SET, event, ['example.test'], ['blocked.test'])
  await invoke(IPC_CHANNELS.CHROME_BRIDGE_PREPARE_EXTENSION, event, 'firefox')
  expect(mocks.enable).toHaveBeenCalledWith(true)
  expect(mocks.policySet).toHaveBeenCalledWith(['example.test'], ['blocked.test'])
  expect(mocks.install).toHaveBeenCalledWith('firefox')
  await expect(invoke(IPC_CHANNELS.CHROME_BRIDGE_POLICY_SET, event, ['invalid rule'], [])).rejects.toThrow('Invalid browser bridge domain')
  expect(mocks.policySet).toHaveBeenCalledOnce()
  expect(mocks.prompt).toHaveBeenCalledWith(mocks.owner, expect.objectContaining({
    defaultId: 0, cancelId: 0, detail: expect.stringContaining('blocked.test')
  }))
})

it('cancels pending changes on route departure or immediate disable', async () => {
  const { event, sender } = caller()
  mocks.prompt.mockImplementation((_owner, { signal }: { signal: AbortSignal }) =>
    new Promise(resolve => signal.addEventListener('abort', () => resolve({ response: 1 }), { once: true })))
  const first = invoke(IPC_CHANNELS.CHROME_BRIDGE_PREPARE_EXTENSION, event, 'chrome')
  await vi.waitFor(() => expect(mocks.prompt).toHaveBeenCalledOnce())
  sender.emit('did-start-navigation', { url: renderer + '#/', isSameDocument: true, isMainFrame: true })
  await expect(first).resolves.toBeNull()
  expect(mocks.install).not.toHaveBeenCalled()

  const second = invoke(IPC_CHANNELS.CHROME_BRIDGE_SET_ENABLED, event, true)
  await vi.waitFor(() => expect(mocks.prompt).toHaveBeenCalledTimes(2))
  await invoke(IPC_CHANNELS.CHROME_BRIDGE_SET_ENABLED, event, false)
  await expect(second).resolves.toBeNull()
  expect(mocks.enable.mock.calls).toEqual([[false]])
})
