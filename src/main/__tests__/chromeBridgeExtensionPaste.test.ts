import { readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { webcrypto } from 'node:crypto'
import { describe, expect, it } from 'vitest'

const SHEET_URL = 'https://docs.google.com/spreadsheets/d/synthetic-sheet/edit'

function loadExtensionHarness(options: { firePasteEvent: boolean }) {
  type Listener = (event?: unknown) => void
  const listeners = new Map<string, Set<Listener>>()
  const documentStub = {
    activeElement: null,
    title: 'Sheet',
    addEventListener(type: string, fn: Listener) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener(type: string, fn: Listener) {
      listeners.get(type)?.delete(fn)
    }
  }
  const dispatchDom = (type: string) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn({ type })
  }

  let systemClipboard = 'user-original-clipboard'
  let pastedByPage: string | null = null
  let pasteHandlerMs = 30
  let keyDownCommands: unknown
  let watchArmedAtKeyDown = false
  let context: vm.Context

  // 页面侧模拟 Google Sheets：收到 paste 后异步读取系统剪贴板（延迟 30ms）。
  documentStub.addEventListener('paste', () => {
    setTimeout(() => { pastedByPage = systemClipboard }, pasteHandlerMs)
  })

  const noopEvent = { addListener: () => undefined }
  const chromeStub = {
    runtime: {
      id: 'synthetic-extension',
      lastError: null,
      getManifest: () => ({ version: '0.1.10' }),
      onInstalled: noopEvent, onStartup: noopEvent,
      connectNative: () => ({ postMessage: () => undefined, onMessage: noopEvent, onDisconnect: noopEvent })
    },
    alarms: { create: () => undefined, onAlarm: noopEvent },
    tabs: {
      onRemoved: noopEvent,
      get: async (tabId: number) => ({ id: tabId, url: SHEET_URL, title: 'Sheet', status: 'complete' })
    },
    debugger: {
      onDetach: noopEvent,
      attach: (_target: unknown, _version: string, cb: () => void) => cb(),
      sendCommand: (_target: unknown, method: string, params: Record<string, unknown>, cb: (result: unknown) => void) => {
        if (method === 'Page.getFrameTree') { queueMicrotask(() => cb({ frameTree: { frame: { id: 'F1' } } })); return }
        if (method === 'Page.createIsolatedWorld') { queueMicrotask(() => cb({ executionContextId: 1 })); return }
        if (method === 'Runtime.callFunctionOn') {
          queueMicrotask(() => {
            try {
              const fn = vm.runInContext(`(${String(params.functionDeclaration)})`, context)
              const args = (params.arguments as Array<{ value: unknown }>).map(arg => arg.value)
              const value = fn(...args)
              Promise.resolve(value).then(
                resolved => cb({ result: { value: resolved } }),
                error => cb({ exceptionDetails: { text: String(error) } })
              )
            } catch (error) {
              cb({ exceptionDetails: { text: String(error) } })
            }
          })
          return
        }
        if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown' && Array.isArray(params.commands)) {
          watchArmedAtKeyDown = Boolean((context as Record<string, unknown>).__toushouPasteWatch)
          keyDownCommands = params.commands
          setTimeout(() => {
            if (options.firePasteEvent) dispatchDom('paste')
            cb({})
          }, 10)
          return
        }
        queueMicrotask(() => cb({}))
      }
    }
  }

  const sandbox: Record<string, unknown> = {
    console, Promise, Map, Set, Date, Math, JSON, Number, String, Array, Object, Boolean, Error,
    URL, Uint8Array, Uint32Array, crypto: webcrypto,
    setTimeout, clearTimeout, queueMicrotask, setInterval: () => 0, clearInterval: () => undefined,
    location: { protocol: 'https:', href: SHEET_URL, assign: () => undefined },
    document: documentStub,
    navigator: { userAgent: 'Chrome' },
    HTMLInputElement: class {}, HTMLTextAreaElement: class {},
    addEventListener: () => undefined, innerWidth: 1280, innerHeight: 800,
    chrome: chromeStub
  }
  context = vm.createContext(sandbox)
  const code = readFileSync(path.join(process.cwd(), 'resources/chrome-bridge-extension/background.js'), 'utf8')
  vm.runInContext(code, context)
  const dispatch = (context as Record<string, unknown>).dispatch as (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>

  return {
    async pasteLikeMain(text: string) {
      const info = await dispatch('tab.info', { tabId: 7 })
      const snapshot = systemClipboard
      systemClipboard = text
      try {
        return await dispatch('tab.paste', { tabId: 7, url: SHEET_URL, documentId: info.documentId, approved: false })
      } finally {
        systemClipboard = snapshot
      }
    },
    pastedByPage: () => pastedByPage,
    systemClipboard: () => systemClipboard,
    keyDownCommands: () => keyDownCommands,
    watchArmedAtKeyDown: () => watchArmedAtKeyDown,
    watchCleanedUp: () => !(context as Record<string, unknown>).__toushouPasteWatch,
    setPasteHandlerDelay: (ms: number) => { pasteHandlerMs = ms }
  }
}

describe('chrome bridge extension paste sequencing', () => {
  it('waits for the page paste event and async read before letting Main restore clipboard', async () => {
    const h = loadExtensionHarness({ firePasteEvent: true })
    h.setPasteHandlerDelay(50)
    const result = await h.pasteLikeMain('a\tb\nc\td')
    expect(result).toMatchObject({ pasted: true })
    expect(h.watchArmedAtKeyDown()).toBe(true)
    expect(h.keyDownCommands()).toEqual(['paste'])
    expect(h.pastedByPage()).toBe('a\tb\nc\td')
    expect(h.systemClipboard()).toBe('user-original-clipboard')
    expect(h.watchCleanedUp()).toBe(true)
  })

  it('bounds the wait and still lets Main restore clipboard when no paste event arrives', async () => {
    const h = loadExtensionHarness({ firePasteEvent: false })
    const result = await h.pasteLikeMain('unconsumed')
    expect(result).toMatchObject({ pasted: false })
    expect(h.systemClipboard()).toBe('user-original-clipboard')
    expect(h.watchCleanedUp()).toBe(true)
  }, 10_000)
})
