import { app, BrowserWindow, dialog, type IpcMainInvokeEvent } from 'electron'
import path from 'node:path'
import type { MetaAdsPluginSetupResult } from '../../../shared/connections'
import { isAllowedAppNavigation } from '../../navigation'
import { getStore } from '../../store'
import { prepareCodexMetaPlugin } from './CodexMetaConnection'

let setupPending = false

function isMetaConnectionPage(url: string): boolean {
  if (!isAllowedAppNavigation(url, {
    rendererEntryPath: path.join(__dirname, '../renderer/index.html'),
    devServerUrl: process.env.NODE_ENV === 'development' || !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined
  })) return false

  const hash = new URL(url).hash
  if (!hash.startsWith('#/connections')) return false
  const route = new URL(hash.slice(1), 'https://renderer.invalid')
  return route.origin === 'https://renderer.invalid' && route.pathname === '/connections' &&
    (route.searchParams.get('connection') ?? route.hash.slice(1)) === 'meta'
}

/** Only a native confirmation from the Meta connection page may start the Chrome handoff. */
export async function requestMetaAdsPluginSetup(event: IpcMainInvokeEvent): Promise<MetaAdsPluginSetupResult> {
  if (process.platform !== 'darwin' || setupPending || event.sender.isDestroyed()) return 'unavailable'
  const owner = BrowserWindow.fromWebContents(event.sender)
  const frame = event.senderFrame
  if (!owner || !frame || frame !== event.sender.mainFrame || !isMetaConnectionPage(frame.url)) return 'unavailable'

  const controller = new AbortController()
  const abort = () => controller.abort()
  const onNavigation = ({ isMainFrame, isSameDocument, url }: Electron.WebContentsDidStartNavigationEventParams) => {
    if (isMainFrame && (!isSameDocument || !isMetaConnectionPage(url))) abort()
  }

  setupPending = true
  event.sender.on('did-start-navigation', onNavigation)
  event.sender.once('destroyed', abort)
  try {
    const zh = getStore('language') !== 'en'
    const result = await dialog.showMessageBox(owner, {
      type: 'question',
      title: zh ? '配置 Meta Ads' : 'Set Up Meta Ads',
      message: zh ? '允许投手在 Chrome 填写 Meta Ads 配置？' : 'Let Toushou fill in the Meta Ads setup in Chrome?',
      detail: zh
        ? '投手会打开 ChatGPT 插件页，填写固定配置。创建插件和授权由你在浏览器中确认。'
        : 'Toushou opens ChatGPT Plugins and fills in the Meta Ads settings. You confirm creation and authorization in the browser.',
      buttons: zh ? ['取消', '打开 Chrome'] : ['Cancel', 'Open Chrome'],
      defaultId: 0,
      cancelId: 0,
      signal: controller.signal
    })
    if (result.response !== 1 || controller.signal.aborted) return 'cancelled'
    if (event.sender.isDestroyed() || frame !== event.sender.mainFrame || !isMetaConnectionPage(frame.url)) {
      return 'unavailable'
    }
    return await prepareCodexMetaPlugin(controller.signal)
  } catch {
    return controller.signal.aborted ? 'cancelled' : 'unavailable'
  } finally {
    event.sender.removeListener('did-start-navigation', onNavigation)
    event.sender.removeListener('destroyed', abort)
    setupPending = false
  }
}
