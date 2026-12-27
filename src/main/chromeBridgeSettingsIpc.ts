import { app, BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import path from 'node:path'
import { IPC_CHANNELS } from '../shared/constants'
import {
  chromeBridgeEnvironment, chromeBridgeInstallInfo, chromeBridgePolicy, chromeBridgeSetupTargets, normalizeHostEntry,
  openChromeBridgeAudit, openChromeBridgeExtensionPage, prepareChromeBridgeExtension, probeChromeBridge,
  revealChromeBridgeExtension, setChromeBridgeEnabled, setChromeBridgeHostPolicy
} from './chromeBridge'
import { BRIDGE_BROWSERS } from './chromeBridgePlatform'
import { isAllowedAppNavigation } from './navigation'
import { getStore } from './store'

let confirmation: AbortController | undefined

/** Bridge authority can change only through the dedicated Settings handlers. */
export function isChromeBridgeManagedPreference(key: string): boolean {
  const root = key.split('.', 1)[0]
  return root === 'chromeBridgeEnabled' || root === 'chromeBridgeAllowedHosts' || root === 'chromeBridgeBlockedHosts'
}

function allowedRenderer(url: string): boolean {
  const dev = process.env.NODE_ENV === 'development' || !app.isPackaged
  return isAllowedAppNavigation(url, {
    rendererEntryPath: path.join(__dirname, '../renderer/index.html'),
    devServerUrl: dev ? process.env.ELECTRON_RENDERER_URL : undefined
  })
}

function settingsPage(url: string): boolean {
  if (!allowedRenderer(url)) return false
  return /^#\/settings(?:[?#]|$)/.test(new URL(url).hash)
}

function requireCaller(event: IpcMainInvokeEvent, settingsOnly = true): BrowserWindow {
  const { sender, senderFrame } = event
  const owner = sender.isDestroyed() ? null : BrowserWindow.fromWebContents(sender)
  const permitted = settingsOnly ? settingsPage : allowedRenderer
  if (!owner || !senderFrame || senderFrame !== sender.mainFrame || !permitted(senderFrame.url)) {
    throw new Error('Browser bridge controls require the local app window')
  }
  return owner
}

type Consent = 'enable' | 'policy' | 'install'

async function confirmBridgeChange(event: IpcMainInvokeEvent, action: Consent, target?: string): Promise<boolean> {
  const owner = requireCaller(event)
  if (confirmation) return false
  const controller = new AbortController()
  const abort = () => controller.abort()
  const onNavigation = ({ isMainFrame, isSameDocument, url }: Electron.WebContentsDidStartNavigationEventParams) => {
    if (isMainFrame && (!isSameDocument || !settingsPage(url))) abort()
  }
  confirmation = controller
  event.sender.on('did-start-navigation', onNavigation)
  event.sender.once('destroyed', abort)
  try {
    const zh = getStore('language') !== 'en'
    const copy = {
      enable: zh
        ? ['开启浏览器桥接？', '授予投手在已连接浏览器中读取页面并操作控件的权限。']
        : ['Enable browser bridge?', 'Allow Toushou to read pages and interact with controls in connected browsers.'],
      policy: zh
        ? ['保存浏览器站点规则？', '这些规则决定投手可以访问哪些站点。允许列表为空时，不按站点限制访问。']
        : ['Save browser site rules?', 'These rules determine which sites the bridge can access. An empty allowlist does not restrict access by site.'],
      install: zh
        ? ['安装浏览器桥接扩展？', '投手会在本机复制扩展并注册原生消息主机。加载扩展仍需要你在浏览器中确认。']
        : ['Install the browser bridge extension?', 'Toushou copies the extension and registers a local native messaging host. You still load the extension in the browser.']
    }[action]
    const result = await dialog.showMessageBox(owner, {
      type: 'warning',
      message: copy[0],
      detail: target ? copy[1] + '\n\n' + target : copy[1],
      buttons: zh ? ['取消', '确认'] : ['Cancel', 'Confirm'],
      defaultId: 0,
      cancelId: 0,
      signal: controller.signal
    })
    if (controller.signal.aborted || result.response !== 1) return false
    return requireCaller(event) === owner
  } catch (error) {
    if (controller.signal.aborted) return false
    throw error
  } finally {
    event.sender.removeListener('did-start-navigation', onNavigation)
    event.sender.removeListener('destroyed', abort)
    confirmation = undefined
  }
}

function siteRules(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 200 || !value.every(item =>
    typeof item === 'string' && item.length <= 300 && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(item))) {
    throw new Error('Invalid browser bridge site rules')
  }
  const normalized = value.map(item => item.trim()).filter(Boolean).map(normalizeHostEntry)
  if (normalized.some(host => !host || normalizeHostEntry(host) !== host)) {
    throw new Error('Invalid browser bridge domain')
  }
  return [...new Set(normalized)]
}

function describeRules(list: string[]): string {
  if (!list.length) return '—'
  return list.join(', ')
}

export function registerChromeBridgeSettingsIpc(): void {
  ipcMain.handle(IPC_CHANNELS.CHROME_BRIDGE_INFO, event => { requireCaller(event); return chromeBridgeInstallInfo() })
  ipcMain.handle(IPC_CHANNELS.CHROME_BRIDGE_POLICY_GET, event => { requireCaller(event, false); return chromeBridgePolicy() })
  ipcMain.handle(IPC_CHANNELS.CHROME_BRIDGE_ENVIRONMENT, event => { requireCaller(event, false); return chromeBridgeEnvironment() })
  ipcMain.handle(IPC_CHANNELS.CHROME_BRIDGE_OPEN_AUDIT, event => { requireCaller(event); return openChromeBridgeAudit() })
  ipcMain.handle(IPC_CHANNELS.CHROME_BRIDGE_SETUP_TARGETS, event => { requireCaller(event); return chromeBridgeSetupTargets() })
  ipcMain.handle(IPC_CHANNELS.CHROME_BRIDGE_PROBE, event => { requireCaller(event); return probeChromeBridge() })
  ipcMain.handle(IPC_CHANNELS.CHROME_BRIDGE_OPEN_EXTENSION_PAGE, (event, browser: unknown) => {
    requireCaller(event)
    return openChromeBridgeExtensionPage(browser)
  })
  ipcMain.handle(IPC_CHANNELS.CHROME_BRIDGE_REVEAL_EXTENSION, (event, browser: unknown) => {
    requireCaller(event)
    return revealChromeBridgeExtension(browser)
  })
  ipcMain.handle(IPC_CHANNELS.CHROME_BRIDGE_SET_ENABLED, async (event, enabled: unknown) => {
    requireCaller(event)
    if (typeof enabled !== 'boolean') throw new Error('Invalid browser bridge setting')
    if (!enabled) {
      confirmation?.abort()
      return setChromeBridgeEnabled(false)
    }
    if (!chromeBridgeEnvironment().supported) throw new Error('Browser bridge is unavailable on this platform')
    const policy = chromeBridgePolicy()
    if (policy.enabled) return policy
    if (!await confirmBridgeChange(event, 'enable')) return null
    return setChromeBridgeEnabled(true)
  })
  ipcMain.handle(IPC_CHANNELS.CHROME_BRIDGE_POLICY_SET, async (event, allowed: unknown, blocked: unknown) => {
    requireCaller(event)
    const nextAllowed = siteRules(allowed)
    const nextBlocked = siteRules(blocked)
    const zh = getStore('language') !== 'en'
    const review = (zh ? '允许 ' : 'Allow ') + describeRules(nextAllowed) +
      '\n' + (zh ? '阻止 ' : 'Block ') + describeRules(nextBlocked)
    if (!await confirmBridgeChange(event, 'policy', review)) return null
    return setChromeBridgeHostPolicy(nextAllowed, nextBlocked)
  })
  ipcMain.handle(IPC_CHANNELS.CHROME_BRIDGE_PREPARE_EXTENSION, async (event, browser: unknown) => {
    requireCaller(event)
    if (typeof browser !== 'string' || !BRIDGE_BROWSERS.some(known => known === browser)) throw new Error('Unknown browser')
    if (!chromeBridgeEnvironment().supported) throw new Error('Browser bridge is unavailable on this platform')
    if (!await confirmBridgeChange(event, 'install', browser)) return null
    return prepareChromeBridgeExtension(browser)
  })
}
