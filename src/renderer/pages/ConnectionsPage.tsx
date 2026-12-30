import { UpcomingMeasurementPartners } from '../components/UpcomingConnections'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import QRCode from 'qrcode'
import { AlertTriangle, ArrowLeft, ArrowUpRight, Check, ChevronRight, LoaderCircle, LockKeyhole, MessageCircle, PenLine, Plug, QrCode, RefreshCw, Unplug } from 'lucide-react'
import { FeishuCapability, FeishuConnectionSnapshot, FeishuOAuthAuthorizationView, FeishuRegistrationView , FEISHU_CAPABILITY_SCOPES } from '@shared/connections'
import { useAppStore } from '../store'
import { useT, I18nKey } from '../i18n'
import McpConnectionsSection, { AdzviserConnectionSection, SocialpetaConnectionSection } from '../components/McpConnectionsSection'
import AdsCopyModelsSection from '../components/AdsCopyModelsSection'
import TikTokAdsConnectionCard from '../components/TikTokAdsConnectionCard'
import MetaAdsConnectionCard from '../components/MetaAdsConnectionCard'
import AppsFlyerConnectionCard from '../components/AppsFlyerConnectionCard'
import AdjustConnectionCard from '../components/AdjustConnectionCard'
import FigmaConnectionCard from '../components/FigmaConnectionCard'
import DingTalkConnectionCard from '../components/DingTalkConnectionCard'
import FeishuDirectConnectionCard from '../components/FeishuDirectConnectionCard'
import BrandIcon from '../components/BrandIcon'
import JianyingConnectionCard, { useJianyingConnection } from '../components/JianyingConnectionCard'
import type { ConnectionOverviewId, ConnectionOverviewStatus } from '../components/connectionOverviewStatus'

const detailIds = ['feishu', 'feishu-direct', 'dingtalk', 'tiktok', 'meta', 'appsflyer', 'adjust', 'figma', 'jianying', 'socialpeta', 'adzviser', 'mcp', 'copy-models'] as const
type ConnectionDetail = typeof detailIds[number]
type BadgeTone = 'neutral' | 'positive' | 'attention' | 'error'
type OverviewBadge = { label: I18nKey; tone: BadgeTone; pending?: boolean }

const notConnectedBadge: OverviewBadge = { label: 'connections.notConnected', tone: 'neutral' }
const failedBadge: OverviewBadge = { label: 'connections.overview.error', tone: 'error' }

const statusBadges: Record<ConnectionOverviewStatus, OverviewBadge> = {
  checking: { label: 'connections.checking', tone: 'neutral', pending: true },
  disconnected: notConnectedBadge,
  connecting: { label: 'connections.overview.connecting', tone: 'neutral', pending: true },
  waiting_for_user: notConnectedBadge,
  connected: { label: 'connections.connected', tone: 'positive' },
  expired: { label: 'connections.overview.expired', tone: 'attention' },
  degraded: failedBadge,
  needs_attention: failedBadge,
  failed: failedBadge
}

const badgeStyles: Record<BadgeTone, string> = {
  neutral: 'text-cream-dim',
  positive: 'text-emerald-700 dark:text-emerald-400',
  attention: 'text-amber-800 dark:text-amber-300',
  error: 'text-red-700 dark:text-red-400'
}

type OverviewEntry = {
  id: ConnectionDetail | 'google'
  title: string
  description: I18nKey
  icon: ReactNode
  badge?: OverviewBadge
}

function detailFromLocation(search: string, hash: string): ConnectionDetail | undefined {
  const value = new URLSearchParams(search).get('connection') ?? hash.slice(1)
  if (value === 'mcp-connections') return 'mcp'
  return detailIds.find(id => id === value)
}

function ConnectionOverviewRow({ entry, open }: { entry: OverviewEntry; open: (id: ConnectionDetail) => void }) {
  const t = useT()
  const { id, title, icon, badge } = entry
  const description = t(entry.description)
  const label = badge ? t(badge.label) : undefined
  const className = 'flex min-h-16 w-full min-w-0 items-center gap-2.5 rounded-xl border border-line bg-ink-850 px-3 py-2.5 text-left'
  const content = <>
    <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-overlay text-cream-dim">{icon}</span>
    <span className="min-w-0 flex-1">
      <span className="block truncate text-[13px] font-medium leading-5 text-cream">{title}</span>
      <span title={description} className="block truncate text-[12px] leading-4 text-cream-dim">{description}</span>
    </span>
    {badge && <span data-connection-status title={label} className={`max-w-[36%] shrink-0 truncate text-[11px] font-medium ${badgeStyles[badge.tone]}`}>
      {badge.pending && <LoaderCircle size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />}
      <span className={badge.pending ? 'sr-only' : undefined}>{label}</span>
    </span>}
  </>
  return <li data-connection-row={id}>
    {id === 'google' ? <div className={className}>{content}</div> : (
      <button id={`connection-open-${id}`} type="button" onClick={() => open(id)}
        className={`${className} focus-ring transition-colors hover:bg-overlay`}>
        {content}
        <ChevronRight size={14} className="shrink-0 text-cream-faint" aria-hidden="true" />
      </button>
    )}
  </li>
}

const emptySnapshot: FeishuConnectionSnapshot = {
  definition: {
    id: 'feishu',
    kind: 'channel',
    label: '飞书',
    description: '',
    capabilities: ['messaging']
  },
  status: 'disconnected',
  state: 'idle',
  connected: false,
  authorizedCapabilities: ['messaging']
}

export default function ConnectionsPage() {
  const t = useT()
  const navigate = useNavigate()
  const location = useLocation()
  const selected = detailFromLocation(location.search, location.hash)
  const scrollPane = useRef<HTMLDivElement>(null)
  const detailPane = useRef<HTMLDivElement>(null)
  const overviewScroll = useRef(0)
  const previousDetail = useRef<ConnectionDetail>()
  const [socialpetaStatus, setSocialpetaStatus] = useState<ConnectionOverviewStatus>('checking')
  const [adzviserStatus, setAdzviserStatus] = useState<ConnectionOverviewStatus>('checking')
  const [mcpStatus, setMcpStatus] = useState<ConnectionOverviewStatus>('checking')
  const [overviewStatuses, setOverviewStatuses] = useState<Partial<Record<ConnectionOverviewId, ConnectionOverviewStatus>>>({})
  const reportOverviewStatus = useCallback((id: ConnectionOverviewId, status: ConnectionOverviewStatus) => {
    setOverviewStatuses(current => current[id] === status ? current : { ...current, [id]: status })
  }, [])
  const jianying = useJianyingConnection()
  const [snapshot, setSnapshot] = useState<FeishuConnectionSnapshot>(emptySnapshot)
  const [statusUnavailable, setStatusUnavailable] = useState(false)
  const [feishuActionError, setFeishuActionError] = useState<string | null>(null)
  const [registration, setRegistration] = useState<FeishuRegistrationView | null>(null)
  const [qrData, setQrData] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [appId, setAppId] = useState('')
  const [appSecret, setAppSecret] = useState('')
  const [brand, setBrand] = useState<'feishu' | 'lark'>('feishu')
  const [checked, setChecked] = useState(false)
  const [oauthCapability, setOauthCapability] = useState<FeishuCapability>('docs.read')
  const [oauthAuthorization, setOauthAuthorization] = useState<FeishuOAuthAuthorizationView | null>(null)
  const [oauthError, setOauthError] = useState<string | null>(null)
  const [oauthBusy, setOauthBusy] = useState(false)

  useEffect(() => {
    let active = true
    let statusRevision = 0
    const refresh = () => {
      const revision = statusRevision
      void window.electronAPI.feishuStatus().then(value => {
        if (active && revision === statusRevision) {
          setSnapshot(value)
          setStatusUnavailable(false)
        }
      }).catch(() => {
        if (active && revision === statusRevision) setStatusUnavailable(true)
      })
    }
    const unsubscribe = window.electronAPI.onFeishuStatus((value) => {
      statusRevision += 1
      if (active) {
        setSnapshot(value)
        setStatusUnavailable(false)
      }
    })
    refresh()
    // Defensive poll while the page is open: a missed broadcast (fast startup
    // transition before the subscription lands) self-heals within seconds.
    const poll = setInterval(refresh, 5_000)
    return () => {
      active = false
      unsubscribe()
      clearInterval(poll)
    }
  }, [])

  useLayoutEffect(() => {
    const pane = scrollPane.current
    if (!pane) return
    if (selected) {
      pane.scrollTop = 0
      detailPane.current?.focus({ preventScroll: true })
    } else if (previousDetail.current) {
      pane.scrollTop = overviewScroll.current
      document.getElementById(`connection-open-${previousDetail.current}`)?.focus({ preventScroll: true })
    }
    previousDetail.current = selected
  }, [selected])

  const openConnection = (id: ConnectionDetail) => {
    if (scrollPane.current) overviewScroll.current = scrollPane.current.scrollTop
    const query = new URLSearchParams(location.search)
    query.set('connection', id)
    navigate({ pathname: location.pathname, search: query.toString() }, { state: { fromConnectionsOverview: true } })
  }

  const closeConnection = () => {
    if (location.state?.fromConnectionsOverview) {
      navigate(-1)
      return
    }
    const query = new URLSearchParams(location.search)
    query.delete('connection')
    navigate({ pathname: location.pathname, search: query.toString() }, { replace: true })
  }

  useEffect(() => {
    if (!registration?.verificationUriComplete) {
      setQrData(null)
      return
    }
    let active = true
    void QRCode.toDataURL(registration.verificationUriComplete, {
      margin: 2,
      width: 256,
      color: { dark: '#201d1a', light: '#fffdfa' }
    }).then((data) => {
      if (active) setQrData(data)
    })
    return () => {
      active = false
    }
  }, [registration])

  const runFeishuAction = async (failure: I18nKey, action: () => Promise<void>) => {
    setBusy(true)
    setFeishuActionError(null)
    try {
      await action()
    } catch {
      setFeishuActionError(t(failure))
    } finally {
      setBusy(false)
    }
  }

  const begin = () => runFeishuAction('connections.authorizationStartFailed', async () => {
    setChecked(false)
    const result = await window.electronAPI.feishuBeginConnection(brand)
    setSnapshot(result.snapshot)
    setRegistration(result.ok ? result.registration ?? null : null)
    setShowAdvanced(!result.ok)
    if (!result.ok) setFeishuActionError(result.error)
  })

  const cancel = () => runFeishuAction('connections.authorizationCancelFailed', async () => {
    setRegistration(null)
    setSnapshot(await window.electronAPI.feishuCancelConnection())
  })

  // 更新模式扫码：确认页预填缺失权限，确认后 Main 自动打开授权页续走一键授权。
  const beginRepair = () => runFeishuAction('connections.authorizationStartFailed', async () => {
    setChecked(false)
    const result = await window.electronAPI.feishuBeginRepair()
    setSnapshot(result.snapshot)
    if (result.ok) setRegistration(result.registration ?? null)
    else setFeishuActionError(result.error)
  })

  const connectManual = () => runFeishuAction('connections.feishuCredentialsFailed', async () => {
    const result = await window.electronAPI.feishuConnectManual({ appId, appSecret, brand })
    setSnapshot(result.snapshot)
    setAppSecret('')
    if (result.ok) {
      setShowAdvanced(false)
      setAppId('')
    } else setFeishuActionError(result.error)
  })

  const disconnect = () => runFeishuAction('connections.disconnectionFailed', async () => {
    setRegistration(null)
    setSnapshot(await window.electronAPI.feishuDisconnect())
  })

  const testConnection = () => runFeishuAction('connections.connectivityCheckFailed', async () => {
    setChecked(false)
    setSnapshot(await window.electronAPI.feishuStatus())
    setStatusUnavailable(false)
    setChecked(true)
  })

  const beginOAuth = async (capability: FeishuCapability | 'all' = oauthCapability) => {
    setOauthBusy(true)
    setOauthError(null)
    try {
      const result = await window.electronAPI.feishuBeginOAuth(capability)
      setSnapshot(result.snapshot)
      if (!result.ok) {
        setOauthError(result.error)
        return
      }
      setOauthAuthorization(result.authorization)
      // Keep the link and polling available even when the browser does not open.
      const opened = await window.electronAPI.feishuOpenUrl(result.authorization.verificationUriComplete).catch(() => false)
      if (!opened) setOauthError(t('connections.authorizationOpenFailed'))
      const next = await window.electronAPI.feishuPollOAuth()
      setSnapshot(next)
      setOauthError(capability !== 'all' && !next.authorizedCapabilities.includes(capability) ? t('connections.authorizationFailed') : null)
    } catch {
      setOauthError(t('connections.authorizationStartFailed'))
    } finally {
      setOauthAuthorization(null)
      setOauthBusy(false)
    }
  }

  const verifyScopes = async () => {
    setOauthBusy(true)
    setOauthError(null)
    try {
      setSnapshot(await window.electronAPI.feishuVerifyScopes())
    } catch {
      setOauthError(t('connections.connectivityCheckFailed'))
    } finally {
      setOauthBusy(false)
    }
  }

  const isWaiting = snapshot.state === 'waiting_for_scan'
  const isRepairScan = snapshot.registrationMode === 'repair'
  const isConfiguring = ['starting_registration', 'registration_confirmed', 'storing_credentials', 'configuring_app', 'starting_channel', 'probing'].includes(snapshot.state)
  const isFailed = snapshot.status === 'failed'
  const isDegraded = snapshot.status === 'degraded'
  // The live websocket wins over the connect-state machine: during an SDK
  // self-reconnect the state field can lag while the channel is actually up.
  const isLive = snapshot.connected || snapshot.websocketState === 'connected'
  // Capabilities absent from the current user grant are separate from bot messaging.
  const missingScopes = (
    Object.entries(FEISHU_CAPABILITY_SCOPES) as [FeishuCapability, { scope: string; label: string }][]
  ).filter(([capability]) => !snapshot.authorizedCapabilities.includes(capability))
  const hasLimitedPermissions = isLive && missingScopes.length > 0
  const capabilityLabel: Record<FeishuCapability, I18nKey> = {
    'docs.read': 'connections.scopeDocsRead',
    'docs.write': 'connections.scopeDocsWrite',
    'docs.media': 'connections.scopeDocsMedia',
    'drive': 'connections.scopeDrive',
    'sheets.read': 'connections.scopeSheetsRead',
    'sheets.write': 'connections.scopeSheetsWrite',
    'bitable.read': 'connections.scopeBitableRead',
    'bitable.write': 'connections.scopeBitableWrite',
    'calendar.read': 'connections.scopeCalendarRead',
    'calendar.write': 'connections.scopeCalendarWrite',
    'tasks': 'connections.scopeTasks',
    'search': 'connections.scopeSearch',
    'messaging': 'connections.scopeDocsRead'
  }

  const tryInChat = () => {
    const store = useAppStore.getState()
    store.setCurrentSessionId(null)
    store.setComposerPrefill(t('connections.tryPrompt'))
    navigate('/')
  }

  const startMetaReading = () => {
    useAppStore.getState().setCurrentSessionId(null)
    navigate('/')
  }

  const expiredRegistration = !isLive && isFailed && (feishuActionError ?? snapshot.lastError)?.includes('二维码已过期')
  const feishuStatus: ConnectionOverviewStatus = statusUnavailable ? 'failed'
    : expiredRegistration ? 'expired'
    : feishuActionError ? 'failed'
    : snapshot === emptySnapshot ? 'checking'
    : isWaiting ? 'waiting_for_user'
    : isConfiguring ? 'connecting'
    : isFailed || isDegraded ? snapshot.status : isLive ? 'connected' : snapshot.status
  const feishuProblem = feishuActionError
    ?? (statusUnavailable ? t('connections.statusReadFailed') : null)
    ?? (isDegraded ? snapshot.lastError || t('connections.degradedHint') : null)
    ?? (isFailed ? snapshot.lastError || t('connections.errorHint') : null)
    ?? (snapshot.status === 'needs_attention' ? snapshot.lastError || t('connections.feishuAdminApprovalRequired') : null)
  const feishuBadge = statusBadges[feishuStatus]
  const showReconnectNote = window.electronAPI.platform === 'darwin' && (
    (selected === 'feishu' && feishuStatus === 'disconnected') ||
    ((selected === 'tiktok' || selected === 'appsflyer' || selected === 'adjust') &&
      overviewStatuses[selected] === 'disconnected')
  )
  const badgeFor = (id: ConnectionOverviewId) => statusBadges[overviewStatuses[id] ?? 'checking']
  const overview: OverviewEntry[] = [
    { id: 'feishu', title: t('connections.feishu'), description: 'connections.overview.feishu', icon: <BrandIcon brand="feishu" size={25} />, badge: feishuBadge },
    { id: 'feishu-direct', title: t('connections.feishuDirect'), description: 'connections.overview.feishuDirect', icon: <BrandIcon brand="feishu" size={25} />, badge: badgeFor('feishu-direct') },
    { id: 'dingtalk', title: t('connections.dingTalk'), description: 'connections.overview.dingtalk', icon: <BrandIcon brand="dingtalk" size={25} />, badge: badgeFor('dingtalk') },
    { id: 'tiktok', title: t('connections.tiktok'), description: 'connections.overview.tiktok', icon: <BrandIcon brand="tiktok" size={25} />, badge: badgeFor('tiktok') },
    { id: 'meta', title: 'Meta Ads', description: 'connections.overview.meta', icon: <BrandIcon brand="facebook" size={25} />, badge: badgeFor('meta') },
    { id: 'appsflyer', title: 'AppsFlyer', description: 'connections.overview.appsflyer', icon: <BrandIcon brand="appsflyer" size={25} />, badge: badgeFor('appsflyer') },
    { id: 'adjust', title: 'Adjust', description: 'connections.overview.adjust', icon: <BrandIcon brand="adjust" size={25} />, badge: badgeFor('adjust') },
    { id: 'figma', title: t('connections.figma'), description: 'connections.overview.figma', icon: <BrandIcon brand="figma" size={23} />, badge: badgeFor('figma') },
    { id: 'jianying', title: t('connections.jianying'), description: 'connections.overview.jianying', icon: <BrandIcon brand="jianying" size={25} />, badge: statusBadges[jianying.overviewStatus] },
    { id: 'socialpeta', title: t('connections.socialpeta'), description: 'connections.overview.socialpeta', icon: <BrandIcon brand="socialpeta" size={25} />, badge: statusBadges[socialpetaStatus] },
    { id: 'adzviser', title: t('connections.adzviser'), description: 'connections.overview.adzviser', icon: <BrandIcon brand="adzviser" size={25} />, badge: statusBadges[adzviserStatus] },
    { id: 'mcp', title: t('connections.mcpTitle'), description: 'connections.overview.mcp', icon: <Plug size={18} />, badge: statusBadges[mcpStatus] },
    { id: 'copy-models', title: t('adsCopy.section.title'), description: 'connections.overview.copyModels', icon: <PenLine size={18} /> },
    { id: 'google', title: 'Google Ads', description: 'connections.overview.google', icon: <BrandIcon brand="google" size={23} />, badge: { label: 'connections.overview.upcoming', tone: 'neutral' } }
  ]
  const detailTitle = overview.find(entry => entry.id === selected)?.title

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="app-drag flex h-12 shrink-0 items-center border-b border-line px-4">
        {selected ? (
          <button type="button" data-connections-back onClick={closeConnection}
            className="app-no-drag focus-ring flex items-center gap-2 rounded-md px-1.5 py-1 text-[13px] font-medium text-cream-dim hover:bg-overlay hover:text-cream">
            <ArrowLeft size={15} aria-hidden="true" />{t('connections.overview.back')}
          </button>
        ) : (
          <h1 className="text-[13px] font-medium text-cream">{t('connections.title')}</h1>
        )}
      </header>
      <div ref={scrollPane} data-connections-scroll className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">
        <div className="mx-auto max-w-[760px]">
          <div data-connections-overview hidden={Boolean(selected)}>
            <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,300px),1fr))] gap-2.5">
              {overview.map(entry => <ConnectionOverviewRow key={entry.id} entry={entry} open={openConnection} />)}
            </ul>
            <div className="mt-4"><UpcomingMeasurementPartners /></div>
          </div>
          <div ref={detailPane} hidden={!selected} tabIndex={-1} role="region" aria-label={detailTitle} className="outline-none">
          {showReconnectNote && <p className="mb-3 px-1 text-[12px] leading-5 text-cream-dim">
            {t(selected === 'feishu' ? 'connections.feishuLocalReconnectNote' : 'connections.localReconnectNote')}
          </p>}
          {/* Keep the existing authorization and edit state mounted when returning to the overview. */}
          <div hidden={selected !== 'feishu'} data-connection-detail="feishu">
          <section className="overflow-hidden rounded-2xl border border-line bg-ink-850" aria-labelledby="feishu-connection-heading">
            <div className="px-5 pt-5">
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-overlay"><BrandIcon brand="feishu" size={32} /></div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 id="feishu-connection-heading" className="text-[15px] font-semibold text-cream">{t('connections.feishu')}</h2>
                    {!isWaiting && !isConfiguring && <span role="status" className={`rounded-full bg-overlay px-2 py-0.5 text-[11px] font-medium ${badgeStyles[feishuBadge.tone]}`}>
                      {t(feishuBadge.label)}
                    </span>}
                  </div>
                </div>
              </div>
              <p className="mt-3 max-w-[560px] text-[12px] leading-5 text-cream-dim">{t('connections.feishuDescription')}</p>
            </div>
            {feishuProblem && <p role="alert" className="mt-3 break-words px-5 text-[12px] leading-5 text-red-700 dark:text-red-400">{feishuProblem}</p>}

            {!isLive && !isWaiting && !isConfiguring && !showAdvanced && (
              <div className="px-5 py-5">
                <div className="grid gap-2.5 text-[12px] text-cream-dim sm:grid-cols-3">
                  {[t('connections.benefitChat'), t('connections.benefitGroup'), t('connections.benefitDocs')].map((text) => (
                    <div key={text} className="flex items-start gap-2 rounded-xl bg-overlay px-3 py-2.5">
                      <Check size={13} className="mt-0.5 shrink-0 text-accent" />
                      <span>{text}</span>
                    </div>
                  ))}
                </div>
                <div className="mt-5 flex flex-wrap items-center gap-3">
                  <button onClick={() => void begin()} disabled={busy} className="min-h-8 focus-ring flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-[12px] font-medium text-[rgb(var(--bg-app))] hover:bg-accent-bright disabled:opacity-50">
                    <QrCode size={14} /> {t('connections.connect')}
                  </button>
                  <button onClick={() => setShowAdvanced(true)} className="min-h-8 focus-ring text-[12px] text-cream-faint underline decoration-line-strong underline-offset-4 hover:text-cream">{t('connections.advanced')}</button>
                </div>
                <div className="mt-4 flex items-center gap-2 text-[11px] text-cream-faint"><LockKeyhole size={12} />{t('connections.secureNote')}</div>
              </div>
            )}

            {isWaiting && (
              <div className="flex flex-col items-center px-5 py-6">
                <div className="mb-4 flex items-center gap-2 text-[14px] font-medium text-cream"><QrCode size={16} className="text-accent" />{isRepairScan ? t('connections.repairScanTitle') : t('connections.scanTitle')}</div>
                {qrData ? <img src={qrData} alt={t('connections.scanTitle')} className="h-64 w-64 rounded-xl border border-line bg-white p-2" /> : <div className="h-64 w-64 animate-pulse rounded-xl bg-overlay" />}
                <p className="mt-4 text-[12px] text-cream-dim">{isRepairScan ? t('connections.repairScanHint') : t('connections.scanHint')}</p>
                <p className="mt-1 text-[12px] text-amber-600 dark:text-amber-300">{t('connections.waiting')}</p>
                <div className="mt-4 flex flex-wrap justify-center gap-3">
                  <button onClick={() => registration && void window.electronAPI.feishuOpenUrl(registration.verificationUriComplete)} className="min-h-8 focus-ring flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-[12px] text-cream-dim hover:text-cream"><ArrowUpRight size={12} />{t('connections.openLink')}</button>
                  <button onClick={() => void begin()} disabled={busy} className="min-h-8 focus-ring flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-[12px] text-cream-dim hover:text-cream"><RefreshCw size={12} />{t('connections.regenerate')}</button>
                  <button onClick={() => void cancel()} disabled={busy} className="min-h-8 focus-ring rounded-lg px-3 py-1.5 text-[12px] text-cream-faint hover:text-cream">{t('connections.cancel')}</button>
                </div>
                <p className="mt-4 text-[11px] text-cream-faint">{t('connections.expires')}</p>
              </div>
            )}

            {isConfiguring && (
              <div className="px-5 py-7">
                <div className="flex items-center gap-3"><RefreshCw size={18} className="animate-spin text-accent" /><div><div className="text-[14px] font-medium text-cream">{t('connections.configuring')}</div><div className="mt-1 text-[12px] text-cream-faint">{t('connections.configuringHint')}</div></div></div>
              </div>
            )}

            {isLive && (
              <div className="px-5 pb-5 pt-4">
                <div className="flex flex-wrap items-center gap-2">
                  <button onClick={tryInChat} className="min-h-8 focus-ring flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-[rgb(var(--bg-app))] hover:bg-accent-bright"><MessageCircle size={12} />{t('connections.tryInChat')}</button>
                  <button onClick={() => void testConnection()} disabled={busy} className="min-h-8 focus-ring flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-[12px] text-cream-dim hover:text-cream disabled:opacity-50"><RefreshCw size={12} />{checked ? t('connections.checked') : t('connections.check')}</button>
                  {snapshot.consoleAuthUrl && hasLimitedPermissions && <button type="button" onClick={() => void beginRepair()} disabled={busy} className="focus-ring min-h-8 shrink-0 rounded-lg border border-amber-500/30 px-3 py-1.5 text-[12px] font-medium text-amber-800 hover:bg-amber-500/10 disabled:opacity-50 dark:text-amber-300">{t('connections.scopeGapRepair')}</button>}
                  <button onClick={() => void disconnect()} disabled={busy} className="min-h-8 focus-ring flex items-center gap-1.5 rounded-lg border border-red-500/20 px-3 py-1.5 text-[12px] text-red-500 hover:bg-red-500/10"><Unplug size={12} />{t('connections.disconnect')}</button>
                </div>
                <details className="mt-4 border-t border-line pt-3">
                  <summary className="focus-ring w-fit cursor-pointer rounded text-[12px] leading-5 text-cream-dim hover:text-cream">{t('connections.tiktokDetails')}</summary>
                  <div className="mt-3 grid gap-2 sm:grid-cols-2">
                    <InfoRow label={t('connections.account')} value={snapshot.appIdMasked ?? '—'} />
                    <InfoRow label={t('connections.bot')} value={snapshot.botName ?? t('connections.defaultBot')} />
                    <InfoRow label={t('connections.messages')} value={t('connections.connected')} good />
                    <InfoRow label={t('connections.docs')} value={t('connections.onDemand')} />
                  </div>
                </details>
                <details className="mt-3 border-t border-line pt-3">
                  <summary className="focus-ring w-fit cursor-pointer rounded text-[12px] leading-5 text-cream-dim hover:text-cream">{t('connections.extraAccess')}</summary>
                  <div className="pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap gap-2">
                      <button onClick={() => void beginOAuth('all')} disabled={oauthBusy} className="min-h-8 focus-ring rounded-lg bg-accent px-3 py-1.5 text-[11px] font-medium text-[rgb(var(--bg-app))] hover:bg-accent-bright disabled:opacity-50">{t('connections.authorizeAll')}</button>
                      <button onClick={() => void verifyScopes()} disabled={oauthBusy} className="min-h-8 focus-ring flex items-center gap-1 rounded-lg border border-line px-3 py-1.5 text-[11px] text-cream-dim hover:text-cream disabled:opacity-50"><RefreshCw size={11} />{t('connections.verifyScopes')}</button>
                    </div>
                  </div>
                  <p className="mt-1 text-[11px] leading-5 text-cream-faint">{t('connections.extraAccessHint')}</p>

                  {/* 权限核验清单：已授权 ✓ / 未授权 ○ */}
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {([
                      ['docs.read', 'connections.scopeDocsRead'],
                      ['docs.write', 'connections.scopeDocsWrite'],
                      ['docs.media', 'connections.scopeDocsMedia'],
                      ['drive', 'connections.scopeDrive'],
                      ['sheets.read', 'connections.scopeSheetsRead'],
                      ['sheets.write', 'connections.scopeSheetsWrite'],
                      ['bitable.read', 'connections.scopeBitableRead'],
                      ['bitable.write', 'connections.scopeBitableWrite'],
                      ['calendar.read', 'connections.scopeCalendarRead'],
                      ['calendar.write', 'connections.scopeCalendarWrite'],
                      ['tasks', 'connections.scopeTasks']
                    ] as [FeishuCapability, I18nKey][]).map(([capability, key]) => {
                      const granted = snapshot.authorizedCapabilities.includes(capability)
                      return (
                        <span
                          key={capability}
                          className={`flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] ${
                            granted
                              ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                              : 'bg-overlay text-cream-faint'
                          }`}
                        >
                          {granted ? <Check size={10} /> : <span className="inline-block h-[6px] w-[6px] rounded-full border border-current opacity-60" />}
                          {t(key)}
                        </span>
                      )
                    })}
                  </div>

                  {snapshot.consoleAuthUrl && hasLimitedPermissions && (
                    <div className="mt-3 rounded-xl border border-amber-500/30 bg-amber-500/8 p-3">
                      <div className="flex items-center gap-1.5 text-[12px] font-medium text-amber-600 dark:text-amber-400">
                        <AlertTriangle size={12} />
                        {t('connections.scopeGapTitle', { count: missingScopes.length })}
                      </div>
                      <ul className="mt-2 space-y-1">
                        {missingScopes.map(([capability, meta]) => (
                          <li key={capability} className="flex min-w-0 items-center gap-2 text-[11px] text-cream-faint">
                            <span className="shrink-0 text-cream-dim">{t(capabilityLabel[capability])}</span>
                            <code className="truncate font-mono text-[10px]">{meta.scope}</code>
                          </li>
                        ))}
                      </ul>
                      <div className="mt-2 flex flex-wrap gap-2">
                        <button
                          onClick={() => void beginRepair()}
                          disabled={busy}
                          className="min-h-8 focus-ring rounded-lg bg-accent px-3 py-1 text-[11px] font-medium text-[rgb(var(--bg-app))] transition hover:bg-accent-bright disabled:opacity-50"
                        >
                          {t('connections.scopeGapRepair')}
                        </button>
                        <button
                          onClick={() => void navigator.clipboard.writeText(missingScopes.map(([, meta]) => meta.scope).join('\n'))}
                          className="min-h-8 focus-ring rounded-lg border border-line px-3 py-1 text-[11px] text-cream-dim transition hover:text-cream"
                        >
                          {t('connections.scopeGapCopy')}
                        </button>
                        <button
                          onClick={() => void window.electronAPI.openExternalUrl(snapshot.consoleAuthUrl!)}
                          className="min-h-8 focus-ring rounded-lg border border-line px-3 py-1 text-[11px] text-cream-dim transition hover:text-cream"
                        >
                          {t('connections.scopeGapOpenConsole')}
                        </button>
                      </div>
                      <p className="mt-1.5 text-[10.5px] leading-4 text-cream-faint/70">
                        {t('connections.scopeGapHint')}
                      </p>
                    </div>
                  )}

                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <select aria-label={t('connections.extraAccess')} value={oauthCapability} onChange={(event) => setOauthCapability(event.target.value as FeishuCapability)} className="focus-ring h-8 max-w-full rounded-lg border border-line bg-ink-800 px-2 text-[12px] text-cream">
                      <option value="docs.read">{t('connections.scopeDocsRead')}</option>
                      <option value="docs.write">{t('connections.scopeDocsWrite')}</option>
                      <option value="docs.media">{t('connections.scopeDocsMedia')}</option>
                      <option value="drive">{t('connections.scopeDrive')}</option>
                      <option value="sheets.read">{t('connections.scopeSheetsRead')}</option>
                      <option value="sheets.write">{t('connections.scopeSheetsWrite')}</option>
                      <option value="bitable.read">{t('connections.scopeBitableRead')}</option>
                      <option value="bitable.write">{t('connections.scopeBitableWrite')}</option>
                    </select>
                    {snapshot.authorizedCapabilities.includes(oauthCapability) ? (
                      <span className="text-[11px] text-emerald-600 dark:text-emerald-400">{t('connections.authorized')}</span>
                    ) : (
                      <button onClick={() => void beginOAuth()} disabled={oauthBusy} className="min-h-8 focus-ring rounded-lg border border-line px-3 py-1.5 text-[11px] text-cream-dim hover:text-cream disabled:opacity-50">{t('connections.authorize')}</button>
                    )}
                  </div>

                  </div>
                </details>
                  {oauthBusy && oauthAuthorization && (
                    <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-accent/30 bg-accent/[0.07] px-3 py-2.5 text-[11px] text-cream-dim">
                      <LoaderCircle size={12} className="animate-spin text-accent" />
                      <span>{t('connections.authorizationAutoWaiting')}</span>
                      <button onClick={() => void window.electronAPI.feishuOpenUrl(oauthAuthorization.verificationUriComplete)} className="min-h-8 focus-ring underline underline-offset-2 hover:text-cream">{t('connections.openLink')}</button>
                      <button onClick={() => { setOauthAuthorization(null); void window.electronAPI.feishuCancelOAuth() }} className="min-h-8 focus-ring text-cream-faint hover:text-cream">{t('connections.cancel')}</button>
                    </div>
                  )}
                  {oauthError && <p role="alert" className="mt-2 break-words text-[11px] text-red-700 dark:text-red-400">{oauthError}</p>}
              </div>
            )}

            {isDegraded && (
              <div className="px-5 py-5"><button onClick={() => void begin()} disabled={busy} className="min-h-8 focus-ring flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-[rgb(var(--bg-app))] disabled:opacity-50"><RefreshCw size={12} />{t('connections.retry')}</button></div>
            )}

            {isFailed && !showAdvanced && (
              <div className="flex gap-3 px-5 py-5"><button onClick={() => void begin()} disabled={busy} className="min-h-8 focus-ring flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-[rgb(var(--bg-app))] disabled:opacity-50"><RefreshCw size={12} />{t('connections.retry')}</button><button onClick={() => setShowAdvanced(true)} className="min-h-8 focus-ring rounded-lg border border-line px-3 py-1.5 text-[12px] text-cream-dim">{t('connections.advanced')}</button></div>
            )}

            {showAdvanced && !isLive && (
              <div className="border-t border-line px-5 py-5">
                <div className="text-[13px] font-medium text-cream">{t('connections.advanced')}</div>
                <p className="mt-1 text-[11px] leading-5 text-cream-faint">{t('connections.advancedHint')}</p>
                <div className="mt-4 grid gap-3 sm:grid-cols-2">
                  <label className="text-[11px] text-cream-faint">{t('connections.appId')}<input value={appId} onChange={(event) => setAppId(event.target.value)} className="mt-1 h-9 w-full rounded-lg border border-line bg-ink-800 px-3 text-[12px] text-cream outline-none focus:border-accent/50" placeholder="cli_…" /></label>
                  <label className="text-[11px] text-cream-faint">{t('connections.appSecret')}<input type="password" value={appSecret} onChange={(event) => setAppSecret(event.target.value)} className="mt-1 h-9 w-full rounded-lg border border-line bg-ink-800 px-3 text-[12px] text-cream outline-none focus:border-accent/50" /></label>
                </div>
                <label className="mt-3 block text-[11px] text-cream-faint">{t('connections.brand')}<select value={brand} onChange={(event) => setBrand(event.target.value as 'feishu' | 'lark')} className="mt-1 h-9 rounded-lg border border-line bg-ink-800 px-3 text-[12px] text-cream outline-none"><option value="feishu">{t('connections.feishuRegion')}</option><option value="lark">{t('connections.larkRegion')}</option></select></label>
                <div className="mt-4 flex flex-wrap gap-3"><button onClick={() => void connectManual()} disabled={busy || !appId || !appSecret} className="min-h-8 focus-ring rounded-lg bg-accent px-4 py-2 text-[12px] font-medium text-[rgb(var(--bg-app))] disabled:opacity-50">{t('connections.saveAdvanced')}</button><button onClick={() => setShowAdvanced(false)} className="min-h-8 focus-ring rounded-lg border border-line px-3 py-1.5 text-[12px] text-cream-dim">{t('connections.hideAdvanced')}</button></div>
                <div className="mt-4 flex items-center gap-2 text-[11px] text-cream-faint"><LockKeyhole size={12} />{t('connections.secureNote')}</div>
              </div>
            )}
          </section>
          </div>
          <div hidden={selected !== 'feishu-direct'} data-connection-detail="feishu-direct"><FeishuDirectConnectionCard reportOverviewStatus={reportOverviewStatus} /></div>
          <div hidden={selected !== 'dingtalk'} data-connection-detail="dingtalk"><DingTalkConnectionCard reportOverviewStatus={reportOverviewStatus} /></div>
          <div hidden={selected !== 'tiktok'} data-connection-detail="tiktok"><TikTokAdsConnectionCard reportOverviewStatus={reportOverviewStatus} /></div>
          <div hidden={selected !== 'meta'} data-connection-detail="meta"><MetaAdsConnectionCard reportOverviewStatus={reportOverviewStatus} onStartReading={startMetaReading} /></div>
          <div hidden={selected !== 'appsflyer'} data-connection-detail="appsflyer"><AppsFlyerConnectionCard reportOverviewStatus={reportOverviewStatus} /></div>
          <div hidden={selected !== 'adjust'} data-connection-detail="adjust"><AdjustConnectionCard reportOverviewStatus={reportOverviewStatus} /></div>
          <div hidden={selected !== 'figma'} data-connection-detail="figma"><FigmaConnectionCard reportOverviewStatus={reportOverviewStatus} /></div>
          <div hidden={selected !== 'jianying'} data-connection-detail="jianying"><JianyingConnectionCard connection={jianying} /></div>
          <div hidden={selected !== 'socialpeta'} data-connection-detail="socialpeta"><SocialpetaConnectionSection active={selected === 'socialpeta'} onStatus={setSocialpetaStatus} /></div>
          <div hidden={selected !== 'adzviser'} data-connection-detail="adzviser"><AdzviserConnectionSection active={selected === 'adzviser'} onStatus={setAdzviserStatus} /></div>
          <div hidden={selected !== 'mcp'} data-connection-detail="mcp"><McpConnectionsSection active={selected === 'mcp'} onStatus={setMcpStatus} /></div>
          <div hidden={selected !== 'copy-models'} data-connection-detail="copy-models"><AdsCopyModelsSection /></div>
          </div>
        </div>
      </div>
    </div>
  )
}

function InfoRow({ label, value, good }: { label: string; value: string; good?: boolean }) {
  return <dl className="flex min-w-0 items-start justify-between gap-3 rounded-lg bg-overlay px-3 py-2.5 text-[12px] leading-5"><dt className="shrink-0 text-cream-faint">{label}</dt><dd className={`min-w-0 break-words text-right ${good ? 'font-medium text-emerald-700 dark:text-emerald-400' : 'text-cream-dim'}`}>{value}</dd></dl>
}
