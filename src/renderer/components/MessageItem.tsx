import { PromptAttachments } from './ChatAttachment'
import ChatMediaGallery, { promptImageItem } from './ChatMediaGallery'
import BoardsIcon from './BoardsIcon'
import { memo, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  Brain,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  FileText,
  History,
  GitBranch,
  Info,
  Loader2,
  Pencil
} from 'lucide-react'
import { MessageLike, useAppStore } from '../store'
import { useT } from '../i18n'
import { formatSeconds } from '../lib/time'
import { useActivityClock } from '../lib/useActivityClock'
import { ConfirmDialog } from './ConfirmDialog'
import { splitConnectionMarkers } from '../lib/connectionMarkers'
import { copyMessageText, messageActionText } from '../lib/messageActions'
import ConnectionGuideCard from './ConnectionGuideCard'
import Markdown from './Markdown'
import { splitSkillChatMessage } from '@shared/skills'
import { SaveMessageToBoardDialog } from './SaveMessageToBoardDialog'
import { SaveMessageToTaskDialog } from './SaveMessageToTaskDialog'

interface MessageItemProps {
  message: MessageLike
  /** Index within the session's message array; -1 when unknown. */
  index?: number
  /** Index of the LAST user message (computed once per list). -1 = none. */
  lastUserIndex?: number
  sessionId?: string | null
  onBranch?: (sessionId: string, reply: MessageLike) => Promise<void>
  onRetry?: (sessionId: string, message: MessageLike) => Promise<boolean>
  /** Whether this is the latest message of the active turn. */
  streaming?: boolean
  turnActive?: boolean
  allowThinkingAutoExpand?: boolean
  /** Intermediate process messages keep their details but do not offer result actions. */
  showReplyActions?: boolean
}

/** Collapsible card for a skill message: the full SOP still rides in the
 * message text (the model needs it), but the bubble shows a compact card
 * instead of a wall of markdown. */
function SkillMessageCard({
  name,
  instruction,
  body
}: {
  name: string
  instruction: string
  body: string
}) {
  const [open, setOpen] = useState(false)
  const t = useT()
  return (
    <div className="min-w-[260px] max-w-full">
      <div className="flex items-center gap-2">
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/40 bg-accent/10 px-2 py-px text-[10px] font-medium uppercase tracking-wider text-accent">
          <FileText size={10} />
          {t('skills.card.tag')}
        </span>
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-cream">{name}</span>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex shrink-0 items-center gap-1 rounded-full border border-line px-2 py-0.5 text-[11px] text-cream-faint transition hover:text-cream"
        >
          {open ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
          {open ? t('skills.card.collapse') : t('skills.card.expand')}
        </button>
      </div>
      {instruction && <p className="mt-1.5 text-[12px] leading-5 text-cream-faint">{instruction}</p>}
      {open && (
        <div className="mt-2 max-h-72 overflow-y-auto rounded-lg border border-line bg-ink-800/60 px-3 py-2 text-left">
          <Markdown content={body} />
        </div>
      )}
    </div>
  )
}

const THINKING_PREVIEW_DELAY_MS = 1_000

function MessageItem({ message, index = -1, lastUserIndex = -1, sessionId = null, onRetry, onBranch, streaming = false, turnActive = streaming, allowThinkingAutoExpand = true, showReplyActions = true }: MessageItemProps) {
  const [copyState, setCopyState] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle')
  const copyRequest = useRef(0)
  const copyBusy = useRef(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const identity = `${sessionId ?? ''}\u0000${message.id}`
  const identityRef = useRef(identity)
  identityRef.current = identity
  const [retrying, setRetrying] = useState(false)
  const retryInFlight = useRef(false)
  const [restoring, setRestoring] = useState(false)
  const [thinkingDisclosure, setThinkingDisclosure] = useState<'closed' | 'preview' | 'manual-open' | 'manual-closed'>('closed')
  const [boardDialogOpen, setBoardDialogOpen] = useState(false)
  const [branching, setBranching] = useState(false)
  const branchInFlight = useRef(false)
  const [boardSaved, setBoardSaved] = useState(false)
  const [taskDialogOpen, setTaskDialogOpen] = useState(false)
  const t = useT()
  const zh = useAppStore(s => s.language) === 'zh'
  const isUser = message.role === 'user'
  const isSystem = message.role === 'system'
  const checkpointAvailable = useAppStore((s) =>
    sessionId ? s.checkpointUnavailable[sessionId] !== true : false
  )
  // Per-turn runtime snapshot, captured at dispatch time. Historical turns are
  // self-describing: this renders ONLY what the message itself recorded, never
  // the session's current model or the global default.
  const runtimeModel = message.runtimeModel
  const runtimeThinking = message.runtimeThinking
  // Legacy builds (no snapshot metadata) show nothing — we never fabricate
  // current/global model as a stand-in for a historical turn.
  const tagLabel = runtimeModel
    ? runtimeThinking
      ? `${runtimeModel} · ${runtimeThinking}`
      : runtimeModel
    : undefined

  // Restored transcripts can contain reasoning without timestamps.
  const thinkingStreaming = streaming && Boolean(message.thinking) &&
    message.thinkingStartTs !== undefined && message.thinkingEndTs === undefined
  const thinkingAutoExpand = useAppStore(s => s.thinkingAutoExpand)
  const thinkingCollapseTiming = useAppStore(s => s.thinkingCollapseTiming)
  const hasLaterUserTurn = lastUserIndex > index
  const canPreviewThinking = thinkingAutoExpand && allowThinkingAutoExpand && !hasLaterUserTurn
  const showThinkingPreview = thinkingDisclosure === 'preview' && canPreviewThinking &&
    (turnActive || thinkingCollapseTiming === 'until-next-input')
  const thinkingOpen = showThinkingPreview || thinkingDisclosure === 'manual-open'
  useEffect(() => {
    if (!thinkingStreaming || !canPreviewThinking || thinkingDisclosure !== 'closed') return
    // Brief reasoning between tools can finish before the preview is worth opening.
    const timer = setTimeout(() => setThinkingDisclosure(value => value === 'closed' ? 'preview' : value), THINKING_PREVIEW_DELAY_MS)
    return () => clearTimeout(timer)
  }, [thinkingStreaming, canPreviewThinking, thinkingDisclosure])
  useEffect(() => {
    if (thinkingDisclosure === 'preview' && !showThinkingPreview) setThinkingDisclosure('closed')
  }, [thinkingDisclosure, showThinkingPreview])
  const toggleThinking = () => setThinkingDisclosure(thinkingOpen ? 'manual-closed' : 'manual-open')
  // 流式跟随尾部（DSH/Kimi 行为）：思维文字追加时视口跟随最新内容；
  // 只在本来就贴着底部时才跟——用户上翻回看时不抢滚动位置，回到底部后恢复跟随。
  const thinkingPreRef = useRef<HTMLPreElement>(null)
  useEffect(() => {
    if (!thinkingStreaming) return
    const el = thinkingPreRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
    if (nearBottom) el.scrollTop = el.scrollHeight
  }, [message.thinking, thinkingStreaming, thinkingOpen])
  const now = useActivityClock(thinkingStreaming)
  const thinkingEnd = message.thinkingEndTs ?? (thinkingStreaming ? now : 0)
  const thinkingElapsed =
    message.thinking && message.thinkingStartTs && thinkingEnd
      ? formatSeconds(thinkingEnd - message.thinkingStartTs)
      : null

  const visibleContent = messageActionText(message)
  const hasActionText = visibleContent.trim().length > 0
  const copyLabel = copyState === 'copied' ? t('msg.copied')
    : copyState === 'copying' ? (zh ? '正在复制…' : 'Copying…')
      : copyState === 'failed' ? (zh ? '复制失败，点击重试' : 'Copy failed. Try again') : t('msg.copy')
  useEffect(() => {
    setCopyState('idle')
    copyBusy.current = false
    return () => {
      copyRequest.current += 1
      copyBusy.current = false
      if (copyTimer.current) clearTimeout(copyTimer.current)
    }
  }, [identity])

  const copyContent = async () => {
    if (copyBusy.current || !hasActionText) return
    copyBusy.current = true
    const request = ++copyRequest.current
    const copiedIdentity = identity
    if (copyTimer.current) clearTimeout(copyTimer.current)
    setCopyState('copying')
    const ok = await copyMessageText(visibleContent, text => navigator.clipboard.writeText(text))
    if (copyRequest.current !== request || identityRef.current !== copiedIdentity) return
    copyBusy.current = false
    setCopyState(ok ? 'copied' : 'failed')
    if (ok) copyTimer.current = setTimeout(() => {
      if (copyRequest.current === request && identityRef.current === copiedIdentity) setCopyState('idle')
    }, 1600)
  }

  // 连接引导标记：从正文剥离并在消息下方渲染“去连接”卡（见 connectionMarkers）。
  const guideSplit = splitConnectionMarkers(message.content)

  // Main-pushed guidance pills (feishu auth gap / breaker pause) ride the same
  // marker protocol, so a system pill can carry the 去连接 card too.
  const systemGuideSplit = isSystem ? splitConnectionMarkers(message.content) : { clean: '', guides: [] }

  // Prefill the composer with this message so it can be edited and resent;
  // the history entry stays untouched.
  const editContent = () => {
    const store = useAppStore.getState()
    // If the composer already holds a draft, keep it: the edit prefill is
    // appended below instead of overwriting the user's half-written text.
    const existing = sessionId ? store.composerDrafts[sessionId]?.text : undefined
    const merged =
      existing && existing.trim() ? `${existing}\n\n${message.content}` : message.content
    store.setComposerPrefill(merged)
  }

  const runRollback = async () => {
    if (!sessionId || index < 0) return
    setRestoring(true)
    const store = useAppStore.getState()
    try {
      const checkpoints = await window.electronAPI.checkpointList(sessionId)
      const target = checkpoints
        .filter((c) => c.msgIndex <= index)
        .sort((a, b) => b.msgIndex - a.msgIndex)[0]
      if (!target) {
        store.addMessage(sessionId, {
          id: crypto.randomUUID(),
          role: 'system',
          content: t('rollback.failed', { log: t('rollback.none') })
        })
        return
      }
      const result = await window.electronAPI.checkpointRestore(target.id)
      if (result.ok) {
        store.addMessage(sessionId, {
          id: crypto.randomUUID(),
          role: 'system',
          variant: 'info',
          content: t('rollback.done')
        })
        // The worktree just changed underneath the changes tab / git chip.
        store.bumpGitInfoVersion()
      } else {
        store.addMessage(sessionId, {
          id: crypto.randomUUID(),
          role: 'system',
          content: t('rollback.failed', { log: result.log })
        })
      }
    } catch {
      store.addMessage(sessionId, {
        id: crypto.randomUUID(),
        role: 'system',
        content: t('rollback.failed', { log: t('rollback.none') })
      })
    } finally {
      setRestoring(false)
    }
  }

  // Rollback restores workspace files to this turn's snapshot — newer edits
  // are overwritten. Centered dialog with an explicit cancel.
  const [rollbackConfirmOpen, setRollbackConfirmOpen] = useState(false)

  if (isUser) {
    const isSteer = message.kind === 'steer'
    const parts = splitSkillChatMessage(message.content)
    const hasSkill = parts.some(({ kind }) => kind === 'skill')
    return (
      <div
        className="msg-in group flex justify-end"
        aria-label={isSteer ? `${t('msg.steer')}: ${message.content}` : undefined}
      >
        <div className="relative max-w-[85%]">
          {isSteer && (
            <div className="mb-1 flex justify-end">
              <span className="inline-flex items-center gap-1 rounded-full border border-accent/40 bg-accent/10 px-2 py-px text-[10px] font-medium uppercase tracking-wider text-accent">
                <ArrowRight size={10} />
                {t('msg.steer')}
              </span>
            </div>
          )}
          <div
            className={`user-message-bubble rounded-[18px] rounded-br-[6px] border px-4 py-3 text-[14px] leading-[1.75] text-cream ${
              hasSkill ? '' : 'whitespace-pre-wrap'
            } ${
              isSteer
                ? 'user-message-bubble-steer border-accent/35 bg-accent/[0.12] shadow-[inset_3px_0_0_var(--accent)]'
                : 'border-line'
            }`}
          >
            {hasSkill ? (
              <div className="space-y-2">
                {message.images?.length ? <ChatMediaGallery items={message.images.map(promptImageItem)} /> : null}
                {parts.map((part, index) => part.kind === 'skill' ? (
                  <SkillMessageCard key={index} name={part.name} instruction={part.instruction} body={part.body} />
                ) : (
                  <div key={index} className="whitespace-pre-wrap"><PromptAttachments text={part.text} /></div>
                ))}
              </div>
            ) : (
              <PromptAttachments text={message.content} images={message.images} />
            )}
          </div>
          {message.deliveryUnknown && (
            <span className="mt-1 block text-right text-[11px] font-medium text-amber-700 dark:text-amber-400">
              {t('msg.sendUnknown')}
            </span>
          )}
          {message.failed && (
            <div className="mt-1 flex items-center justify-end gap-1.5">
              <span className="inline-flex items-center gap-1 rounded-full border border-red-500/30 bg-red-500/10 px-2 py-px text-[10px] font-medium text-red-500">
                {t('msg.sendFailed')}
              </span>
              {message.role === 'user' && sessionId && onRetry && (
                <button
                  disabled={retrying}
                  onClick={() => {
                    if (retryInFlight.current) return
                    retryInFlight.current = true
                    setRetrying(true)
                    void onRetry(sessionId, message).catch(() => false).finally(() => {
                      retryInFlight.current = false
                      setRetrying(false)
                    })
                  }}
                  className="rounded-full border border-line px-2 py-px text-[10px] text-cream-dim transition hover:border-accent/50 hover:text-cream disabled:opacity-50"
                >
                  {t('msg.retry')}
                </button>
              )}
            </div>
          )}
          {/* hover action bar: per-turn model/thinking tag, rollback, copy, edit-and-resend */}
          <div className="mt-1 flex flex-wrap items-center justify-end gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
            {checkpointAvailable && sessionId && index >= 0 && (
              <button
                onClick={() => setRollbackConfirmOpen(true)}
                disabled={restoring}
                title={restoring ? t('rollback.restoring') : t('rollback.button')}
                aria-label={restoring ? t('rollback.restoring') : t('rollback.button')}
                className="focus-ring rounded-md p-1.5 text-cream-faint transition-colors hover:bg-overlay hover:text-cream disabled:opacity-60"
              >
                {restoring ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <History size={12} />
                )}
              </button>
            )}
            {tagLabel && (
              <span
                title={t('composer.model')}
                className="rounded-full border border-line px-2 py-px text-[10.5px] text-cream-faint"
              >
                {tagLabel}
              </span>
            )}
            <button
              onClick={copyContent}
              disabled={copyState === 'copying' || !hasActionText}
              title={copyLabel}
              aria-label={copyLabel}
              className="focus-ring rounded-md p-1.5 text-cream-faint transition-colors hover:bg-overlay hover:text-cream disabled:cursor-wait disabled:opacity-60"
            >
              {copyState === 'copying' ? <Loader2 size={12} className="animate-spin" /> : copyState === 'copied' ? <Check size={12} className="text-emerald-500" /> : <Copy size={12} />}
            </button>
            <button
              onClick={() => setTaskDialogOpen(true)}
              title={t('tasks.fromChat.action')}
              aria-label={t('tasks.fromChat.action')}
              className="focus-ring rounded-md p-1.5 text-cream-faint transition-colors hover:bg-overlay hover:text-cream"
            >
              <CalendarClock size={12} />
            </button>
            <button
              onClick={editContent}
              title={t('msg.edit')}
              aria-label={t('msg.edit')}
              className="focus-ring rounded-md p-1.5 text-cream-faint transition-colors hover:bg-overlay hover:text-cream"
            >
              <Pencil size={12} />
            </button>
          </div>
          {copyState === 'failed' && <p role="status" className="mt-1 text-right text-[12px] text-red-500">{zh ? '未能复制，请点击“复制”重试。' : 'Could not copy. Select Copy to try again.'}</p>}
          {taskDialogOpen && (
            <SaveMessageToTaskDialog
              content={message.content}
              onClose={() => setTaskDialogOpen(false)}
            />
          )}
          {rollbackConfirmOpen && (
            <ConfirmDialog
              request={{
                title: t('rollback.dialog.title'),
                body: t('rollback.dialog.body'),
                confirmLabel: t('rollback.button'),
                danger: true,
                onConfirm: () => {
                  if (!restoring) void runRollback()
                }
              }}
              onClose={() => setRollbackConfirmOpen(false)}
            />
          )}
        </div>
      </div>
    )
  }

  const isInfo = isSystem && message.variant === 'info'

  // System/info messages collapse to a small centered pill — no big boxes.
  if (isSystem) {
    return (
      <div className="msg-in flex justify-center">
        <div
          role={message.compactionStatus ? 'status' : undefined}
          data-compaction-status={message.compactionStatus}
          className={`flex max-w-full items-center gap-1.5 rounded-full px-3 py-1 text-[12px] leading-5 ${
            isInfo
              ? 'bg-overlay text-cream-dim'
              : 'bg-red-500/[0.08] text-red-600 dark:text-red-300'
          }`}
        >
          {message.compactionStatus === 'running' ? (
            <Loader2 size={12} aria-hidden="true" className="shrink-0 motion-safe:animate-spin" />
          ) : isInfo ? (
            <Info size={11} className="shrink-0" />
          ) : (
            <AlertTriangle size={11} className="shrink-0" />
          )}
          <span className="min-w-0">{systemGuideSplit.clean}</span>
        </div>
        {isInfo && systemGuideSplit.guides.length > 0 && (
          <div className="mt-1.5 flex w-full justify-center">
            <ConnectionGuideCard kinds={systemGuideSplit.guides} />
          </div>
        )}
      </div>
    )
  }

  // Assistant text spans the column edge to edge — no avatar, no bubble.
  return (
    <div className="msg-in group assistant-reply">
      {message.thinking && (
        <div className="mb-1.5">
          <button
            onClick={toggleThinking}
            type="button"
            aria-expanded={thinkingOpen}
            className="flex items-center gap-1.5 rounded-md px-1 py-0.5 text-[12px] text-cream-faint transition-colors hover:bg-overlay hover:text-cream-dim"
          >
            <Brain size={12} className={thinkingStreaming ? 'animate-pulse text-accent' : ''} />
            <span>
              {t('msg.thinking')}
              {thinkingElapsed ? ` ${thinkingElapsed}s` : ''}
            </span>
            {thinkingOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>
          {thinkingOpen && (
            <pre ref={thinkingPreRef} className={`mt-1 overflow-y-auto whitespace-pre-wrap rounded-lg bg-overlay px-3 py-2 font-mono text-[12px] leading-5 text-cream-dim ${showThinkingPreview ? 'h-40 shrink-0' : 'max-h-64'}`}>
              {message.thinking}
            </pre>
          )}
        </div>
      )}
      <Markdown content={guideSplit.clean} replyAttachments />
      {message.images?.length ? <ChatMediaGallery items={message.images.map(promptImageItem)} /> : null}
      <ConnectionGuideCard kinds={guideSplit.guides} />
      {hasActionText && showReplyActions && (
        <div className="mt-2 flex flex-wrap items-center gap-1">
          <button
            onClick={copyContent}
            disabled={copyState === 'copying'}
            title={copyLabel}
            aria-label={copyLabel}
            aria-busy={copyState === 'copying'}
            className="focus-ring flex min-h-8 min-w-[76px] items-center justify-center gap-1.5 rounded-md px-1.5 py-1 text-[12px] text-cream-faint transition-colors hover:bg-overlay hover:text-cream disabled:cursor-wait disabled:opacity-60"
          >
            {copyState === 'copying' ? <Loader2 size={12} className="animate-spin" /> : copyState === 'copied' ? <Check size={12} className="text-emerald-500" /> : <Copy size={12} />}
            {copyState === 'copied' ? t('msg.copied') : t('msg.copy')}
          </button>
          <button
            onClick={() => setBoardDialogOpen(true)}
            title={t('boards.chat.saveToBoard')}
            className="focus-ring flex min-h-8 items-center gap-1.5 rounded-md px-1.5 py-1 text-[12px] text-cream-faint transition-colors hover:bg-overlay hover:text-cream"
          >
            <BoardsIcon size={12} />
            {t('boards.chat.saveToBoard')}
          </button>
          {sessionId && message.replyKey && onBranch && <button
            type="button"
            disabled={branching}
            onClick={async () => {
              if (branchInFlight.current) return
              branchInFlight.current = true
              setBranching(true)
              try {
                await onBranch(sessionId, message)
              } finally {
                branchInFlight.current = false
                setBranching(false)
              }
            }}
            title={t('history.branchFromHere')}
            className="focus-ring flex min-h-8 items-center gap-1.5 rounded-md px-1.5 py-1 text-[12px] text-cream-faint transition-colors hover:bg-overlay hover:text-cream disabled:cursor-wait"
          >
            {branching ? <Loader2 size={12} className="animate-spin" /> : <GitBranch size={12} />}
            {t('history.branchFromHere')}
          </button>}
          {boardSaved && <span role="status" className="text-[12px] text-emerald-500">{t('boards.chat.saved')}</span>}
        </div>
      )}
      {copyState === 'failed' && <p role="status" className="mt-1 text-[12px] text-red-500">{zh ? '未能复制，请点击“复制”重试。' : 'Could not copy. Select Copy to try again.'}</p>}
      {boardDialogOpen && (
        <SaveMessageToBoardDialog
          content={visibleContent}
          onClose={() => setBoardDialogOpen(false)}
          onSaved={() => setBoardSaved(true)}
        />
      )}
    </div>
  )
}

/**
 * Memoized: historical message objects keep their identity across streaming
 * deltas, so only the in-flight message (and patched rows) re-render.
 */
export default memo(MessageItem)
