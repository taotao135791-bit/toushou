import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { app, BrowserWindow, dialog, shell, type Clipboard } from 'electron'
import { waitAgentToolCall, type AgentToolCall } from './agentToolCalls'
import { bundledResourcePath } from './bundledPackages'
import { currentRunEpoch, isActiveRun, peekState } from './computerUse/live'
import {
  BRIDGE_BROWSERS,
  BROWSER_EXE_NAMES,
  browserExecutableCandidates,
  chromeBridgeEnvironment as platformEnvironment,
  chromeBridgeHostBinaryName,
  isWindows,
  nativeBridgeChannel,
  type BridgeBrowser,
  type ChromeBridgeEnvironmentInfo
} from './chromeBridgePlatform'
import { getStore, setStore } from './store'

export type { BridgeBrowser, ChromeBridgeEnvironmentInfo }

/**
 * 投手 Chrome 桥：让 Agent 在后台操作你现有的 Chrome（登录态、标签页都在）。
 *
 *   Chrome 扩展 <--native messaging--> host.exe <--命名管道--> Main <--HTTP 回环--> omp 工具
 *
 * Main 是唯一有权写注册表/清单的一方；工具层只拿到带会话 token 的回环地址。
 * 扩展与主机都随 resources 分发，扩展需要用户在自己的 Chrome 里"加载已解压"一次
 * （Chrome 137+ 禁止命令行加载未打包扩展）。
 */

export const CHROME_BRIDGE_ENV_KEY = 'TOUSHOU_CHROME_BRIDGE'
export const CHROME_BRIDGE_HOST_NAME = 'com.toushou.chrome_bridge'
/** Firefox 扩展 ID（manifest 的 browser_specific_settings.gecko.id）。 */
export const CHROME_BRIDGE_FIREFOX_ADDON_ID = 'toushou-bridge@toushou.local'

/**
 * 广告平台域名：这些页面上的点击/输入可能触发广告账户操作
 * （开启/关闭/暂停/删除/发布/调整预算/出价等），必须由用户连续确认三次。
 */
export const AD_PLATFORM_HOSTS = [
  'adsmanager.facebook.com',
  'business.facebook.com',
  'ads.google.com',
  'ads.tiktok.com',
  'business.tiktok.com',
  'ads.linkedin.com',
  'business.linkedin.com',
  'ads.snapchat.com',
  'ads.x.com',
  'ads.twitter.com',
  'advertising.amazon.com',
  'advertising.amazon.cn',
  'ads.pinterest.com',
  'ads.microsoft.com',
  'ui.ads.microsoft.com',
  'ads.yandex.com',
  'ads.reddit.com'
]

/** 难用域名区分的广告后台（如 LinkedIn 的 campaignmanager 挂在主域下）。 */
const AD_PLATFORM_PATHS: Array<{ hostSuffix: string; path: RegExp }> = [
  { hostSuffix: 'linkedin.com', path: /^\/(campaignmanager|ads)(\/|$)/i }
]

export function isAdPlatformUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    const host = url.hostname.toLowerCase().replace(/\.$/, '')
    if (AD_PLATFORM_HOSTS.some(allowed => host === allowed || host.endsWith('.' + allowed))) return true
    return AD_PLATFORM_PATHS.some(rule => (host === rule.hostSuffix || host.endsWith('.' + rule.hostSuffix)) && rule.path.test(url.pathname))
  } catch { return false }
}

/* ------------------------------ 策略/令牌/审计 ------------------------------ */

export interface ChromeBridgePolicy {
  enabled: boolean
  allowedHosts: string[]
  blockedHosts: string[]
}

export function chromeBridgePolicy(): ChromeBridgePolicy {
  return {
    enabled: getStore('chromeBridgeEnabled') === true,
    allowedHosts: getStore('chromeBridgeAllowedHosts') ?? [],
    blockedHosts: getStore('chromeBridgeBlockedHosts') ?? []
  }
}

/** 把用户输入统一成域名：接受完整 URL、`*.example.com`、带端口/路径的写法。 */
export function normalizeHostEntry(raw: string): string {
  let value = raw.trim().toLowerCase()
  if (!value) return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(value)) {
    try { value = new URL(value).hostname.toLowerCase() } catch { return '' }
  }
  value = value.replace(/^\*\./, '')
  value = value.split(/[/?#]/, 1)[0]
  value = value.replace(/:\d+$/, '').replace(/\.$/, '')
  return /^[a-z0-9.-]+$/.test(value) ? value : ''
}

function normalizeHosts(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  const hosts = list.flatMap(item => typeof item === 'string' ? [normalizeHostEntry(item)] : []).filter(Boolean)
  return [...new Set(hosts)].slice(0, 200)
}

/** 保存站点白/黑名单（黑名单优先；白名单为空 = 不限制）。 */
export function setChromeBridgeHostPolicy(allowed: unknown, blocked: unknown): ChromeBridgePolicy {
  setStore('chromeBridgeAllowedHosts', normalizeHosts(allowed))
  setStore('chromeBridgeBlockedHosts', normalizeHosts(blocked))
  return chromeBridgePolicy()
}

function hostOf(raw: string): string | undefined {
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.hostname.toLowerCase().replace(/\.$/, '') : undefined
  } catch { return undefined }
}

function hostMatches(host: string, list: string[]): boolean {
  return list.some(entry => host === entry || host.endsWith('.' + entry))
}

/** 站点策略校验：黑名单优先；白名单非空时只放行列内站点。 */
export function assertChromeBridgeHost(raw: string): void {
  const host = hostOf(raw)
  if (!host) throw new Error('无法确认页面地址，Chrome 桥已拒绝操作')
  const policy = chromeBridgePolicy()
  if (hostMatches(host, policy.blockedHosts)) throw new Error('站点已被禁止：' + host)
  if (policy.allowedHosts.length > 0 && !hostMatches(host, policy.allowedHosts)) throw new Error('站点不在白名单：' + host)
}

/** 每个应用运行期一个随机令牌；主机连上管道后必须先出示它。 */
let bridgeToken = ''

export function chromeBridgeTokenPath(): string {
  return path.join(app.getPath('userData'), 'chrome-bridge', 'bridge-token')
}

async function rotateBridgeToken(): Promise<void> {
  bridgeToken = randomBytes(32).toString('hex')
  const file = chromeBridgeTokenPath()
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, bridgeToken + '\n', { mode: 0o600 })
}

export function chromeBridgeAuditPath(): string {
  return path.join(app.getPath('userData'), 'chrome-bridge', 'audit.jsonl')
}

export interface ChromeBridgeAuditEntry {
  ts: string
  action: string
  browser?: string
  url?: string
  title?: string
  detail?: Record<string, unknown>
  outcome: 'ok' | 'error'
  error?: string
}

async function appendAudit(entry: ChromeBridgeAuditEntry): Promise<void> {
  try {
    const file = chromeBridgeAuditPath()
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.appendFile(file, JSON.stringify(entry) + '\n')
  } catch { /* 审计写失败不阻塞浏览器操作 */ }
}

/** 管道名固定（C# 主机写死同一个名字）；测试用环境变量隔离。macOS 用 userData 下的 Unix socket。 */
export function chromeBridgePipeName(): string {
  return process.env.TOUSSHOU_CHROME_BRIDGE_PIPE || nativeBridgeChannel(app.getPath('userData'))
}

const MAX_FRAME = 64 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 30_000

export function chromeBridgeResourcePaths(): { extensionPath: string; firefoxExtensionPath: string; hostPath: string } {
  return {
    extensionPath: bundledResourcePath('chrome-bridge-extension'),
    firefoxExtensionPath: bundledResourcePath('chrome-bridge-firefox-extension'),
    hostPath: path.join(bundledResourcePath('chrome-bridge-native-host'), chromeBridgeHostBinaryName())
  }
}

/** Chrome 扩展 ID 由 manifest 的固定 key 推导（前 128 位 SHA-256，映射 a-p）。 */
export function extensionIdFromKey(keyBase64: string): string {
  const digest = createHash('sha256').update(Buffer.from(keyBase64, 'base64')).digest()
  return [...digest.subarray(0, 16)]
    .flatMap(byte => [byte >> 4, byte & 0xf])
    .map(nibble => String.fromCharCode(97 + nibble))
    .join('')
}

export async function chromeBridgeExtensionId(): Promise<string> {
  const manifest = JSON.parse(await fs.readFile(path.join(chromeBridgeResourcePaths().extensionPath, 'manifest.json'), 'utf8'))
  if (typeof manifest.key !== 'string' || !manifest.key) throw new Error('扩展 manifest 缺少固定 key')
  return extensionIdFromKey(manifest.key)
}

/* ------------------------------ 传输层 ------------------------------ */

interface ChromeHost {
  socket: net.Socket
  browser?: string
  extension?: string
  version?: string
  /** 身份来源：进程名比扩展自报更可靠（Brave 的 UA 里没有 Brave 标记）。 */
  identifiedBy?: 'process' | 'extension'
}

/** 原生主机的父进程名 → 浏览器标识（Windows 进程名；macOS 由主机上报小写的进程名）。 */
const HOST_PROCESS_BROWSERS: Record<string, BridgeBrowser> = {
  chrome: 'chrome',
  'google chrome': 'chrome',
  msedge: 'edge',
  'microsoft edge': 'edge',
  opera: 'opera',
  brave: 'brave',
  'brave browser': 'brave',
  vivaldi: 'vivaldi',
  firefox: 'firefox'
}

export interface ChromeBrowserInfo {
  browser: string
  extension?: string
  version?: string
}

const hosts = new Map<net.Socket, ChromeHost>()
let nextRequestId = 1
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; socket: net.Socket }>()
let transportOverride: ((method: string, params: Record<string, unknown>) => Promise<unknown>) | null = null

/** 测试注入：绕开真实扩展，直接返回浏览器结果。 */
export function setChromeBridgeTransportForTest(transport: ((method: string, params: Record<string, unknown>) => Promise<unknown>) | null): void {
  transportOverride = transport
}

function uniqueHosts(): ChromeHost[] {
  const seen = new Set<string>()
  const list: ChromeHost[] = []
  for (const host of hosts.values()) {
    const key = [host.browser ?? 'unknown', host.extension ?? '', host.version ?? ''].join('|')
    if (seen.has(key)) continue
    seen.add(key)
    list.push(host)
  }
  return list
}

export function chromeBridgeBrowsers(): ChromeBrowserInfo[] {
  const list = uniqueHosts().map(host => ({ browser: host.browser ?? 'unknown', extension: host.extension, version: host.version }))
  list.sort((a, b) => (a.browser === 'unknown' ? 1 : 0) - (b.browser === 'unknown' ? 1 : 0))
  return list
}

function chooseHost(browser: unknown): ChromeHost {
  const list = [...hosts.values()]
  if (typeof browser === 'string' && browser) {
    const matches = list.filter(host => host.browser === browser)
    if (!matches.length) throw new Error('浏览器未连接：' + browser)
    if (matches.length !== 1) throw new Error('同一浏览器连接了多个资料，请保留本次要操作的浏览器连接')
    return matches[0]
  }
  if (list.length === 0) throw new Error('Chrome 扩展未连接：请确认浏览器已打开、扩展已安装')
  if (list.length > 1) throw new Error('多个浏览器已连接，请用 browser 参数指定（toushou_chrome_browsers 查看）')
  return list[0]
}

function writeFrame(socket: net.Socket, value: unknown): void {
  const payload = Buffer.from(JSON.stringify(value), 'utf8')
  const header = Buffer.alloc(4)
  header.writeUInt32LE(payload.length, 0)
  socket.write(Buffer.concat([header, payload]))
}

function frameReader(socket: net.Socket, onMessage: (message: Record<string, unknown>) => void): void {
  // 块队列替代每次 data 都 Buffer.concat：大帧（截图/AX 树）按 64KB 到达，
  // 反复拼接是 O(n²) 拷贝；这里只在跨块取整帧时复制一次。
  const chunks: Buffer[] = []
  let total = 0
  const peek = (count: number): Buffer => {
    if (chunks[0].length >= count) return chunks[0].subarray(0, count)
    const out = Buffer.allocUnsafe(count)
    let copied = 0
    for (const chunk of chunks) {
      const take = Math.min(chunk.length, count - copied)
      chunk.copy(out, copied, 0, take)
      copied += take
      if (copied === count) break
    }
    return out
  }
  const consume = (count: number) => {
    total -= count
    let remaining = count
    while (remaining > 0) {
      const first = chunks[0]
      if (first.length <= remaining) { remaining -= first.length; chunks.shift() }
      else { chunks[0] = first.subarray(remaining); remaining = 0 }
    }
  }
  socket.on('data', (chunk: Buffer) => {
    if (!chunk.length) return
    chunks.push(chunk)
    total += chunk.length
    for (;;) {
      if (total < 4) return
      const length = peek(4).readUInt32LE(0)
      if (length > MAX_FRAME) { socket.destroy(); return }
      if (total < 4 + length) return
      consume(4)
      const body = length === 0 ? Buffer.alloc(0) : peek(length)
      consume(length)
      try { onMessage(JSON.parse(body.toString('utf8'))) } catch { /* 忽略坏帧 */ }
    }
  })
}

function sendToHost(host: ChromeHost, method: string, params: Record<string, unknown>): Promise<unknown> {
  const socket = host.socket
  if (hosts.get(socket) !== host || !socket.writable) return Promise.reject(new Error('浏览器连接已断开'))
  const id = nextRequestId++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('Chrome 操作超时'))
    }, DEFAULT_TIMEOUT_MS)
    pending.set(id, { resolve, reject, timer, socket })
    writeFrame(socket, { id, method, params })
  })
}

type BridgeTransport = (method: string, params: Record<string, unknown>) => Promise<unknown>

/** Every phase of a request uses the same authenticated browser connection. */
function bindTransport(browser: unknown): BridgeTransport {
  if (transportOverride) return transportOverride
  const host = chooseHost(browser)
  return (method, params) => sendToHost(host, method, params)
}

export function chromeBridgeConnected(): boolean {
  return hosts.size > 0
}

export interface ChromeBridgeProbeResult {
  browser: string
  extension?: string
  version?: string
  responsive: boolean
  error?: string
}

/** 逐个连接发一次 ping，确认扩展真的在响应（不只是管道连上）。 */
export async function probeChromeBridge(): Promise<ChromeBridgeProbeResult[]> {
  const unique = uniqueHosts()
  return Promise.all(unique.map(async host => {
    const result: ChromeBridgeProbeResult = { browser: host.browser ?? 'unknown', extension: host.extension, version: host.version, responsive: false }
    const socket = host.socket
    if (!socket.writable) { result.error = '连接已断开'; return result }
    const id = nextRequestId++
    try {
      await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('检测超时')) }, 4000)
        pending.set(id, { resolve, reject, timer, socket })
        writeFrame(socket, { id, method: 'ping', params: {} })
      })
      result.responsive = true
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error)
    }
    return result
  }))
}

/** 启动命名管道（原生主机连进来）与回环 HTTP（工具调用进来）。 */
let pipeServer: net.Server | null = null
let pipeStart: Promise<void> | null = null
let pipeGeneration = 0

function handshakeMac(role: 'app' | 'host', hostNonce: string, appNonce: string, processName: string): Buffer {
  return createHmac('sha256', bridgeToken)
    .update(['toushou.chrome-bridge.v2', role, hostNonce, appNonce, processName].join('\n')).digest()
}

function onHostSocket(socket: net.Socket): void {
  const host: ChromeHost = { socket }
  let authenticated = false
  let hostNonce = ''
  let appNonce = ''
  let processName = ''
  const authTimer = setTimeout(() => { if (!authenticated) socket.destroy() }, 3000)
  socket.on('close', () => {
    clearTimeout(authTimer)
    hosts.delete(socket)
    // 断开时立刻让挂起的动作失败，不要干等 30 秒超时。
    for (const [id, waiter] of pending) {
      if (waiter.socket !== socket) continue
      pending.delete(id)
      clearTimeout(waiter.timer)
      waiter.reject(new Error('浏览器连接已断开'))
    }
  })
  socket.on('error', () => undefined)
  frameReader(socket, message => {
    if (!authenticated) {
      // 双向认证：主机先发 nonce，应用用运行期令牌回 HMAC；
      // 应用再发一个自己的 nonce，主机必须回 HMAC，双方都拿到令牌才放行。
      if (message.method === 'auth_challenge') {
        const params = (message.params ?? {}) as Record<string, unknown>
        const nonce = typeof params.nonce === 'string' ? params.nonce : ''
        if (hostNonce || !/^[0-9a-f]{64}$/.test(nonce) || !bridgeToken) { socket.destroy(); return }
        const rawProcessName = typeof params.process === 'string' ? params.process.toLowerCase() : ''
        if (!/^[a-z0-9 -]{0,64}$/.test(rawProcessName)) { socket.destroy(); return }
        hostNonce = nonce
        processName = rawProcessName
        appNonce = randomBytes(32).toString('hex')
        const mac = handshakeMac('app', hostNonce, appNonce, processName).toString('hex')
        writeFrame(socket, { id: 0, method: 'auth_response', params: { mac, nonce: appNonce } })
        return
      }
      if (message.method === 'auth_confirm') {
        const params = (message.params ?? {}) as Record<string, unknown>
        const mac = typeof params.mac === 'string' ? params.mac : ''
        if (!hostNonce || !appNonce || !bridgeToken || !/^[0-9a-f]{64}$/.test(mac) ||
            !timingSafeEqual(handshakeMac('host', hostNonce, appNonce, processName), Buffer.from(mac, 'hex'))) {
          socket.destroy()
          return
        }
        authenticated = true
        clearTimeout(authTimer)
        // 主机自报父进程名（chrome/msedge/brave/...），比扩展的 UA 判断可靠。
        const processBrowser = HOST_PROCESS_BROWSERS[processName]
        if (processBrowser) { host.browser = processBrowser; host.identifiedBy = 'process' }
        hosts.set(socket, host)
        // 立即要一次身份（重连后不必等心跳）。
        writeFrame(socket, { id: 0, method: 'hello_request', params: {} })
        return
      }
      socket.destroy()
      return
    }
    if (message.method === 'hello') {
      const params = (message.params ?? {}) as Record<string, unknown>
      if (!host.browser && typeof params.browser === 'string') {
        host.browser = params.browser
        host.identifiedBy = 'extension'
      }
      if (typeof params.extension === 'string') host.extension = params.extension
      if (typeof params.version === 'string') host.version = params.version
      return
    }
    const id = typeof message.id === 'number' ? message.id : -1
    const waiter = pending.get(id)
    if (!waiter || waiter.socket !== socket) return
    pending.delete(id)
    clearTimeout(waiter.timer)
    if (typeof message.error === 'string') waiter.reject(new Error(message.error))
    else waiter.resolve(message.result)
  })
}

function startPipe(): Promise<void> {
  if (pipeStart) return pipeStart
  if (pipeServer || !chromeBridgePolicy().enabled) return Promise.resolve()
  const pipeName = chromeBridgePipeName()
  const generation = pipeGeneration
  pipeStart = (async () => {
    await rotateBridgeToken()
    if (generation !== pipeGeneration) return
    await new Promise<void>((resolve, reject) => {
      const server = net.createServer(socket => {
        if (generation !== pipeGeneration || !chromeBridgePolicy().enabled) socket.destroy()
        else onHostSocket(socket)
      })
      server.once('error', reject)
      server.listen(pipeName, () => {
        if (generation !== pipeGeneration) server.close()
        else {
          server.unref()
          pipeServer = server
        }
        resolve()
      })
    })
  })().finally(() => {
    pipeStart = null
    if (generation !== pipeGeneration) {
      bridgeToken = ''
      if (chromeBridgePolicy().enabled) void startPipe().catch(() => undefined)
    }
  })
  return pipeStart
}

function stopPipe(): void {
  pipeGeneration += 1
  for (const socket of hosts.keys()) socket.destroy()
  hosts.clear()
  for (const [id, waiter] of pending) {
    pending.delete(id)
    clearTimeout(waiter.timer)
    waiter.reject(new Error('Chrome 桥已关闭'))
  }
  const server = pipeServer
  pipeServer = null
  if (server) server.close()
  bridgeToken = ''
}

/** 一键开关：关闭时停掉管道监听并踢掉所有浏览器主机连接。 */
export function setChromeBridgeEnabled(enabled: boolean): ChromeBridgePolicy {
  setStore('chromeBridgeEnabled', enabled)
  if (enabled && platformEnvironment().supported) void startPipe().catch(() => undefined)
  else stopPipe()
  return chromeBridgePolicy()
}

export async function initChromeBridge(): Promise<void> {
  // 等 HTTP 监听就绪：会话启动早于回调时会拿不到 bridge URL。
  await startHttpBridge()
  if (!platformEnvironment().supported) return
  if (!chromeBridgePolicy().enabled) return
  await startPipe()
}

/* ------------------------------ 回环 HTTP ------------------------------ */

let port: number | null = null
let httpReady: Promise<void> | null = null
const tokens = new Map<string, string>()

function startHttpBridge(): Promise<void> {
  if (httpReady) return httpReady
  httpReady = new Promise((resolve, reject) => {
    const server = createHttpServer((request, response) => {
      void handle(request, response).catch(() => { if (!response.destroyed) response.destroy() })
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') { httpReady = null; reject(new Error('Chrome 桥未取得端口')); return }
      port = address.port
      server.unref()
      resolve()
    })
  })
  return httpReady
}

/** 每个会话一个 token；工具层拿不到别的会话的地址。 */
export function chromeBridgeEnv(sessionId: string): Record<string, string> {
  // 平台没有桥接主机（如未接入的 macOS）时不要发 URL，避免 Agent 引导用户安装不存在的东西。
  if (port === null || !platformEnvironment().supported) return {}
  const token = randomBytes(24).toString('hex')
  if (tokens.size >= 200) {
    const oldest = tokens.keys().next().value
    if (oldest !== undefined) tokens.delete(oldest)
  }
  tokens.set(token, sessionId)
  return { [CHROME_BRIDGE_ENV_KEY]: `http://127.0.0.1:${port}/${token}` }
}

export function revokeChromeBridgeTokens(sessionId: string): void {
  for (const [token, owner] of tokens) if (owner === sessionId) tokens.delete(token)
}

function json(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed) return
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request) {
    bytes += (chunk as Buffer).length
    if (bytes > 1024 * 1024) throw new Error('请求过大')
    chunks.push(chunk as Buffer)
  }
  if (bytes === 0) return {}
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('请求格式错误')
  return parsed as Record<string, unknown>
}

const BRIDGE_TOOLS = new Map([
  ['status', 'toushou_bridge_status'],
  ['browsers', 'toushou_bridge_browsers'],
  ['tabs', 'toushou_bridge_tabs'],
  ['new_tab', 'toushou_bridge_open'],
  ['read', 'toushou_bridge_read'],
  ['click', 'toushou_bridge_click'],
  ['type', 'toushou_bridge_type'],
  ['key', 'toushou_bridge_key'],
  ['paste', 'toushou_bridge_paste'],
  ['navigate', 'toushou_bridge_navigate'],
  ['screenshot', 'toushou_bridge_screenshot']
])
const WRITE_ACTIONS = new Set(['new_tab', 'click', 'type', 'key', 'paste', 'navigate'])
const usedCalls = new WeakSet<AgentToolCall>()

type RecheckAction = () => void
type ChromeActionAuthority = { recheck: RecheckAction; confirmWrite: boolean }

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const token = (request.url ?? '').slice(1)
  const sessionId = tokens.get(token)
  if (!sessionId || request.method !== 'POST' || request.headers['content-type'] !== 'application/json') {
    json(response, 403, { ok: false, error: '无权访问 Chrome 桥' })
    return
  }
  const controller = new AbortController()
  response.once('close', () => { if (!response.writableEnded) controller.abort() })
  const epoch = currentRunEpoch(sessionId)
  if (epoch === null || !isActiveRun(sessionId) || !peekState(sessionId)) {
    json(response, 403, { ok: false, error: '浏览器桥接需要有效的本地会话' })
    return
  }
  request.setTimeout(5000, () => request.destroy())
  let body: Record<string, unknown>
  try { body = await readBody(request) } catch { json(response, 400, { ok: false, error: '请求格式错误或过大' }); return }
  request.setTimeout(0)
  const tool = typeof body.action === 'string' ? BRIDGE_TOOLS.get(body.action) : undefined
  const callId = body.toolCallId
  if (!tool || typeof callId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(callId)) {
    json(response, 403, { ok: false, error: '找不到本轮浏览器工具调用' })
    return
  }
  const { getSessionBridgeAccess } = await import('./omp')
  const access = getSessionBridgeAccess(sessionId)
  const write = WRITE_ACTIONS.has(body.action as string)
  const assertCurrent = () => {
    const current = getSessionBridgeAccess(sessionId)
    if (controller.signal.aborted || tokens.get(token) !== sessionId || currentRunEpoch(sessionId) !== epoch ||
        !isActiveRun(sessionId) || !peekState(sessionId) || !access || !current || current.remoteReadonly ||
        current.cwd !== access.cwd || (write && (current.mode === 'readonly' ||
        (current.mode === 'ask' && access.mode !== 'ask')))) {
      throw new Error('本轮浏览器操作权限已失效')
    }
  }
  try {
    assertCurrent()
    const binding = await waitAgentToolCall(sessionId, callId)
    assertCurrent()
    if (!binding || binding.tool !== tool || binding.epoch !== epoch || usedCalls.has(binding)) {
      json(response, 403, { ok: false, error: '找不到本轮浏览器工具调用' })
      return
    }
    usedCalls.add(binding)
    const result = await runChromeAction(body, { recheck: assertCurrent, confirmWrite: write && access?.mode === 'ask' })
    assertCurrent()
    json(response, 200, { ok: true, result })
  } catch (error) {
    json(response, 200, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

type BridgeDocument = { url: string; title: string; documentId: string }

async function readTabDocument(tabId: number, transport: BridgeTransport): Promise<BridgeDocument> {
  const info = await transport('tab.info', { tabId }) as Partial<BridgeDocument> | undefined
  if (typeof info?.url !== 'string' || typeof info.documentId !== 'string' || !info.documentId) {
    throw new Error('无法确认页面，请重新加载浏览器桥接扩展')
  }
  assertChromeBridgeHost(info.url)
  return { url: info.url, title: typeof info.title === 'string' ? info.title : '', documentId: info.documentId }
}

/**
 * 广告账户操作的三次确认：每次都是独立的原生弹窗，必须连续三次点
 * “继续/执行”，任何一步取消即拒绝。按钮写动词，默认焦点在取消上。
 */
async function confirmBrowserOperation(
  detail: { browser?: string; title: string; url: string; action: string },
  adPlatform: boolean,
  assertCurrent: RecheckAction
): Promise<void> {
  const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find(win => !win.isDestroyed())
  const steps = adPlatform ? [
    { title: '广告账户操作确认（1/3）', button: '继续核对（1/3）' },
    { title: '广告账户操作确认（2/3）', button: '继续核对（2/3）' },
    { title: '广告账户操作确认（3/3）', button: '执行广告操作（3/3）' }
  ] : [{ title: '确认浏览器操作', button: '允许一次' }]
  for (const step of steps) {
    assertCurrent()
    const options: Electron.MessageBoxOptions = {
      type: 'warning',
      title: step.title,
      message: step.title,
      detail: [
        detail.browser,
        detail.action,
        detail.title,
        detail.url,
        adPlatform ? '广告账户操作需要连续三次确认才会执行。' : ''
      ].filter(Boolean).join('\n\n'),
      buttons: [step.button, '取消操作'],
      defaultId: 1,
      cancelId: 1,
      noLink: true
    }
    const result = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
    assertCurrent()
    if (result.response !== 0) throw new Error(adPlatform ? '用户取消了广告账户操作' : '用户取消了浏览器操作')
  }
}

function displayUrl(raw: string): string {
  const url = new URL(raw)
  return url.origin + url.pathname
}

function displayLabel(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 160)
}

type ClipboardSnapshot = { rich?: Record<string, unknown>; text?: string }
let clipboardPasteQueue: Promise<unknown> = Promise.resolve()

function captureClipboard(clipboard: Clipboard): ClipboardSnapshot {
  try {
    const formats = typeof clipboard.availableFormats === 'function' ? clipboard.availableFormats() : []
    const rich: Record<string, unknown> = {}
    const text = typeof clipboard.readText === 'function' ? clipboard.readText() : ''
    if (text) rich.text = text
    if (formats.includes('text/html') && typeof clipboard.readHTML === 'function') {
      const html = clipboard.readHTML()
      if (html) rich.html = html
    }
    if (formats.includes('text/rtf') && typeof clipboard.readRTF === 'function') {
      const rtf = clipboard.readRTF()
      if (rtf) rich.rtf = rtf
    }
    if (formats.some(format => format.startsWith('image/')) && typeof clipboard.readImage === 'function') {
      const image = clipboard.readImage()
      if (image && !(typeof image.isEmpty === 'function' && image.isEmpty())) rich.image = image
    }
    if (Object.keys(rich).length && typeof clipboard.write === 'function') return { rich }
    return text !== undefined ? { text } : {}
  } catch { return {} }
}

function restoreClipboard(clipboard: Clipboard, snapshot: ClipboardSnapshot): void {
  try {
    if (snapshot.rich && typeof clipboard.write === 'function') clipboard.write(snapshot.rich as Electron.Data)
    else if (snapshot.text !== undefined && typeof clipboard.writeText === 'function') clipboard.writeText(snapshot.text)
  } catch { /* restore is best-effort */ }
}

/** Serialize paste operations so concurrent calls cannot overwrite each other's clipboard snapshot. */
async function withClipboardPaste<T>(task: (clipboard: Clipboard) => Promise<T>): Promise<T> {
  const run = clipboardPasteQueue.then(async () => {
    const { clipboard } = await import('electron')
    if (!clipboard || typeof clipboard.writeText !== 'function') throw new Error('系统剪贴板不可用')
    return task(clipboard)
  })
  clipboardPasteQueue = run.catch(() => undefined)
  return run
}

/** 校验并执行一个浏览器动作；也是工具层能触达的全部能力面。 */
export async function runChromeAction(body: Record<string, unknown>, authority?: ChromeActionAuthority): Promise<unknown> {
  const audit: ChromeBridgeAuditEntry = {
    ts: new Date().toISOString(),
    action: typeof body.action === 'string' ? body.action : '',
    browser: typeof body.browser === 'string' ? body.browser : undefined,
    outcome: 'ok'
  }
  try {
    const result = await runChromeActionInner(body, audit, authority)
    await appendAudit(audit)
    return result
  } catch (error) {
    audit.outcome = 'error'
    audit.error = 'browser-action-failed'
    await appendAudit(audit)
    throw error
  }
}

async function runChromeActionInner(
  body: Record<string, unknown>, audit: ChromeBridgeAuditEntry, authority?: ChromeActionAuthority
): Promise<unknown> {
  const action = body.action
  const tabId = body.tabId
  const browser = typeof body.browser === 'string' ? body.browser : undefined
  const check: RecheckAction = () => {
    if (!chromeBridgePolicy().enabled) throw new Error('Chrome 桥已关闭')
    authority?.recheck()
  }
  if (!chromeBridgePolicy().enabled) {
    if (action === 'status') return { enabled: false, connected: false, browsers: [] }
    if (action === 'browsers') return []
  }
  check()
  if (action === 'status') return { enabled: true, connected: chromeBridgeConnected(), browsers: chromeBridgeBrowsers() }
  if (action === 'browsers') return chromeBridgeBrowsers()
  if (typeof action !== 'string' || !BRIDGE_TOOLS.has(action)) throw new Error('未知的浏览器操作')
  const transport = bindTransport(browser)
  if (action === 'tabs') {
    const tabs = await transport('tabs.list', {}) as Array<{ url?: unknown }>
    check()
    const list = Array.isArray(tabs) ? tabs : []
    const visible = list.filter(tab => {
      if (typeof tab.url !== 'string') return false
      try { assertChromeBridgeHost(tab.url); return true } catch { return false }
    })
    audit.detail = { total: list.length, visible: visible.length }
    return visible.map(publicTabResult)
  }
  if (action === 'new_tab') {
    const url = webUrl(body.url)
    assertChromeBridgeHost(url)
    audit.url = displayUrl(url)
    if (authority?.confirmWrite) {
      await confirmBrowserOperation({ browser, url: audit.url, title: '', action: '打开后台标签页' }, false, check)
    }
    check()
    assertChromeBridgeHost(url)
    const result = await transport('tabs.new', { url })
    return restrictResultSite(result)
  }

  const tab = requireTab(tabId)
  const document = await readTabDocument(tab, transport)
  check()
  audit.url = displayUrl(document.url)
  const documentParams = { tabId: tab, url: document.url, documentId: document.documentId }
  if (action === 'read') {
    const result = await transport('tab.ax', documentParams)
    check()
    assertChromeBridgeHost(document.url)
    return publicTabResult(result)
  }
  if (action === 'screenshot') {
    await confirmBrowserOperation({
      browser, title: displayLabel(document.title), url: audit.url, action: '截取网页画面（可能包含敏感信息）'
    }, false, check)
    const latest = await readTabDocument(tab, transport)
    check()
    if (latest.documentId !== document.documentId || latest.url !== document.url) {
      throw new Error('截取前页面已变化，请重新查看后操作')
    }
    const result = await transport('tab.screenshot', documentParams)
    check()
    assertChromeBridgeHost(document.url)
    const { data } = (result ?? {}) as { data?: unknown }
    if (typeof data !== 'string' || !data || data.length > 24 * 1024 * 1024) throw new Error('截图失败或过大')
    const dir = path.join(app.getPath('userData'), 'chrome-bridge', 'shots')
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    check()
    const file = path.join(dir, 'chrome-' + randomBytes(8).toString('hex') + '.png')
    await fs.writeFile(file, Buffer.from(data, 'base64'), { mode: 0o600, flag: 'wx' })
    const stat = await fs.stat(file)
    audit.detail = { bytes: stat.size }
    return { file, bytes: stat.size }
  }
  if (action === 'navigate') {
    const targetUrl = webUrl(body.url)
    assertChromeBridgeHost(targetUrl)
    if (authority?.confirmWrite) {
      await confirmBrowserOperation({ browser, url: displayUrl(targetUrl), title: '', action: '导航当前页签' }, false, check)
    }
    check()
    assertChromeBridgeHost(document.url)
    assertChromeBridgeHost(targetUrl)
    const result = await transport('tab.navigateDocument', { ...documentParams, targetUrl })
    return restrictResultSite(result)
  }

  if (action === 'key') {
    const params = keyParams(body)
    const adPlatform = isAdPlatformUrl(document.url)
    if (adPlatform || authority?.confirmWrite) {
      const label = (params.modifiers.length ? params.modifiers.join('+') + '+' : '') + params.key
      await confirmBrowserOperation({
        browser, title: displayLabel(document.title), url: audit.url,
        action: '按键「' + displayLabel(label) + '」' + (params.count > 1 ? ' × ' + params.count : '')
      }, adPlatform, check)
    }
    check()
    assertChromeBridgeHost(document.url)
    audit.detail = { key: params.key, modifiers: params.modifiers, count: params.count }
    return await transport('tab.key', { ...documentParams, ...params, approved: adPlatform })
  }

  if (action === 'paste') {
    const { text } = pasteParams(body)
    const adPlatform = isAdPlatformUrl(document.url)
    if (adPlatform || authority?.confirmWrite) {
      await confirmBrowserOperation({
        browser, title: displayLabel(document.title), url: audit.url,
        action: '粘贴 ' + text.length + ' 个字符：' + displayLabel(text.slice(0, 80))
      }, adPlatform, check)
    }
    check()
    assertChromeBridgeHost(document.url)
    return await withClipboardPaste(async clipboard => {
      const snapshot = captureClipboard(clipboard)
      clipboard.writeText(text)
      try {
        audit.detail = { textLength: text.length }
        return await transport('tab.paste', { ...documentParams, approved: adPlatform })
      } finally {
        // Extension resolves after Ctrl+V dispatch; restore immediately to avoid racing user copies.
        restoreClipboard(clipboard, snapshot)
      }
    })
  }

  const params = action === 'click' ? clickParams(body) : typeParams(body)
  const target = await transport('tab.prepare', { ...documentParams, action, ...params }) as { targetId?: unknown; label?: unknown }
  check()
  if (typeof target?.targetId !== 'string' || !target.targetId || typeof target.label !== 'string') {
    throw new Error('浏览器扩展未能确认目标，请重新查看页面')
  }
  const adPlatform = isAdPlatformUrl(document.url)
  if (adPlatform || authority?.confirmWrite) {
    const verb = action === 'click' ? '点击' : '填写'
    const submittedValue = action === 'type' && typeof body.value === 'string' ? '：' + displayLabel(body.value) : ''
    await confirmBrowserOperation({
      browser, title: displayLabel(document.title), url: audit.url, action: verb + '「' + displayLabel(target.label) + '」' + submittedValue
    }, adPlatform, check)
  }
  check()
  assertChromeBridgeHost(document.url)
  audit.detail = action === 'type' ? { valueLength: String(body.value ?? '').length } : undefined
  return await transport('tab.commit', {
    ...documentParams, action, targetId: target.targetId, approved: adPlatform,
    ...(action === 'type' ? { value: typeof body.value === 'string' ? body.value : '' } : {})
  })
}

function restrictResultSite(result: unknown): unknown {
  const url = (result as { url?: unknown } | undefined)?.url
  if (typeof url !== 'string' || !url) throw new Error('浏览器尚未确认目的页面')
  assertChromeBridgeHost(url)
  return publicTabResult(result)
}

/** URL secrets can be used for identity checks without being sent to the model. */
function publicTabResult(result: unknown): unknown {
  if (!result || typeof result !== 'object') return result
  const { url, ...fields } = result as Record<string, unknown>
  return typeof url === 'string' && hostOf(url) ? { ...fields, url: displayUrl(url) } : fields
}

function clickParams(body: Record<string, unknown>): Record<string, unknown> {
  const text = typeof body.text === 'string' && body.text ? body.text.slice(0, 200) : undefined
  const nodeId = Number.isInteger(body.nodeId) ? body.nodeId as number : undefined
  if (text === undefined && nodeId === undefined) throw new Error('需要 text 或 nodeId')
  if (body.trusted !== undefined && typeof body.trusted !== 'boolean') throw new Error('trusted 需要布尔值')
  return { text, nodeId, ...(body.trusted === true ? { trusted: true } : {}) }
}

function typeParams(body: Record<string, unknown>): Record<string, unknown> {
  const selector = typeof body.selector === 'string' && body.selector ? body.selector.slice(0, 300) : undefined
  const placeholder = typeof body.placeholder === 'string' && body.placeholder ? body.placeholder.slice(0, 120) : undefined
  if (!selector && !placeholder) throw new Error('需要 selector 或 placeholder')
  return { selector, placeholder }
}

const NAMED_BRIDGE_KEYS = new Set([
  'enter', 'tab', 'escape', 'esc', 'backspace', 'delete', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright',
  'home', 'end', 'pageup', 'pagedown', 'space'
])

function keyParams(body: Record<string, unknown>): { key: string; modifiers: string[]; count: number } {
  const rawKey = typeof body.key === 'string' ? body.key.trim() : ''
  const key = /^[a-zA-Z0-9]$/.test(rawKey) || NAMED_BRIDGE_KEYS.has(rawKey.toLowerCase()) ? rawKey : ''
  if (!key) throw new Error('不支持的按键')
  const modifiers: string[] = []
  if (body.modifiers !== undefined) {
    if (!Array.isArray(body.modifiers) || body.modifiers.length > 4) throw new Error('不支持的修饰键')
    for (const item of body.modifiers) {
      if (typeof item !== 'string') throw new Error('不支持的修饰键')
      const lower = item.toLowerCase()
      const canonical = lower === 'ctrl' || lower === 'control' ? 'Ctrl' : lower === 'shift' ? 'Shift'
        : lower === 'alt' ? 'Alt' : lower === 'meta' || lower === 'cmd' || lower === 'command' ? 'Meta' : ''
      if (!canonical) throw new Error('不支持的修饰键')
      if (!modifiers.includes(canonical)) modifiers.push(canonical)
    }
  }
  const count = body.count === undefined ? 1 : body.count
  if (!Number.isInteger(count) || (count as number) < 1 || (count as number) > 50) throw new Error('按键次数需要在 1 到 50 之间')
  return { key, modifiers, count: count as number }
}

function pasteParams(body: Record<string, unknown>): { text: string } {
  const text = typeof body.text === 'string' ? body.text : ''
  if (!text) throw new Error('需要粘贴文本')
  if (text.length > 200_000 || Buffer.byteLength(text, 'utf8') > 512 * 1024) throw new Error('粘贴文本过大')
  return { text }
}

function requireTab(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) <= 0) throw new Error('需要有效的 tabId')
  return value as number
}

function webUrl(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('需要 URL')
  let url: URL
  try { url = new URL(value) } catch { throw new Error('URL 格式不正确') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('只允许 http/https 地址')
  if (url.username || url.password) throw new Error('浏览器地址不能包含登录凭据')
  return url.toString()
}

export async function openChromeBridgeAudit(): Promise<void> {
  const file = chromeBridgeAuditPath()
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.appendFile(file, '').catch(() => undefined)
  shell.showItemInFolder(file)
}

/* ------------------------------ 安装/注册 ------------------------------ */

export interface ChromeBridgeInstallInfo {
  extensionPath: string
  firefoxExtensionPath: string
  extensionId: string
  hostPath: string
  manifestPath: string
  firefoxManifestPath: string
  registered: boolean
  connected: boolean
  browsers: ChromeBrowserInfo[]
}

function nativeManifestPath(): string {
  return path.join(app.getPath('userData'), 'chrome-bridge', 'native-host-manifest.json')
}

function firefoxManifestPath(): string {
  return path.join(app.getPath('userData'), 'chrome-bridge', 'firefox-native-host-manifest.json')
}

/** 逐浏览器注册表项；Opera/Brave/Vivaldi 与 Chrome/Edge 同属 Chromium 家族。 */
const REGISTRY_KEYS = (name: string) => [
  `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${name}`,
  `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${name}`,
  `HKCU\\Software\\Opera Software\\NativeMessagingHosts\\${name}`,
  `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${name}`,
  `HKCU\\Software\\Vivaldi\\NativeMessagingHosts\\${name}`
]
const FIREFOX_REGISTRY_KEY = (name: string) => `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${name}`

function reg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('reg', args, { windowsHide: true }, error => error ? reject(error) : resolve())
  })
}

/** 各浏览器打开扩展管理页的地址（只能由浏览器自己打开，不能走 shell.openExternal）。 */
export const BRIDGE_EXTENSION_PAGES: Record<BridgeBrowser, string> = {
  chrome: 'chrome://extensions',
  edge: 'edge://extensions',
  opera: 'opera://extensions',
  brave: 'brave://extensions',
  vivaldi: 'vivaldi://extensions',
  firefox: 'about:debugging#/runtime/this-firefox'
}

export interface ChromeBridgeSetupTarget {
  browser: BridgeBrowser
  /** 扩展管理页地址，用于展示与复制。 */
  url: string
  /** 是否在本机检测到该浏览器。 */
  installed: boolean
  /** 扩展文件是否已经复制到本机（userData）。 */
  staged: boolean
  /** 已复制副本的版本。 */
  stagedVersion?: string
  /** 已复制副本的目录。 */
  stagedPath?: string
  /** 导入时要填的路径：Chromium 是 copies 的上一级目录（弹窗里再选具体文件夹），Firefox 是 manifest.json。 */
  importPath?: string
}

/** 从 App Paths 注册表读浏览器安装位置（覆盖装在自定义目录的情况；仅 Windows）。 */
function registryAppPath(exeName: string): Promise<string | null> {
  if (!isWindows) return Promise.resolve(null)
  const query = (root: string) => new Promise<string>(resolve => {
    const key = `${root}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`
    execFile('reg', ['query', key, '/ve'], { windowsHide: true }, (error, stdout) => resolve(error ? '' : stdout))
  })
  return (async () => {
    for (const root of ['HKCU', 'HKLM']) {
      const output = await query(root)
      const match = output.match(/REG_SZ\s+(.+)/)
      const value = (match?.[1] ?? '').trim().replace(/^"|"$/g, '')
      if (value && existsSync(value)) return value
    }
    return null
  })()
}

export async function browserExecutable(browser: BridgeBrowser): Promise<string | null> {
  const candidate = browserExecutableCandidates(browser).find(path => path && existsSync(path))
  if (candidate) return candidate
  for (const exeName of BROWSER_EXE_NAMES[browser]) {
    const registered = await registryAppPath(exeName)
    if (registered) return registered
  }
  return null
}

function stagedExtensionDir(browser: BridgeBrowser): string {
  return path.join(app.getPath('userData'), 'chrome-bridge', 'extensions', browser === 'firefox' ? 'firefox' : 'chromium')
}

/** 设置页的“扩展安装”清单：每个浏览器一条，带扩展页地址、本机是否安装、扩展文件是否已就位。 */
function extensionImportPath(browser: BridgeBrowser, stagedPath: string): string {
  // Chromium 的“选择文件夹”弹窗里粘贴完整目标路径会直接进入该文件夹、无法选它本人，
  // 所以给上一级目录，让用户在弹窗里选中 chromium 文件夹；Firefox 选 manifest.json。
  return browser === 'firefox' ? path.join(stagedPath, 'manifest.json') : path.dirname(stagedPath)
}

export async function chromeBridgeSetupTargets(): Promise<ChromeBridgeSetupTarget[]> {
  const readStaged = async (browser: BridgeBrowser) => {
    const stagedPath = stagedExtensionDir(browser)
    try {
      const manifest = JSON.parse(await fs.readFile(path.join(stagedPath, 'manifest.json'), 'utf8')) as { version?: string }
      return { stagedPath, version: manifest.version }
    } catch { return { stagedPath, version: undefined } }
  }
  // Chromium 家族共用一份副本，只读一次；浏览器安装检测并发执行。
  const [chromium, firefox, executables] = await Promise.all([
    readStaged('chrome'),
    readStaged('firefox'),
    Promise.all(BRIDGE_BROWSERS.map(browser => browserExecutable(browser)))
  ])
  return BRIDGE_BROWSERS.map((browser, index) => {
    const staged = browser === 'firefox' ? firefox : chromium
    return {
      browser,
      url: BRIDGE_EXTENSION_PAGES[browser],
      installed: executables[index] !== null,
      staged: staged.version !== undefined,
      stagedVersion: staged.version,
      stagedPath: staged.version === undefined ? undefined : staged.stagedPath,
      importPath: staged.version === undefined ? undefined : extensionImportPath(browser, staged.stagedPath)
    }
  })
}

/**
 * 用浏览器自己的可执行文件打开扩展管理页（会新开一个标签，不动已有标签）。
 * 注意：Chrome 137+ 会忽略命令行里的 chrome:// 地址（只开新标签页），
 * 所以调用方应同时把地址复制到剪贴板并提示用户粘贴。
 */
export async function openChromeBridgeExtensionPage(raw: unknown): Promise<{ opened: boolean; url: string; error?: string }> {
  const browser = String(raw ?? '') as BridgeBrowser
  const url = BRIDGE_EXTENSION_PAGES[browser]
  if (!url) throw new Error('未知的浏览器')
  const exe = await browserExecutable(browser)
  if (!exe) return { opened: false, url, error: `没有找到 ${browser} 的安装位置，请手动打开浏览器并粘贴地址` }
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(exe, [url], { detached: true, stdio: 'ignore' })
      child.once('error', reject)
      child.once('spawn', () => { child.unref(); resolve() })
    })
    return { opened: true, url }
  } catch (cause) {
    return { opened: false, url, error: `启动浏览器失败：${cause instanceof Error ? cause.message : String(cause)}` }
  }
}

export interface ChromeBridgeStagedExtension {
  browser: BridgeBrowser
  /** 复制到 userData 后的扩展目录（Chromium 从这里加载）。 */
  extensionPath: string
  /** 导入时实际要填的路径：Chromium 是上一级目录（弹窗里选 chromium 文件夹），Firefox 是 manifest.json。 */
  importPath: string
  version: string
  /** 原生主机是否注册成功（失败时仍返回扩展路径，让用户至少能先加载扩展）。 */
  hostRegistered: boolean
  error?: string
}

/**
 * 把随应用分发的扩展文件复制到 userData，并（重新）注册原生主机。
 * Chrome 137+ 不能命令行加载未打包扩展，所以这里只做“文件就位 + 主机注册”，
 * 最后一步在扩展管理页里手动确认（UI 会给出分步引导）。
 */
export async function prepareChromeBridgeExtension(raw: unknown): Promise<ChromeBridgeStagedExtension> {
  const browser = String(raw ?? '') as BridgeBrowser
  if (!BRIDGE_EXTENSION_PAGES[browser]) throw new Error('未知的浏览器')
  const kind = browser === 'firefox' ? 'firefox' : 'chromium'
  const { extensionPath, firefoxExtensionPath } = chromeBridgeResourcePaths()
  const source = kind === 'firefox' ? firefoxExtensionPath : extensionPath
  const target = stagedExtensionDir(browser)
  await fs.rm(target, { recursive: true, force: true })
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.cp(source, target, { recursive: true })
  const manifest = JSON.parse(await fs.readFile(path.join(target, 'manifest.json'), 'utf8')) as { version?: string }
  let hostRegistered = true
  let error: string | undefined
  try {
    await installChromeBridgeHost()
  } catch (cause) {
    hostRegistered = false
    error = cause instanceof Error ? cause.message : String(cause)
  }
  return {
    browser,
    extensionPath: target,
    // Chromium 的“选择文件夹”弹窗里粘贴完整目标路径会直接进入该文件夹、无法选它本人，
    // 所以复制上一级目录，让用户在弹窗里选中 chromium 文件夹。
    importPath: extensionImportPath(browser, target),
    version: manifest.version ?? '',
    hostRegistered,
    error
  }
}

/** 在资源管理器里定位扩展目录：优先已复制到 userData 的那份。 */
export function revealChromeBridgeExtension(raw: unknown): void {
  const browser = String(raw ?? '') as BridgeBrowser
  if (!BRIDGE_EXTENSION_PAGES[browser]) throw new Error('未知的浏览器')
  const staged = stagedExtensionDir(browser)
  if (existsSync(staged)) { shell.showItemInFolder(staged); return }
  const { extensionPath, firefoxExtensionPath } = chromeBridgeResourcePaths()
  shell.showItemInFolder(browser === 'firefox' ? path.join(firefoxExtensionPath, 'manifest.json') : extensionPath)
}

/** 当前运行环境与桥接可用性（设置页据此只显示当前平台的安装内容）。 */
export function chromeBridgeEnvironment(): ChromeBridgeEnvironmentInfo {
  return platformEnvironment()
}

export async function chromeBridgeInstallInfo(): Promise<ChromeBridgeInstallInfo> {
  const { extensionPath, firefoxExtensionPath, hostPath } = chromeBridgeResourcePaths()
  const extensionId = await chromeBridgeExtensionId()
  const manifestPath = nativeManifestPath()
  const firefoxPath = firefoxManifestPath()
  const registered = await fs.access(manifestPath).then(() => true, () => false)
  return { extensionPath, firefoxExtensionPath, extensionId, hostPath, manifestPath, firefoxManifestPath: firefoxPath, registered, connected: chromeBridgeConnected(), browsers: chromeBridgeBrowsers() }
}

/** 写原生主机清单并注册到 Chromium 家族与 Firefox（用户点“安装”时才调用）。 */
export async function installChromeBridgeHost(): Promise<ChromeBridgeInstallInfo> {
  // TODO(macos): 在 chromeBridgePlatform.ts 补完清单写入后，这里按 installMode 分支。
  if (!platformEnvironment().supported) {
    throw new Error('当前系统尚未接入桥接主机；macOS 接入点见 src/main/chromeBridgePlatform.ts 与 docs/browser-bridge-mac.md')
  }
  const { extensionPath, firefoxExtensionPath, hostPath } = chromeBridgeResourcePaths()
  const extensionId = await chromeBridgeExtensionId()
  await fs.access(hostPath).catch(() => { throw new Error(`缺少原生消息主机 ${chromeBridgeHostBinaryName()}`) })
  const manifest = {
    name: CHROME_BRIDGE_HOST_NAME,
    description: '投手 Chrome 桥原生消息主机',
    path: hostPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`]
  }
  const manifestPath = nativeManifestPath()
  await fs.mkdir(path.dirname(manifestPath), { recursive: true })
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  const firefoxManifest = {
    name: CHROME_BRIDGE_HOST_NAME,
    description: '投手 Chrome 桥原生消息主机（Firefox）',
    path: hostPath,
    type: 'stdio',
    allowed_extensions: [CHROME_BRIDGE_FIREFOX_ADDON_ID]
  }
  const firefoxPath = firefoxManifestPath()
  await fs.writeFile(firefoxPath, JSON.stringify(firefoxManifest, null, 2) + '\n')
  // 各浏览器的注册表键互相独立，并发写入，避免逐个 spawn reg.exe。
  await Promise.all([
    ...REGISTRY_KEYS(CHROME_BRIDGE_HOST_NAME).map(key => reg(['add', key, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'])),
    reg(['add', FIREFOX_REGISTRY_KEY(CHROME_BRIDGE_HOST_NAME), '/ve', '/t', 'REG_SZ', '/d', firefoxPath, '/f'])
  ])
  return { extensionPath, firefoxExtensionPath, extensionId, hostPath, manifestPath, firefoxManifestPath: firefoxPath, registered: true, connected: chromeBridgeConnected(), browsers: chromeBridgeBrowsers() }
}

export async function uninstallChromeBridgeHost(): Promise<void> {
  if (!isWindows) return
  await Promise.all([
    ...REGISTRY_KEYS(CHROME_BRIDGE_HOST_NAME).map(key => reg(['delete', key, '/f']).catch(() => undefined)),
    reg(['delete', FIREFOX_REGISTRY_KEY(CHROME_BRIDGE_HOST_NAME), '/f']).catch(() => undefined)
  ])
  await fs.rm(nativeManifestPath(), { force: true }).catch(() => undefined)
  await fs.rm(firefoxManifestPath(), { force: true }).catch(() => undefined)
}
