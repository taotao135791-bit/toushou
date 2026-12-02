import { useEffect, useState } from 'react'
import { Loader2, Monitor, Play, Square } from 'lucide-react'
import { useAppStore } from '../store'
import { useT } from '../i18n'

/**
 * Session-level Computer Use execution row: the verified target, the live
 * phase, and the stop / continue / view-screen entries. Rendered once above
 * the composer (not per transcript turn), so a long run has exactly one
 * authoritative indicator and stale runs cannot leave duplicates behind.
 */
export default function ComputerUseRow({ sessionId, onStop }: { sessionId: string | null; onStop: () => void }) {
  const t = useT()
  const state = useAppStore((s) => (sessionId ? s.computerUseStates[sessionId] : undefined))
  const busy = useAppStore(s => Boolean(sessionId && s.busy[sessionId]))
  const setWorkspacePanel = useAppStore((s) => s.setWorkspacePanel)
  const [continuing, setContinuing] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  // Re-subscribe recovery: a renderer reload/navigation loses the pushed
  // state, so ask Main for the current one once per session. Store ordering
  // (epoch + seq) keeps an older answer from overwriting newer pushes.
  useEffect(() => {
    if (!sessionId) return
    let live = true
    // Optional call: older renderer harnesses stub a subset of the preload
    // API; a missing recovery method must never crash the chat.
    const readState = (window.electronAPI as {
      getComputerUseState?: (id: string) => Promise<import('@shared/types').ComputerUseState | null>
    }).getComputerUseState
    void readState?.(sessionId)?.then((state) => {
      if (live && state) useAppStore.getState().applyComputerUseEvent(state)
    }).catch(() => undefined)
    return () => { live = false }
  }, [sessionId])

  if (!sessionId || !state) return null
  const active = state.phase === 'observing' || state.phase === 'acting'
  const handedOff = state.phase === 'handed_off'
  if (!active && !handedOff) return null
  // A run that exists but has not bound any target is just the bridge being
  // ready for a normal chat turn — never present that as computer control.
  if (!state.target && active) return null

  const target = state.target
  const appLabel = target
    ? target.kind === 'browser'
      ? t('computerUse.target.browser')
      : target.appName
    : null
  const title = target ? t('computerUse.target.controlling', { app: [appLabel, target.title].filter(Boolean).join(' · ') }) : t('computerUse.target.preparing')

  const openSurface = () => {
    if (target?.kind === 'browser') setWorkspacePanel({ kind: 'browser' })
    else setWorkspacePanel({ kind: 'computer' })
  }

  const stop = () => {
    setNotice(null)
    onStop()
  }

  const continueRun = async () => {
    setContinuing(true)
    setNotice(null)
    try {
      const result = await window.electronAPI.continueComputerUse(sessionId, state.runEpoch)
      if (!result.ok) setNotice(t(result.error === 'busy' ? 'computerUse.action.continueBusy' : 'computerUse.action.continueFailed'))
    } catch {
      setNotice(t('computerUse.action.continueFailed'))
    } finally {
      setContinuing(false)
    }
  }

  return (
    <div className="px-4 pb-1">
      <div
        role="status"
        className={`mx-auto flex max-w-[760px] flex-wrap items-center gap-x-2 gap-y-1.5 rounded-lg border px-3 py-2 text-xs ${
          handedOff ? 'border-amber-500/40 bg-amber-500/5 text-cream' : 'border-line bg-overlay text-cream-dim'
        }`}
      >
        {active ? (
          <Loader2 size={13} className="shrink-0 motion-safe:animate-spin text-accent" aria-hidden="true" />
        ) : (
          <Monitor size={13} className="shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-cream">
            {handedOff ? t('computerUse.handoff.needsYou') : title}
          </span>
          <span className="block truncate text-[11px] text-cream-faint">
            {handedOff
              ? `${state.handoff?.reason ?? ''}${state.handoff?.reason ? ' · ' : ''}${t('computerUse.handoff.paused')}`
              : t(`computerUse.phase.${state.phase}`)}
          </span>
          {handedOff && state.handoff?.instructions && (
            <span className="mt-0.5 block break-words text-[11px] text-cream-dim">{state.handoff.instructions}</span>
          )}
        </span>
        {target && (
          <button
            type="button"
            onClick={openSurface}
            className="focus-ring shrink-0 rounded-md border border-line px-2.5 py-1 text-cream transition-colors hover:bg-overlay-strong"
          >
            {t('computerUse.action.view')}
          </button>
        )}
        {handedOff && (
          <button
            type="button"
            onClick={() => void continueRun()}
            disabled={continuing || busy}
            title={busy ? t('computerUse.action.continueBusy') : undefined}
            className="focus-ring flex shrink-0 items-center gap-1 rounded-md bg-cream px-2.5 py-1 font-medium text-ink-950 transition hover:opacity-90 disabled:opacity-50"
          >
            {continuing ? <Loader2 size={11} className="animate-spin" aria-hidden="true" /> : <Play size={11} aria-hidden="true" />}
            {t('computerUse.action.continue')}
          </button>
        )}
        <button
          type="button"
          onClick={stop}
          className="focus-ring flex shrink-0 items-center gap-1 rounded-md border border-line px-2.5 py-1 text-cream transition-colors hover:bg-overlay-strong"
        >
          <Square size={10} aria-hidden="true" />
          {t('computerUse.action.stop')}
        </button>
      </div>
      {notice && <p role="alert" className="mx-auto mt-1 max-w-[760px] text-[11px] text-amber-600 dark:text-amber-400">{notice}</p>}
    </div>
  )
}
