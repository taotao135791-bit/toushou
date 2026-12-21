import { useCallback, useEffect, useRef, useState } from 'react'
import {
  BarChart3,
  Plug,
  Trash2,
  FlaskConical,
  LoaderCircle,
  CheckCircle2,
  AlertCircle,
  ClipboardPaste,
  ArrowUpRight,
  Settings2
} from 'lucide-react'
import type { McpConnectionInfo, McpTestOutcome } from '@shared/connections'
import { useT } from '../i18n'
import { ADZVISER_MCP_PRESET, isAdzviser, isSocialpeta, SOCIALPETA_MCP_PRESET } from '../lib/mcpConnectionDisplay'
import BrandIcon from './BrandIcon'
import type { ConnectionOverviewStatus } from './connectionOverviewStatus'

type Mode = 'custom' | 'paste'
type SectionProps = {
  active?: boolean
  onStatus?: (status: ConnectionOverviewStatus) => void
}

export function SocialpetaConnectionSection({ active = true, onStatus }: SectionProps) {
  return <McpConnectionPanel active={active} socialpeta onStatus={onStatus} />
}

export function AdzviserConnectionSection({ active = true, onStatus }: SectionProps) {
  return <McpConnectionPanel active={active} adzviser onStatus={onStatus} />
}

export default function McpConnectionsSection({ active = true, onStatus }: SectionProps) {
  return <McpConnectionPanel active={active} onStatus={onStatus} />
}

function McpConnectionPanel({ active, socialpeta = false, adzviser = false, onStatus }: SectionProps & {
  active: boolean
  socialpeta?: boolean
  adzviser?: boolean
}) {
  const t = useT()
  const preset = socialpeta ? 'socialpeta' : adzviser ? 'adzviser' : null
  const presetMeta = preset === 'socialpeta' ? SOCIALPETA_MCP_PRESET : preset === 'adzviser' ? ADZVISER_MCP_PRESET : null
  const presetPage = preset === 'socialpeta' ? SOCIALPETA_MCP_PRESET.tokenPage : preset === 'adzviser' ? ADZVISER_MCP_PRESET.keyPage : null
  const presetLabel = preset === 'socialpeta' ? t('connections.socialpeta') : preset === 'adzviser' ? t('connections.adzviser') : ''
  const isPreset = preset !== null
  const isPresetEntry = preset === 'socialpeta' ? isSocialpeta : preset === 'adzviser' ? isAdzviser : () => false
  const [entries, setEntries] = useState<McpConnectionInfo[] | null>(null)
  const [listFailed, setListFailed] = useState(false)
  const [listLoading, setListLoading] = useState(false)
  const listRevision = useRef(0)
  const [mode, setMode] = useState<Mode>('custom')
  const [token, setToken] = useState('')
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [customToken, setCustomToken] = useState('')
  const [rawJson, setRawJson] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [testing, setTesting] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<Record<string, McpTestOutcome>>({})
  const tracksOverview = onStatus !== undefined

  const refresh = useCallback(() => {
    const revision = ++listRevision.current
    setListLoading(true)
    window.electronAPI
      .mcpList()
      .then((value) => {
        if (revision !== listRevision.current) return
        setEntries(value)
        setListFailed(false)
      })
      .catch(() => {
        if (revision !== listRevision.current) return
        setEntries(null)
        setListFailed(true)
      })
      .finally(() => { if (revision === listRevision.current) setListLoading(false) })
  }, [])

  useEffect(() => {
    if (active || tracksOverview) refresh()
    return () => { listRevision.current += 1 }
  }, [active, refresh, tracksOverview])

  const presetEntry = entries?.find(isPresetEntry)
  const nameConflict = Boolean(presetMeta && entries?.some(entry => entry.name === presetMeta.name && !isPresetEntry(entry)))
  const visibleEntries = entries?.filter(entry => isPreset ? isPresetEntry(entry)
    : !isSocialpeta(entry) && !isAdzviser(entry) && (!entry.managed || (entry.name !== 'appsflyer' && entry.preset !== 'jianying')))
  const hasFailedTest = visibleEntries?.some(entry => entry.enabled && testResult[entry.name]?.ok === false)
  const overviewStatus: ConnectionOverviewStatus = listFailed || error || (isPreset && nameConflict) || hasFailedTest ? 'failed'
    : !entries ? 'checking' : visibleEntries?.some(entry => entry.enabled) ? 'connected' : 'disconnected'
  useEffect(() => { onStatus?.(overviewStatus) }, [onStatus, overviewStatus])

  const showSave = !isPreset || (!nameConflict && presetEntry?.managed !== false)
  const canSavePreset = showSave && !listFailed && !listLoading && entries !== null && Boolean(token.trim())

  const add = async () => {
    if (busy || (isPreset && !canSavePreset)) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const input =
        preset === 'socialpeta'
          ? { name: SOCIALPETA_MCP_PRESET.name, url: SOCIALPETA_MCP_PRESET.url, token }
          : preset === 'adzviser'
            ? { name: ADZVISER_MCP_PRESET.name, url: ADZVISER_MCP_PRESET.url, token, headerName: 'X-API-Key' }
            : mode === 'custom'
              ? { name, url, token: customToken }
              : { rawJson, name }
      const result = await window.electronAPI.mcpAdd(input)
      if (result.ok) {
        if (preset !== 'adzviser') {
          setNotice(t('connections.mcpAdded', {
            name: preset === 'socialpeta' ? t('connections.socialpeta') : result.name
          }))
        }
        setTestResult(prev => {
          const next = { ...prev }
          delete next[result.name]
          return next
        })
        setToken('')
        setName('')
        setUrl('')
        setCustomToken('')
        setRawJson('')
        refresh()
        if (preset === 'adzviser') {
          // 粘贴即连接：保存后立刻握手验证，成功/失败都直接反馈。
          const outcome = await window.electronAPI.mcpTest(result.name)
          setTestResult(prev => ({ ...prev, [result.name]: outcome }))
          if (outcome.ok) setNotice(t('connections.adzviserConnected'))
          else {
            setNotice(null)
            setError(t('connections.adzviserConnectFailed', { detail: outcome.detail }))
          }
        }
      } else {
        setError(result.error || t('connections.mcpAddFailed'))
      }
    } catch {
      setError(t('connections.mcpAddFailed'))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (entry: McpConnectionInfo) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await window.electronAPI.mcpRemove(entry.name)
      if (!result.ok) setError(result.error || t('connections.mcpRemoveFailed'))
      else setTestResult(prev => {
        const next = { ...prev }
        delete next[entry.name]
        return next
      })
      refresh()
    } catch {
      setError(t('connections.mcpRemoveFailed'))
    } finally {
      setBusy(false)
    }
  }

  const test = async (entry: McpConnectionInfo) => {
    setTesting(entry.name)
    try {
      const result = await window.electronAPI.mcpTest(entry.name)
      setTestResult((prev) => ({ ...prev, [entry.name]: result }))
    } catch {
      setTestResult(prev => ({ ...prev, [entry.name]: { ok: false, detail: t('connections.mcpTestFailed') } }))
    } finally {
      setTesting(null)
    }
  }

  const inputCls =
    'w-full rounded-lg border border-line bg-ink-800 px-3 py-2 text-[13px] text-cream outline-none placeholder:text-cream-faint focus:border-accent/60'

  const chip = (active: boolean) =>
    `rounded-full border px-3 py-1 transition ${
      active ? 'border-line bg-ink-800 text-cream' : 'border-transparent text-cream-faint hover:text-cream'
    }`

  const headingId = preset ? `${preset}-connection-heading` : 'custom-mcp-heading'
  return (
    <section aria-labelledby={headingId} className="overflow-hidden rounded-[18px] border border-line bg-ink-850 shadow-card">
      <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${isPreset ? 'bg-overlay' : 'bg-accent-soft text-accent'}`}>
            {preset === 'socialpeta' ? <BrandIcon brand="socialpeta" size={25} />
              : preset === 'adzviser' ? <BarChart3 size={20} className="text-accent" aria-hidden="true" />
                : <Plug size={18} aria-hidden="true" />}
          </div>
          <div className="min-w-0">
            <h2 id={headingId} className="text-[15px] font-semibold text-cream">{preset ? presetLabel : t('connections.mcpTitle')}</h2>
            <p className="mt-1 max-w-[520px] text-[12px] leading-5 text-cream-faint">
              {t(preset === 'socialpeta' ? 'connections.socialpetaDescription' : preset === 'adzviser' ? 'connections.adzviserDescription' : 'connections.mcpDescription')}{' '}
              {presetPage && <button
                type="button"
                onClick={() => void window.electronAPI.openExternalUrl(presetPage)}
                className="focus-ring inline-flex items-center gap-0.5 rounded text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent"
              >
                {t(preset === 'adzviser' ? 'connections.mcpGetApiKey' : 'connections.mcpTokenLink')}
                <ArrowUpRight size={11} aria-hidden="true" />
              </button>}
            </p>
          </div>
        </div>
      </div>

      <div className="px-5 py-5">
        {listFailed && (
          <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/20 bg-amber-500/5 px-3 py-3">
            <div className="flex min-w-0 items-start gap-2 text-amber-700 dark:text-amber-300">
              <AlertCircle size={15} className="mt-0.5 shrink-0" />
              <p className="text-[12px] leading-5">{t('connections.mcpListFailed')}</p>
            </div>
            <button type="button" onClick={refresh} disabled={listLoading} className="focus-ring shrink-0 rounded-full border border-line px-3 py-1.5 text-[12px] text-cream hover:bg-overlay disabled:opacity-50">
              {listLoading ? t('connections.mcpListRetrying') : t('connections.mcpListRetry')}
            </button>
          </div>
        )}
        {!listFailed && (visibleEntries?.length ?? 0) > 0 && (
          <div className="mb-4 space-y-2">
            {visibleEntries?.map((entry) => (
              <div
                key={entry.name}
                data-mcp-server={entry.name}
                className="flex flex-wrap items-center gap-2 rounded-xl bg-overlay px-3 py-2.5"
              >
                <span className={`${isPreset ? 'font-medium' : 'font-mono'} text-[12.5px] text-cream`}>{isPreset ? presetLabel : entry.name}</span>
                <span className="rounded bg-ink-850 px-1.5 py-0.5 font-mono text-[10px] uppercase text-cream-faint">
                  {entry.transport}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-cream-faint">
                  {entry.endpointMasked}
                </span>
                {!entry.enabled && <span className="text-[11px] text-cream-faint">{t('connections.mcpDisabled')}</span>}
                {testResult[entry.name] &&
                  (testResult[entry.name].ok ? (
                    <span role="status" className="flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400">
                      <CheckCircle2 size={11} aria-hidden="true" /> {testResult[entry.name].detail}
                    </span>
                  ) : (
                    <span role="alert" className="flex max-w-full items-center gap-1 break-words text-[11px] text-red-700 dark:text-red-300">
                      <AlertCircle size={11} className="shrink-0" aria-hidden="true" /> {testResult[entry.name].detail || t('connections.mcpTestFailed')}
                    </span>
                  ))}
                <button
                  type="button"
                  onClick={() => void test(entry)}
                  disabled={testing !== null || busy || listLoading}
                  title={t('connections.mcpTest')}
                  aria-label={t('connections.mcpTest')}
                  className="focus-ring rounded-md p-1.5 text-cream-faint transition hover:bg-overlay-strong hover:text-cream disabled:opacity-50"
                >
                  {testing === entry.name ? (
                    <LoaderCircle size={13} className="animate-spin" />
                  ) : (
                    <FlaskConical size={13} />
                  )}
                </button>
                {entry.managed && (
                  <button
                    type="button"
                    onClick={() => void remove(entry)}
                    disabled={busy || testing !== null || listLoading}
                    title={t('connections.mcpRemove')}
                    aria-label={t('connections.mcpRemove')}
                    className="focus-ring rounded-md p-1.5 text-cream-faint transition hover:bg-red-500/10 hover:text-red-500 disabled:opacity-50"
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        {!isPreset && <div className="mb-3 flex flex-wrap gap-1.5 text-[11px]">
          <button type="button" onClick={() => setMode('custom')} aria-pressed={mode === 'custom'} className={`flex items-center gap-1 ${chip(mode === 'custom')}`}>
            <Settings2 size={11} />
            {t('connections.mcpModeForm')}
          </button>
          <button type="button" onClick={() => setMode('paste')} aria-pressed={mode === 'paste'} className={`flex items-center gap-1 ${chip(mode === 'paste')}`}>
            <ClipboardPaste size={11} />
            {t('connections.mcpModePaste')}
          </button>
        </div>}

        {nameConflict && isPreset && (
          <p role="alert" className="text-[12px] text-amber-700 dark:text-amber-300">
            {t(preset === 'adzviser' ? 'connections.adzviserNameConflict' : 'connections.socialpetaNameConflict')}
          </p>
        )}
        {isPreset ? showSave && (
          <div className="space-y-2.5">
            <input
              value={token}
              onChange={(e) => setToken(e.target.value)}
              type="password"
              placeholder={t(preset === 'adzviser' ? 'connections.mcpAdzviserPlaceholder' : 'connections.mcpTokenOnlyPlaceholder')}
              aria-label={t(preset === 'adzviser' ? 'connections.mcpAdzviserPlaceholder' : 'connections.mcpTokenOnlyPlaceholder')}
              className={inputCls}
            />
            <p className="text-[11px] leading-5 text-cream-faint">
              {t(preset === 'adzviser' ? 'connections.mcpAdzviserHint' : 'connections.mcpSocialpetaHint')}
            </p>
          </div>
        ) : mode === 'custom' ? (
          <div className="space-y-2.5">
            <div className="grid gap-2.5 sm:grid-cols-2">
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('connections.mcpNamePlaceholder')}
                aria-label={t('connections.mcpNamePlaceholder')}
                className={inputCls}
              />
              <input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder={t('connections.mcpUrlPlaceholder')}
                aria-label={t('connections.mcpUrlPlaceholder')}
                className={inputCls}
              />
            </div>
            <input
              value={customToken}
              onChange={(e) => setCustomToken(e.target.value)}
              type="password"
              placeholder={t('connections.mcpTokenPlaceholder')}
              aria-label={t('connections.mcpTokenPlaceholder')}
              className={inputCls}
            />
          </div>
        ) : (
          <div className="space-y-2.5">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('connections.mcpNamePlaceholder')}
              aria-label={t('connections.mcpNamePlaceholder')}
              className={inputCls}
            />
            <textarea
              value={rawJson}
              onChange={(e) => setRawJson(e.target.value)}
              placeholder={t('connections.mcpPastePlaceholder')}
              aria-label={t('connections.mcpModePaste')}
              rows={5}
              className={`${inputCls} font-mono text-[12px]`}
            />
          </div>
        )}

        {error && <p role="alert" className="mt-2 text-[12px] text-red-500">{error}</p>}
        {notice && <p role="status" className="mt-2 text-[12px] text-emerald-600 dark:text-emerald-400">{notice}</p>}

        {showSave && <div className="mt-4 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void add()}
            disabled={busy || testing !== null || (isPreset && !canSavePreset)}
            className="focus-ring flex items-center gap-2 rounded-full bg-accent px-4 py-2 text-[12px] font-medium text-[rgb(var(--bg-app))] shadow-card hover:bg-accent-bright disabled:cursor-wait disabled:opacity-50"
          >
            {busy ? <LoaderCircle size={14} className="animate-spin" /> : <Plug size={14} />}
            {t(preset === 'socialpeta' ? 'connections.socialpetaSaveToken' : preset === 'adzviser' ? 'connections.adzviserSaveKey' : 'connections.mcpAdd')}
          </button>
          {!isPreset && <span className="text-[11px] text-cream-faint">{t('connections.mcpHint')}</span>}
        </div>}
      </div>
    </section>
  )
}
