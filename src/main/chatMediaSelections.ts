import path from 'node:path'
import { promises as fs, type BigIntStats } from 'node:fs'
import Store from 'electron-store'
import { chatAttachment } from '../shared/chatAttachment'

interface Selection {
  requested: string
  canonical: string
  identity: string
}

const MAX_SELECTIONS = 2048
let store: Store<{ files: Selection[] }> | undefined
const recentSelections = new Map<string, number>()

function selectionStore() {
  return store ??= new Store<{ files: Selection[] }>({ name: 'chat-media-selections', defaults: { files: [] } })
}

function isLocalMedia(value: unknown): value is string {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return false
  const file = chatAttachment(value)
  return !!file && !file.remote && !file.sandbox && (file.kind === 'photo' || file.kind === 'video')
}

function identityOf(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

/** Called only after a native file dialog or the preload's genuine File extraction. */
export async function rememberChatMediaSelection(value: unknown, owner: number): Promise<void> {
  if (!isLocalMedia(value)) return
  try {
    const requested = path.resolve(value)
    const canonical = await fs.realpath(requested)
    if (!isLocalMedia(canonical)) return
    const stat = await fs.lstat(canonical, { bigint: true })
    if (!stat.isFile()) return
    const now = Date.now()
    for (const [key, expires] of recentSelections) if (expires <= now) recentSelections.delete(key)
    recentSelections.set(JSON.stringify([owner, requested]), now + 60_000)
    const saved = selectionStore()
    const files = saved.get('files')
    saved.set('files', [{ requested, canonical, identity: identityOf(stat) },
      ...files.filter(file => file.requested !== requested)].slice(0, MAX_SELECTIONS))
  } catch { /* The original file attachment remains available if registration fails. */ }
}

export function wasChatMediaJustSelected(value: string, owner: number): boolean {
  return (recentSelections.get(JSON.stringify([owner, path.resolve(value)])) ?? 0) > Date.now()
}

export async function selectedChatMediaPath(value: unknown): Promise<string | undefined> {
  if (!isLocalMedia(value)) return
  try {
    const requested = path.resolve(value)
    const canonical = await fs.realpath(requested)
    const saved = selectionStore().get('files').find(file => file.requested === requested && file.canonical === canonical)
    if (!saved) return
    const stat = await fs.lstat(canonical, { bigint: true })
    if (stat.isFile() && saved.identity === identityOf(stat)) return canonical
  } catch { /* Removed and replaced files need a new grant. */ }
}
