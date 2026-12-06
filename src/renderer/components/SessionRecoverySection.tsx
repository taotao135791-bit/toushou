import { useEffect, useMemo, useRef, useState } from 'react'
import { FolderOpen, History, Loader2, Search } from 'lucide-react'
import type { RecoveryCandidate, RecoveryItem, RecoveryPreviewResult } from '@shared/sessionRecovery'
import { parseModelSelector } from '@shared/modelSelector'
import { useT } from '../i18n'
import { useAppStore } from '../store'

const PAGE_SIZE = 40
const button = 'focus-ring inline-flex items-center justify-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-[12px] text-cream-dim hover:bg-overlay hover:text-cream disabled:opacity-40'
const field = 'focus-ring min-w-0 rounded-md border border-line bg-ink-800 px-2 py-1.5 text-xs text-cream'

function SourcePreview({ file }: { file: RecoveryCandidate }) {
  const t = useT()
  const [result, setResult] = useState<RecoveryPreviewResult | null>(null)
  useEffect(() => {
    let mounted = true
    window.electronAPI.previewRecoverySource(file.id).then(value => { if (mounted) setResult(value) })
      .catch(() => { if (mounted) setResult({ ok: false, error: '' }) })
    return () => { mounted = false }
  }, [file.id])
  return <div id={`preview-${file.id}`} role="region" aria-label={t('recovery.previewNamed', { title: file.title })} className="w-full rounded-md bg-overlay/50 px-2.5 py-2 text-xs">
    {!result ? <p role="status" className="text-cream-dim">{t('recovery.previewLoading')}</p>
      : !result.ok ? <p role="alert" className="text-red-500">{result.error || t('recovery.previewFailed')}</p> : <>
        {result.lines.length ? <div className="max-h-48 space-y-2 overflow-y-auto whitespace-pre-wrap leading-relaxed text-cream [overflow-wrap:anywhere]">
          {result.lines.map((line, index) => <p key={index}>{line}</p>)}
        </div> : <p className="text-cream-dim">{t('recovery.previewEmpty')}</p>}
        {result.truncated && <p className="mt-2 text-[11px] text-cream-faint">{t('recovery.previewTruncated')}</p>}
      </>}
  </div>
}

export default function SessionRecoverySection({ onConfigureModels }: { onConfigureModels: () => void }) {
  const t = useT()
  const language = useAppStore(state => state.language)
  const models = useAppStore(state => state.runtimeModels)
  const lastModel = useAppStore(state => state.pendingModel)
  const defaultModel = useAppStore(state => state.runtimeOverview?.modelState?.defaultModel)
  const [chosen, setChosen] = useState('')
  const [loadingModels, setLoadingModels] = useState(false)
  const [files, setFiles] = useState<RecoveryCandidate[] | null>(null)
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(PAGE_SIZE)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [warnings, setWarnings] = useState<string[]>([])
  const [error, setError] = useState('')
  const [previewId, setPreviewId] = useState<string | null>(null)
  const [results, setResults] = useState<Map<string, RecoveryItem>>(new Map())
  const [operation, setOperation] = useState<'scan' | 'restore' | null>(null)
  const active = useRef(false)
  const modelRequest = useRef(0)
  const selectedModel = [chosen, parseModelSelector(lastModel ?? '')?.modelSelector, parseModelSelector(defaultModel ?? '')?.modelSelector]
    .find(selector => selector && models.some(model => model.selector === selector)) ?? (models.length === 1 ? models[0].selector : '')
  const date = useMemo(() => new Intl.DateTimeFormat(language === 'zh' ? 'zh-CN' : 'en-US', { year: 'numeric', month: 'short', day: 'numeric' }), [language])
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return (files ?? []).filter(file => !needle || [file.title, file.sourceLabel, file.reason].some(text => text?.toLowerCase().includes(needle)))
  }, [files, query])
  const originals = filtered.filter(file => file.recoverable && !file.recoveredCopy && !results.get(file.id)?.uuid)
  const selectedOriginals = originals.filter(file => selected.has(file.id)).length

  async function loadModels() {
    const generation = ++modelRequest.current
    setLoadingModels(true)
    try { await useAppStore.getState().loadRuntimeModels() }
    finally { if (generation === modelRequest.current) setLoadingModels(false) }
  }

  async function scan(chooseFolder = false) {
    if (active.current) return
    active.current = true
    setOperation('scan')
    setError('')
    try {
      const result = await window.electronAPI.scanSessionRecovery(chooseFolder)
      if (!result.ok && result.error === 'cancelled') return
      setPreviewId(null)
      setSelected(new Set())
      setResults(new Map())
      setQuery('')
      setLimit(PAGE_SIZE)
      setFiles(result.ok ? result.candidates : null)
      setWarnings(result.ok ? result.warnings ?? [] : [])
      if (!result.ok) setError(result.error || t('recovery.scanFailed'))
      else if (result.candidates.some(file => file.recoverable)) void loadModels()
    } catch {
      setPreviewId(null)
      setFiles(null)
      setWarnings([])
      setResults(new Map())
      setSelected(new Set())
      setError(t('recovery.scanFailed'))
    } finally {
      setOperation(null)
      active.current = false
    }
  }

  async function recover() {
    if (active.current || !selected.size || !selectedModel) return
    active.current = true
    setOperation('restore')
    setError('')
    try {
      const result = await window.electronAPI.recoverSessions([...selected], selectedModel)
      if (!result.ok) { setError(result.error || t('recovery.failed')); return }
      setResults(previous => {
        const next = new Map(previous)
        for (const item of result.items) next.set(item.id, item)
        return next
      })
      const completed = result.items.filter(item => item.status !== 'failed')
      if (completed.length) {
        setSelected(previous => {
          const next = new Set(previous)
          for (const item of completed) next.delete(item.id)
          return next
        })
        const state = useAppStore.getState()
        await Promise.all([
          state.loadAllHistorySessions(),
          state.loadHistorySessions(state.currentWorkspace?.id ?? null, { refresh: true })
        ])
      }
    } catch {
      setError(t('recovery.failed'))
    } finally {
      setOperation(null)
      active.current = false
    }
  }

  function toggle(ids: string[], checked: boolean) {
    setSelected(previous => {
      const next = new Set(previous)
      for (const id of ids) {
        if (checked) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }

  const completed = [...results.values()]
  return <div aria-labelledby="session-recovery-title" className="space-y-2.5 py-3">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <h3 id="session-recovery-title" className="py-1 text-[13px] font-medium text-cream">{t('recovery.title')}</h3>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={button} disabled={!!operation} onClick={() => void scan()}>
          <History size={12} aria-hidden="true" />{t('recovery.scan')}
        </button>
        <button type="button" className={button} disabled={!!operation} onClick={() => void scan(true)}>
          <FolderOpen size={12} aria-hidden="true" />{t('recovery.folder')}
        </button>
      </div>
    </div>
    <p className="text-[11px] leading-relaxed text-cream-faint">{t('recovery.note')}</p>
    <div role="status" className="space-y-1 text-xs text-cream-dim">
      {operation && <p className="flex items-center gap-1.5"><Loader2 size={12} className="animate-spin" />{t(operation === 'scan' ? 'recovery.scanning' : 'recovery.recovering')}</p>}
      {!operation && files && <p>{files.length ? t('recovery.found', { count: files.length }) : t('recovery.empty')}</p>}
      {!!completed.length && <p>{t('recovery.summary', {
        restored: completed.filter(item => item.status === 'restored').length,
        existing: completed.filter(item => item.status === 'existing').length,
        failed: completed.filter(item => item.status === 'failed').length
      })}</p>}
    </div>
    {!!warnings.length && <ul className="list-disc space-y-1 pl-4 text-[11px] text-cream-dim">{warnings.map((warning, i) => <li key={i}>{warning}</li>)}</ul>}
    {error && <p role="alert" className="text-xs text-red-500">{error}</p>}
    {!!files?.length && <>
      <label className="flex items-center gap-2 rounded-md border border-line px-2 text-cream-faint focus-within:border-ink-600">
        <Search size={13} aria-hidden="true" />
        <input type="search" aria-label={t('recovery.search')} placeholder={t('recovery.search')} value={query}
          onChange={event => { setQuery(event.target.value); setLimit(PAGE_SIZE) }}
          className="w-full bg-transparent py-1.5 text-xs text-cream outline-none" />
      </label>
      {!!originals.length && <label className="flex items-center gap-2 text-xs text-cream-dim">
        <input type="checkbox" className="focus-ring" disabled={!!operation}
          checked={selectedOriginals === originals.length}
          ref={input => { if (input) input.indeterminate = selectedOriginals > 0 && selectedOriginals < originals.length }}
          onChange={event => toggle(originals.map(file => file.id), event.target.checked)} />
        {t('recovery.selectAll', { count: originals.length })}
      </label>}
      <div className="max-h-72 overflow-y-auto rounded-lg border border-line">
        {!filtered.length && <p className="px-2 py-3 text-xs text-cream-faint">{t('recovery.noMatch')}</p>}
        <ul className="divide-y divide-line/60">
          {filtered.slice(0, limit).map(file => {
            const result = results.get(file.id)
            const target = result?.uuid && result.cwd ? { uuid: result.uuid, cwd: result.cwd } : undefined
            const modified = file.timestamp > 0 && file.timestamp <= 8.64e15 ? date.format(file.timestamp) : ''
            return <li key={file.id} className="flex flex-wrap items-center gap-2 px-2 py-2">
              <label className="flex min-w-0 flex-1 items-center gap-2">
                <input type="checkbox" className="focus-ring" checked={selected.has(file.id)} disabled={!file.recoverable || !!result?.uuid || !!operation}
                  onChange={event => toggle([file.id], event.target.checked)} />
                <span className="min-w-0">
                  <span className="block truncate text-xs text-cream" title={file.title}>{file.title}</span>
                  <span className="block truncate text-[11px] text-cream-faint" title={file.sourceLabel}>
                    {[file.recoveredCopy ? t('recovery.copy') : null, file.sourceLabel, modified].filter(Boolean).join(' · ')}
                  </span>
                  {file.reason && <span className="block text-[11px] text-cream-dim">{file.reason}</span>}
                  {result && <span className={result.status === 'failed' ? 'block text-[11px] text-red-500' : 'block text-[11px] text-cream-dim'}>
                    {t(`recovery.${result.status}`)}{result.detail && ` · ${result.detail}`}
                  </span>}
                </span>
              </label>
              {file.recoverable && <button type="button" className={button} disabled={!!operation}
                aria-label={t('recovery.previewNamed', { title: file.title })} aria-expanded={previewId === file.id}
                aria-controls={previewId === file.id ? `preview-${file.id}` : undefined}
                onClick={() => setPreviewId(current => current === file.id ? null : file.id)}>
                {t(previewId === file.id ? 'recovery.previewClose' : 'recovery.preview')}
              </button>}
              {target && <button type="button" className={button} disabled={!!operation}
                aria-label={t('recovery.openNamed', { title: file.title })}
                onClick={() => useAppStore.getState().setPendingOpenHistory(target)}>
                {t('recovery.open')}
              </button>}
              {previewId === file.id && <SourcePreview file={file} />}
            </li>
          })}
        </ul>
        {limit < filtered.length && <button type="button" className="focus-ring w-full py-2 text-xs text-cream-dim hover:bg-overlay"
          onClick={() => setLimit(value => value + PAGE_SIZE)}>{t('recovery.more', { count: filtered.length - limit })}</button>}
      </div>
      {files.some(file => file.recoverable) && <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-cream-dim">
          {t('recovery.model')}
          <select aria-label={t('recovery.model')} className={`${field} max-w-full`} value={selectedModel}
            disabled={!!operation || !models.length} onChange={event => setChosen(event.target.value)}>
            <option value="" disabled>{t('recovery.chooseModel')}</option>
            {models.map(model => <option key={model.selector} value={model.selector}>{model.name || model.id} · {model.provider}</option>)}
          </select>
        </label>
        <button type="button" className={button} disabled={!!operation || !selected.size || !selectedModel}
          onClick={() => void recover()}>{t('recovery.restore', { count: selected.size })}</button>
        {!models.length && <div className="flex w-full flex-wrap items-center gap-2 text-[11px] text-cream-dim" role="status">
          {loadingModels ? t('recovery.loadingModels') : <>
            <span>{t('recovery.noModels')}</span>
            <button type="button" onClick={onConfigureModels} className="focus-ring underline">{t('recovery.configureModels')}</button>
            <button type="button" onClick={() => void loadModels()} className="focus-ring underline">{t('recovery.reloadModels')}</button>
          </>}
        </div>}
      </div>}
    </>}
  </div>
}
