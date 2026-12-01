/**
 * Main-side ledger of live agent tool calls (runtime toolCallId → run epoch).
 *
 * Tool bridges use it to prove that an incoming action belongs to a tool call
 * the runtime actually started in the CURRENT run, instead of trusting model
 * input or "the session happens to be active". Entries are cleared when a run
 * ends, so a late HTTP request from an old call can never borrow the next
 * run's authority.
 *
 * The ledger is deliberately transport-agnostic: both the computer-use bridge
 * and the in-app browser bridge consume it, and it imports nothing from
 * Electron or the OMP session layer (unit-testable in isolation).
 */
export interface AgentToolCall {
  tool: string
  /** Monotonic Computer Use run epoch recorded when the call started. */
  epoch: number
  at: number
}

const MAX_CALLS_PER_SESSION = 256
const calls = new Map<string, Map<string, AgentToolCall>>()
const waiters = new Map<string, Map<string, Set<(entry: AgentToolCall | null) => void>>>()

function sessionCalls(sessionId: string): Map<string, AgentToolCall> {
  let ledger = calls.get(sessionId)
  if (!ledger) {
    ledger = new Map()
    calls.set(sessionId, ledger)
  }
  return ledger
}

/** Record one runtime-started tool call. Bounded per session (oldest dropped). */
export function noteAgentToolCall(sessionId: string, callId: string, tool: string, epoch: number): void {
  if (!sessionId || !callId) return
  const ledger = sessionCalls(sessionId)
  ledger.set(callId, { tool, epoch, at: Date.now() })
  if (ledger.size > MAX_CALLS_PER_SESSION) {
    const oldest = ledger.keys().next().value
    if (oldest !== undefined) ledger.delete(oldest)
  }
  const pending = waiters.get(sessionId)?.get(callId)
  if (pending) {
    waiters.get(sessionId)?.delete(callId)
    for (const finish of pending) finish(ledger.get(callId) ?? null)
  }
}

/**
 * Wait for a specific call to appear (bounded), covering the race between the
 * runtime's tool_execution_start event and the tool's own HTTP request.
 * Resolves null on timeout — callers must refuse the action, never guess.
 */
export function waitAgentToolCall(sessionId: string, callId: string, timeoutMs = 3_000): Promise<AgentToolCall | null> {
  const existing = calls.get(sessionId)?.get(callId)
  if (existing) return Promise.resolve(existing)
  return new Promise(resolve => {
    let byCall = waiters.get(sessionId)
    if (!byCall) {
      byCall = new Map()
      waiters.set(sessionId, byCall)
    }
    let set = byCall.get(callId)
    if (!set) {
      set = new Set()
      byCall.set(callId, set)
    }
    let settled = false
    const finish = (entry: AgentToolCall | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      set?.delete(finish)
      if (set && set.size === 0) byCall?.delete(callId)
      if (byCall && byCall.size === 0) waiters.delete(sessionId)
      resolve(entry)
    }
    const timer = setTimeout(() => finish(calls.get(sessionId)?.get(callId) ?? null), Math.max(0, timeoutMs))
    set.add(finish)
  })
}

/** Synchronous peek (diagnostics and tests). */
export function peekAgentToolCall(sessionId: string, callId: string): AgentToolCall | null {
  return calls.get(sessionId)?.get(callId) ?? null
}

/** True when this session has at least one recorded live tool call. */
export function hasAgentToolCalls(sessionId: string): boolean {
  return (calls.get(sessionId)?.size ?? 0) > 0
}

/** Drop every recorded call and resolve every waiter with null. */
export function resetAgentToolCalls(sessionId: string): void {
  calls.delete(sessionId)
  const byCall = waiters.get(sessionId)
  waiters.delete(sessionId)
  if (!byCall) return
  for (const set of byCall.values()) for (const finish of set) finish(null)
}
