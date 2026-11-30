import { EventEmitter } from 'node:events'
import { promises as fs } from 'node:fs'
import { get } from 'node:https'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { OMP_TARGET_VERSION } from '../../shared/ompRuntime'
import { installOmp, isTrustedUrl, managedOmpPath } from '../installer'

vi.mock('node:https', () => ({ get: vi.fn() }))

const folders: string[] = []
afterEach(async () => {
  vi.mocked(get).mockReset()
  await Promise.all(folders.splice(0).map(folder => fs.rm(folder, { recursive: true, force: true })))
})

describe('installer trust boundary', () => {
  it('accepts only GitHub hosts used by release binaries', () => {
    expect(isTrustedUrl(`https://github.com/can1357/oh-my-pi/releases/download/v${OMP_TARGET_VERSION}/omp-darwin-arm64`)).toBe(true)
    expect(isTrustedUrl('https://release-assets.githubusercontent.com/x/y')).toBe(true)
    expect(isTrustedUrl('https://github-releases.githubusercontent.com/x/y')).toBe(true)
    expect(isTrustedUrl('https://omp.sh/install')).toBe(false)
    expect(isTrustedUrl('https://raw.githubusercontent.com/can1357/oh-my-pi/main/install.sh')).toBe(false)
  })

  it('rejects non-https schemes', () => {
    expect(isTrustedUrl('http://github.com/')).toBe(false)
    expect(isTrustedUrl('file:///etc/passwd')).toBe(false)
  })

  it('rejects untrusted hosts', () => {
    expect(isTrustedUrl('https://evil.example.com/install.sh')).toBe(false)
    expect(isTrustedUrl('https://omp.sh.evil.com/install')).toBe(false)
    expect(isTrustedUrl('https://notgithub.com/x')).toBe(false)
    expect(isTrustedUrl('https://release-assets.githubusercontent.com.evil.example/x')).toBe(false)
    expect(isTrustedUrl('https://gist.githubusercontent.com/example')).toBe(false)
    expect(isTrustedUrl('https://name@github.com/x')).toBe(false)
    expect(isTrustedUrl('https://github.com:8080/x')).toBe(false)
  })

  it('rejects malformed URLs', () => {
    expect(isTrustedUrl('not a url')).toBe(false)
  })

  it('keeps the pinned launcher in an architecture-specific app directory', () => {
    const data = path.join(tmpdir(), 'user data')
    expect(managedOmpPath(data, 'darwin', 'arm64')).toBe(path.join(data, 'omp-runtime', OMP_TARGET_VERSION, 'darwin-arm64', 'omp'))
    expect(managedOmpPath(data, 'darwin', 'x64')).toBe(path.join(data, 'omp-runtime', OMP_TARGET_VERSION, 'darwin-x64', 'omp'))
    expect(managedOmpPath(data, 'win32', 'x64')).toBe(path.join(data, 'omp-runtime', OMP_TARGET_VERSION, 'win32-x64', 'omp.exe'))
    expect(managedOmpPath(data, 'win32', 'ia32')).toBeNull()
    expect(managedOmpPath('relative', 'darwin', 'arm64')).toBeNull()
  })

  it('shares install progress, rejects an untrusted redirect, and cleans failed retries without replacing the current file', async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'omp-install-trust-'))
    folders.push(directory)
    const target = managedOmpPath(directory)!
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, 'existing launcher')
    const respond = (statusCode: number, headers: Record<string, string>, data?: Buffer) => {
      vi.mocked(get).mockImplementationOnce(((...args: unknown[]) => {
        const response = Object.assign(new PassThrough(), { statusCode, headers })
        queueMicrotask(() => {
          const accept = args[2] as (response: PassThrough) => void
          accept(response)
          response.end(data)
        })
        return new EventEmitter()
      }) as typeof get)
    }
    respond(302, { location: 'https://evil.example/omp' })
    const first = vi.fn(), second = vi.fn()
    const job = installOmp(first, directory)
    expect(installOmp(second, directory)).toBe(job)
    await expect(job).resolves.toBe(false)
    expect(get).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledWith(expect.stringContaining(`/can1357/oh-my-pi/releases/download/v${OMP_TARGET_VERSION}/omp-`),
      { signal: expect.any(AbortSignal) }, expect.any(Function))
    expect(first.mock.calls).toEqual(second.mock.calls)
    expect(second).toHaveBeenLastCalledWith({ type: 'error', message: expect.stringContaining('Untrusted') })

    respond(200, {}, Buffer.from('interrupted release bytes'))
    await expect(installOmp(second, directory)).resolves.toBe(false)
    expect(get).toHaveBeenCalledTimes(2)
    expect(second).toHaveBeenLastCalledWith({ type: 'error', message: expect.stringContaining('integrity') })
    expect(await fs.readdir(path.dirname(target))).toEqual([path.basename(target)])
    expect(await fs.readFile(target, 'utf8')).toBe('existing launcher')
  })
})
