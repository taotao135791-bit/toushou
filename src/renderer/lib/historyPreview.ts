import type { HistorySessionDescriptor, WorkspaceGrant } from '@shared/types'
import type { I18nKey } from '../i18n'
import { useAppStore } from '../store'
import { currentNavigationIntent, isCurrentNavigationIntent } from './navigationIntent'

export async function showHistoryPreview(
  info: HistorySessionDescriptor,
  grant: WorkspaceGrant,
  intent: number,
  navigateToPreview: () => void
): Promise<string | undefined> {
  try {
    const peek = await window.electronAPI.peekSession(grant.id, info.id)
    if (!peek?.ok || !isCurrentNavigationIntent(intent)) return
    const id = `preview:${info.id}`
    const store = useAppStore.getState()
    store.setMessages(id, peek.messages)
    store.setSessionPreview(id, { title: info.title, cwd: grant.realPath, uuid: info.uuid, failed: false, intent })
    store.setCurrentSessionId(id, intent)
    navigateToPreview()
    return id
  } catch {
    // Preview is best-effort. Runtime resume can still open the conversation.
    return undefined
  }
}

export function markHistoryPreviewFailed(id: string | undefined, intent: number): void {
  if (!id || !isCurrentNavigationIntent(intent)) return
  const store = useAppStore.getState()
  const preview = store.sessionPreviews[id]
  if (preview && store.currentSessionId === id) store.setSessionPreview(id, { ...preview, failed: true })
}

export function discardStaleHistoryPreview(id: string | undefined, intent: number): void {
  if (!id || isCurrentNavigationIntent(intent)) return
  const store = useAppStore.getState()
  if (store.sessionPreviews[id]?.intent !== intent) return
  if (store.currentSessionId === id) store.setCurrentSessionId(null, currentNavigationIntent())
  store.clearSessionPreview(id)
}

export function historyResumeError(error: string | undefined): I18nKey {
  if (error === 'transcript_unavailable') return 'history.transcriptUnavailable'
  if (error === 'recovery_model_unavailable') return 'chat.previewModelUnavailable'
  if (error === 'saved_model_unavailable') return 'chat.previewSavedModelUnavailable'
  if (error === 'workspace_path_too_long') return 'chat.previewWorkspacePathTooLong'
  if (error === 'recovery_copy_failed') return 'chat.previewCopyFailed'
  return 'history.restoreFailed'
}
