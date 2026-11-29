import { ChatMessage } from '../shared/types'
import { getSession, getSessionMessages } from './omp'
import { isSessionFilePath } from './sessionHistory'
import { readSessionFileTranscript } from './sessionTranscriptFile'

export { readSessionFileTranscript } from './sessionTranscriptFile'

/** Bounded, control-char-free session id (mirrors the IPC id guard in ipc.ts). */
function isSafeSessionId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 512 &&
    // eslint-disable-next-line no-control-regex
    !/[\x00-\x1f\x7f]/.test(value)
  )
}

/** Read the live transcript, falling back to its authorized journal when the runtime has no messages. */
export async function readSessionTranscript(sessionId: unknown): Promise<ChatMessage[] | null> {
  if (!isSafeSessionId(sessionId)) return null
  const session = getSession(sessionId)
  if (!session) return null
  const live = await getSessionMessages(sessionId)
  if (live?.length) return live

  // A resumed session can report its future journal before writing it.
  // Try the current journal first, then the journal it resumed from.
  for (const journal of new Set([session.sessionFile, session.resumeFrom])) {
    if (!journal || !isSessionFilePath(journal)) continue
    const stored = await readSessionFileTranscript(journal)
    if (stored?.length) return stored
  }
  return live
}
