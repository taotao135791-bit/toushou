import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { AlertTriangle, BookOpen, CheckCircle2, LoaderCircle, QrCode, RefreshCw, Unplug } from 'lucide-react'
import type { FeishuDirectConnectionError, FeishuDirectConnectionResult, FeishuDirectConnectionSnapshot } from '@shared/connections'
import { useT, type I18nKey } from '../i18n'
import BrandIcon from './BrandIcon'
import { useConnectionOverviewStatus, type ConnectionOverviewReport } from './connectionOverviewStatus'

const emptySnapshot: FeishuDirectConnectionSnapshot = {
  definition: { id: 'feishu-direct', kind: 'channel', label: '飞书直连', description: '', capabilities: [] },
  state: 'idle',
  status: 'disconnected',
  connected: false,
  configured: false,
  skillInstalled: false
}

const errorLabels: Record<FeishuDirectConnectionError, I18nKey> = {
  'node-unavailable': 'connections.feishuDirectNodeRequired',
  'node-too-old': 'connections.feishuDirectNodeOld',
  'browser-unavailable': 'connections.feishuDirectBrowserMissing',
  'login-timeout': 'connections.feishuDirectLoginTimeout',
  'login-failed': 'connections.feishuDirectLoginFailed',
  'not-authorized': 'connections.feishuDirectNotAuthorized',
  'skill-install-failed': 'connections.feishuDirectSkillFailed',
  'connection-failed': 'connections.feishuDirectConnectionFailed'
}

type Action = 'status' | 'connect' | 'cancel' | 'check' | 'disconnect'
const actionErrors: Record<Action, I18nKey> = {
  status: 'connections.statusReadFailed',
  connect: 'connections.feishuDirectConnectionFailed',
  cancel: 'connections.feishuDirectConnectionFailed',
  check: 'connections.connectivityCheckFailed',
  disconnect: 'connections.disconnectionFailed'
}

const primaryButton = 'focus-ring flex min-h-8 items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-[12px] font-medium text-[rgb(var(--bg-app))] transition-colors hover:bg-accent-bright disabled:opacity-50'
const secondaryButton = 'focus-ring flex min-h-8 items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-[12px] text-cream-dim hover:bg-overlay hover:text-cream disabled:opacity-50'

export default function FeishuDirectConnectionCard({ reportOverviewStatus }: { reportOverviewStatus?: ConnectionOverviewReport } = {}) {
  const t = useT()
  const navigate = useNavigate()
  const [snapshot, setSnapshot] = useState<FeishuDirectConnectionSnapshot | null>(null)
  const [busy, setBusy] = useState<Action | null>('status')
  const [error, setError] = useState<I18nKey | null>(null)
  const mounted = useRef(false)
  const sequence = useRef(0)
  const eventVersion = useRef(0)
  const inFlight = useRef(true)

  useEffect(() => {
    mounted.current = true
    let active = true
    let receivedEvent = false
    const api = window.electronAPI
    const unsubscribe = typeof api.onFeishuDirectStatus === 'function'
      ? api.onFeishuDirectStatus((value) => {
          receivedEvent = true
          eventVersion.current += 1
          if (!active) return
          setSnapshot(value)
          setError(current => current === 'connections.statusReadFailed' ? null : current)
        })
      : () => {}
    if (typeof api.feishuDirectStatus === 'function') {
      void api.feishuDirectStatus().then((value) => {
        if (active && !receivedEvent && sequence.current === 0) setSnapshot(value)
      }).catch(() => {
        if (active && !receivedEvent && sequence.current === 0) setError('connections.statusReadFailed')
      }).finally(() => {
        if (active && sequence.current === 0) {
          inFlight.current = false
          setBusy(null)
        }
      })
    } else {
      inFlight.current = false
      setBusy(null)
    }
    return () => {
      active = false
      mounted.current = false
      unsubscribe()
    }
  }, [])

  const run = async (action: Action) => {
    if (action === 'status' && inFlight.current) return
    if (inFlight.current && action !== 'cancel') return
    if (action === 'connect' || action === 'check' || action === 'disconnect') inFlight.current = true
    const current = ++sequence.current
    const eventsAtStart = eventVersion.current
    setBusy(action)
    setError(null)
    try {
      const api = window.electronAPI
      const result: FeishuDirectConnectionResult = action === 'connect' ? await api.feishuDirectConnect()
        : action === 'cancel' ? await api.feishuDirectCancel()
        : action === 'check' ? await api.feishuDirectReconnect()
        : action === 'disconnect' ? await api.feishuDirectDisconnect()
        : await api.feishuDirectStatus().then(value => ({ ok: true, snapshot: value }))
      if (!mounted.current || current !== sequence.current) return
      if (eventsAtStart === eventVersion.current) setSnapshot(result.snapshot)
      if (!result.ok) setError(result.error ? errorLabels[result.error] : actionErrors[action])
    } catch {
      if (mounted.current && current === sequence.current) setError(actionErrors[action])
    } finally {
      if (mounted.current && current === sequence.current) {
        inFlight.current = false
        setBusy(null)
      }
    }
  }

  const state = snapshot?.state ?? 'idle'
  const authorizing = state === 'authorizing'
  const checking = state === 'checking' || busy === 'status' || busy === 'check'
  const connected = snapshot?.connected === true && state === 'connected'
  const problem = error ?? (snapshot?.lastError ? errorLabels[snapshot.lastError] : null)
  const failed = state === 'error' || Boolean(error)
  const pending = authorizing || checking || busy === 'connect' || busy === 'disconnect' || busy === 'cancel'
  const status: 'checking' | 'connected' | 'waiting_for_user' | 'failed' | 'disconnected' =
    error ? 'failed'
      : checking ? 'checking'
        : authorizing ? 'waiting_for_user'
          : failed ? 'failed'
            : connected ? 'connected'
              : 'disconnected'
  useConnectionOverviewStatus(reportOverviewStatus, 'feishu-direct', status)

  const active = snapshot ?? emptySnapshot
  const statusLabel: I18nKey = checking ? 'connections.checking'
    : authorizing ? 'connections.feishuDirectAuthorizing'
      : failed ? 'connections.overview.error'
        : connected ? 'connections.connected'
          : 'connections.notConnected'

  return (
    <section className="rounded-2xl border border-line bg-ink-850 p-5" aria-labelledby="feishu-direct-connection-heading" aria-busy={busy !== null}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 basis-[260px]">
          <div className="flex min-h-10 items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-overlay"><BrandIcon brand="feishu" size={28} /></span>
            <h2 id="feishu-direct-connection-heading" className="text-[15px] font-semibold text-cream">{t('connections.feishuDirect')}</h2>
            <span role="status" className={`rounded-full bg-overlay px-2 py-0.5 text-[11px] font-medium ${connected ? 'text-emerald-700 dark:text-emerald-400' : failed ? 'text-red-700 dark:text-red-400' : 'text-cream-dim'}`}>
              {t(statusLabel)}
            </span>
          </div>
          <p className="mt-3 max-w-[560px] text-[12px] leading-5 text-cream-dim">{t('connections.feishuDirectDescription')}</p>
        </div>
        {!connected && !authorizing && !checking && (
          <button type="button" onClick={() => void run('connect')} disabled={busy !== null}
            className={primaryButton}>
            {busy === 'connect' ? <LoaderCircle size={12} className="animate-spin" aria-hidden="true" /> : <QrCode size={13} aria-hidden="true" />}
            {t('connections.feishuDirectConnect')}
          </button>
        )}
      </div>

      {checking && <div role="status" className="mt-4 flex items-center gap-2 text-[12px] text-cream-dim">
        <LoaderCircle size={14} className="shrink-0 animate-spin" aria-hidden="true" />{t('connections.checking')}
      </div>}

      {authorizing && <div className="mt-4 rounded-xl border border-amber-500/30 bg-amber-500/8 p-3">
        <div className="flex items-center gap-2 text-[13px] font-medium text-amber-700 dark:text-amber-300">
          <LoaderCircle size={14} className="shrink-0 animate-spin" aria-hidden="true" />{t('connections.feishuDirectAuthorizing')}
        </div>
        <p className="mt-1.5 text-[12px] leading-5 text-cream-dim">{t('connections.feishuDirectAuthorizingHint')}</p>
        <button type="button" onClick={() => void run('cancel')} disabled={busy === 'cancel'} className={`${secondaryButton} mt-3`}>
          {t('connections.feishuDirectCancel')}
        </button>
      </div>}

      {connected && <div className="mt-4">
        <div role="status" className="flex items-center gap-2 text-[13px] font-medium text-emerald-700 dark:text-emerald-400">
          <CheckCircle2 size={16} className="shrink-0" aria-hidden="true" />{t('connections.feishuDirectConnected')}
        </div>
        <dl className="mt-3 grid gap-2 text-[12px] sm:grid-cols-2">
          {active.accountName && <div className="rounded-lg bg-overlay px-3 py-2.5"><dt className="text-cream-faint">{t('connections.feishuDirectAccount')}</dt><dd className="mt-0.5 break-words text-cream-dim">{active.accountName}</dd></div>}
          {active.tenantName && <div className="rounded-lg bg-overlay px-3 py-2.5"><dt className="text-cream-faint">{t('connections.feishuDirectTenant')}</dt><dd className="mt-0.5 break-words text-cream-dim">{active.tenantName}</dd></div>}
        </dl>
        <p className="mt-3 text-[12px] leading-5 text-cream-dim">{t('connections.feishuDirectSkillReady')}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" onClick={() => void run('check')} disabled={busy !== null} className={secondaryButton}>
            <RefreshCw size={12} aria-hidden="true" />{t('connections.feishuDirectCheck')}
          </button>
          <button type="button" onClick={() => navigate('/skills')} className={secondaryButton}>
            <BookOpen size={12} aria-hidden="true" />{t('connections.feishuDirectOpenSkill')}
          </button>
          <button type="button" onClick={() => void run('disconnect')} disabled={busy !== null}
            className="focus-ring flex min-h-8 items-center gap-1.5 rounded-lg border border-red-500/20 px-3 py-1.5 text-[12px] text-red-600 hover:bg-red-500/10 disabled:opacity-50 dark:text-red-400">
            <Unplug size={12} aria-hidden="true" />{t('connections.disconnect')}
          </button>
        </div>
        <p className="mt-4 text-[11px] leading-4 text-cream-faint">{t('connections.feishuDirectSecurityNote')}</p>
      </div>}

      {failed && !connected && !authorizing && <div className="mt-4">
        {problem && <div role="alert" className="flex items-start gap-2 text-[12px] leading-5 text-red-700 dark:text-red-400">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" /><span>{problem}</span>
        </div>}
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" onClick={() => void run('connect')} disabled={busy !== null} className={primaryButton}>
            <QrCode size={13} aria-hidden="true" />{t('connections.feishuDirectConnect')}
          </button>
          {active.configured && <button type="button" onClick={() => void run('check')} disabled={busy !== null} className={secondaryButton}>
            <RefreshCw size={12} aria-hidden="true" />{t('connections.feishuDirectCheck')}
          </button>}
          {active.configured && <button type="button" onClick={() => void run('disconnect')} disabled={busy !== null} className={secondaryButton}>
            <Unplug size={12} aria-hidden="true" />{t('connections.disconnect')}
          </button>}
        </div>
      </div>}

      {!connected && !authorizing && !checking && !failed && <div className="mt-4">
        <p className="text-[12px] leading-5 text-cream-dim">{t('connections.feishuDirectInstallHint')}</p>
        <p className="mt-3 text-[11px] leading-4 text-cream-faint">{t('connections.feishuDirectSecurityNote')}</p>
      </div>}
      {error && connected && <p role="alert" className="mt-3 text-[12px] leading-5 text-red-600 dark:text-red-400">{t(error)}</p>}
      {pending && !authorizing && !checking && <span className="sr-only" role="status">{t('connections.checking')}</span>}
    </section>
  )
}
