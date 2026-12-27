import path from 'node:path'
import { app } from 'electron'

/**
 * 浏览器桥接的平台适配层。
 *
 * Windows 已经完整实现（注册表 + 命名管道 + C# 原生主机）。
 * macOS 的接入点集中在本文件：
 *   1. `MAC_HOST_IMPLEMENTED` 改成 true（原生主机与注册逻辑补齐后）；
 *   2. `browserExecutableCandidates()` 已给出 /Applications 下的默认路径；
 *   3. 原生消息清单目录见 `MAC_NATIVE_HOST_DIRS`；
 *   4. 主机侧协议见 `docs/browser-bridge-mac.md`（socket、token、HMAC、身份字段）。
 * 扩展、工具、UI、协议帧都是跨平台的，不需要改。
 */

export type BridgeBrowser = 'chrome' | 'edge' | 'opera' | 'brave' | 'vivaldi' | 'firefox'

export const BRIDGE_BROWSERS: readonly BridgeBrowser[] = ['chrome', 'edge', 'opera', 'brave', 'vivaldi', 'firefox']

export const isWindows = process.platform === 'win32'
export const isMac = process.platform === 'darwin'

/** macOS 原生主机是否已接入（维护者补完 host 与注册逻辑后改为 true）。 */
export const MAC_HOST_IMPLEMENTED = false

export interface ChromeBridgeEnvironmentInfo {
  platform: 'win32' | 'darwin' | 'other'
  label: string
  /** 当前平台能否实际使用桥接。 */
  supported: boolean
  /** 是否为“界面已准备、原生主机待接入”的平台（macOS）。 */
  planned: boolean
  /** 原生主机注册方式：Windows 写注册表；macOS 写各浏览器的 NativeMessagingHosts 清单。 */
  installMode: 'registry' | 'files'
  /** macOS 需要写入清单的目录（Windows 下为空，仅展示用）。 */
  nativeHostDirs: Record<string, string[]>
}

/** macOS 各浏览器的原生消息清单目录（扩展 ID 由 manifest key 固定，allowed_origins 不变）。 */
export const MAC_NATIVE_HOST_DIRS: Record<BridgeBrowser, string[]> = {
  chrome: ['~/Library/Application Support/Google/Chrome/NativeMessagingHosts'],
  edge: ['~/Library/Application Support/Microsoft Edge/NativeMessagingHosts'],
  opera: ['~/Library/Application Support/com.operasoftware.Opera/NativeMessagingHosts'],
  brave: ['~/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts'],
  vivaldi: ['~/Library/Application Support/Vivaldi/NativeMessagingHosts'],
  firefox: ['~/Library/Application Support/Mozilla/NativeMessagingHosts']
}

export function chromeBridgeEnvironment(): ChromeBridgeEnvironmentInfo {
  const platform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'other'
  // 单元测试在 macOS CI 上也要跑管道用例；只在非打包构建里接受这个开关。
  const forced = !app.isPackaged && process.env.TOUSSHOU_CHROME_BRIDGE_FORCE === '1'
  return {
    platform,
    label: platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : process.platform,
    supported: forced || platform === 'win32' || (platform === 'darwin' && MAC_HOST_IMPLEMENTED),
    planned: platform === 'darwin' && !MAC_HOST_IMPLEMENTED && !forced,
    installMode: platform === 'win32' ? 'registry' : 'files',
    nativeHostDirs: platform === 'darwin' ? MAC_NATIVE_HOST_DIRS : {}
  }
}

/** 各浏览器的可执行文件候选路径（按平台）。 */
export function browserExecutableCandidates(browser: BridgeBrowser): string[] {
  if (isMac) {
    const app = '/Applications'
    switch (browser) {
      case 'chrome': return [`${app}/Google Chrome.app/Contents/MacOS/Google Chrome`]
      case 'edge': return [`${app}/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`]
      case 'opera': return [`${app}/Opera.app/Contents/MacOS/Opera`, `${app}/Opera GX.app/Contents/MacOS/Opera`]
      case 'brave': return [`${app}/Brave Browser.app/Contents/MacOS/Brave Browser`]
      case 'vivaldi': return [`${app}/Vivaldi.app/Contents/MacOS/Vivaldi`]
      case 'firefox': return [`${app}/Firefox.app/Contents/MacOS/firefox`]
    }
  }
  const programFiles = process.env.PROGRAMFILES ?? 'C:\\Program Files'
  const programFilesX86 = process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'
  const localAppData = process.env.LOCALAPPDATA ?? ''
  const join = (root: string, tail: string) => root ? path.join(root, tail) : ''
  switch (browser) {
    case 'chrome':
      return [
        join(localAppData, 'Google\\Chrome\\Application\\chrome.exe'),
        join(programFiles, 'Google\\Chrome\\Application\\chrome.exe'),
        join(programFilesX86, 'Google\\Chrome\\Application\\chrome.exe')
      ]
    case 'edge':
      return [
        join(programFilesX86, 'Microsoft\\Edge\\Application\\msedge.exe'),
        join(programFiles, 'Microsoft\\Edge\\Application\\msedge.exe'),
        join(localAppData, 'Microsoft\\Edge\\Application\\msedge.exe')
      ]
    case 'opera':
      return [
        join(localAppData, 'Programs\\Opera\\opera.exe'),
        join(localAppData, 'Programs\\Opera GX\\opera.exe'),
        join(programFiles, 'Opera\\opera.exe'),
        join(programFilesX86, 'Opera\\opera.exe')
      ]
    case 'brave':
      return [
        join(programFiles, 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'),
        join(programFilesX86, 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'),
        join(localAppData, 'BraveSoftware\\Brave-Browser\\Application\\brave.exe')
      ]
    case 'vivaldi':
      return [
        join(localAppData, 'Vivaldi\\Application\\vivaldi.exe'),
        join(programFiles, 'Vivaldi\\Application\\vivaldi.exe')
      ]
    case 'firefox':
      return [
        join(programFiles, 'Mozilla Firefox\\firefox.exe'),
        join(programFilesX86, 'Mozilla Firefox\\firefox.exe')
      ]
  }
}

/** Windows 注册表 App Paths 里查可执行文件用的文件名。 */
export const BROWSER_EXE_NAMES: Record<BridgeBrowser, string[]> = {
  chrome: ['chrome.exe'],
  edge: ['msedge.exe'],
  opera: ['opera.exe'],
  brave: ['brave.exe'],
  vivaldi: ['vivaldi.exe'],
  firefox: ['firefox.exe']
}

/** 原生主机可执行文件名（macOS 打包时是不带扩展名的 host）。 */
export function chromeBridgeHostBinaryName(): string {
  return isWindows ? 'host.exe' : 'host'
}

/** 原生主机连接投手的通道：Windows 命名管道，macOS Unix domain socket。 */
export function nativeBridgeChannel(userDataDir: string): string {
  return isWindows ? '\\\\.\\pipe\\toushou-chrome-bridge' : path.join(userDataDir, 'chrome-bridge', 'bridge.sock')
}
