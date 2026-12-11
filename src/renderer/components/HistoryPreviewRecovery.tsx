import { useEffect, useRef, useState } from 'react'
import { CircleAlert, Loader2 } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { parseModelSelector } from '@shared/modelSelector'
import { useT, type I18nKey } from '../i18n'
import { historyResumeError } from '../lib/historyPreview'
import { finishHistoryResume } from '../lib/historyResume'
import { beginNavigationIntent, isCurrentNavigationIntent } from '../lib/navigationIntent'
import { useAppStore } from '../store'

const button = 'focus-ring rounded-md border border-line px-2.5 py-1 font-medium text-cream hover:bg-overlay disabled:opacity-50'

export default function HistoryPreviewRecovery({ previewId, preview }: {
  previewId: string
  preview: { uuid: string; cwd: string; title: string }
}) {
  const t = useT()
  const navigate = useNavigate()
  const models = useAppStore(state => state.runtimeModels)
  const pendingModel = useAppStore(state => state.pendingModel)
  const defaultModel = useAppStore(state => state.runtimeOverview?.modelState?.defaultModel)
  const [selection, setSelection] = useState('')
  const [loadingModels, setLoadingModels] = useState(false)
  const [recovering, setRecovering] = useState(false)
  const [error, setError] = useState<I18nKey | null>(null)
  const recoveryStarted = useRef(false)
  const modelLoad = useRef(0)
  const fallback = [pendingModel, defaultModel].map(value => parseModelSelector(value ?? '')?.modelSelector)
    .find(selector => selector && models.some(model => model.selector === selector))
  const selector = selection || fallback || (models.length === 1 ? models[0].selector : '')
  const available = models.some(model => model.selector === selector)

  async function refreshModels() {
    const request = ++modelLoad.current
    setLoadingModels(true)
    try { await useAppStore.getState().loadRuntimeModels() }
    finally { if (request === modelLoad.current) setLoadingModels(false) }
  }

  useEffect(() => { void refreshModels() }, [])

  async function recover() {
    if (!available || recoveryStarted.current) return
    recoveryStarted.current = true
    setRecovering(true)
    setError(null)
    const intent = beginNavigationIntent()
    const stillSelected = () => isCurrentNavigationIntent(intent) && useAppStore.getState().currentSessionId === previewId
    try {
      const initial = useAppStore.getState()
      const workspace = initial.currentWorkspace
      if (!workspace || workspace.realPath !== preview.cwd) {
        if (stillSelected()) setError('sidebar.projectNotAdded')
        return
      }
      // Reuse the capability that successfully opened this preview. Main
      // revalidates it against the current workspace and original journal.
      const historyId = previewId.slice('preview:'.length)
      let result = await window.electronAPI.resumeSession(workspace.id, historyId, selector)
      if (!result && stillSelected()) {
        // A refresh can renew the opaque id independently of the preview.
        const candidates = (await window.electronAPI.listSessionHistory(workspace.id))
          .filter(row => row.uuid === preview.uuid)
        if (!stillSelected()) return
        if (useAppStore.getState().currentWorkspace?.id !== workspace.id) {
          setError('sidebar.projectNotAdded')
          return
        }
        const source = candidates.find(row => row.id === historyId) ??
          (candidates.length === 1 ? candidates[0] : undefined)
        if (source) result = await window.electronAPI.resumeSession(workspace.id, source.id, selector)
      }
      const state = useAppStore.getState()
      if (!result || 'error' in result) {
        if (stillSelected()) setError(result ? historyResumeError(result.error) : 'chat.previewSourceUnavailable')
        return
      }
      const { session, messages, historicalAgents } = result
      const selected = finishHistoryResume(workspace, {
        save: () => {
          state.addSession({ ...session, title: session.title || preview.title }, false)
          state.setMessages(session.id, messages)
          state.applyHistoricalAgents(session.id, historicalAgents ?? [])
        },
        currentWorkspace: () => stillSelected() ? useAppStore.getState().currentWorkspace : null,
        select: () => {
          state.setCurrentSessionId(session.id, intent)
          state.clearSessionPreview(previewId)
        }
      })
      const latest = useAppStore.getState()
      if (!selected && latest.currentSessionId !== previewId && latest.sessionPreviews[previewId] === preview) state.clearSessionPreview(previewId)
      void state.loadAllHistorySessions()
      void state.loadHistorySessions(latest.currentWorkspace?.id ?? null, { refresh: true })
    } catch {
      if (stillSelected()) setError('history.restoreFailed')
    } finally {
      recoveryStarted.current = false
      setRecovering(false)
    }
  }

  return <div className="mx-auto max-w-[760px] space-y-2 px-6 pb-3 text-[12px] text-cream-dim">
    <div className="flex items-center gap-2" role="status">
      {recovering ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <CircleAlert size={13} className="text-amber-600" aria-hidden="true" />}
      {t(recovering ? 'recovery.recovering' : 'chat.previewFailed')}
    </div>
    <div className="flex flex-wrap items-center gap-2">
      {!!models.length && <>
        <select aria-label={t('recovery.chooseModel')} value={available ? selector : ''}
          disabled={recovering} onChange={event => { setSelection(event.target.value); setError(null) }}
          className="focus-ring max-w-full rounded-md border border-line bg-ink-850 px-2 py-1 text-cream">
          <option value="" disabled>{t('recovery.chooseModel')}</option>
          {models.map(model => <option key={model.selector} value={model.selector}>{model.name || model.id} · {model.provider}</option>)}
        </select>
        <button type="button" className={button} disabled={!available || recovering} onClick={() => void recover()}>
          {t('chat.previewRecoverWithModel')}
        </button>
      </>}
      {!models.length && !loadingModels && <button type="button" className={button} onClick={() => navigate('/settings')}>{t('recovery.configureModels')}</button>}
      {(!models.length || error === 'chat.previewModelUnavailable') && (
        <button type="button" className={button} disabled={loadingModels || recovering} onClick={() => void refreshModels()}>
          {t('recovery.reloadModels')}
        </button>
      )}
    </div>
    {!models.length && <p role="status">{t(loadingModels ? 'recovery.loadingModels' : 'recovery.noModels')}</p>}
    {error && <p role="alert" className="text-red-500">{t(error)}</p>}
  </div>
}
