import { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle, CheckCircle2, Copy, Download, Info, LoaderCircle, MessageSquare, Play, Send, XCircle
} from 'lucide-react'
import type { DiagnosticsBridgeSnapshot, DiagnosticsCause, DiagnosticsCheck, DiagnosticsReport } from '@shared/diagnostics'
import { useT } from '../i18n'

/** Existing bridge preload APIs are only present when the bridge module ships; read them defensively. */
async function readBridgeSnapshot(): Promise<DiagnosticsBridgeSnapshot | undefined> {
  const api = window.electronAPI as unknown as Record<string, unknown>
  const call = async <T,>(name: string): Promise<T | undefined> => {
    const fn = api[name]
    if (typeof fn !== 'function') return undefined
    try { return await (fn as () => Promise<T>)() } catch { return undefined }
  }
  const [info, setup, environment] = await Promise.all([
    call<DiagnosticsBridgeSnapshot['info']>('chromeBridgeInfo'),
    call<DiagnosticsBridgeSnapshot['setup']>('chromeBridgeSetupTargets'),
    call<DiagnosticsBridgeSnapshot['environment']>('chromeBridgeEnvironment')
  ])
  if (!info && !setup && !environment) return undefined
  return { ...(info ? { info } : {}), ...(setup ? { setup } : {}), ...(environment ? { environment } : {}) }
}

const inputCls =
  'w-full rounded-lg border border-line bg-ink-800 px-3 py-2 text-[12px] text-cream outline-none placeholder:text-cream-faint focus:border-accent/60'

function ConfidenceBadge({ cause }: { cause: DiagnosticsCause }) {
  const t = useT()
  const label = cause.confidence === 'high' ? t('settings.diagConfidenceHigh')
    : cause.confidence === 'low' ? t('settings.diagConfidenceLow') : t('settings.diagConfidenceMedium')
  return <span className="rounded bg-overlay-strong px-1.5 py-0.5 text-[10px] text-cream-faint">{t('settings.diagConfidence')}：{label}</span>
}

function CheckRow({ check }: { check: DiagnosticsCheck }) {
  const t = useT()
  const icon = check.status === 'ok' ? <CheckCircle2 size={14} className="shrink-0 text-emerald-500" />
    : check.status === 'error' ? <XCircle size={14} className="shrink-0 text-red-500" />
      : check.status === 'warn' ? <AlertTriangle size={14} className="shrink-0 text-amber-500" />
        : <Info size={14} className="shrink-0 text-cream-faint" />
  const label = check.status === 'ok' ? t('settings.diagStatusOk')
    : check.status === 'error' ? t('settings.diagStatusError')
      : check.status === 'warn' ? t('settings.diagStatusWarn') : t('settings.diagStatusInfo')
  return (
    <div className="flex items-start gap-2 rounded-lg bg-overlay px-3 py-2">
      <div className="mt-0.5">{icon}</div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[12px] font-medium text-cream">{check.label}</span>
          <span className="text-[10px] text-cream-faint">{label}</span>
        </div>
        <p className="mt-0.5 break-words text-[11px] leading-4 text-cream-dim">{check.detail}</p>
      </div>
    </div>
  )
}

export default function DiagnosticsSection() {
  const t = useT()
  const [report, setReport] = useState<DiagnosticsReport | null>(null)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [input, setInput] = useState('')
  const [chatBusy, setChatBusy] = useState(false)
  const [chatError, setChatError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [savedPath, setSavedPath] = useState('')
  const [copied, setCopied] = useState<'idle' | 'ok' | 'failed'>('idle')
  const reportRef = useRef<DiagnosticsReport | null>(null)
  const operationRef = useRef(0)
  useEffect(() => { reportRef.current = report }, [report])
  // Closing the page (or the app) discards the report; a new visit requires a fresh check.
  useEffect(() => () => {
    const id = reportRef.current?.reportId
    const api = window.electronAPI
    if (id && typeof api.diagnosticsReset === 'function') void api.diagnosticsReset(id)
  }, [])

  const clear = () => {
    operationRef.current += 1
    const id = report?.reportId
    const api = window.electronAPI
    if (id && typeof api.diagnosticsReset === 'function') void api.diagnosticsReset(id)
    setReport(null)
    setInput('')
    setError(null)
    setChatError(null)
    setSavedPath('')
    setCopied('idle')
  }

  const run = async () => {
    if (running || chatBusy) return
    const api = window.electronAPI
    if (typeof api.diagnosticsRun !== 'function') { setError(t('settings.diagRunFailed')); return }
    const operation = ++operationRef.current
    const previousId = report?.reportId
    if (previousId && typeof api.diagnosticsReset === 'function') void api.diagnosticsReset(previousId)
    setReport(null)
    setRunning(true)
    setError(null)
    setSavedPath('')
    setChatError(null)
    setCopied('idle')
    try {
      const result = await api.diagnosticsRun(await readBridgeSnapshot())
      if (operation === operationRef.current) setReport(result)
    } catch {
      if (operation === operationRef.current) setError(t('settings.diagRunFailed'))
    } finally {
      if (operation === operationRef.current) setRunning(false)
    }
  }

  const send = async () => {
    if (!report || chatBusy || !input.trim()) return
    const api = window.electronAPI
    if (typeof api.diagnosticsChat !== 'function') { setChatError(t('settings.diagChatFailed')); return }
    const operation = operationRef.current
    const reportId = report.reportId
    setChatBusy(true)
    setChatError(null)
    try {
      const result = await api.diagnosticsChat(reportId, input)
      if (operation !== operationRef.current || reportRef.current?.reportId !== reportId) return
      if (result.ok) {
        setReport(result.report)
        setInput('')
      } else {
        setChatError(result.error || t('settings.diagChatFailed'))
      }
    } catch {
      if (operation === operationRef.current) setChatError(t('settings.diagChatFailed'))
    } finally {
      setChatBusy(false)
    }
  }

  const copy = async () => {
    if (!report) return
    const api = window.electronAPI
    if (typeof api.diagnosticsMarkdown !== 'function') return
    try {
      const markdown = await api.diagnosticsMarkdown(report.reportId)
      if (!markdown) { setCopied('failed'); return }
      await navigator.clipboard.writeText(markdown)
      setCopied('ok')
      setTimeout(() => setCopied('idle'), 2000)
    } catch {
      setCopied('failed')
    }
  }

  const save = async () => {
    if (!report || saving) return
    const api = window.electronAPI
    if (typeof api.diagnosticsSaveReport !== 'function') { setError(t('settings.diagSaveFailed')); return }
    setSaving(true)
    setError(null)
    try {
      const result = await api.diagnosticsSaveReport(report.reportId)
      if (result.ok) setSavedPath(result.path)
      else if (result.error !== 'cancelled') setError(t('settings.diagSaveFailed'))
    } catch {
      setError(t('settings.diagSaveFailed'))
    } finally {
      setSaving(false)
    }
  }

  const userTurns = report ? report.transcript.filter((message) => message.role === 'user').length : 0
  const chatLimitReached = userTurns >= 2

  return (
    <div className="space-y-3 py-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-[620px] text-[11px] leading-5 text-cream-faint">{t('settings.diagIntro')}</p>
        <button type="button" onClick={() => void run()} disabled={running || chatBusy}
          className="focus-ring flex shrink-0 items-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-[12px] font-medium text-[rgb(var(--bg-app))] shadow-card hover:bg-accent-bright disabled:cursor-wait disabled:opacity-50">
          {running ? <LoaderCircle size={13} className="animate-spin" /> : <Play size={13} />}
          {running ? t('settings.diagRunning') : report ? t('settings.diagRerun') : t('settings.diagRun')}
        </button>
      </div>

      {error && <p role="alert" className="text-[12px] text-red-500">{error}</p>}

      {report && (
        <div className="space-y-4 rounded-xl border border-line bg-ink-900/40 p-3">
          <div className="grid gap-2 rounded-lg bg-overlay px-3 py-2.5 text-[11px] leading-5 text-cream-dim sm:grid-cols-2">
            <div><span className="text-cream-faint">{t('settings.diagReportId')}：</span><span className="font-mono text-cream">{report.reportId}</span></div>
            <div><span className="text-cream-faint">{t('settings.diagDeviceId')}：</span><span className="font-mono text-cream">{report.deviceId}</span></div>
            <div><span className="text-cream-faint">{t('settings.diagGeneratedAt')}：</span>{new Date(report.generatedAt).toLocaleString()}</div>
            <div className={report.model.used ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-300'}>
              {report.model.used
                ? t('settings.diagModelUsed', { model: report.model.model ?? '—' })
                : t('settings.diagModelFallback', { reason: report.model.reason ?? '—' })}
            </div>
          </div>

          {report.summary && <p className="rounded-lg border border-line bg-overlay px-3 py-2 text-[12px] leading-5 text-cream">{report.summary}</p>}

          <div className="space-y-2">
            {report.causes.length === 0 && <p className="text-[12px] leading-5 text-cream-dim">{t('settings.diagNoCause')}</p>}
            {report.causes.map((cause, index) => (
              <div key={`${cause.source}-${cause.id ?? index}`} className="rounded-lg border border-line bg-overlay px-3 py-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`rounded px-1.5 py-0.5 text-[10px] ${cause.source === 'rule' ? 'bg-accent-soft text-accent' : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'}`}>
                    {cause.source === 'rule' ? `${t('settings.diagSourceRule')}${cause.id ? ' ' + cause.id : ''}` : t('settings.diagSourceModel')}
                  </span>
                  <span className="text-[13px] font-medium text-cream">{cause.title}</span>
                  <ConfidenceBadge cause={cause} />
                </div>
                {cause.evidence.length > 0 && (
                  <div className="mt-1.5">
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-cream-faint">{t('settings.diagEvidence')}</div>
                    <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-[11px] leading-4 text-cream-dim">
                      {cause.evidence.slice(0, 5).map((item, i) => <li key={i} className="break-words">{item}</li>)}
                    </ul>
                  </div>
                )}
                {cause.workarounds.length > 0 && (
                  <div className="mt-1.5">
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-cream-faint">{t('settings.diagWorkarounds')}</div>
                    <ol className="mt-0.5 list-decimal space-y-0.5 pl-4 text-[11px] leading-4 text-cream">
                      {cause.workarounds.slice(0, 6).map((item, i) => <li key={i} className="break-words">{item}</li>)}
                    </ol>
                  </div>
                )}
              </div>
            ))}
          </div>

          {report.questions.length > 0 && (
            <div className="rounded-lg border border-line bg-overlay px-3 py-2.5">
              <div className="text-[11px] font-semibold text-cream">{t('settings.diagQuestions')}</div>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] leading-4 text-cream-dim">
                {report.questions.map((question, index) => <li key={index} className="break-words">{question}</li>)}
              </ul>
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-cream-faint">
              <CheckCircle2 size={12} />{t('settings.diagChecks')}
            </div>
            {report.checks.map(check => <CheckRow key={check.id} check={check} />)}
          </div>

          <div className="rounded-lg border border-line bg-overlay px-3 py-2.5">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-cream">
              <MessageSquare size={13} />{t('settings.diagChatTitle')}
            </div>
            <p className="mt-0.5 text-[11px] leading-4 text-cream-faint">{t('settings.diagChatHint')}</p>
            {report.transcript.length > 0 && (
              <div className="mt-2 max-h-[280px] space-y-2 overflow-y-auto pr-1">
                {report.transcript.map((message, index) => (
                  <div key={index} className={message.role === 'user' ? 'ml-6 rounded-lg bg-accent-soft/60 px-3 py-2' : 'mr-6 rounded-lg bg-ink-800 px-3 py-2'}>
                    <div className="text-[10px] text-cream-faint">{message.role === 'user' ? '你' : '诊断助手'}{message.source === 'fallback' ? '（本地规则）' : ''}</div>
                    <p className="mt-0.5 whitespace-pre-wrap break-words text-[12px] leading-5 text-cream-dim">{message.content}</p>
                  </div>
                ))}
              </div>
            )}
            {report.verdict === 'report' && (
              <div role="status" className="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px] leading-4 text-amber-700 dark:text-amber-300">
                {t('settings.diagVerdictReport')}
              </div>
            )}
            {report.verdict === 'advice' && (
              <div role="status" className="mt-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-3 py-2 text-[11px] leading-4 text-emerald-700 dark:text-emerald-400">
                {t('settings.diagVerdictAdvice')}
              </div>
            )}
            <div className="mt-2 flex items-end gap-2">
              <textarea value={input} onChange={(event) => setInput(event.target.value)}
                rows={2} maxLength={4000} disabled={chatLimitReached} placeholder={t('settings.diagChatPlaceholder')}
                aria-label={t('settings.diagChatTitle')} className={`${inputCls} resize-y disabled:opacity-50`} />
              <button type="button" onClick={() => void send()} disabled={chatBusy || chatLimitReached || !input.trim()}
                className="focus-ring flex shrink-0 items-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-[12px] text-cream hover:bg-overlay disabled:opacity-50">
                {chatBusy ? <LoaderCircle size={12} className="animate-spin" /> : <Send size={12} />}
                {chatBusy ? t('settings.diagChatSending') : t('settings.diagChatSend')}
              </button>
            </div>
            {chatLimitReached && <p className="mt-1.5 text-[11px] leading-4 text-cream-faint">{t('settings.diagChatLimitReached')}</p>}
            {chatError && <p role="alert" className="mt-1.5 text-[11px] text-red-500">{chatError}</p>}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => void copy()}
              className="focus-ring flex items-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-[12px] text-cream hover:bg-overlay">
              {copied === 'ok' ? <CheckCircle2 size={12} className="text-emerald-500" /> : <Copy size={12} />}
              {copied === 'ok' ? t('settings.diagCopied') : copied === 'failed' ? t('settings.diagCopyFailed') : t('settings.diagCopy')}
            </button>
            <button type="button" onClick={() => void save()} disabled={saving}
              className="focus-ring flex items-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-[12px] font-medium text-[rgb(var(--bg-app))] hover:bg-accent-bright disabled:opacity-50">
              {saving ? <LoaderCircle size={12} className="animate-spin" /> : <Download size={12} />}
              {saving ? t('settings.diagSaving') : t('settings.diagSave')}
            </button>
            <button type="button" onClick={clear} disabled={running || chatBusy}
              className="focus-ring flex items-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-[12px] text-cream-dim hover:bg-overlay hover:text-cream disabled:opacity-50">
              <XCircle size={12} />{t('settings.diagClear')}
            </button>
            {savedPath && <span className="max-w-full break-all font-mono text-[11px] text-emerald-600 dark:text-emerald-400">{t('settings.diagSaved', { path: savedPath })}</span>}
          </div>
          <p className="text-[10px] leading-4 text-cream-faint">{t('settings.diagMaskedNote')}</p>
        </div>
      )}
    </div>
  )
}
