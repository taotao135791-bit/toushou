import { app } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  chromeBridgeBrowsers, chromeBridgeEnvironment, chromeBridgePolicy, chromeBridgeResourcePaths, chromeBridgeSetupTargets,
  type ChromeBridgeSetupTarget
} from '../chromeBridge'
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

function manifestVersion(dir: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' && parsed.version ? parsed.version : null
  } catch { return null }
}

function chromeBridgeFacts() {
  const policy = chromeBridgePolicy()
  const environment = chromeBridgeEnvironment()
  const paths = chromeBridgeResourcePaths()
  return { policy, environment, paths, targetsPromise: withTimeout(chromeBridgeSetupTargets(), 2500).then(value => value ?? []) }
}

export async function collectDiagnosticsFacts(deviceId: string): Promise<DiagnosticsFacts> {
  const now = new Date()
  const cli: CliInfo = detectCli()
  let caps: CliCapabilities | undefined
  if (cli.available) caps = await withTimeout(getCapabilities(), 5000)

  let bridgeTargets: ChromeBridgeSetupTarget[] = []
  let policy = { enabled: false, allowedHosts: [] as string[], blockedHosts: [] as string[] }
  let environment = { platform: 'other' as 'win32' | 'darwin' | 'other', label: '', supported: false, planned: false, installMode: 'files' as 'registry' | 'files', nativeHostDirs: {} as Record<string, string[]> }
  let paths = { extensionPath: '', firefoxExtensionPath: '', hostPath: '' }
  try {
    const bridge = chromeBridgeFacts()
    policy = bridge.policy
    environment = bridge.environment
    paths = bridge.paths
    bridgeTargets = await bridge.targetsPromise
  } catch { /* bridge unavailable: leave defaults */ }

  const chromiumTarget = bridgeTargets.find(target => target.browser === 'chrome')
  const firefoxTarget = bridgeTargets.find(target => target.browser === 'firefox')
  const browsers = (() => {
    try {
      return chromeBridgeBrowsers().map(info => ({
        browser: String(info.browser),
        version: typeof info.version === 'string' ? info.version : null
      }))
    } catch { return [] }
  })()
  const hostRegistered = (() => {
    try { return existsSync(path.join(app.getPath('userData'), 'chrome-bridge', 'native-host-manifest.json')) }
    catch { return false }
  })()
  const hostExists = (() => { try { return Boolean(paths.hostPath) && existsSync(paths.hostPath) } catch { return false } })()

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
      enabled: policy.enabled,
      supported: environment.supported,
      planned: environment.planned,
      platformLabel: environment.label,
      connected: browsers.length > 0,
      browsers,
      bundledExtensionVersion: manifestVersion(paths.extensionPath),
      bundledFirefoxVersion: manifestVersion(paths.firefoxExtensionPath),
      stagedExtensionVersion: chromiumTarget?.stagedVersion ?? null,
      stagedFirefoxVersion: firefoxTarget?.stagedVersion ?? null,
      hostExists,
      hostRegistered,
      allowedHosts: policy.allowedHosts.length,
      blockedHosts: policy.blockedHosts.length
    },
    mcp: { servers },
    packages: tracked,
    logs: { tailBytes, errorLines }
  }
}
