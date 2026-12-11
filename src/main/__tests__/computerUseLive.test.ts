import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WebContents } from 'electron'
import {
  beginRun,
  bindWindow,
  endRun,
  handoff,
  inputAllowed,
  noteCursor,
  peekState,
  setPreviewVisible,
  stateForTest,
  stopSession
} from '../computerUse/live'

function owner(): WebContents & { send: ReturnType<typeof vi.fn> } {
  return { id: 42, isDestroyed: () => false, send: vi.fn() } as unknown as WebContents & { send: ReturnType<typeof vi.fn> }
}

describe('computer use live surface', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('maps a cursor from the action capture space into the preview frame', async () => {
    const surface = owner()
    beginRun('session-live', 4, surface)
    bindWindow('session-live', 4, { kind: 'window', appName: 'Fixture', title: 'Fixture window' }, async () => ({
      frame: { data: 'ZnJhbWU=', width: 100, height: 50 }
    }))
    // Frames are captured only while the preview surface is on screen.
    setPreviewVisible(surface, true)
    await new Promise((resolve) => setTimeout(resolve, 20))

    const frameState = stateForTest('session-live')
    expect(frameState?.preview).toMatchObject({ data: 'ZnJhbWU=', width: 100, height: 50, live: true })
    expect(surface.send).toHaveBeenCalled()

    noteCursor('session-live', 4, {
      action: 'click', phase: 'dispatched', x: 40, y: 25, base: { width: 200, height: 100 }
    })
    expect(stateForTest('session-live')?.cursor).toMatchObject({
      action: 'click', phase: 'dispatched', x: 20, y: 12.5
    })
    expect(stateForTest('session-live')?.cursor?.positionUnavailable).toBeUndefined()
    stopSession('session-live')
  })

  it('never publishes a frame captured for a previous target', async () => {
    const surface = owner()
    beginRun('live-rebind', 1, surface)
    setPreviewVisible(surface, true)
    let release!: (value: { frame: { data: string; width: number; height: number } }) => void
    bindWindow('live-rebind', 1, { kind: 'window', appName: 'A', title: 'A' },
      () => new Promise((resolve) => { release = resolve }))
    bindWindow('live-rebind', 1, { kind: 'window', appName: 'B', title: 'B' },
      () => new Promise(() => undefined))
    release({ frame: { data: 'QUFBQQ==', width: 10, height: 10 } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(stateForTest('live-rebind')?.preview.data).toBeUndefined()
    stopSession('live-rebind')
  })

  it('recovers the current sequence for the owning window without swallowing the next stop', () => {
    const surface = owner()
    const sessionId = 'live-recovery'
    beginRun(sessionId, 1, surface)
    handoff(sessionId, 1, 'Complete sign-in')
    const recovered = peekState(sessionId, surface)
    expect(peekState(sessionId, owner())).toBeNull()

    endRun(sessionId, 1, 'stopped')
    expect(surface.send).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({
      phase: 'stopped',
      seq: recovered!.seq + 1
    }))
    stopSession(sessionId)
  })

  it.each(['handoff', 'stop'] as const)('discards a preview that completes after %s', async (transition) => {
    vi.useFakeTimers()
    const surface = owner()
    const sessionId = 'live-frozen'
    beginRun(sessionId, 1, surface)
    setPreviewVisible(surface, true)
    let deliver!: (frame: { frame: { data: string; width: number; height: number } }) => void
    const target = { kind: 'window' as const, appName: 'Fixture', title: 'Fixture window' }
    const initial = { frame: { data: 'Zmlyc3Q=', width: 100, height: 50 } }
    const capture = vi.fn()
      .mockResolvedValueOnce(initial)
      .mockImplementation(() => new Promise(resolve => { deliver = resolve }))
    bindWindow(sessionId, 1, target, capture)
    await vi.advanceTimersByTimeAsync(1000)
    expect(capture).toHaveBeenCalledTimes(2)

    if (transition === 'handoff') handoff(sessionId, 1, 'Complete sign-in')
    else endRun(sessionId, 1, 'stopped')
    const stopped = peekState(sessionId)
    deliver({ frame: { data: 'bGF0ZQ==', width: 100, height: 50 } })
    await vi.advanceTimersByTimeAsync(5000)
    expect(peekState(sessionId)).toEqual(stopped)
    expect(stopped?.preview).toMatchObject({ data: initial.frame.data, live: false })
    expect(capture).toHaveBeenCalledTimes(2)
    stopSession(sessionId)
  })

  it('keeps the last frame and explains why the target stopped producing frames', async () => {
    vi.useFakeTimers()
    const surface = owner()
    const sessionId = 'live-target-closed'
    beginRun(sessionId, 1, surface)
    setPreviewVisible(surface, true)
    const capture = vi.fn()
      .mockResolvedValueOnce({ frame: { data: 'ZnJhbWU=', width: 100, height: 50 } })
      .mockResolvedValue({ unavailable: '目标窗口已关闭' })
    bindWindow(sessionId, 1, { kind: 'window', appName: 'Fixture', title: 'Fixture window' }, capture)
    await vi.advanceTimersByTimeAsync(5000)
    expect(stateForTest(sessionId)?.preview).toMatchObject({
      data: 'ZnJhbWU=', live: false, unavailable: '目标窗口已关闭'
    })
    expect(capture).toHaveBeenCalledTimes(2)
    stopSession(sessionId)
  })

  it('reports an unavailable cursor position instead of guessing coordinates', () => {
    const surface = owner()
    beginRun('session-live-2', 1, surface)
    noteCursor('session-live-2', 1, { action: 'scroll', phase: 'dispatched' })
    expect(stateForTest('session-live-2')?.cursor).toMatchObject({
      action: 'scroll', positionUnavailable: true, phase: 'unavailable'
    })
    stopSession('session-live-2')
  })

  it('hands control off, refuses input, and reopens on a fresh epoch only', () => {
    const surface = owner()
    beginRun('session-live-3', 1, surface)
    expect(inputAllowed('session-live-3')).toBe(true)
    handoff('session-live-3', 1, '请完成登录')
    expect(inputAllowed('session-live-3')).toBe(false)
    expect(stateForTest('session-live-3')).toMatchObject({
      phase: 'handed_off',
      handoff: { reason: '请完成登录', canContinue: true }
    })

    // A late event from the previous epoch cannot revive or overwrite state.
    endRun('session-live-3', 1, 'stopped')
    handoff('session-live-3', 99, 'ignored')
    expect(stateForTest('session-live-3')?.phase).toBe('stopped')

    beginRun('session-live-3', 2, surface)
    expect(inputAllowed('session-live-3')).toBe(true)
    expect(stateForTest('session-live-3')).toMatchObject({ runEpoch: 2, phase: 'observing', target: null })
    stopSession('session-live-3')
  })
})
