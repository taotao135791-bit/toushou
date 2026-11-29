import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUpRight, LoaderCircle, Unplug } from 'lucide-react'
import type { McpConnectionInfo, McpTestOutcome } from '@shared/connections'
import { useT, type I18nKey } from '../i18n'
import BrandIcon from './BrandIcon'
import type { ConnectionOverviewStatus } from './connectionOverviewStatus'

const serverName = 'jianying'
const sourceUrl = 'https://www.npmjs.com/package/@capcut/jianying-mcp'
const desktopUrl = 'https://www.jianying.com/'

type Operation = 'status' | 'add' | 'test' | 'remove'
type StatusTone = 'neutral' | 'positive' | 'error'

const operationFailureLabels: Record<Operation, I18nKey> = {
  status: 'connections.jianyingStatusFailed',
  add: 'connections.mcpAddFailed',
  test: 'connections.jianyingTestFailed',
  remove: 'connections.jianyingRemoveFailed'
}

/** The directory and the detail card share one read of the persisted setup and one probe result. */
export function useJianyingConnection() {
  const platform = typeof window === 'undefined' ? undefined : window.electronAPI?.platform
  const supported = platform === undefined || platform === 'darwin' || platform === 'win32'
  const [entry, setEntry] = useState<McpConnectionInfo | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [operation, setOperation] = useState<Operation | null>(supported ? 'status' : null)
  const [failure, setFailure] = useState<{ label: I18nKey; detail?: string } | null>(null)
  const [probe, setProbe] = useState<McpTestOutcome | null>(null)
  const serial = useRef(0)
  const running = useRef(false)

  const run = useCallback(async (action: Operation) => {
    if (!supported || running.current) return
    running.current = true
    const request = ++serial.current
    const current = () => serial.current === request
    const api = window.electronAPI
    let step = action
    setOperation(action)
    setFailure(null)
    try {
      if (action === 'add' || action === 'remove') {
        const result = await (action === 'add' ? api.mcpAdd({ preset: 'jianying' }) : api.mcpRemove(serverName))
        if (!current()) return
        if (!result.ok) {
          setFailure({ label: operationFailureLabels[action], detail: result.error })
          return
        }
        step = 'status'
      }
      let matchingEntry: McpConnectionInfo | null = null
      if (step === 'status') {
        const entries = await api.mcpList()
        if (!current()) return
        matchingEntry = entries.find(item => item.name === serverName) ?? null
        setEntry(matchingEntry)
        setLoaded(true)
        setProbe(null)
      }
      // Loading the page never starts the connector. Only Add and test or Test does.
      if (action === 'test' || (action === 'add' && matchingEntry?.preset === 'jianying' && matchingEntry.enabled)) {
        step = 'test'
        setOperation('test')
        const result = await api.mcpTest(serverName)
        if (current()) setProbe(result)
      }
    } catch {
      if (!current()) return
      if (step === 'status') {
        setLoaded(false)
        setEntry(null)
      }
      if (step === 'status' || step === 'test') setProbe(null)
      setFailure({ label: operationFailureLabels[step] })
    } finally {
      if (current()) {
        running.current = false
        setOperation(null)
      }
    }
  }, [supported])

  useEffect(() => {
    void run('status')
    return () => { serial.current += 1; running.current = false }
  }, [run])

  const owned = entry?.managed === true && entry.preset === 'jianying'
  const overviewStatus: ConnectionOverviewStatus = operation ? 'checking'
    : failure || probe?.ok === false || (entry && !owned) ? 'failed'
    : owned && entry?.enabled ? 'connected' : 'disconnected'
  const statusLabel: I18nKey = operation === 'add' ? 'connections.jianyingAdding'
    : operation === 'test' ? 'connections.jianyingTesting'
    : operation ? 'connections.checking'
    : overviewStatus === 'failed' ? 'connections.overview.error'
    : overviewStatus === 'connected' ? 'connections.connected' : 'connections.notConnected'
  const statusTone: StatusTone = overviewStatus === 'connected' ? 'positive'
    : overviewStatus === 'failed' ? 'error' : 'neutral'
  return { entry, owned, loaded, operation, supported, failure, probe, overviewStatus, statusLabel, statusTone, run }
}

const primaryButton = 'focus-ring inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-[12px] font-medium text-[rgb(var(--bg-app))] hover:bg-accent-bright disabled:opacity-50'
const secondaryButton = 'focus-ring inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-line px-3 py-2 text-[12px] text-cream-dim hover:bg-overlay hover:text-cream disabled:opacity-50'
const sourceButton = 'focus-ring inline-flex min-h-8 items-center gap-1 rounded text-[12px] text-cream-dim hover:text-cream'
const badgeTone: Record<StatusTone, string> = {
  neutral: 'bg-overlay text-cream-dim',
  positive: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400',
  error: 'bg-red-500/10 text-red-700 dark:text-red-300'
}

export default function JianyingConnectionCard({ connection }: { connection: ReturnType<typeof useJianyingConnection> }) {
  const t = useT()
  const [linkFailed, setLinkFailed] = useState(false)
  const { entry, owned, loaded, operation, supported, failure, probe, statusLabel, statusTone, run } = connection
  const busy = operation !== null
  const openLink = async (url: string) => {
    setLinkFailed(false)
    try { if ((await window.electronAPI.openExternalUrl(url)).ok) return } catch { /* Show a local error below. */ }
    setLinkFailed(true)
  }

  return (
    <section className="rounded-2xl border border-line bg-ink-850 p-5" aria-labelledby="jianying-connection-heading">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 basis-56">
          <div className="flex min-h-10 items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-overlay"><BrandIcon brand="jianying" size={27} /></span>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2 id="jianying-connection-heading" className="text-[15px] font-semibold text-cream">{t('connections.jianying')}</h2>
              <span role="status" className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${badgeTone[statusTone]}`}>
                {busy && <LoaderCircle size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                {t(statusLabel)}
              </span>
            </div>
          </div>
          <p className="mt-3 max-w-[560px] text-[12px] leading-5 text-cream-dim">{t('connections.jianyingDescription')}</p>
        </div>
        {supported && <div className="flex flex-wrap items-center gap-2">
          {loaded && !entry && <button type="button" disabled={busy} onClick={() => void run('add')} className={primaryButton}>{t('connections.jianyingAddAndTest')}</button>}
          {owned && entry?.enabled && <button type="button" disabled={busy} onClick={() => void run('test')} className={secondaryButton}>{t('connections.mcpTest')}</button>}
          {owned && <button type="button" disabled={busy} onClick={() => void run('remove')} className={secondaryButton}><Unplug size={13} aria-hidden="true" />{t('connections.disconnect')}</button>}
          {(!loaded || (entry && !owned)) && !busy && <button type="button" onClick={() => void run('status')} className={secondaryButton}>{t('connections.retry')}</button>}
        </div>}
      </div>

      <div className="mt-3 space-y-2 text-[12px] leading-5 text-cream-dim">
        {!supported ? <p>{t('connections.jianyingPlatforms')}</p>
          : entry && !owned ? <p role="alert">{t('connections.jianyingExistingHint')}</p>
          : <p>{t('connections.jianyingDesktopHint')}</p>}
        {owned && !entry?.enabled && <p>{t('connections.jianyingDisabledHint')}</p>}
        {supported && loaded && !entry && <p>{t('connections.jianyingOptIn')}</p>}
        {owned && entry?.enabled && <p>{t(probe?.ok ? 'connections.jianyingNewChatHint' : 'connections.jianyingConfiguredHint')}</p>}
        {probe && <p role={probe.ok ? 'status' : 'alert'} className={probe.ok ? '' : 'text-red-700 dark:text-red-300'}>{probe.detail || (probe.ok ? '' : t('connections.jianyingTestFailed'))}</p>}
        {failure && <p role="alert" className="text-red-700 dark:text-red-300">{failure.detail || t(failure.label)}</p>}
        {linkFailed && <p role="alert" className="text-amber-800 dark:text-amber-300">{t('connections.jianyingOpenFailed')}</p>}
      </div>

      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 border-t border-line pt-2">
        <button type="button" className={sourceButton} onClick={() => void openLink(desktopUrl)}>{t('connections.jianyingDesktopLink')}<ArrowUpRight size={13} aria-hidden="true" /></button>
        <button type="button" className={sourceButton} onClick={() => void openLink(sourceUrl)}>{t('connections.jianyingSourceLink')}<ArrowUpRight size={13} aria-hidden="true" /></button>
      </div>
    </section>
  )
}
