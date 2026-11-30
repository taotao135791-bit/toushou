import { EventEmitter } from 'node:events'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { WebContents } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chatMediaRange, convertChatVideoPreview, handleChatMediaRequest, inspectChatMedia } from '../chatMediaPreview'

vi.mock('electron', () => ({ app: {}, protocol: {} }))
vi.mock('../mediaTools', () => ({ mediaToolCommand: () => undefined }))

function createOwner(id: number) {
  return Object.assign(new EventEmitter(), { id, isDestroyed: () => false }) as unknown as WebContents
}

describe('local chat media grants', () => {
  let directory: string
  let owner: WebContents
  beforeEach(async () => {
    directory = await realpath(await mkdtemp(path.join(tmpdir(), 'toushou-chat-media-test-')))
    owner = createOwner(1)
  })
  afterEach(async () => {
    owner.emit('destroyed')
    await rm(directory, { recursive: true, force: true })
  })

  it('streams only a validated range of an authorized original and denies use after owner close', async () => {
    const target = path.join(directory, 'sample.mp4')
    const bytes = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7])
    await writeFile(target, bytes)
    const preview = await inspectChatMedia(target, owner)
    expect(preview).toMatchObject({ kind: 'video', playbackUrl: expect.stringMatching(/^toushou-media:\/\/attachment\/[a-f\d-]+$/) })
    const url = preview!.playbackUrl!
    const response = await handleChatMediaRequest(new Request(url, { headers: { range: 'bytes=2-4' } }))
    expect(response.status).toBe(206)
    expect(response.headers.get('Content-Type')).toBe('video/mp4')
    expect(response.headers.get('Content-Range')).toBe('bytes 2-4/8')
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes.subarray(2, 5))
    const head = await handleChatMediaRequest(new Request(url, { method: 'HEAD' }))
    expect(head.headers.get('Content-Length')).toBe(String(bytes.length))
    expect((await head.arrayBuffer()).byteLength).toBe(0)
    expect(await convertChatVideoPreview(url, createOwner(2))).toBeNull()
    owner.emit('destroyed')
    expect((await handleChatMediaRequest(new Request(url))).status).toBe(404)
  })

  it('refuses changed files and unsupported attachment formats', async () => {
    const target = path.join(directory, 'picture.png')
    await writeFile(target, 'first version')
    const preview = await inspectChatMedia(target, owner)
    expect(preview?.kind).toBe('image')
    await writeFile(target, 'modified picture dimensions')
    expect((await handleChatMediaRequest(new Request(preview!.playbackUrl!))).status).toBe(404)
    const text = path.join(directory, 'note.html')
    await writeFile(text, '<p>sample</p>')
    expect(await inspectChatMedia(text, owner)).toBeNull()
  })

  it('supports suffix and open-ended seek requests and rejects ambiguous ranges', () => {
    expect(chatMediaRange('bytes=-5', 120)).toEqual({ start: 115, end: 119 })
    expect(chatMediaRange('bytes=90-', 120)).toEqual({ start: 90, end: 119 })
    expect(chatMediaRange('bytes=90-170', 120)).toEqual({ start: 90, end: 119 })
    for (const value of ['bytes=0-1,20-40', 'bytes=9-2', 'bytes=120-', 'bytes=-0', 'bytes=-']) {
      expect(chatMediaRange(value, 120)).toBeNull()
    }
  })
})
