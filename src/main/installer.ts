import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, promises as fs } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { get } from 'node:https'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { OMP_TARGET_VERSION } from '../shared/ompRuntime'
import type { InstallStatus } from '../shared/types'

interface RuntimeAsset {
  name: string
  size: number
  sha256: string
}

const RELEASE_URL = `https://github.com/can1357/oh-my-pi/releases/download/v${OMP_TARGET_VERSION}/`
// GitHub API release digests from can1357/oh-my-pi/releases/tags/v19.3.0.
// Retain them in source so changing a remote asset cannot change what runs.
const RUNTIME_ASSETS: Readonly<Record<string, RuntimeAsset>> = {
  'darwin-arm64': { name: 'omp-darwin-arm64', size: 238214448, sha256: '4272ebfb50198999c5dce3789f431d680d7be53ca782abe3d08da8e186366d83' },
  'darwin-x64': { name: 'omp-darwin-x64', size: 251644576, sha256: '5ff95f2bda3798c1c2e341f2b201ca9d5a87a9a7b4085adfdad1c9a3b959301d' },
  'win32-arm64': { name: 'omp-windows-arm64.exe', size: 249509376, sha256: '99dab6672eacae43dbd8d37e47ec6ea424abf821a76b824995630fed6cf5b02f' },
  'win32-x64': { name: 'omp-windows-x64.exe', size: 267431936, sha256: 'b8361858a0232c01dd852e51ed2be313990b6b68cdf8253760cb9a78cd0c4931' },
  'linux-arm64': { name: 'omp-linux-arm64', size: 259771384, sha256: '4cd48a025a55673ea93d9d041697eed52d8805822a856b50b8e7d0261ed8a7a5' },
  'linux-x64': { name: 'omp-linux-x64', size: 309758128, sha256: '426c08121237d300912ae86359bc3d5c56feb52e0b8b2159d7ec782468faed96' }
}

const TRUSTED_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com'])
const DOWNLOAD_TIMEOUT = 10 * 60_000

export function isTrustedUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && TRUSTED_HOSTS.has(url.hostname)
  } catch { return false }
}

export function managedOmpPath(userData: string, platform = process.platform, arch = process.arch): string | null {
  const target = `${platform}-${arch}`
  if (!path.isAbsolute(userData) || !Object.hasOwn(RUNTIME_ASSETS, target)) return null
  return path.join(userData, 'omp-runtime', OMP_TARGET_VERSION, target, platform === 'win32' ? 'omp.exe' : 'omp')
}

function requestAsset(url: string, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    get(url, { signal }, resolve).once('error', reject)
  })
}

async function assetResponse(asset: RuntimeAsset, signal: AbortSignal): Promise<IncomingMessage> {
  let url = new URL(asset.name, RELEASE_URL).href
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (!isTrustedUrl(url)) throw new Error('Untrusted runtime download host.')
    const response = await requestAsset(url, signal)
    if (response.statusCode === 200) return response
    response.destroy()
    if (!response.statusCode || response.statusCode < 300 || response.statusCode >= 400 || !response.headers.location) {
      throw new Error(`Runtime download failed (HTTP ${response.statusCode ?? 'unknown'}).`)
    }
    url = new URL(response.headers.location, url).href
  }
  throw new Error('Runtime download exceeded the redirect limit.')
}

async function download(asset: RuntimeAsset, filename: string, report: (progress: number) => void): Promise<void> {
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT)
  const response = await assetResponse(asset, signal)
  if (response.headers['content-length'] !== undefined && Number(response.headers['content-length']) !== asset.size) {
    response.destroy()
    throw new Error('Runtime download size did not match the release.')
  }
  const hash = createHash('sha256')
  let received = 0
  let lastProgress = 0
  const verify = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length
      if (received > asset.size) { callback(new Error('Runtime download exceeded the release size.')); return }
      hash.update(chunk)
      const progress = Math.min(99, Math.floor(received * 100 / asset.size))
      if (progress > lastProgress) {
        lastProgress = progress
        report(progress)
      }
      callback(null, chunk)
    }
  })
  await pipeline(response, verify, createWriteStream(filename, { flags: 'wx', mode: 0o700 }), { signal })
  if (received !== asset.size || hash.digest('hex') !== asset.sha256) throw new Error('Runtime download integrity check failed.')
  report(100)
}

async function matchesInstalled(filename: string, asset: RuntimeAsset): Promise<boolean> {
  try {
    const stat = await fs.lstat(filename)
    if (!stat.isFile() || stat.size !== asset.size) return false
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(filename)) hash.update(chunk)
    return hash.digest('hex') === asset.sha256
  } catch { return false }
}

function verifyVersion(filename: string, sandbox: string): Promise<void> {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows'
  // A version probe needs no credentials, shell startup or user's OMP profile.
  const env: NodeJS.ProcessEnv = {
    PATH: process.platform === 'win32' ? path.join(systemRoot, 'System32') : '/usr/bin:/bin',
    ...(process.platform === 'win32' && { SystemRoot: systemRoot, WINDIR: systemRoot }),
    HOME: sandbox, USERPROFILE: sandbox, APPDATA: sandbox, LOCALAPPDATA: sandbox,
    TMPDIR: sandbox, TMP: sandbox, TEMP: sandbox,
    XDG_CONFIG_HOME: sandbox, XDG_CACHE_HOME: sandbox, XDG_DATA_HOME: sandbox,
    PI_CODING_AGENT_DIR: sandbox, OMP_CODING_AGENT_DIR: sandbox,
    NO_COLOR: '1'
  }
  return new Promise((resolve, reject) => {
    execFile(filename, ['--version'], { cwd: sandbox, env, timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 8192, windowsHide: true }, (error, stdout) => {
      if (error || stdout.trim() !== `omp/${OMP_TARGET_VERSION}`) {
        reject(new Error(`Downloaded runtime could not verify OMP ${OMP_TARGET_VERSION}.`))
        return
      }
      resolve()
    })
  })
}

type StatusListener = (status: InstallStatus) => void

function notify(listener: StatusListener, status: InstallStatus): void {
  try { listener(status) } catch { /* The initiating window may have closed. */ }
}

async function installRuntime(onStatus: StatusListener, target: string, asset: RuntimeAsset): Promise<boolean> {
  let staging: string | undefined
  try {
    onStatus({ type: 'installing', stage: 'checking', message: `Checking OMP ${OMP_TARGET_VERSION}…` })
    const directory = path.dirname(target)
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    staging = await fs.mkdtemp(path.join(directory, '.stage-'))
    const sandbox = path.join(staging, 'profile')
    await fs.mkdir(sandbox, { mode: 0o700 })
    if (await matchesInstalled(target, asset)) {
      if (process.platform !== 'win32') await fs.chmod(target, 0o700)
      await verifyVersion(target, sandbox)
    } else {
      const staged = path.join(staging, path.basename(target))
      const report = (progress: number) => onStatus({ type: 'downloading', progress, message: `Downloading OMP ${OMP_TARGET_VERSION}… ${progress}%` })
      report(0)
      await download(asset, staged, report)
      onStatus({ type: 'installing', stage: 'verifying', message: `Verifying OMP ${OMP_TARGET_VERSION}…` })
      if (process.platform !== 'win32') await fs.chmod(staged, 0o700)
      await verifyVersion(staged, sandbox)
      // Stage and final file share a volume. Move only after verification, with
      // the actual .exe suffix already in place for native Windows execution.
      await fs.rename(staged, target)
    }
    onStatus({ type: 'success' })
    return true
  } catch (error) {
    onStatus({ type: 'error', message: error instanceof Error ? error.message : 'Runtime installation failed.' })
    return false
  } finally {
    if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined)
  }
}

interface InstallJob { listeners: Set<StatusListener>; promise: Promise<boolean>; status?: InstallStatus }
const active = new Map<string, InstallJob>()

export function installOmp(onStatus: StatusListener, userData: string): Promise<boolean> {
  const target = managedOmpPath(userData)
  if (!target) {
    notify(onStatus, { type: 'error', message: 'This platform is not supported by the managed OMP installer.' })
    return Promise.resolve(false)
  }
  const existing = active.get(target)
  if (existing) {
    existing.listeners.add(onStatus)
    if (existing.status) notify(onStatus, existing.status)
    return existing.promise
  }
  const asset = RUNTIME_ASSETS[`${process.platform}-${process.arch}`]
  const listeners = new Set([onStatus])
  const defer = () => installRuntime(status => {
    job.status = status
    for (const listener of listeners) notify(listener, status)
  }, target, asset)
  const job: InstallJob = { listeners, promise: Promise.resolve().then(defer).finally(() => active.delete(target)) }
  active.set(target, job)
  return job.promise
}
