import { app } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DiagnosticsBridgeSnapshot } from '../../shared/diagnostics'
import { listMcpConnections } from '../integrations/mcp/McpConnectionStore'
import { readLogTail } from '../lib/logger'
import { detectCli, getCapabilities } from '../omp/OmpCapabilities'
import { getStore } from '../store'
import type { CliCapabilities, CliInfo } from '../../shared/types'
import { scrubDiagnosticsText } from './scrub'

export interface DiagnosticsFacts {
  generatedAt: string
  deviceId: string
  app: {
    version: string
    packaged: boolean
    electron: string
    node: string
    platform: NodeJS.Platform
    arch: string
    osRelease: string
    locale: string
  }
  env: {
    httpProxy: boolean
    httpsProxy: boolean
    allProxy: boolean
    noProxy: boolean
    noProxyLocalhost: boolean
  }
  omp: {
    command: string
    available: boolean
    version: string | null
    cliVersion: string | null
    protocol: number | null
    protocolVersions: number[]
    profile: string | null
    capabilitiesAvailable: boolean
  }
  bridge: {
    enabled: boolean
    supported: boolean
    planned: boolean
    platformLabel: string
    connected: boolean
    browsersKnown: boolean
    browsers: Array<{ browser: string; version: string | null }>
    bundledExtensionVersion: string | null
    bundledFirefoxVersion: string | null
    stagedExtensionVersion: string | null
    stagedFirefoxVersion: string | null
    hostExists: boolean
    hostRegistered: boolean
    allowedHosts: number
    blockedHosts: number
  }
  mcp: {
    servers: Array<{ name: string; transport: string; enabled: boolean; managed: boolean; preset?: string }>
  }
  packages: {
    tracked: number
    userRemoved: string[]
  }
  logs: {
    tailBytes: number
    errorLines: string[]
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms) })
    ])
  } catch {
    return undefined
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function manifestVersion(dir: string | null | undefined): string | null {
  if (typeof dir !== 'string' || !dir) return null
  try {
    const parsed = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' && parsed.version ? parsed.version.slice(0, 40) : null
  } catch { return null }
}

function cleanText(value: unknown, max = 1000): string | undefined {
  return typeof value === 'string' && value ? value.slice(0, max) : undefined
}

function normalizeBridgeSnapshot(raw: unknown): DiagnosticsBridgeSnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  const infoRaw = value.info && typeof value.info === 'object' && !Array.isArray(value.info) ? value.info as Record<string, unknown> : undefined
  const envRaw = value.environment && typeof value.environment === 'object' && !Array.isArray(value.environment) ? value.environment as Record<string, unknown> : undefined
  const info = infoRaw ? {
    ...(cleanText(infoRaw.extensionPath) ? { extensionPath: cleanText(infoRaw.extensionPath) } : {}),
    ...(cleanText(infoRaw.firefoxExtensionPath) ? { firefoxExtensionPath: cleanText(infoRaw.firefoxExtensionPath) } : {}),
    ...(cleanText(infoRaw.hostPath) ? { hostPath: cleanText(infoRaw.hostPath) } : {}),
    ...(typeof infoRaw.registered === 'boolean' ? { registered: infoRaw.registered } : {}),
    ...(typeof infoRaw.connected === 'boolean' ? { connected: infoRaw.connected } : {}),
    ...(Array.isArray(infoRaw.browsers) ? {
      browsers: infoRaw.browsers.slice(0, 20).flatMap(item => {
        const row = item && typeof item === 'object' ? item as Record<string, unknown> : null
        const browser = cleanText(row?.browser, 40)
        if (!browser) return []
        return [{ browser, ...(cleanText(row?.version, 40) ? { version: cleanText(row?.version, 40) } : {}) }]
      })
    } : {})
  } : undefined
  const setup = Array.isArray(value.setup) ? value.setup.slice(0, 10).flatMap(item => {
    const row = item && typeof item === 'object' ? item as Record<string, unknown> : null
    const browser = cleanText(row?.browser, 40)
    if (!browser) return []
    return [{
      browser,
      ...(cleanText(row?.stagedVersion, 40) ? { stagedVersion: cleanText(row?.stagedVersion, 40) } : {}),
      ...(typeof row?.installed === 'boolean' ? { installed: row.installed } : {}),
      ...(typeof row?.staged === 'boolean' ? { staged: row.staged } : {})
    }]
  }) : undefined
  const environment = envRaw ? {
    ...(cleanText(envRaw.platform, 20) ? { platform: cleanText(envRaw.platform, 20) } : {}),
    ...(cleanText(envRaw.label, 40) ? { label: cleanText(envRaw.label, 40) } : {}),
    ...(typeof envRaw.supported === 'boolean' ? { supported: envRaw.supported } : {}),
    ...(typeof envRaw.planned === 'boolean' ? { planned: envRaw.planned } : {})
  } : undefined
  return { ...(info ? { info } : {}), ...(setup ? { setup } : {}), ...(environment ? { environment } : {}) }
}

function readExtraSetting(key: string): unknown {
  try { return (getStore as unknown as (name: string) => unknown)(key) } catch { return undefined }
}

function bridgeFactsFromDisk(snapshot: DiagnosticsBridgeSnapshot | undefined) {
  const userData = (() => { try { return app.getPath('userData') } catch { return '' } })()
  const resourcesRoot = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources')
  const info = snapshot?.info
  // Bridge preferences are only typed in the bridge feature branch; read them by key.
  const policy = {
    enabled: readExtraSetting('chromeBridgeEnabled') === true,
    allowedHosts: (() => { const v = readExtraSetting('chromeBridgeAllowedHosts'); return Array.isArray(v) ? v.length : 0 })(),
    blockedHosts: (() => { const v = readExtraSetting('chromeBridgeBlockedHosts'); return Array.isArray(v) ? v.length : 0 })()
  }
  const extDir = info?.extensionPath ?? path.join(resourcesRoot, 'chrome-bridge-extension')
  const ffDir = info?.firefoxExtensionPath ?? path.join(resourcesRoot, 'chrome-bridge-firefox-extension')
  const hostPath = info?.hostPath ?? path.join(resourcesRoot, 'chrome-bridge-native-host', process.platform === 'win32' ? 'host.exe' : 'host')
  const bundledExtensionVersion = manifestVersion(extDir)
  const bundledFirefoxVersion = manifestVersion(ffDir)
  // Builds without the browser bridge module ship no bridge resources and no
  // preload snapshot; do not diagnose a feature that is not part of the build.
  const hasBridgeAssets = Boolean(bundledExtensionVersion || bundledFirefoxVersion || snapshot?.environment || snapshot?.info)
  const platformSupported = process.platform === 'win32' && hasBridgeAssets
  const supported = snapshot?.environment?.supported ?? platformSupported
  const environment = {
    platform: snapshot?.environment?.platform ?? (process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'other'),
    label: snapshot?.environment?.label ?? (process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : process.platform),
    supported,
    planned: snapshot?.environment?.planned ?? (process.platform === 'darwin' && !supported)
  }
  const stagedChromium = snapshot?.setup?.find(item => item.browser === 'chrome')?.stagedVersion
    ?? manifestVersion(path.join(userData, 'chrome-bridge', 'extensions', 'chromium'))
  const stagedFirefox = snapshot?.setup?.find(item => item.browser === 'firefox')?.stagedVersion
    ?? manifestVersion(path.join(userData, 'chrome-bridge', 'extensions', 'firefox'))
  const browsersKnown = Boolean(snapshot?.info && Array.isArray(snapshot.info.browsers))
  const browsers = browsersKnown
    ? (snapshot!.info!.browsers ?? []).filter(item => typeof item.browser === 'string' && item.browser)
      .map(item => ({ browser: String(item.browser), version: typeof item.version === 'string' ? item.version : null }))
    : []
  return {
    policy,
    environment,
    browsers,
    browsersKnown,
    bundledExtensionVersion,
    bundledFirefoxVersion,
    stagedExtensionVersion: stagedChromium ?? null,
    stagedFirefoxVersion: stagedFirefox ?? null,
    hostExists: existsSync(hostPath),
    hostRegistered: typeof info?.registered === 'boolean'
      ? info.registered
      : Boolean(userData) && existsSync(path.join(userData, 'chrome-bridge', 'native-host-manifest.json'))
  }
}

export async function collectDiagnosticsFacts(deviceId: string, rawSnapshot?: DiagnosticsBridgeSnapshot): Promise<DiagnosticsFacts> {
  const now = new Date()
  const cli: CliInfo = detectCli()
  let caps: CliCapabilities | undefined
  if (cli.available) caps = await withTimeout(getCapabilities(), 5000)

  const bridge = bridgeFactsFromDisk(normalizeBridgeSnapshot(rawSnapshot))

  let servers: DiagnosticsFacts['mcp']['servers'] = []
  try {
    servers = listMcpConnections().map(entry => ({
      name: entry.name, transport: entry.transport, enabled: entry.enabled, managed: entry.managed,
      ...(entry.preset ? { preset: entry.preset } : {})
    }))
  } catch { /* malformed mcp.json is itself reported through logs */ }

  const tracked = (() => {
    try {
      const record = getStore('bundledPackages') as Record<string, { userRemoved?: boolean }> | undefined
      if (!record) return { tracked: 0, userRemoved: [] as string[] }
      const entries = Object.entries(record)
      return { tracked: entries.length, userRemoved: entries.filter(([, value]) => value?.userRemoved).map(([name]) => name) }
    } catch { return { tracked: 0, userRemoved: [] as string[] } }
  })()

  const tailRaw = await readLogTail(120 * 1024).catch(() => '')
  const recentCutoff = now.getTime() - 24 * 60 * 60 * 1000
  const lineTime = (line: string): number | null => {
    const match = /^\[(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)\]/.exec(line)
    if (!match) return null
    const parsed = Date.parse(match[1])
    return Number.isFinite(parsed) ? parsed : null
  }
  const errorLines = tailRaw.split(/\r?\n/)
    .filter(line => /\[(?:ERROR|WARN)\]/.test(line) && !/\[diagnostics(?:-model)?\]/.test(line))
    .filter(line => { const at = lineTime(line); return at === null || at >= recentCutoff })
    .slice(-60)
    .map(line => scrubDiagnosticsText(line, 600))
  const tailBytes = Buffer.byteLength(tailRaw, 'utf8')

  const env = process.env
  const noProxy = env.NO_PROXY ?? env.no_proxy ?? ''

  return {
    generatedAt: now.toISOString(),
    deviceId,
    app: {
      version: app.getVersion(),
      packaged: app.isPackaged,
      electron: process.versions.electron ?? '',
      node: process.versions.node ?? '',
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      locale: app.getLocale()
    },
    env: {
      httpProxy: Boolean(env.HTTP_PROXY || env.http_proxy),
      httpsProxy: Boolean(env.HTTPS_PROXY || env.https_proxy),
      allProxy: Boolean(env.ALL_PROXY || env.all_proxy),
      noProxy: Boolean(noProxy),
      noProxyLocalhost: /(?:^|,)\s*(?:localhost|127\.0\.0\.1|\[::1\])(?:\s*(?::\d+)?)?\s*(?:,|$)/i.test(noProxy)
    },
    omp: {
      command: cli.command,
      available: cli.available,
      version: cli.version ?? null,
      cliVersion: caps?.cliVersion ?? null,
      protocol: caps?.protocol ?? null,
      protocolVersions: caps?.protocolVersions ?? [],
      profile: caps?.profile ?? null,
      capabilitiesAvailable: Boolean(caps)
    },
    bridge: {
      enabled: bridge.policy.enabled,
      supported: bridge.environment.supported,
      planned: bridge.environment.planned,
      platformLabel: bridge.environment.label,
      connected: bridge.browsers.length > 0,
      browsersKnown: bridge.browsersKnown,
      browsers: bridge.browsers,
      bundledExtensionVersion: bridge.bundledExtensionVersion,
      bundledFirefoxVersion: bridge.bundledFirefoxVersion,
      stagedExtensionVersion: bridge.stagedExtensionVersion,
      stagedFirefoxVersion: bridge.stagedFirefoxVersion,
      hostExists: bridge.hostExists,
      hostRegistered: bridge.hostRegistered,
      allowedHosts: bridge.policy.allowedHosts,
      blockedHosts: bridge.policy.blockedHosts
    },
    mcp: { servers },
    packages: tracked,
    logs: { tailBytes, errorLines }
  }
}
