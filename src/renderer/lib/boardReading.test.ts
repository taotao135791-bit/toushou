import { describe, expect, it } from 'vitest'
import { deriveBoardReadingPhase, type BoardReadingLaunch, type BoardReadingMessageLike } from './boardReading'

describe('deriveBoardReadingPhase', () => {
  const prompt = '请读取示例账户近7天的消耗。'
  const launch: BoardReadingLaunch = { sessionId: 's1', prompt, startedAt: 1 }

  const userMsg = (overrides: Partial<BoardReadingMessageLike> = {}): BoardReadingMessageLike => ({
    role: 'user',
    kind: 'prompt',
    content: prompt,
    ...overrides
  })

  it('returns null without a launch', () => {
    expect(deriveBoardReadingPhase(null, [], false)).toBeNull()
  })

  it('is pending until the prompt lands in the transcript', () => {
    expect(deriveBoardReadingPhase(launch, undefined, false)).toBe('pending')
    expect(deriveBoardReadingPhase(launch, [], false)).toBe('pending')
    expect(deriveBoardReadingPhase(launch, [userMsg({ content: '别的消息' })], false)).toBe('pending')
  })

  it('is reading while the session is busy after the message landed', () => {
    expect(deriveBoardReadingPhase(launch, [userMsg()], true)).toBe('reading')
  })

  it('is done once the turn ends with the message un-flagged', () => {
    expect(deriveBoardReadingPhase(launch, [userMsg()], false)).toBe('done')
  })

  it('is failed when the launched message is flagged', () => {
    expect(deriveBoardReadingPhase(launch, [userMsg({ failed: true })], false)).toBe('failed')
  })

  it('ignores steer messages when matching the launch prompt', () => {
    expect(deriveBoardReadingPhase(launch, [userMsg({ kind: 'steer' })], true)).toBe('pending')
  })
})
