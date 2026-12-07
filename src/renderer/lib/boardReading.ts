/** Lifecycle of one launch, derived from store state — never a timer. */
export type BoardReadingPhase =
  | 'pending' /* session created, prompt not yet visible in the transcript */
  | 'reading' /* user message landed and the session is busy */
  | 'done' /* turn finished; cards (if any) wait in chat for Apply */
  | 'failed' /* send failed — the message is flagged or nothing landed */

export interface BoardReadingLaunch {
  sessionId: string
  prompt: string
  startedAt: number
}

export interface BoardReadingMessageLike {
  role: 'user' | 'assistant' | 'system'
  kind?: 'prompt' | 'steer'
  content: string
  failed?: boolean
}

/**
 * Project a launch into a UI phase from the SAME store slices the chat uses:
 * the optimistic user bubble (messages) and the busy map. "Sent" therefore
 * means the message actually landed in the transcript un-flagged — setting a
 * prefill alone never reports success.
 */
export function deriveBoardReadingPhase(
  launch: BoardReadingLaunch | null | undefined,
  messages: BoardReadingMessageLike[] | undefined,
  busy: boolean | undefined
): BoardReadingPhase | null {
  if (!launch) return null
  const sent = (messages ?? []).some(
    (m) => m.role === 'user' && m.kind !== 'steer' && m.content === launch.prompt
  )
  const failed = (messages ?? []).some(
    (m) => m.role === 'user' && m.kind !== 'steer' && m.content === launch.prompt && m.failed === true
  )
  if (failed) return 'failed'
  if (!sent) return 'pending'
  return busy ? 'reading' : 'done'
}
