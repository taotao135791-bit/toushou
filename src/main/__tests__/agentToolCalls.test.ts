import { describe, expect, it } from 'vitest'
import { hasAgentToolCalls, noteAgentToolCall, peekAgentToolCall, resetAgentToolCalls, waitAgentToolCall } from '../agentToolCalls'

describe('agent tool call ledger', () => {
  it('records calls with their run epoch and drops them on reset', () => {
    noteAgentToolCall('session-a', 'call-1', 'computer_click', 7)
    expect(peekAgentToolCall('session-a', 'call-1')).toMatchObject({ tool: 'computer_click', epoch: 7 })
    expect(hasAgentToolCalls('session-a')).toBe(true)
    resetAgentToolCalls('session-a')
    expect(hasAgentToolCalls('session-a')).toBe(false)
    expect(peekAgentToolCall('session-a', 'call-1')).toBeNull()
  })

  it('resolves a bounded wait when the runtime event arrives after the HTTP request', async () => {
    const waiting = waitAgentToolCall('session-b', 'call-2', 1_000)
    noteAgentToolCall('session-b', 'call-2', 'computer_inspect_window', 3)
    await expect(waiting).resolves.toMatchObject({ tool: 'computer_inspect_window', epoch: 3 })
    resetAgentToolCalls('session-b')
  })

  it('returns null on timeout and on reset — never guesses ownership', async () => {
    await expect(waitAgentToolCall('session-c', 'missing', 20)).resolves.toBeNull()
    const waiting = waitAgentToolCall('session-c', 'call-3', 1_000)
    resetAgentToolCalls('session-c')
    await expect(waiting).resolves.toBeNull()
  })
})
