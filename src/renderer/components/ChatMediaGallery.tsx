import { memo, useContext, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, ChevronLeft, ChevronRight, Download, Film, FolderOpen, Image, LoaderCircle, Play, X } from 'lucide-react'
import { chatAttachment } from '@shared/chatAttachment'
import type { ChatMediaPreview } from '@shared/chatMedia'
import type { PromptImage } from '@shared/types'
import { useT } from '../i18n'
import { useAppStore } from '../store'
import { AttachmentReply } from '../lib/attachmentReply'

export type ChatMediaItem = { name: string; kind: 'image' | 'video' } & (
  { target: string; imageUrl?: never } | { target?: never; imageUrl: string }
)

export function chatMediaItem(target: string, label?: string): ChatMediaItem | undefined {
  const file = chatAttachment(target)
  if (!file || file.remote || (file.kind !== 'photo' && file.kind !== 'video')) return
  return { target: file.target, name: label || file.name, kind: file.kind === 'photo' ? 'image' : 'video' }
}

export function promptImageItem(image: Pick<PromptImage, 'mimeType' | 'data'>): ChatMediaItem {
  return { name: 'image.' + image.mimeType.split('/')[1], kind: 'image', imageUrl: `data:${image.mimeType};base64,${image.data}` }
}

function useMediaSource(item: ChatMediaItem, enabled: boolean, mode: 'thumbnail' | 'open' | 'draft') {
  const workspaceId = useAppStore(s => s.currentWorkspace?.id ?? null)
  const sessionId = useAppStore(s => s.currentSessionId)
  const replyKey = useContext(AttachmentReply)
  const target = item.target
  const sourceKey = JSON.stringify([workspaceId, sessionId, target, mode, replyKey])
  const [result, setResult] = useState<{ key: string; preview: ChatMediaPreview | null }>()
  useEffect(() => {
    if (!enabled || !target) return
    let active = true
    void (window.electronAPI.getChatMedia?.(workspaceId, target, sessionId, mode, replyKey) ?? Promise.resolve(null))
      .then(preview => { if (active) setResult({ key: sourceKey, preview }) })
      .catch(() => { if (active) setResult({ key: sourceKey, preview: null }) })
    return () => { active = false }
  }, [enabled, mode, replyKey, sessionId, sourceKey, target, workspaceId])
  if (item.imageUrl) return { preview: { kind: item.kind, thumbnailUrl: item.imageUrl, playbackUrl: item.imageUrl } as ChatMediaPreview, loading: false }
  const current = result?.key === sourceKey ? result : undefined
  return { preview: current?.preview, loading: enabled && !current }
}

function durationText(value: number) {
  const secs = Math.floor(value)
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`
}

const MediaTile = memo(function MediaTile({ item, more, compact, draft, onOpen }: {
  item: ChatMediaItem; more: number; compact: boolean; draft: boolean; onOpen: () => void
}) {
  const ref = useRef<HTMLButtonElement>(null)
  const [visible, setVisible] = useState(false)
  const [failed, setFailed] = useState<string>()
  const t = useT()
  const { preview } = useMediaSource(item, visible, draft ? 'draft' : 'thumbnail')
  useEffect(() => {
    if (!ref.current || !item.target) return
    if (typeof IntersectionObserver === 'undefined') { setVisible(true); return }
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      setVisible(true)
      observer.disconnect()
    }, { rootMargin: '144px' })
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [item.target])
  const url = preview?.thumbnailUrl ?? (item.kind === 'image' ? preview?.playbackUrl : undefined)
  const caption = t(item.kind === 'video' ? 'chat.mediaPlayVideo' : 'chat.mediaViewImage')
  const Icon = item.kind === 'video' ? Film : Image
  return <button ref={ref} type="button" data-attachment-kind={item.kind === 'image' ? 'photo' : 'video'}
    aria-label={caption + ' · ' + item.name + (more ? ' · +' + more : '')} title={item.name}
    onClick={onOpen} className={`focus-ring group relative block overflow-hidden border border-line bg-ink-800 text-cream-dim ${compact ? 'h-12 w-12 shrink-0 rounded-md' : 'aspect-video w-full rounded-xl'}`}>
    {url && failed !== url
      ? <img src={url} loading="lazy" decoding="async" alt="" draggable={false} onError={() => setFailed(url)}
          className={`!m-0 h-full w-full !max-w-none transition-opacity group-hover:opacity-90 ${item.kind === 'video' && !compact ? 'bg-black/85 object-contain' : 'object-cover'}`} />
      : <span className="absolute inset-0 grid content-center justify-items-center gap-1 px-2"><Icon size={compact ? 16 : 24} aria-hidden="true" />
          {!compact && <span className="w-full truncate text-center text-[11px]">{item.name}</span>}</span>}
    {item.kind === 'video' && <span className="pointer-events-none absolute inset-0 grid place-items-center">
      <span className={`grid place-items-center rounded-full bg-black/65 text-white ${compact ? 'h-5 w-5' : 'h-9 w-9'}`}><Play size={compact ? 10 : 16} fill="currentColor" aria-hidden="true" /></span>
    </span>}
    {!compact && preview?.duration !== undefined && <span className="absolute bottom-2 right-2 rounded-md bg-black/75 px-1.5 py-0.5 text-[11px] text-white">{durationText(preview.duration)}</span>}
    {more > 0 && <span data-media-overflow className="absolute inset-0 grid place-items-center bg-black/55 text-lg font-semibold text-white">+{more}</span>}
  </button>
})

function MediaViewer({ item, draft }: { item: ChatMediaItem; draft: boolean }) {
  const t = useT()
  const { preview, loading } = useMediaSource(item, true, draft ? 'draft' : 'open')
  const [converted, setConverted] = useState<string>()
  const [converting, setConverting] = useState(false)
  const [failed, setFailed] = useState(false)
  const attempted = useRef(false)
  const src = converted ?? preview?.playbackUrl
  async function handleError() {
    if (attempted.current || !preview?.playbackUrl || item.kind !== 'video') { setFailed(true); return }
    attempted.current = true
    setConverting(true)
    try {
      const url = await window.electronAPI.convertChatVideo?.(preview.playbackUrl)
      if (url && url !== preview.playbackUrl) setConverted(url)
      else setFailed(true)
    } catch { setFailed(true) }
    finally { setConverting(false) }
  }
  return <div className="grid min-h-40 place-items-center overflow-hidden rounded-lg bg-ink-950">
    {(loading || converting) ? <span role="status" className="flex items-center gap-2 px-4 py-12 text-sm text-cream-dim">
      <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />{t(converting ? 'chat.mediaConverting' : 'chat.mediaLoading')}
    </span> : !src || failed ? <span role="status" className="px-4 py-12 text-sm text-cream-dim">{t('chat.mediaUnavailable')}</span>
      : item.kind === 'video'
        ? <video src={src} poster={preview?.thumbnailUrl} aria-label={item.name} controls autoPlay playsInline className="max-h-[76vh] max-w-full" onError={() => void handleError()} />
        : <img src={src} alt={item.name} draggable={false} className="max-h-[76vh] max-w-full object-contain" onError={() => setFailed(true)} />}
  </div>
}

export function ChatMediaDialog({ items, index, setIndex, onClose, draft = false }: {
  items: ChatMediaItem[]; index: number; setIndex: (index: number) => void; onClose: () => void; draft?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const replyKey = useContext(AttachmentReply)
  const t = useT()
  const item = items[index]
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => { if (element?.open) element.close() }
  }, [])
  if (!item) return null
  const adjust = (offset: number) => setIndex(Math.max(0, Math.min(items.length - 1, index + offset)))
  const action = (kind: 'save' | 'open' | 'reveal') => {
    const { currentWorkspace, currentSessionId } = useAppStore.getState()
    if (item.target && currentWorkspace) void window.electronAPI.chatAttachment(currentWorkspace.id, item.target, kind, currentSessionId, replyKey).catch(() => {})
  }
  const button = 'focus-ring grid h-8 w-8 place-items-center rounded-lg text-cream-dim hover:bg-overlay disabled:opacity-30'
  return createPortal(<dialog ref={dialog} onCancel={onClose} onClose={onClose} aria-label={t('chat.mediaPreview')}
    onClick={event => { if (event.target === dialog.current) onClose() }}
    onKeyDown={event => {
      if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && event.target instanceof HTMLButtonElement && items.length > 1) {
        event.preventDefault()
        adjust(event.key === 'ArrowRight' ? 1 : -1)
      }
    }} className="m-auto w-[min(92vw,940px)] max-w-none rounded-2xl border border-line bg-ink-850 p-3 text-cream shadow-2xl backdrop:bg-black/65">
    <div className="mb-2 flex min-w-0 items-center gap-2">
      <span className="min-w-0 flex-1 truncate pl-1 text-[13px]" title={item.name}>{item.name}</span>
      {items.length > 1 && <div className="flex items-center gap-1 text-[12px] text-cream-dim">
        <button type="button" className={button} disabled={index === 0} onClick={() => adjust(-1)} aria-label={t('chat.mediaPrevious')}><ChevronLeft size={16} /></button>
        <span>{index + 1} / {items.length}</span>
        <button type="button" className={button} disabled={index === items.length - 1} onClick={() => adjust(1)} aria-label={t('chat.mediaNext')}><ChevronRight size={16} /></button>
      </div>}
      {item.imageUrl
        ? <a className={button} href={item.imageUrl} download={item.name} aria-label={t('chat.attachmentSave')}><Download size={16} /></a>
        : !draft && <><button type="button" className={button} onClick={() => action('open')} aria-label={t('chat.attachmentOpen')}><ArrowUpRight size={16} /></button>
          <button type="button" className={button} onClick={() => action('reveal')} aria-label={t('chat.attachmentShowInFolder')}><FolderOpen size={16} /></button>
          <button type="button" className={button} onClick={() => action('save')} aria-label={t('chat.attachmentSave')}><Download size={16} /></button></>}
      <button type="button" autoFocus className={button} onClick={onClose} aria-label={t('chat.mediaClose')}><X size={17} /></button>
    </div>
    <MediaViewer key={index} item={item} draft={draft} />
  </dialog>, document.body)
}

export default function ChatMediaGallery({ items, compact = false, draft = false }: {
  items: ChatMediaItem[]; compact?: boolean; draft?: boolean
}) {
  const [index, setIndex] = useState<number | null>(null)
  if (!items.length) return null
  const indexed = items.map((item, index) => ({ item, index }))
  const groups = compact ? [indexed] : [
    indexed.filter(({ item }) => item.kind === 'image'),
    indexed.filter(({ item }) => item.kind === 'video')
  ].filter(group => group.length)
  return <>
    {groups.map(group => {
      const visible = group.slice(0, 3)
      const extra = group.length - visible.length
      return <div key={group[0].item.kind} data-chat-media-gallery className={compact ? 'flex shrink-0 gap-1.5'
        : `my-2 grid gap-1.5 ${visible.length === 1 ? 'w-[min(100%,380px)]' : visible.length === 2 ? 'w-[min(100%,540px)] grid-cols-2' : 'w-[min(100%,600px)] grid-cols-3'}`}>
        {visible.map(({ item, index: itemIndex }, position) => <MediaTile key={itemIndex + ':' + (item.target ?? item.name)} item={item}
          more={position === visible.length - 1 ? extra : 0} compact={compact} draft={draft} onOpen={() => setIndex(itemIndex)} />)}
      </div>
    })}
    {index !== null && index < items.length && <ChatMediaDialog items={items} index={index} setIndex={setIndex} onClose={() => setIndex(null)} draft={draft} />}
  </>
}
