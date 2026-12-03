import { useCallback, useEffect, useRef, useState } from 'react'
import { ClipboardPaste, Loader2, PenLine, Plus, Trash2, Zap } from 'lucide-react'
import { useT } from '../i18n'
import { parseRelayBlock } from '../lib/relayBlockParse'
import { ConfirmDialog, type ConfirmDialogRequest } from './ConfirmDialog'
import JellyToggle from './effects/JellyToggle'

interface AdsCopyModelRow {
  id: string
  name: string
  baseUrl: string
  protocol: 'openai' | 'anthropic'
  model: string
  inPool: boolean
  createdAt: number
}

interface RelayConnection {
  baseUrl: string
  protocol: 'openai' | 'anthropic'
  apiKey: string
}

const inputClass =
  'w-full rounded-lg border border-line bg-ink-850 px-2.5 py-1.5 text-[13px] text-cream outline-none transition focus:border-accent/50'
const actionClass =
  'focus-ring inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-[12px] text-cream-dim transition hover:bg-overlay disabled:opacity-40'

/**
 * 文案模型池（连接页独立小节）：给 ads-copy 工具配置专属生成模型——
 * 自定义供应商（OpenAI 兼容 / Anthropic 协议 + API Key），可勾选入池并发生成。
 * 与对话模型完全独立：密钥只存主进程加密库，渲染层永远拿不到。
 */
export default function AdsCopyModelsSection() {
  const t = useT()
  const [mode, setMode] = useState<'chat' | 'pool'>('chat')
  const [rows, setRows] = useState<AdsCopyModelRow[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [name, setName] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [protocol, setProtocol] = useState<'openai' | 'anthropic'>('openai')
  const [model, setModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [discovered, setDiscovered] = useState<string[]>([])
  const [discoveredConnection, setDiscoveredConnection] = useState<RelayConnection | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [batchResult, setBatchResult] = useState<{ added: number; skipped: number; limitReached: boolean } | null>(null)
  const [discovering, setDiscovering] = useState(false)
  const [discoverError, setDiscoverError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [testing, setTesting] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<Record<string, { ok: boolean; detail: string }>>({})
  const mutationInFlight = useRef(false)
  const discoveryEpoch = useRef(0)
  const [pendingDelete, setPendingDelete] = useState<ConfirmDialogRequest | null>(null)

  const refresh = useCallback(async (retry = false) => {
    try {
      const snapshot = await window.electronAPI.adsCopyModelsList(retry)
      if (snapshot.storeUnavailable) { setLoadFailed(true); setError('load-failed'); return }
      setLoadFailed(false)
      setError(null)
      setMode(snapshot.mode)
      setRows(snapshot.providers)
    } catch { setLoadFailed(true); setError('load-failed') }
  }, [])

  const switchMode = async (next: 'chat' | 'pool') => {
    if (next === mode || mutationInFlight.current || loadFailed || rows === null) return
    mutationInFlight.current = true
    setBusy(true)
    try {
      const result = await window.electronAPI.adsCopyModelsSetMode(next)
      if (!result.ok) setError('save-failed')
      else await refresh()
    } catch { setError('save-failed') }
    finally { mutationInFlight.current = false; setBusy(false) }
  }

  const invalidateDiscovery = useCallback(() => {
    discoveryEpoch.current += 1
    setDiscovering(false)
    setDiscovered([])
    setDiscoveredConnection(null)
    setSelected([])
    setBatchResult(null)
    setDiscoverError(null)
  }, [])

  const discover = async () => {
    if (discovering || busy || !baseUrl.trim() || !apiKey.trim()) return
    const epoch = ++discoveryEpoch.current
    const connection = { baseUrl, protocol, apiKey }
    setDiscovering(true)
    setDiscoverError(null)
    setDiscovered([])
    setDiscoveredConnection(null)
    setSelected([])
    setBatchResult(null)
    try {
      const result = await window.electronAPI.adsCopyModelsDiscover(connection)
      if (epoch !== discoveryEpoch.current) return
      if (result.ok && result.models) {
        setDiscovered(result.models)
        setDiscoveredConnection(connection)
      } else setDiscoverError('discover-failed')
    } catch {
      if (epoch === discoveryEpoch.current) setDiscoverError('discover-failed')
    } finally {
      if (epoch === discoveryEpoch.current) setDiscovering(false)
    }
  }

  const pasteConnectBlock = async () => {
    try {
      const text = await navigator.clipboard.readText()
      const parsed = parseRelayBlock(text)
      if (!parsed) {
        setDiscoverError('parse-failed')
        return
      }
      invalidateDiscovery()
      if (parsed.baseUrl) setBaseUrl(parsed.baseUrl)
      if (parsed.apiKey) setApiKey(parsed.apiKey)
      if (parsed.model) setModel(parsed.model)
      if (parsed.protocol) setProtocol(parsed.protocol)
      setDiscoverError(null)
    } catch {
      setDiscoverError('parse-failed')
    }
  }

  useEffect(() => {
    void refresh()
    return () => { discoveryEpoch.current += 1 }
  }, [refresh])

  const add = async () => {
    if (mutationInFlight.current || loadFailed || rows === null) return
    mutationInFlight.current = true
    setBusy(true)
    setError(null)
    try {
      const result = await window.electronAPI.adsCopyModelsUpsert({ name, baseUrl, protocol, model, apiKey })
      if (result.ok) {
        invalidateDiscovery()
        setName('')
        setBaseUrl('')
        setModel('')
        setApiKey('')
        await refresh()
      } else setError(result.error ?? 'save-failed')
    } catch {
      setError('save-failed')
    } finally {
      mutationInFlight.current = false
      setBusy(false)
    }
  }

  /** One relay, many models: add every ticked model with this endpoint + key. */
  const addSelected = async () => {
    if (mutationInFlight.current || loadFailed || rows === null || selected.length === 0) return
    // Use the exact connection that produced this list, never the latest form
    // values. A late discovery response cannot revive an invalidated list.
    if (!discoveredConnection || discoveredConnection.baseUrl !== baseUrl || discoveredConnection.protocol !== protocol || discoveredConnection.apiKey !== apiKey) return
    mutationInFlight.current = true
    setBusy(true)
    setError(null)
    setBatchResult(null)
    try {
      // The provider name is capped at 60 chars and the model id at 120;
      // slicing the name keeps a long relay id from failing the whole batch,
      // and ids longer than the model cap are dropped rather than sent.
      const usable = selected.filter((modelId) => modelId.length <= 120)
      const inputs = usable.map((modelId) => ({ name: modelId.slice(0, 60), ...discoveredConnection, model: modelId }))
      const result = await window.electronAPI.adsCopyModelsAddMany(inputs)
      if (result.ok) {
        setBatchResult({
          added: result.added ?? 0,
          skipped: (result.skipped ?? 0) + (selected.length - usable.length),
          limitReached: result.limitReached === true
        })
        setSelected([])
        await refresh()
      } else setError(result.error ?? 'save-failed')
    } catch {
      setError('save-failed')
    } finally {
      mutationInFlight.current = false
      setBusy(false)
    }
  }

  const togglePool = async (row: AdsCopyModelRow) => {
    if (mutationInFlight.current || loadFailed || rows === null) return
    mutationInFlight.current = true
    setBusy(true)
    const current = rows ?? []
    const poolIds = row.inPool
      ? current.filter((item) => item.inPool && item.id !== row.id).map((item) => item.id)
      : [...current.filter((item) => item.inPool).map((item) => item.id), row.id]
    try { const result = await window.electronAPI.adsCopyModelsSetPool(poolIds); if (!result.ok) setError('save-failed'); else await refresh() }
    catch { setError('save-failed') }
    finally { mutationInFlight.current = false; setBusy(false) }
  }

  const test = async (row: AdsCopyModelRow) => {
    if (testing) return
    setTesting(row.id)
    try {
      const result = await window.electronAPI.adsCopyModelsTest(row.id)
      setTestResult((prev) => ({ ...prev, [row.id]: { ok: result.ok, detail: result.ok ? '' : 'error' } }))
    } catch {
      setTestResult((prev) => ({ ...prev, [row.id]: { ok: false, detail: 'network' } }))
    } finally {
      setTesting(null)
    }
  }

  const remove = async (id: string) => {
    if (mutationInFlight.current || loadFailed || rows === null) return
    mutationInFlight.current = true
    setBusy(true)
    try { const result = await window.electronAPI.adsCopyModelsRemove(id); if (!result.ok) setError('save-failed'); else await refresh() }
    catch { setError('save-failed') }
    finally { mutationInFlight.current = false; setBusy(false) }
  }

  return (
    <section className="rounded-2xl border border-line bg-ink-900/60 p-4">
      <div className="mb-1 flex items-center gap-2">
        <PenLine size={14} className="text-accent" />
        <h2 className="text-[14px] font-semibold text-cream">{t('adsCopy.section.title')}</h2>
      </div>
      <p className="mb-3 text-[12px] leading-5 text-cream-faint">{t('adsCopy.section.subtitle')}</p>
      {rows?.length === 0 && window.electronAPI.platform === 'darwin' && (
        <p className="mb-3 text-[12px] leading-5 text-cream-dim">{t('adsCopy.localReconnectNote')}</p>
      )}

      <div className="mb-3 inline-flex rounded-full border border-line bg-ink-850 p-0.5 text-[12px]">
        {(['chat', 'pool'] as const).map((option) => (
          <button
            key={option}
            type="button"
            disabled={busy || loadFailed || rows === null}
            onClick={() => void switchMode(option)}
            className={`rounded-full px-3 py-1 transition ${
              mode === option ? 'bg-cream font-medium text-ink-950' : 'text-cream-dim hover:text-cream'
            }`}
          >
            {t(option === 'chat' ? 'adsCopy.mode.chat' : 'adsCopy.mode.pool')}
          </button>
        ))}
      </div>
      {mode === 'chat' && <p className="mb-3 text-[11.5px] text-cream-faint">{t('adsCopy.mode.chatNote')}</p>}

      {error === 'load-failed' && <p role="alert" className="mb-2 text-[12px] text-red-500">{t('adsCopy.error.load-failed')} <button type="button" onClick={() => void refresh(true)} className="underline">{t('adsCopy.retry')}</button></p>}
      {rows === null ? (
        error === 'load-failed' ? null : <Loader2 size={14} className="animate-spin text-cream-faint" />
      ) : (
        <>
          {rows.length === 0 && <p className="mb-3 text-[12px] text-cream-faint">{t('adsCopy.empty')}</p>}
          {rows.map((row) => {
            const last = testResult[row.id]
            return (
              <div key={row.id} className="mb-1.5 flex items-center gap-2 rounded-xl border border-line bg-ink-900/60 px-3 py-2.5">
                <JellyToggle
                  size="sm"
                  checked={row.inPool}
                  disabled={busy || loadFailed}
                  onChange={() => void togglePool(row)}
                  aria-label={t('adsCopy.poolToggle')}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[12px] font-medium text-cream">{row.name}</span>
                    <span className="rounded-full border border-line px-1.5 py-px text-[10px] uppercase text-cream-faint">
                      {row.protocol}
                    </span>
                    {row.inPool && <span className="rounded-full bg-accent/10 px-1.5 py-px text-[10px] text-accent">{t('adsCopy.inPool')}</span>}
                  </div>
                  <div className="truncate text-[11px] leading-4 text-cream-faint/70">
                    {row.model} · {row.baseUrl.replace(/^https:\/\//, '').split('/')[0]}
                  </div>
                  {last && !last.ok && (
                    <div className="text-[11px] text-red-500">{t('adsCopy.testFailed', { detail: last.detail || 'error' })}</div>
                  )}
                  {last?.ok && <div className="text-[11px] text-emerald-500">{t('adsCopy.testOk')}</div>}
                </div>
                <button type="button" className={actionClass} disabled={testing !== null || loadFailed} onClick={() => void test(row)}>
                  {testing === row.id ? <Loader2 size={12} className="animate-spin" /> : <Zap size={12} />}
                  {t('adsCopy.test')}
                </button>
                <button
                  type="button"
                  className="rounded-md p-1 text-cream-faint transition hover:bg-red-500/10 hover:text-red-500"
                  disabled={busy || loadFailed}
                  title={t('adsCopy.remove')}
                  onClick={() =>
                    setPendingDelete({
                      title: t('adsCopy.deleteDialog.title'),
                      body: t('adsCopy.deleteDialog.body', { name: row.name }),
                      confirmLabel: t('adsCopy.deleteDialog.confirm'),
                      cancelLabel: t('adsCopy.deleteDialog.cancel'),
                      danger: true,
                      onConfirm: () => void remove(row.id)
                    })
                  }
                >
                  <Trash2 size={13} />
                </button>
              </div>
            )
          })}

          <div className="mt-3 grid grid-cols-1 gap-2 rounded-xl border border-line bg-ink-850/40 p-3 md:grid-cols-2">
            <input className={inputClass} placeholder={t('adsCopy.form.name')} value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
            <div className="flex gap-1.5">
              <input className={inputClass} placeholder={t('adsCopy.form.baseUrl')} value={baseUrl} onChange={(e) => { invalidateDiscovery(); setBaseUrl(e.target.value) }} maxLength={300} />
              <button type="button" className={actionClass} onClick={() => void pasteConnectBlock()} title={t('adsCopy.pasteBlock')}>
                <ClipboardPaste size={12} />
              </button>
            </div>
            <select
              className={inputClass}
              value={protocol}
              onChange={(e) => { invalidateDiscovery(); setProtocol(e.target.value === 'anthropic' ? 'anthropic' : 'openai') }}
              aria-label={t('adsCopy.form.protocol')}
            >
              <option value="openai">OpenAI 兼容</option>
              <option value="anthropic">Anthropic</option>
            </select>
            <input
              className={inputClass}
              type="password"
              placeholder={t('adsCopy.form.apiKey')}
              value={apiKey}
              onChange={(e) => { invalidateDiscovery(); setApiKey(e.target.value) }}
              maxLength={400}
            />
            <div className="flex gap-1.5 md:col-span-2">
              <input
                className={inputClass}
                placeholder={t('adsCopy.form.model')}
                value={model}
                onChange={(e) => setModel(e.target.value)}
                maxLength={120}
                list="ads-copy-discovered-models"
              />
              <button
                type="button"
                className={actionClass}
                disabled={busy || discovering || !baseUrl.trim() || !apiKey.trim()}
                onClick={() => void discover()}
                title={t('adsCopy.discover')}
              >
                {discovering ? <Loader2 size={12} className="animate-spin" /> : <Zap size={12} />}
                {t('adsCopy.discover')}
              </button>
            </div>
            <datalist id="ads-copy-discovered-models">
              {discovered.map((id) => (
                <option key={id} value={id} />
              ))}
            </datalist>
            {discoverError && (
              <p className="text-[11px] text-red-500 md:col-span-2">
                {discoverError === 'parse-failed'
                  ? t('adsCopy.error.parse-failed')
                  : t('adsCopy.testFailed', { detail: discoverError })}
              </p>
            )}
            {discovered.length > 0 && (
              <div className="rounded-xl border border-line bg-ink-900/60 p-2.5 md:col-span-2">
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11.5px] text-cream-faint">
                    {t('adsCopy.batch.found', { count: discovered.length })}
                  </span>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      className={actionClass}
                      disabled={busy || selected.length === discovered.length}
                      onClick={() => setSelected(discovered)}
                    >
                      {t('adsCopy.batch.selectAll')}
                    </button>
                    <button
                      type="button"
                      className={actionClass}
                      disabled={busy || selected.length === 0}
                      onClick={() => setSelected([])}
                    >
                      {t('adsCopy.batch.clear')}
                    </button>
                  </div>
                </div>
                <div className="max-h-44 overflow-auto rounded-lg border border-line bg-ink-850/40 p-1 md:grid md:grid-cols-2 md:gap-x-2">
                  {discovered.map((id) => (
                    <label key={id} className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-[11.5px] text-cream-dim transition hover:bg-overlay">
                      <input
                        type="checkbox"
                        disabled={busy}
                        className="h-3.5 w-3.5 accent-[var(--accent)]"
                        checked={selected.includes(id)}
                        onChange={() =>
                          setSelected((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]))
                        }
                      />
                      <span className="truncate">{id}</span>
                    </label>
                  ))}
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className="focus-ring inline-flex items-center justify-center gap-1.5 rounded-full bg-cream px-3 py-1.5 text-[12px] font-medium text-ink-950 transition hover:opacity-90 disabled:opacity-40"
                    disabled={busy || loadFailed || selected.length === 0 || !baseUrl.trim() || !apiKey.trim()}
                    onClick={() => void addSelected()}
                  >
                    <Plus size={12} />
                    {t('adsCopy.batch.add', { count: selected.length })}
                  </button>
                  {batchResult && (
                    <span className="text-[11px] text-emerald-500">
                      {t('adsCopy.batch.result', { added: batchResult.added, skipped: batchResult.skipped })}
                      {batchResult.limitReached && ` · ${t('adsCopy.batch.limit')}`}
                    </span>
                  )}
                </div>
              </div>
            )}
            <button
              type="button"
              className="focus-ring inline-flex items-center justify-center gap-1.5 rounded-full bg-cream px-3 py-1.5 text-[12px] font-medium text-ink-950 transition hover:opacity-90 disabled:opacity-40 md:col-span-2"
              disabled={busy || loadFailed || !name.trim() || !baseUrl.trim() || !model.trim() || !apiKey.trim()}
              onClick={() => void add()}
            >
              <Plus size={12} />
              {t('adsCopy.form.add')}
            </button>
            {error && error !== 'load-failed' && <p role="alert" className="text-[11px] text-red-500 md:col-span-2">{t(`adsCopy.error.${['invalid-name','invalid-base-url','invalid-protocol','invalid-model','invalid-api-key','provider-limit','not-found','secure-storage-unavailable'].includes(error) ? error : 'save-failed'}` as Parameters<typeof t>[0])}</p>}
          </div>
        </>
      )}
      {pendingDelete && <ConfirmDialog request={pendingDelete} onClose={() => setPendingDelete(null)} />}
    </section>
  )
}
