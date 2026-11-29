import { useEffect, useState } from 'react'
import { AlertTriangle, ArrowUpRight, CheckCircle2, LoaderCircle, RefreshCw, Signal, Unplug } from 'lucide-react'
import { TikTokAdsConnectionSnapshot } from '@shared/connections'
import { useT, type I18nKey } from '../i18n'
import BrandIcon from './BrandIcon'
import { useConnectionOverviewStatus, type ConnectionOverviewReport } from './connectionOverviewStatus'

const emptySnapshot: TikTokAdsConnectionSnapshot = {
  definition: {
    id: 'tiktok-ads',
    kind: 'oauth',
    label: 'TikTok Ads',
    description: '',
    capabilities: ['mcp']
  },
  status: 'disconnected',
  connected: false
}

type Operation = 'status' | 'begin' | 'cancel' | 'disconnect' | 'open'

const actionErrors: Record<Operation, I18nKey> = {
  status: 'connections.statusReadFailed',
  begin: 'connections.authorizationStartFailed',
  cancel: 'connections.authorizationCancelFailed',
  disconnect: 'connections.disconnectionFailed',
  open: 'connections.authorizationOpenFailed'
}

function probeErrorLabel(probe: { kind: string; detail?: string }): I18nKey {
  if (probe.kind === 'network') return 'connections.tiktokProbeUnreachable'
  if (probe.kind === 'not-authorized') return 'connections.tiktokProbeNoAuth'
  if (probe.kind === 'probe-timeout' || probe.detail === 'probe-timeout') return 'connections.connectivityCheckTimedOut'
  if (probe.kind === 'probe-unavailable') return 'connections.connectivityCheckFailed'
  return 'connections.tiktokProbeApiFailed'
}

/**
 * Which advertisers the readings use. TikTok's report API needs an
 * advertiser id per call and the authorization does not always say which
 * ones it covers, so the user can list them here (ids only, stored by Main).
 */
function ReadingAdvertisers() {
  const t = useT()
  const [saved, setSaved] = useState<string[] | null>(null)
  const [granted, setGranted] = useState<string[]>([])
  const [draft, setDraft] = useState('')
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'invalid-input' | 'write-failed'>('idle')

  useEffect(() => {
    let active = true
    void window.electronAPI
      .ttReadingAdvertisers()
      .then((value) => {
        if (!active) return
        setSaved(value.selected)
        setGranted(value.granted)
        setDraft(value.selected.join(', '))
      })
      .catch(() => {
        if (active) setSaved([])
      })
    return () => {
      active = false
    }
  }, [])

  const save = async () => {
    setState('saving')
    try {
      const result = await window.electronAPI.ttReadingSetAdvertisers({ advertiserIds: draft })
      if (result.ok) {
        setSaved(result.selected)
        setDraft(result.selected.join(', '))
        setState('saved')
      } else {
        setState(result.error)
      }
    } catch {
      setState('write-failed')
    }
  }

  const dirty = saved !== null && draft.trim() !== saved.join(', ')
  const empty = saved !== null && saved.length === 0 && draft.trim() === ''
  const shownGranted = granted.slice(0, 3).join(', ') + (granted.length > 3 ? '…' : '')
  const hint =
    state === 'invalid-input'
      ? { text: t('boards.tt.invalidAdvertisers'), tone: 'error' as const }
      : state === 'write-failed'
        ? { text: t('connections.tiktokAdvertisersFailed'), tone: 'error' as const }
        : state === 'saved'
          ? { text: t('connections.tiktokAdvertisersSaved'), tone: 'plain' as const }
          : empty && granted.length > 0
            ? { text: t('connections.tiktokAdvertisersGranted', { n: granted.length, ids: shownGranted }), tone: 'plain' as const }
            : empty
              ? { text: t('connections.tiktokAdvertisersNone'), tone: 'warning' as const }
              : { text: t('connections.tiktokAdvertisersHint'), tone: 'plain' as const }

  return (
    <div className="mt-3 rounded-xl bg-overlay px-3 py-3">
      <label htmlFor="tiktok-reading-advertisers" className="text-[12px] leading-[18px] text-cream-faint">
        {t('connections.tiktokAdvertisers')}
      </label>
      <div className="mt-1.5 flex gap-2">
        <input
          id="tiktok-reading-advertisers"
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value)
            setState('idle')
          }}
          disabled={saved === null}
          inputMode="numeric"
          spellCheck={false}
          placeholder="7300000000000000000, 7311111111111111111"
          className="min-w-0 flex-1 rounded-lg border border-line bg-ink-850 px-2 py-1 font-mono text-[12px] leading-[18px] text-cream outline-none transition placeholder:text-cream-faint focus:border-accent/50 disabled:opacity-50"
        />
        <button
          type="button"
          onClick={() => void save()}
          disabled={!dirty || state === 'saving'}
          className="min-h-8 focus-ring shrink-0 rounded-lg border border-line px-3 py-1 text-[12px] leading-[18px] text-cream-dim hover:bg-overlay hover:text-cream disabled:opacity-40"
        >
          {t('connections.tiktokAdvertisersSave')}
        </button>
      </div>
      <p
        role={hint.tone === 'error' ? 'alert' : undefined}
        className={`mt-1.5 break-words text-[12px] leading-[18px] ${
          hint.tone === 'error'
            ? 'text-red-600 dark:text-red-400'
            : hint.tone === 'warning'
              ? 'text-[#866021] dark:text-[#DAC393]'
              : 'text-cream-faint'
        }`}
      >
        {hint.text}
      </p>
    </div>
  )
}

/**
 * TikTok Ads official MCP connector card. The whole OAuth exchange lives in
 * Main (discovery → dynamic client registration → PKCE loopback → browser
 * authorize → token): this card only renders secret-free snapshots and
 * forwards connect/cancel/disconnect intents.
 */
export default function TikTokAdsConnectionCard({ reportOverviewStatus }: { reportOverviewStatus?: ConnectionOverviewReport } = {}) {
  const t = useT()
  const [snapshot, setSnapshot] = useState<TikTokAdsConnectionSnapshot>(emptySnapshot)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<Operation | null>(null)
  const [probe, setProbe] = useState<{ running: boolean; result: { ok: boolean; kind: string; detail?: string; checkedAt: number } | null }>({ running: false, result: null })

  useEffect(() => {
    let active = true
    let receivedEvent = false
    void window.electronAPI.tiktokStatus().then((value) => {
      if (active && !receivedEvent) setSnapshot(value)
    }).catch(() => {
      if (active && !receivedEvent) setActionError('status')
    })
    const unsubscribe = window.electronAPI.onTiktokStatus((value) => {
      receivedEvent = true
      if (active) {
        setSnapshot(value)
        setActionError(current => current === 'status' ? null : current)
      }
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  // 授权状态与网络可达是两回事：连接成功或重连后清掉上次的探测黄灯。
  useEffect(() => {
    if (snapshot.connected && snapshot.lastConnectedAt && (!probe.result || probe.result.checkedAt < snapshot.lastConnectedAt)) {
      setProbe((current) => (current.result ? { running: current.running, result: null } : current))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot.lastConnectedAt])

  const runConnectionAction = async (operation: Exclude<Operation, 'open'>, action: () => Promise<TikTokAdsConnectionSnapshot>) => {
    setBusy(true)
    setActionError(null)
    try {
      setSnapshot(await action())
    } catch {
      setActionError(operation)
    } finally {
      setBusy(false)
    }
  }

  const begin = () => runConnectionAction('begin', () => window.electronAPI.tiktokBegin())
  const cancel = () => runConnectionAction('cancel', () => window.electronAPI.tiktokCancel())
  const disconnect = () => runConnectionAction('disconnect', () => window.electronAPI.tiktokDisconnect())

  const openAuthorization = async () => {
    if (!snapshot.authorizationUrl) return
    setBusy(true)
    setActionError(null)
    try {
      if (!await window.electronAPI.tiktokOpenUrl(snapshot.authorizationUrl)) setActionError('open')
    } catch {
      setActionError('open')
    } finally {
      setBusy(false)
    }
  }

  /** 真实连通检测：点一下做一次真实 MCP 握手，如实显示网络是否到得了 TikTok。 */
  const runProbe = async () => {
    setProbe({ running: true, result: null })
    try {
      setProbe({ running: false, result: await window.electronAPI.tiktokProbe() })
    } catch {
      setProbe({ running: false, result: { ok: false, kind: 'probe-unavailable', checkedAt: Date.now() } })
    }
  }

  const isWaiting = snapshot.status === 'waiting_for_user'
  const isConnecting = snapshot.status === 'connecting'
  const isFailed = snapshot.status === 'failed'
  const isDegraded = snapshot.status === 'degraded' || snapshot.status === 'needs_attention'
  const isConnected = snapshot.connected
  const hasConnection = isConnected && !isWaiting && !isConnecting && !isFailed && !isDegraded
  const tokenExpiry = snapshot.tokenExpiresAt
    ? new Date(snapshot.tokenExpiresAt).toLocaleString()
    : null
  const tokenExpired = snapshot.status !== 'disconnected' && !isWaiting && !isConnecting
    && typeof snapshot.tokenExpiresAt === 'number' && snapshot.tokenExpiresAt > 0 && snapshot.tokenExpiresAt <= Date.now()
  const probeFailed = hasConnection && probe.result?.ok === false
  useConnectionOverviewStatus(reportOverviewStatus, 'tiktok', actionError ? 'failed'
    : snapshot === emptySnapshot ? 'checking' : tokenExpired ? 'expired' : probeFailed ? 'failed' : snapshot.status)
  const lastConnected = snapshot.lastConnectedAt
    ? new Date(snapshot.lastConnectedAt).toLocaleString()
    : null

  return (
    <section className="rounded-2xl border border-line bg-ink-850 p-5" aria-labelledby="tiktok-connection-heading" aria-busy={busy}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 basis-[260px]">
          <div className="flex min-h-10 items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-overlay text-cream">
            <BrandIcon brand="tiktok" size={32} />
          </span>
            <h2 id="tiktok-connection-heading" className="text-[15px] font-semibold text-cream">{t('connections.tiktok')}</h2>
          </div>
            <p className="mt-3 max-w-[560px] text-[12px] leading-5 text-cream-dim">
              {t('connections.tiktokDescription')}
            </p>
        </div>
        {!isConnected && !isWaiting && !isConnecting && !isFailed && !isDegraded && (
          <button
            onClick={() => void begin()}
            disabled={busy}
            className="min-h-8 focus-ring flex shrink-0 items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-[13px] font-medium text-[rgb(var(--bg-app))] transition hover:bg-accent-bright disabled:opacity-50"
          >
            {t('connections.tiktokConnect')}
          </button>
        )}
      </div>

      {actionError && <p role="alert" className="mt-3 text-[12px] text-red-600 dark:text-red-400">{t(actionErrors[actionError])}</p>}
      {actionError === 'status' && (
        <button type="button" onClick={() => void runConnectionAction('status', () => window.electronAPI.tiktokStatus())}
          disabled={busy} className="focus-ring mt-3 rounded-lg border border-line px-3 py-1.5 text-[12px] text-cream-dim hover:bg-overlay disabled:opacity-50">
          {t('connections.retry')}
        </button>
      )}
      {isConnecting && (
        <div role="status" className="mt-4 flex items-center gap-2 text-[12px] text-cream-dim">
          <LoaderCircle size={14} className="animate-spin text-accent" />
          {t('connections.tiktokDiscovering')}
        </div>
      )}

      {isWaiting && (
        <div className="mt-4">
          <div role="status" className="flex items-center gap-2 text-[13px] font-medium text-amber-700 dark:text-amber-300">
            <LoaderCircle size={14} className="animate-spin" />
            {t('connections.tiktokWaiting')}
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              onClick={() => void openAuthorization()}
              disabled={busy || !snapshot.authorizationUrl}
              className="min-h-8 focus-ring flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-[12px] text-cream-dim hover:text-cream disabled:opacity-50"
            >
              <ArrowUpRight size={12} /> {t('connections.tiktokOpenLink')}
            </button>
            <button
              onClick={() => void cancel()}
              disabled={busy}
              className="min-h-8 focus-ring rounded-lg px-3 py-1.5 text-[12px] text-cream-faint hover:text-cream disabled:opacity-50"
            >
              {t('connections.cancel')}
            </button>
          </div>
        </div>
      )}

      {hasConnection && (
        <div className="mt-4">
          {tokenExpired ? (
            <div role="status" className="mb-3 flex items-center gap-2 text-[13px] font-medium text-amber-700 dark:text-amber-300"><AlertTriangle size={16} className="shrink-0" />{t('connections.authorizationExpired')}</div>
          ) : (
            <div role="status" className="mb-3 flex items-center gap-2 text-[13px] font-medium text-emerald-700 dark:text-emerald-400"><CheckCircle2 size={16} className="shrink-0" />{t('connections.tiktokConnected')}</div>
          )}
          {/* Authorization status and probe results describe different checks. */}
          {probe.result && !probe.result.ok && (
            <div role="alert" className="mb-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12px] leading-[18px] text-amber-800 dark:text-amber-200">
              <span className="font-medium">
                {t(probeErrorLabel(probe.result))}
              </span>
              {probe.result.kind === 'network' && (
                <span className="mt-0.5 block text-cream-faint">{t('connections.tiktokProbeNetworkHint')}</span>
              )}
              {probe.result.kind !== 'not-authorized' && probe.result.detail && (
                <details className="mt-1 text-cream-faint">
                  <summary className="focus-ring w-fit cursor-pointer rounded">{t('boards.reading.details')}</summary>
                  <p className="mt-0.5 break-words">{probe.result.detail}</p>
                </details>
              )}
            </div>
          )}
          {probe.result?.ok && (
            <div role="status" className="mb-3 flex items-center gap-2 text-[12px] text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 size={14} /> {t('connections.tiktokProbeOk')}
            </div>
          )}
          <ReadingAdvertisers />
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void runProbe()}
              disabled={busy || probe.running}
              className="min-h-8 focus-ring flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-[12px] leading-[18px] text-cream-dim hover:bg-overlay hover:text-cream disabled:opacity-50"
            >
              {probe.running ? <LoaderCircle size={12} className="animate-spin" /> : <Signal size={12} />} {t('connections.tiktokProbe')}
            </button>
            <button
              type="button"
              onClick={() => void begin()}
              disabled={busy}
              className="min-h-8 focus-ring flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-[12px] leading-[18px] text-cream-dim hover:bg-overlay hover:text-cream disabled:opacity-50"
            >
              <RefreshCw size={12} /> {t('connections.tiktokReauthorize')}
            </button>
            <button
              type="button"
              onClick={() => void disconnect()}
              disabled={busy}
              className="min-h-8 focus-ring flex items-center gap-1.5 rounded-lg border border-red-500/20 px-3 py-1.5 text-[12px] leading-[18px] text-red-600 hover:bg-red-500/10 disabled:opacity-50 dark:text-red-400"
            >
              <Unplug size={12} /> {t('connections.disconnect')}
            </button>
          </div>
          <details className="mt-4 border-t border-line pt-3">
            <summary className="focus-ring w-fit cursor-pointer rounded text-[12px] leading-5 text-cream-dim hover:text-cream">
              {t('connections.tiktokDetails')}
            </summary>
            <dl className="mt-3 grid gap-x-6 gap-y-3 text-[12px] sm:grid-cols-2">
              <div><dt className="text-cream-faint">{t('connections.tiktokServer')}</dt><dd className="mt-1 text-cream-dim">{t('connections.tiktokOfficial')}</dd></div>
              <div><dt className="text-cream-faint">{t('connections.tiktokTokenExpires')}</dt><dd className="mt-1 break-words tabular-nums text-cream-dim">{tokenExpiry ?? '—'}</dd></div>
              {lastConnected && <div><dt className="text-cream-faint">{t('connections.tiktokLastConnected')}</dt><dd className="mt-1 break-words tabular-nums text-cream-dim">{lastConnected}</dd></div>}
            </dl>
            <p className="mt-3 text-[12px] leading-5 text-cream-faint">{t('connections.tiktokNote')}</p>
          </details>
        </div>
      )}

      {(isFailed || isDegraded) && (
        <div className="mt-4">
          <div role="alert" className={`flex items-center gap-2 text-[13px] font-medium ${tokenExpired ? 'text-amber-700 dark:text-amber-300' : 'text-red-600 dark:text-red-400'}`}>
            <AlertTriangle size={15} /> {t(tokenExpired ? 'connections.authorizationExpired' : 'connections.tiktokFailed')}
          </div>
          <p className="mt-1 break-words text-[12px] leading-[18px] text-cream-dim">
            {snapshot.lastError || t(tokenExpired ? 'connections.tiktokTokenExpired' : 'connections.connectionVerifyFailed')}
          </p>
          <div className="mt-3 flex gap-2">
            <button
              onClick={() => void begin()}
              disabled={busy}
              className="min-h-8 focus-ring flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-[12px] font-medium text-[rgb(var(--bg-app))] hover:bg-accent-bright disabled:opacity-50"
            >
              <RefreshCw size={12} /> {t(tokenExpired ? 'connections.tiktokReauthorize' : 'connections.retry')}
            </button>
            <button
              onClick={() => void cancel()}
              disabled={busy}
              className="min-h-8 focus-ring rounded-lg px-3 py-1.5 text-[12px] text-cream-faint hover:text-cream disabled:opacity-50"
            >
              {t('connections.cancel')}
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
