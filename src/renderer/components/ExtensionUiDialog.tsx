import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { MessageCircleQuestion, X } from 'lucide-react'
import { SessionUiAnswer } from '@shared/types'
import { approvalToolNameFromTitle } from '@shared/toolNames'
import { approvalDisplaySummary, computerApprovalToolName } from '../lib/approvalDisplay'
import { knownToolLabel } from '../lib/toolPresentation'
import { UiRequest, useAppStore } from '../store'
import { useT } from '../i18n'

/**
 * Modal for interactive session requests. Extensions answer over session
 * stdin and the host handles board target selection before editing starts.
 *
 * A request may carry a timeout (ms). The runtime resolves the dialog with its
 * default at the deadline WITHOUT notifying the client, so the dialog runs its
 * own countdown and cancels itself — otherwise it would sit there stale.
 */
export default function ExtensionUiDialog({
  sessionId,
  request
}: {
  sessionId: string
  request: UiRequest
}) {
  const t = useT()
  const resolveUiRequest = useAppStore((s) => s.resolveUiRequest)
  const language = useAppStore((s) => s.language) === 'zh' ? 'zh' : 'en'
  const [text, setText] = useState(request.method === 'editor' ? request.prefill ?? '' : '')
  const [selectedBoards, setSelectedBoards] = useState<Set<string>>(new Set())
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState(false)
  const [remaining, setRemaining] = useState<number | null>(
    request.timeout !== undefined ? Math.ceil(request.timeout / 1000) : null
  )
  const dialogRef = useRef<HTMLDivElement>(null)
  const timeoutAttempted = useRef(false)
  const titleId = useId()
  const descriptionId = useId()

  useEffect(() => {
    setText(request.method === 'editor' ? request.prefill ?? '' : '')
    setSelectedBoards(new Set())
    setSending(false)
    setSendError(false)
    setRemaining(request.timeout !== undefined ? Math.ceil(request.timeout / 1000) : null)
    timeoutAttempted.current = false
  }, [request.id, request.method, request.prefill, request.timeout])

  // A modal must own focus. The request controls mark their intended first
  // target, so select/confirm dialogs are keyboard-usable too.
  useEffect(() => {
    const dialog = dialogRef.current
    const previousFocus = document.activeElement
    dialog?.querySelector<HTMLElement>('[data-dialog-autofocus]')?.focus()
    if (request.method === 'board_targets') {
      return () => {
        const active = document.activeElement
        if ((active === document.body || dialog?.contains(active)) && previousFocus instanceof HTMLElement && previousFocus.isConnected) {
          previousFocus.focus()
        }
      }
    }
  }, [request.id, request.method])

  const answer = useCallback(
    async (a: SessionUiAnswer) => {
      if (sending) return
      setSending(true)
      setSendError(false)
      let accepted = false
      try {
        accepted = await window.electronAPI.respondUi(sessionId, request.id, a)
        if (!accepted) {
          setSendError(true)
          return
        }
        resolveUiRequest(sessionId, request.id)
      } catch {
        setSendError(true)
      } finally {
        // Keep the request visible when Main could not write it. The user can
        // retry or cancel instead of seeing a disappearing dialog and a turn
        // that remains waiting_for_user upstream.
        if (!accepted) setSending(false)
      }
    },
    [sending, sessionId, request.id, resolveUiRequest]
  )

  // Countdown to the runtime's deadline: auto-cancel when it hits zero.
  useEffect(() => {
    if (remaining === null) return
    if (remaining <= 0) {
      if (!timeoutAttempted.current) {
        timeoutAttempted.current = true
        void answer({ cancelled: true })
      }
      return
    }
    const timer = setTimeout(() => setRemaining((r) => (r === null ? null : r - 1)), 1000)
    return () => clearTimeout(timer)
  }, [remaining, answer])

  // Escape cancels the dialog (same as the X / Cancel button).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        void answer({ cancelled: true })
        return
      }
      if (e.key === 'Tab') {
        const focusable = Array.from(
          dialogRef.current?.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), summary, [href], [tabindex="0"]'
          ) ?? []
        )
        if (focusable.length === 0) return
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [answer])

  const display = approvalDisplaySummary(request.method, request.title, request.message, language)
  const computerApproval = computerApprovalToolName(request.method, request.title, request.options)
  const computerAction = computerApproval && knownToolLabel(computerApproval, language)
  const showDetails = display || computerApproval
  const possiblyTruncated = request.title.length >= 2000 || (request.message?.length ?? 0) >= 16000
  const isTextual = request.method === 'input' || request.method === 'editor'
  const isBoardTargets = request.method === 'board_targets'
  const boards = request.boards ?? []
  const suggested = boards.filter(board => board.suggested)
  const boardGroups = suggested.length
    ? [
        { label: t('boards.chat.suggestedTargets'), boards: suggested },
        { label: t('boards.chat.otherTargets'), boards: boards.filter(board => !board.suggested) }
      ]
    : [{ label: null, boards }]
  const firstEditableBoard = boardGroups.flatMap(group => group.boards).find(board => !board.locked)
  const boardIds = boards.filter(board => !board.locked && selectedBoards.has(board.id)).map(board => board.id)
  // Runtime approval prompts for extension tools carry raw plumbing in the
  // title ("Allow tool: write Path: xd://browser_click"); show the real tool
  // name in the header and keep the full original in the mono block below.
  const approvalToolName =
    request.method === 'select' ? approvalToolNameFromTitle(request.title) : null

  return (
    <div className="absolute inset-0 z-20 flex items-center justify-center bg-ink-950/30 p-6 backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className="msg-in max-h-[calc(100vh-3rem)] w-full max-w-[420px] overflow-y-auto rounded-[18px] border border-line bg-ink-850 shadow-pop"
      >
        <div className="flex items-start gap-3 border-b border-line px-5 py-4">
          <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-accent-soft text-accent">
            <MessageCircleQuestion size={14} strokeWidth={1.8} />
          </span>
          <div className="min-w-0 flex-1">
            <h3 id={titleId} className="max-h-16 overflow-y-auto whitespace-pre-wrap break-all text-[14px] font-semibold text-cream">
              {isBoardTargets ? t('boards.chat.targetsTitle') : computerAction || display?.title || (approvalToolName
                ? t('uiDialog.extensionTool', { name: approvalToolName })
                : request.title || t('uiDialog.untitled'))}
            </h3>
            <p id={descriptionId} className="mt-0.5 text-[11px] text-cream-faint">
              {isBoardTargets ? t('boards.chat.targetsHint') : t(computerApproval ? 'uiDialog.computerApproval' : 'uiDialog.subtitle')}
              {remaining !== null && ` · ${t('uiDialog.timeout', { count: remaining })}`}
            </p>
          </div>
          <button
            onClick={() => answer({ cancelled: true })}
            disabled={sending}
            className="rounded-md p-1 text-cream-faint transition hover:bg-overlay hover:text-cream"
            title={t('uiDialog.cancel')}
          >
            <X size={14} />
          </button>
        </div>

        <div className="px-5 py-4">
          {display && <div className="mb-3 max-h-24 overflow-y-auto rounded-lg border border-line bg-ink-800 px-3 py-2 text-[13px] text-cream">
            <span className="text-cream-faint">{display.targetLabel}：</span><span className="break-all">{display.target}</span>
          </div>}
          {showDetails && <details className="mb-3 text-[12px] text-cream-dim">
            <summary className="cursor-pointer">{language === 'zh' ? '技术详情（收到的请求）' : 'Technical details (received request)'}</summary>
            {possiblyTruncated && <p role="note" className="mt-2 text-amber-500">{language === 'zh' ? '收到的请求可能已被截断。' : 'The received request may have been truncated.'}</p>}
            <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-ink-800 p-3 font-mono text-[12px]">{request.title}</pre>
            {request.message && <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-ink-800 p-3 font-mono text-[12px]">{request.message}</pre>}
          </details>}
          {!showDetails && possiblyTruncated && <p role="note" className="mb-3 text-[12px] text-amber-500">{language === 'zh' ? '收到的请求可能已被截断。' : 'The received request may have been truncated.'}</p>}
          {isBoardTargets && (
            <>
              <div className="flex max-h-64 flex-col gap-3 overflow-y-auto">
                {boardGroups.filter(group => group.boards.length > 0).map(group => (
                  <div key={group.label ?? ''} role="group" aria-label={group.label ?? undefined} aria-labelledby={group.label ? undefined : titleId} className="flex flex-col gap-1.5">
                    {group.label && <p aria-hidden="true" className="text-[12px] font-medium text-cream-dim">{group.label}</p>}
                    {group.boards.map(board => (
                      <label key={board.id} className="flex items-start gap-2.5 rounded-lg border border-line px-3 py-2.5 text-[13px] text-cream has-[:checked]:border-accent/60 has-[:checked]:bg-accent-soft has-[:disabled]:text-cream-faint">
                        <input
                          type="checkbox"
                          checked={selectedBoards.has(board.id)}
                          disabled={sending || board.locked}
                          data-dialog-autofocus={firstEditableBoard?.id === board.id ? true : undefined}
                          onChange={event => {
                            const checked = event.currentTarget.checked
                            setSelectedBoards(previous => {
                              const next = new Set(previous)
                              if (checked) next.add(board.id)
                              else next.delete(board.id)
                              return next
                            })
                          }}
                          className="focus-ring mt-0.5 h-4 w-4 shrink-0 accent-accent"
                        />
                        <span className="min-w-0 flex-1 break-words">
                          <span className="font-medium">{board.name}</span>
                          {board.locked && <span className="ml-2 text-[12px]">{t('boards.chat.targetLocked')}</span>}
                          {board.description && <span className="mt-0.5 block text-[12px] text-cream-dim">{board.description}</span>}
                        </span>
                      </label>
                    ))}
                  </div>
                ))}
                {!firstEditableBoard && <p className="text-[13px] text-cream-dim">{t('boards.chat.targetsUnavailable')}</p>}
              </div>
              <div className="mt-4 flex flex-wrap justify-end gap-2">
                <button type="button" onClick={() => answer({ cancelled: true })} disabled={sending}
                  data-dialog-autofocus={!firstEditableBoard ? true : undefined}
                  className="focus-ring rounded-lg border border-line px-4 py-2 text-[13px] text-cream-dim transition hover:bg-overlay">
                  {t('uiDialog.cancel')}
                </button>
                <button type="button" onClick={() => answer({ boardIds })} disabled={sending || boardIds.length === 0}
                  className="focus-ring rounded-lg bg-accent px-4 py-2 text-[13px] font-medium text-[rgb(var(--bg-app))] transition-colors hover:bg-accent-bright disabled:opacity-50">
                  {boardIds.length ? t('boards.chat.targetsUpdateCount', { count: boardIds.length }) : t('boards.chat.targetsUpdate')}
                </button>
              </div>
            </>
          )}
          {request.method === 'select' && (
            <div className="flex max-h-64 flex-col gap-1.5 overflow-y-auto">
              {/* Approval-style requests pack a command summary into a long
                  title; show it in full as a mono block the header can't fit. */}
              {!showDetails && request.title.length > 48 && (
                <div className="mb-1 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-ink-800 p-3 font-mono text-[12px] leading-5 text-cream/85">
                  {request.title}
                </div>
              )}
              {!showDetails && request.message && (
                <p className="mb-1 max-h-32 overflow-auto whitespace-pre-wrap text-[13px] leading-6 text-cream-dim">
                  {request.message}
                </p>
              )}
              {(request.options ?? []).map((option, i) => (
                <button
                  key={option}
                  onClick={() => answer({ value: option })}
                  disabled={sending}
                  data-dialog-autofocus={i === 0 ? true : undefined}
                  className={`max-h-32 overflow-y-auto whitespace-pre-wrap break-all rounded-lg border px-3 py-2 text-left text-[13px] transition ${
                    i === 0
                      ? 'border-accent/60 text-cream hover:bg-accent-soft'
                      : 'border-line text-cream hover:border-ink-600 hover:bg-overlay'
                  }`}
                >
                  {computerApproval ? t(option === 'Approve' ? 'uiDialog.approveOnce' : option === 'Deny' ? 'uiDialog.deny' : 'uiDialog.approveForConversation') : option}
                </button>
              ))}
              {(request.options ?? []).length === 0 && (
                <p className="text-[12px] text-cream-faint">{t('uiDialog.noOptions')}</p>
              )}
              <button
                onClick={() => answer({ cancelled: true })}
                disabled={sending}
                data-dialog-autofocus={(request.options ?? []).length === 0 ? true : undefined}
                className="mt-0.5 rounded-lg border border-line px-3 py-2 text-left text-[13px] text-cream-dim transition hover:border-red-500/40 hover:text-red-500"
              >
                {t('uiDialog.cancel')}
              </button>
            </div>
          )}

          {request.method === 'confirm' && (
            <>
              {!display && <p tabIndex={0} className="focus-ring mb-4 max-h-32 overflow-auto whitespace-pre-wrap break-all text-[13px] leading-6 text-cream-dim">
                {request.message}
              </p>}
              <div className="flex justify-end gap-2">
                <button
                  onClick={() => answer({ confirmed: false })}
                  disabled={sending}
                  data-dialog-autofocus
                  className="rounded-lg border border-line px-4 py-2 text-[13px] text-cream-dim transition hover:border-red-500/40 hover:text-red-500"
                >
                  {t('uiDialog.deny')}
                </button>
                <button
                  onClick={() => answer({ confirmed: true })}
                  disabled={sending}
                  className="focus-ring rounded-lg bg-accent px-4 py-2 text-[13px] font-medium text-[rgb(var(--bg-app))] transition-colors hover:bg-accent-bright disabled:cursor-wait disabled:opacity-50"
                >
                  {t('uiDialog.allow')}
                </button>
              </div>
            </>
          )}

          {isTextual && (
            <>
              {request.method === 'editor' ? (
                <textarea
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  rows={8}
                  autoFocus
                  data-dialog-autofocus
                  disabled={sending}
                  className="mb-4 w-full resize-y rounded-lg border border-line bg-ink-800 px-3 py-2.5 font-mono text-[12px] leading-5 text-cream outline-none transition-all focus:border-accent/50 focus:shadow-[0_0_0_3px_var(--accent-soft)]"
                />
              ) : (
                <input
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder={request.placeholder}
                  autoFocus
                  data-dialog-autofocus
                  disabled={sending}
                  onKeyDown={(e) => {
                    // An IME candidate-confirm Enter must not submit the
                    // half-composed text to the running agent.
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return
                    if (e.key === 'Enter') answer({ value: text })
                  }}
                  className="mb-4 w-full rounded-lg border border-line bg-ink-800 px-3 py-2.5 text-[13px] text-cream outline-none transition-all placeholder:text-cream-faint focus:border-accent/50 focus:shadow-[0_0_0_3px_var(--accent-soft)]"
                />
              )}
              <div className="flex justify-end gap-2">
                <button
                  onClick={() => answer({ cancelled: true })}
                  disabled={sending}
                  className="rounded-lg border border-line px-4 py-2 text-[13px] text-cream-dim transition hover:border-red-500/40 hover:text-red-500"
                >
                  {t('uiDialog.cancel')}
                </button>
                <button
                  onClick={() => answer({ value: text })}
                  disabled={sending}
                  className="focus-ring rounded-lg bg-accent px-4 py-2 text-[13px] font-medium text-[rgb(var(--bg-app))] transition-colors hover:bg-accent-bright disabled:cursor-wait disabled:opacity-50"
                >
                  {t('uiDialog.submit')}
                </button>
              </div>
            </>
          )}
          {sendError && (
            <p className="mt-3 text-[12px] text-red-500" role="alert">
              {isBoardTargets ? t('boards.chat.targetsSendFailed') : t('uiDialog.sendFailed')}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
