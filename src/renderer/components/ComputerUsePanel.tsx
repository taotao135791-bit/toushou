import { useEffect, useState } from 'react'
import { ArrowUpRight, Loader2, Monitor, Play, Square } from 'lucide-react'
import { useAppStore } from '../store'
import { useT } from '../i18n'

const CURSOR_STALE_MS = 3_000

function clock(timestamp?: number): string {
  if (!timestamp) return ''
  try {
    return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    return ''
  }
}

/**
 * The user-facing Computer Use surface. For a native window it renders the
 * throttled `display_only` preview with the agent cursor; for the in-app
 * browser it hands the user back to the real browser workspace (switching to
 * this panel detaches that view, which would block the agent's own actions).
 *
 * The preview is a Main-captured JPEG of the verified target only. It is
 * never sent to the model, never written to disk, and stops on handoff/stop.
 */
export default function ComputerUsePanel() {
  const t = useT()
  const sessionId = useAppStore((s) => s.currentSessionId)
  const state = useAppStore((s) => (s.currentSessionId ? s.computerUseStates[s.currentSessionId] : undefined))
  const busy = useAppStore(s => Boolean(sessionId && s.busy[sessionId]))
  const setWorkspacePanel = useAppStore((s) => s.setWorkspacePanel)
  const [continuing, setContinuing] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    window.electronAPI.setComputerUsePreviewActive(true)
    return () => window.electronAPI.setComputerUsePreviewActive(false)
  }, [])

  if (!sessionId || !state) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-8 text-center text-xs text-cream-faint">
        {t('computerUse.preview.empty')}
      </div>
    )
  }

  const active = state.phase === 'observing' || state.phase === 'acting'
  const handedOff = state.phase === 'handed_off'
  const target = state.target
  const appLabel = target
    ? target.kind === 'browser'
      ? t('computerUse.target.browser')
      : target.appName
    : null
  const title = target
    ? t('computerUse.target.controlling', { app: [appLabel, target.title].filter(Boolean).join(' · ') })
    : t('computerUse.target.preparing')
  const preview = state.preview
  const cursor = state.cursor
  const showCursor = Boolean(
    cursor && cursor.x !== undefined && cursor.y !== undefined && preview.width && preview.height &&
    Date.now() - cursor.at < CURSOR_STALE_MS
  )

  const stop = () => {
    setNotice(null)
    useAppStore.getState().pauseQueuedMessages(sessionId, 'stopped')
    void window.electronAPI.abortSession(sessionId).catch(() => {
      const current = useAppStore.getState().computerUseStates[sessionId]
      if (current?.runEpoch === state.runEpoch && current.phase === state.phase) setNotice(t('chat.stopFailed'))
    })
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
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2 text-xs">
        <Monitor size={13} className={active ? 'shrink-0 text-accent' : 'shrink-0 text-cream-faint'} aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-cream">{title}</span>
          <span className="block truncate text-[11px] text-cream-faint">
            {target?.site ? `${target.site} · ` : ''}
            {target?.title ?? ''}
          </span>
        </span>
        <span
          className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] ${
            handedOff
              ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300'
              : active
                ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                : 'bg-overlay text-cream-dim'
          }`}
        >
          {t(`computerUse.phase.${state.phase}`)}
        </span>
        {active && (
          <button
            type="button"
            onClick={stop}
            className="focus-ring flex shrink-0 items-center gap-1 rounded-md border border-line px-2 py-1 text-cream transition-colors hover:bg-overlay-strong"
          >
            <Square size={10} aria-hidden="true" />
            {t('computerUse.action.stop')}
          </button>
        )}
      </div>

      {handedOff && (
        <div role="status" className="shrink-0 border-b border-amber-500/30 bg-amber-500/5 px-3 py-2.5 text-xs text-cream">
          <p className="font-medium">{t('computerUse.handoff.needsYou')}</p>
          {state.handoff?.reason && <p className="mt-0.5 text-[11px] text-cream-dim">{state.handoff.reason}</p>}
          {state.handoff?.instructions && <p className="mt-0.5 text-[11px] text-cream-dim">{state.handoff.instructions}</p>}
          <p className="mt-0.5 text-[11px] text-cream-faint">{t('computerUse.handoff.paused')}</p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void continueRun()}
              disabled={continuing || busy}
              title={busy ? t('computerUse.action.continueBusy') : undefined}
              className="focus-ring flex items-center gap-1.5 rounded-md bg-cream px-3 py-1.5 text-[12px] font-medium text-ink-950 transition hover:opacity-90 disabled:opacity-50"
            >
              {continuing ? <Loader2 size={11} className="animate-spin" aria-hidden="true" /> : <Play size={11} aria-hidden="true" />}
              {t('computerUse.action.continue')}
            </button>
            <button
              type="button"
              onClick={stop}
              className="focus-ring flex items-center gap-1 rounded-md border border-line px-3 py-1.5 text-[12px] text-cream transition-colors hover:bg-overlay-strong"
            >
              <Square size={10} aria-hidden="true" />
              {t('computerUse.action.stop')}
            </button>
          </div>
          {notice && <p role="alert" className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">{notice}</p>}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto bg-ink-900">
        {target?.kind === 'browser' ? (
          <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
            <Monitor size={22} className="text-cream-faint" aria-hidden="true" />
            <p className="text-[12px] text-cream-dim">{t('computerUse.target.browser')}</p>
            <button
              type="button"
              onClick={() => setWorkspacePanel({ kind: 'browser' })}
              className="focus-ring flex items-center gap-1.5 rounded-md border border-line px-3 py-1.5 text-[12px] text-cream transition-colors hover:bg-overlay-strong"
            >
              <ArrowUpRight size={12} aria-hidden="true" />
              {t('computerUse.action.view')}
            </button>
          </div>
        ) : preview.data && preview.width && preview.height ? (
          <div className="relative">
            <img
              src={`data:image/jpeg;base64,${preview.data}`}
              alt={title}
              className="block h-auto w-full select-none"
              draggable={false}
            />
            {showCursor && cursor && cursor.x !== undefined && cursor.y !== undefined && (
              <span
                aria-hidden="true"
                data-computer-use-cursor={cursor.phase}
                className="pointer-events-none absolute z-10 motion-safe:transition-[left,top] motion-safe:duration-150 motion-safe:ease-out"
                style={{ left: `${(cursor.x / preview.width) * 100}%`, top: `${(cursor.y / preview.height) * 100}%` }}
              >
                <svg width="20" height="20" viewBox="0 0 28 28" className="-translate-x-[3px] -translate-y-[3px] drop-shadow">
                  <path d="M3 3l19 9-8 2-3 8z" fill="#4779ef" stroke="#fff" strokeWidth="1.75" strokeLinejoin="round" />
                </svg>
              </span>
            )}
            {!preview.live && preview.unavailable && (
              <span className="pointer-events-none absolute bottom-2 left-2 right-2 rounded-md bg-ink-950/85 px-2 py-1 text-[11px] text-cream">
                {preview.unavailable}
              </span>
            )}
            {preview.live && cursor?.positionUnavailable && active && (
              <span className="pointer-events-none absolute bottom-2 left-2 rounded-full bg-ink-950/85 px-2 py-1 text-[11px] text-cream">
                {t('computerUse.cursor.unavailable', { action: cursor.action })}
              </span>
            )}
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
            <Monitor size={22} className="text-cream-faint" aria-hidden="true" />
            <p role="status" className="text-[12px] text-cream-dim">
              {preview.unavailable ?? t('computerUse.preview.empty')}
            </p>
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2 border-t border-line px-3 py-1.5 text-[11px] text-cream-faint">
        {preview.live ? (
          <>
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
            <span>{t('computerUse.preview.live')}</span>
          </>
        ) : (
          <span>{t('computerUse.preview.ended')}</span>
        )}
        {preview.capturedAt && <span className="ml-auto tabular-nums">{t('computerUse.preview.lastFrame', { time: clock(preview.capturedAt) })}</span>}
      </div>
    </div>
  )
}
