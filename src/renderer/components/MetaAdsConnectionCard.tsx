import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AlertTriangle, ArrowUpRight, CheckCircle2, LoaderCircle, Plug, RefreshCw, Unplug } from 'lucide-react'
import { META_ADS_MCP_URL, META_ADS_TOKEN_HELP_URL, type MetaAdsConnectionSnapshot, type MetaAdsPluginSetupResult, type MetaAdsTokenSnapshot } from '@shared/connections'
import { useT, type I18nKey } from '../i18n'
import BrandIcon from './BrandIcon'
import type { ConnectionOverviewReport, ConnectionOverviewStatus } from './connectionOverviewStatus'

type Operation = 'status' | 'begin' | 'cancel' | 'disconnect' | 'open'

const errorLabels: Record<Operation | 'bridge', I18nKey> = {
  status: 'connections.metaAdsStatusFailed',
  begin: 'connections.authorizationStartFailed',
  cancel: 'connections.authorizationCancelFailed',
  disconnect: 'connections.disconnectionFailed',
  open: 'connections.authorizationOpenFailed',
  bridge: 'connections.metaAdsRestartRequired'
}

let lastSnapshot: MetaAdsConnectionSnapshot | null = null

type PluginSetup = Exclude<MetaAdsPluginSetupResult, 'cancelled'> | 'preparing'

const guideLabels: Record<PluginSetup, I18nKey> = {
  preparing: 'connections.metaAdsGuideChecking',
  'ready-for-confirmation': 'connections.metaAdsGuideReady',
  'needs-user': 'connections.metaAdsGuideNeedsUser',
  unavailable: 'connections.metaAdsGuideUnavailable'
}

export default function MetaAdsConnectionCard({ reportOverviewStatus, onStartReading }: {
  reportOverviewStatus?: ConnectionOverviewReport
  onStartReading?: () => void
} = {}) {
  const t = useT()
  const [snapshot, setSnapshot] = useState<MetaAdsConnectionSnapshot | null>(() => lastSnapshot)
  const [busy, setBusy] = useState<Operation | null>(() => lastSnapshot ? null : 'status')
  const [pluginSetup, setPluginSetup] = useState<PluginSetup | null>(null)
  const [error, setError] = useState<Operation | 'bridge' | null>(null)
  const [tokenSnapshot, setTokenSnapshot] = useState<MetaAdsTokenSnapshot | null>(null)
  const [tokenInput, setTokenInput] = useState('')
  const [tokenBusy, setTokenBusy] = useState<'connect' | 'disconnect' | 'refresh' | 'select' | null>(null)
  const [tokenError, setTokenError] = useState<string | null>(null)
  const sequence = useRef(0)
  const eventVersion = useRef(0)
  const mounted = useRef(false)

  const remember = (value: MetaAdsConnectionSnapshot | null) => {
    lastSnapshot = value
    setSnapshot(value)
    if (value?.setup !== 'meta_settings') setPluginSetup(null)
  }
  const failure = (cause: unknown, fallback: Operation) =>
    cause instanceof Error && /No handler registered|is not a function/.test(cause.message) ? 'bridge' as const : fallback

  useEffect(() => {
    mounted.current = true
    let active = true
    let receivedEvent = false
    let unsubscribe = () => {}
    try {
      unsubscribe = window.electronAPI.onMetaAdsStatus((value) => {
        receivedEvent = true
        eventVersion.current += 1
        if (active) { remember(value); setError(null) }
      })
      void window.electronAPI.metaAdsStatus().then((value) => {
        if (active && !receivedEvent && sequence.current === 0) remember(value)
      }).catch((cause: unknown) => {
        if (active && !receivedEvent && sequence.current === 0) { remember(null); setError(failure(cause, 'status')) }
      }).finally(() => {
        if (active && sequence.current === 0) setBusy(null)
      })
    } catch (cause) { setError(failure(cause, 'status')); setBusy(null) }
    return () => { active = false; mounted.current = false; unsubscribe() }
  }, [])

  const preparePlugin = async () => {
    const current = ++sequence.current
    setPluginSetup('preparing')
    setError(null)
    try {
      const result = await window.electronAPI.metaAdsPreparePlugin()
      if (mounted.current && current === sequence.current) setPluginSetup(result === 'cancelled' ? null : result)
    } catch {
      if (mounted.current && current === sequence.current) setPluginSetup('unavailable')
    }
  }

  const run = async (action: Exclude<Operation, 'open'>) => {
    const current = ++sequence.current
    const eventsAtStart = eventVersion.current
    setBusy(action)
    if (action === 'cancel') setPluginSetup(null)
    setError(null)
    try {
      const api = window.electronAPI
      const value = await (action === 'status' ? api.metaAdsStatus() : action === 'begin' ? api.metaAdsBegin() : action === 'cancel' ? api.metaAdsCancel() : api.metaAdsDisconnect())
      if (mounted.current && current === sequence.current && eventsAtStart === eventVersion.current) remember(value)
    } catch (cause) {
      if (mounted.current && current === sequence.current) setError(failure(cause, action))
    } finally {
      if (mounted.current && current === sequence.current) setBusy(null)
    }
  }

  const open = async () => {
    if (!snapshot?.authorizationUrl) return
    const current = ++sequence.current
    setBusy('open')
    setError(null)
    try {
      if (!await window.electronAPI.metaAdsOpenUrl(snapshot.authorizationUrl)) {
        if (mounted.current && current === sequence.current) setError('open')
      }
    } catch (cause) {
      if (mounted.current && current === sequence.current) setError(failure(cause, 'open'))
    } finally {
      if (mounted.current && current === sequence.current) setBusy(null)
    }
  }

  const status = snapshot?.status
  const waiting = status === 'waiting_for_user'
  const connecting = status === 'connecting'
  const failed = status === 'failed' || status === 'degraded' || status === 'needs_attention'
  const hasConnection = snapshot?.connected && !waiting && !connecting && !failed
  const canCancel = (waiting || connecting) && busy !== 'cancel'
  const metaSettings = snapshot?.setup === 'meta_settings'
  const preparing = pluginSetup === 'preparing'
  const usesChrome = window.electronAPI.platform === 'darwin'
  const canPrepare = usesChrome && !snapshot?.connected && (!waiting || metaSettings) && !connecting
  const waitingForMeta = waiting && (snapshot?.setup === 'meta' || metaSettings)
  const waitingMessage = !waiting ? 'connections.metaAdsConnecting' : metaSettings ? 'connections.metaAdsWaitingSettings'
    : snapshot?.setup === 'chatgpt' ? 'connections.metaAdsWaitingChatGpt' : 'connections.metaAdsWaiting'
  const tokenExpiresAt = snapshot?.tokenExpiresAt
  const tokenExpired = status !== 'disconnected' && !waiting && !connecting
    && typeof tokenExpiresAt === 'number' && tokenExpiresAt > 0 && tokenExpiresAt <= Date.now()
  useEffect(() => {
    if (!waitingForMeta || busy !== null || preparing) return
    const check = () => { void run('status') }
    window.addEventListener('focus', check)
    return () => window.removeEventListener('focus', check)
  }, [waitingForMeta, busy, preparing])
  useEffect(() => {
    let active = true
    const status = window.electronAPI.metaAdsTokenStatus
    if (typeof status !== 'function') return
    status()
      .then((value) => { if (active) setTokenSnapshot(value) })
      .catch(() => { if (active) setTokenError(t('connections.metaAdsTokenStatusFailed')) })
    return () => { active = false }
  }, [])

  const runToken = async (action: 'connect' | 'disconnect' | 'refresh' | 'select', payload?: string) => {
    if (tokenBusy) return
    const api = window.electronAPI
    if (typeof api.metaAdsTokenConnect !== 'function' || typeof api.metaAdsTokenDisconnect !== 'function'
        || typeof api.metaAdsTokenRefresh !== 'function' || typeof api.metaAdsTokenSelect !== 'function') {
      setTokenError(t('connections.metaAdsTokenActionFailed'))
      return
    }
    setTokenBusy(action)
    setTokenError(null)
    try {
      const value = action === 'connect' ? await api.metaAdsTokenConnect(payload ?? '')
        : action === 'disconnect' ? await api.metaAdsTokenDisconnect()
          : action === 'select' ? await api.metaAdsTokenSelect(payload ?? '')
            : await api.metaAdsTokenRefresh()
      setTokenSnapshot(value)
      if (action === 'connect' && value.connected) setTokenInput('')
      if (value.lastError) setTokenError(value.lastError)
    } catch {
      setTokenError(t('connections.metaAdsTokenActionFailed'))
    } finally {
      setTokenBusy(null)
    }
  }

  const tokenConnected = tokenSnapshot?.connected === true
  const tokenFailed = tokenSnapshot?.status === 'failed'
  const overviewStatus: ConnectionOverviewStatus = tokenConnected ? 'connected'
    : error ? 'failed'
      : tokenExpired ? 'expired'
        : tokenFailed && !hasConnection ? 'failed'
          : status ?? 'checking'
  useLayoutEffect(() => { reportOverviewStatus?.('meta', overviewStatus) }, [reportOverviewStatus, overviewStatus])
  const date = (value?: number) => value && Number.isFinite(value) ? new Date(value).toLocaleString() : '—'

  return (
    <section className="rounded-2xl border border-line bg-ink-850 p-5 shadow-card" aria-labelledby="meta-ads-heading" aria-busy={busy !== null || preparing || tokenBusy !== null}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 basis-[260px]">
          <div className="flex min-h-10 items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-overlay" aria-hidden="true">
              <BrandIcon brand="facebook" size={32} />
            </div>
            <h2 id="meta-ads-heading" className="text-[15px] font-semibold text-cream">Meta Ads</h2>
          </div>
          <p className="mt-3 max-w-[560px] text-[12px] leading-5 text-cream-dim">{t('connections.metaAdsDescription')}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {canPrepare && (
            <button type="button" onClick={() => void preparePlugin()} disabled={busy !== null || preparing} className="focus-ring shrink-0 rounded-full bg-accent px-4 py-2 text-[13px] font-medium text-[rgb(var(--bg-app))] hover:bg-accent-bright disabled:opacity-50">
              {t('connections.metaAdsGuideUseComputer')}
            </button>
          )}
          {!snapshot?.connected && !waiting && !connecting && !failed && (
            <button type="button" onClick={() => void run('begin')} disabled={busy !== null || preparing} className="focus-ring shrink-0 rounded-full border border-line px-4 py-2 text-[13px] font-medium text-cream hover:bg-overlay disabled:opacity-50">{t('connections.metaAdsConnect')}</button>
          )}
        </div>
      </div>

      {!metaSettings && !hasConnection && pluginSetup === 'unavailable' && <p role="alert" className="mt-3 text-[12px] text-cream-dim">{t(guideLabels.unavailable)}</p>}
      {!snapshot && !error && <div role="status" className="mt-4 flex items-center gap-2 text-[12px] text-cream-faint"><LoaderCircle size={14} className="animate-spin" />{t('connections.metaAdsLoading')}</div>}
      {(waiting || connecting) && <div className="mt-4">
        <div role="status" className="flex items-center gap-2 text-[13px] text-cream-dim">
          {(connecting || busy === 'status') && <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />}
          {t(busy === 'status' ? 'connections.metaAdsLoading' : waitingMessage)}
        </div>
        {waiting && metaSettings && (
          <div className="mt-3 rounded-xl bg-overlay px-3 py-2.5 text-[12px] leading-5 text-cream-dim">
            {pluginSetup && <p role="status" className="mb-2 font-medium text-cream">{t(guideLabels[pluginSetup])}</p>}
            {(pluginSetup === 'needs-user' || pluginSetup === 'unavailable') && (
              <ol className="list-decimal space-y-1 pl-4">
                <li>{t('connections.metaAdsGuideFind')}</li>
                <li>{t('connections.metaAdsGuideFields')} <code className="select-all">{META_ADS_MCP_URL}</code></li>
                <li>{t('connections.metaAdsGuideAuthorize')}</li>
              </ol>
            )}
            <p className="mt-1">{t('connections.metaAdsGuideReturn')}</p>
          </div>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          {waiting && snapshot?.authorizationUrl && <button type="button" onClick={() => void open()} disabled={preparing || (busy !== null && busy !== 'begin')} className="focus-ring flex items-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-[12px] text-cream-dim hover:text-cream disabled:opacity-50"><ArrowUpRight size={12} />{t(metaSettings ? 'connections.metaAdsOpenSettings' : 'connections.metaAdsOpen')}</button>}
          {waitingForMeta && <button type="button" onClick={() => void run('status')} disabled={busy !== null || preparing} className="focus-ring rounded-full border border-line px-3 py-1.5 text-[12px] text-cream-dim hover:text-cream disabled:opacity-50">{t('connections.metaAdsVerify')}</button>}
          <button type="button" onClick={() => void run('cancel')} disabled={!canCancel} className="focus-ring rounded-full border border-line px-3 py-1.5 text-[12px] text-cream-dim hover:text-cream disabled:opacity-50">{t('connections.cancel')}</button>
        </div>
      </div>}
      {snapshot && (hasConnection || tokenExpired) && <div className="mt-4">
        {tokenExpired ? (
          <div role="status" className="mb-3 flex items-center gap-2 text-[13px] font-medium text-amber-700 dark:text-amber-300"><AlertTriangle size={16} className="shrink-0" />{t(hasConnection ? 'connections.authorizationRenewal' : 'connections.authorizationExpired')}</div>
        ) : !error && (
          <div role="status" className="mb-3 flex items-center gap-2 text-[13px] font-medium text-emerald-700 dark:text-emerald-400"><CheckCircle2 size={16} className="shrink-0" />{t('connections.metaAdsConnected')}</div>
        )}
        <div className="grid gap-2 sm:grid-cols-2">
          {snapshot.source === 'codex' ? (
            <div className="flex justify-between gap-3 rounded-xl bg-overlay px-3 py-2.5 text-[12px]"><span className="text-cream-faint">{t('connections.metaAdsAccountCount')}</span><span className="text-right text-cream-dim">{snapshot.accountCount ?? '—'}</span></div>
          ) : <div className="flex justify-between gap-3 rounded-xl bg-overlay px-3 py-2.5 text-[12px]"><span className="text-cream-faint">{t('connections.tiktokTokenExpires')}</span><span className="text-right text-cream-dim">{date(snapshot.tokenExpiresAt)}</span></div>}
          {snapshot.lastConnectedAt && <div className="flex justify-between gap-3 rounded-xl bg-overlay px-3 py-2.5 text-[12px]"><span className="text-cream-faint">{t('connections.tiktokLastConnected')}</span><span className="text-right text-cream-dim">{date(snapshot.lastConnectedAt)}</span></div>}
        </div>
      </div>}
      {failed && !tokenExpired && <div role="alert" className="mt-4 flex items-center gap-2 text-[13px] text-amber-700 dark:text-amber-300"><AlertTriangle size={15} />{t('connections.metaAdsNeedsAttention')}</div>}
      {snapshot?.lastError && <p className="mt-2 break-words text-[12px] leading-5 text-cream-faint">{snapshot.lastError}</p>}
      {failed && !tokenExpired && !snapshot?.lastError && <p className="mt-2 text-[12px] leading-5 text-cream-faint">{t('connections.connectionVerifyFailed')}</p>}
      {error && <p role="alert" className="mt-3 text-[12px] text-red-600 dark:text-red-400">{t(errorLabels[error])}</p>}
      {(failed || hasConnection || tokenConnected || tokenExpired || (error && !waiting && !connecting)) && <div className="mt-3 flex flex-wrap gap-2">
        {(hasConnection || tokenConnected) && !tokenExpired && !error && onStartReading && (
          <button type="button" onClick={onStartReading} className="focus-ring rounded-full bg-accent px-3 py-1.5 text-[12px] font-medium text-[rgb(var(--bg-app))] hover:bg-accent-bright">{t('connections.metaAdsStartReading')}</button>
        )}
        {(failed || hasConnection || tokenExpired || (error && !waiting && !connecting)) && <>
          <button type="button" onClick={() => void run(snapshot ? 'begin' : 'status')} disabled={busy !== null} className="focus-ring flex items-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-[12px] text-cream-dim hover:bg-overlay hover:text-cream disabled:opacity-50"><RefreshCw size={12} />{t(snapshot?.setup === 'install' ? 'connections.metaAdsInstall' : snapshot?.setup === 'update' ? 'connections.metaAdsUpdate' : hasConnection && snapshot?.source === 'codex' ? 'connections.metaAdsVerify' : hasConnection || tokenExpired ? 'connections.tiktokReauthorize' : 'connections.retry')}</button>
          {(snapshot?.connected || failed) && <button type="button" onClick={() => void run('disconnect')} disabled={busy !== null} className="focus-ring flex items-center gap-1.5 rounded-full border border-red-500/20 px-3 py-1.5 text-[12px] text-red-600 hover:bg-red-500/10 disabled:opacity-50 dark:text-red-400"><Unplug size={12} />{t('connections.disconnect')}</button>}
        </>}
      </div>}

      <div className="mt-5 border-t border-line pt-4" aria-labelledby="meta-ads-token-heading">
        <div className="min-w-0">
          <h3 id="meta-ads-token-heading" className="text-[13px] font-semibold text-cream">{t('connections.metaAdsTokenTitle')}</h3>
          <p className="mt-1 max-w-[560px] text-[12px] leading-5 text-cream-dim">{t('connections.metaAdsTokenDescription')}</p>
          <p className="mt-1 text-[11px] leading-4 text-cream-faint">
            {t('connections.metaAdsTokenHint')}{' '}
            <button type="button" onClick={() => void window.electronAPI.openExternalUrl(META_ADS_TOKEN_HELP_URL)}
              className="focus-ring inline-flex items-center gap-0.5 rounded text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent">
              {t('connections.metaAdsTokenHelp')}<ArrowUpRight size={11} aria-hidden="true" />
            </button>
          </p>
        </div>
        {tokenConnected && tokenSnapshot ? (
          <div className="mt-3">
            <div role="status" className="flex items-center gap-2 text-[13px] font-medium text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 size={16} className="shrink-0" />{t('connections.metaAdsTokenConnected')}
            </div>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              <div className="flex justify-between gap-3 rounded-xl bg-overlay px-3 py-2.5 text-[12px]"><span className="text-cream-faint">{t('connections.metaAdsAccountCount')}</span><span className="text-right text-cream-dim">{tokenSnapshot.accountCount}</span></div>
              {tokenSnapshot.lastConnectedAt && <div className="flex justify-between gap-3 rounded-xl bg-overlay px-3 py-2.5 text-[12px]"><span className="text-cream-faint">{t('connections.metaAdsTokenLastConnected')}</span><span className="text-right text-cream-dim">{date(tokenSnapshot.lastConnectedAt)}</span></div>}
            </div>
            {tokenSnapshot.accounts.length > 1 ? (
              <label className="mt-2 block text-[11px] text-cream-faint">{t('connections.metaAdsTokenSelectedAccount')}
                <select value={tokenSnapshot.selectedAccountId ?? ''} disabled={tokenBusy !== null}
                  onChange={(event) => void runToken('select', event.target.value)}
                  className="mt-1 h-9 w-full rounded-lg border border-line bg-ink-800 px-3 text-[12px] text-cream outline-none focus:border-accent/50">
                  {tokenSnapshot.accounts.map(account => (
                    <option key={account.id} value={account.id}>{account.name} ({account.id}{account.currency ? ' · ' + account.currency : ''})</option>
                  ))}
                </select>
              </label>
            ) : tokenSnapshot.accounts[0] && (
              <p className="mt-2 text-[11px] text-cream-faint">
                {t('connections.metaAdsTokenSelectedAccount')} {tokenSnapshot.accounts[0].name} · {tokenSnapshot.accounts[0].id}
                {tokenSnapshot.accounts[0].currency ? ' · ' + tokenSnapshot.accounts[0].currency : ''}
              </p>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" onClick={() => void runToken('refresh')} disabled={tokenBusy !== null}
                className="focus-ring flex items-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-[12px] text-cream-dim hover:bg-overlay hover:text-cream disabled:opacity-50">
                <RefreshCw size={12} className={tokenBusy === 'refresh' ? 'animate-spin' : ''} />{t('connections.metaAdsTokenRefresh')}
              </button>
              <button type="button" onClick={() => void runToken('disconnect')} disabled={tokenBusy !== null}
                className="focus-ring flex items-center gap-1.5 rounded-full border border-red-500/20 px-3 py-1.5 text-[12px] text-red-600 hover:bg-red-500/10 disabled:opacity-50 dark:text-red-400">
                <Unplug size={12} />{t('connections.disconnect')}
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-3 space-y-2.5">
            <input value={tokenInput} onChange={(event) => setTokenInput(event.target.value)} type="password" autoComplete="off" spellCheck={false}
              data-meta-ads-token-input="" placeholder={t('connections.metaAdsTokenPlaceholder')} aria-label={t('connections.metaAdsTokenPlaceholder')}
              className="w-full rounded-lg border border-line bg-ink-800 px-3 py-2 text-[13px] text-cream outline-none placeholder:text-cream-faint focus:border-accent/60" />
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" onClick={() => void runToken('connect', tokenInput)} disabled={tokenBusy !== null || !tokenInput.trim()}
                className="focus-ring flex items-center gap-2 rounded-full bg-accent px-4 py-2 text-[12px] font-medium text-[rgb(var(--bg-app))] shadow-card hover:bg-accent-bright disabled:cursor-wait disabled:opacity-50">
                {tokenBusy === 'connect' ? <LoaderCircle size={14} className="animate-spin" /> : <Plug size={14} />}
                {tokenBusy === 'connect' ? t('connections.metaAdsTokenConnecting') : t('connections.metaAdsTokenConnect')}
              </button>
            </div>
            {(tokenError || tokenSnapshot?.lastError) && (
              <p role="alert" className="break-words text-[12px] leading-5 text-red-600 dark:text-red-400">{tokenError || tokenSnapshot?.lastError}</p>
            )}
          </div>
        )}
        {tokenConnected && tokenError && <p role="alert" className="mt-2 break-words text-[12px] leading-5 text-amber-700 dark:text-amber-300">{tokenError}</p>}
      </div>
    </section>
  )
}
