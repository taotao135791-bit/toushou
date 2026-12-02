import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), userData: '' }))
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: mocks.spawn
}))
vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => mocks.userData }
}))

import { verifyComputerUseStatus } from '../computerUse/driver'

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const resourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
let root: string

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'toushou-cu-driver-'))
  const resources = path.join(root, 'computer-use')
  mkdirSync(resources)
  writeFileSync(path.join(resources, 'cua-driver.exe'), '', { mode: 0o700 })
  mocks.userData = root
  mocks.spawn.mockReset()
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  Object.defineProperty(process, 'resourcesPath', { value: root, configurable: true })
})

afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  if (resourcesPath) Object.defineProperty(process, 'resourcesPath', resourcesPath)
  else Reflect.deleteProperty(process, 'resourcesPath')
  rmSync(root, { recursive: true, force: true })
})

type Request = { id?: number; method: string; params?: Record<string, unknown> }
type Reply = { result: object } | { error: { code: number; message: string } }
const toolList = { tools: [{ name: 'list_windows' }, { name: 'get_window_state' }] }

function mockDriver(replies: Record<string, Reply>) {
  const requests: Request[] = []
  const stdout = new EventEmitter()
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: { resume: vi.fn() },
    stdin: Object.assign(new EventEmitter(), {
      write(line: string) {
        const request = JSON.parse(line) as Request
        requests.push(request)
        if (request.id === undefined) return
        const reply = replies[request.method]
        queueMicrotask(() => stdout.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...reply }) + '\n')))
      },
      end: vi.fn()
    }),
    kill: vi.fn()
  })
  mocks.spawn.mockReturnValue(child)
  return { requests, child }
}

const initialized = { result: { protocolVersion: '2025-06-18', serverInfo: { version: '0.67.0' } } }

describe('Windows Computer Use diagnostics', () => {
  it.each([
    { structuredContent: { windows: [{ pid: 1, title: 'Synthetic title' }] } },
    { content: [{ type: 'text', text: '{"windows":[]}' }] }
  ])('verifies the scoped listing without probing capture or claiming permissions', async listing => {
    const { requests, child } = mockDriver({
      initialize: initialized,
      'tools/list': { result: toolList },
      'tools/call': { result: listing }
    })

    const status = await verifyComputerUseStatus()
    expect(status).toMatchObject({
      readiness: 'observation-ready',
      version: '0.67.0',
      windowsProbe: { driverResponding: true, windowEnumeration: 'verified' }
    })
    expect(status).not.toHaveProperty('accessibilityGranted')
    expect(status).not.toHaveProperty('screenRecordingGranted')
    expect(status).not.toHaveProperty('windows')
    expect(requests.map(request => request.method)).toEqual([
      'initialize', 'notifications/initialized', 'tools/list', 'tools/call'
    ])
    expect(requests[3].params).toEqual({ name: 'list_windows', arguments: { pid: process.pid } })
    expect(child.kill).toHaveBeenCalledOnce()
  })

  it('reports a responsive driver even when window enumeration fails', async () => {
    mockDriver({
      initialize: initialized,
      'tools/list': { result: toolList },
      'tools/call': { result: { isError: true, structuredContent: { windows: [] } } }
    })

    expect(await verifyComputerUseStatus()).toMatchObject({
      readiness: 'driver-unavailable',
      windowsProbe: { driverResponding: true, windowEnumeration: 'failed' }
    })
  })

  it('keeps observation unverified when the driver fails to initialize', async () => {
    const { requests } = mockDriver({
      initialize: { error: { code: -32000, message: 'Synthetic initialization failure' } }
    })

    expect(await verifyComputerUseStatus()).toMatchObject({
      readiness: 'driver-unavailable',
      windowsProbe: { driverResponding: false, windowEnumeration: 'unknown' }
    })
    expect(requests.map(request => request.method)).toEqual(['initialize'])
  })
})
