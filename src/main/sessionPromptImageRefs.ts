import { isPromptImageMime, MAX_IMAGE_COUNT } from '../shared/promptImages'

const MAX_RECEIPTS = 20_000

type PromptImageRef = { type: 'image'; data: string; mimeType: string }
export type ChatPromptImageRefs = Map<number, PromptImageRef[]>
export const promptImageHash = /^blob:sha256:([a-f0-9]{64})$/

export function collectChatPromptImageRefs(entry: Record<string, unknown>, receipts: ChatPromptImageRefs): void {
  if (entry.type !== 'custom' || entry.customType !== 'toushou-chat-user-images' || receipts.size >= MAX_RECEIPTS) return
  const value = entry.data as { timestamp?: unknown; images?: unknown } | null
  if (!value || typeof value.timestamp !== 'number' || !Number.isSafeInteger(value.timestamp) || !Array.isArray(value.images)) return
  const refs: PromptImageRef[] = []
  for (const image of value.images.slice(0, MAX_IMAGE_COUNT)) {
    if (image?.type === 'image' && typeof image.data === 'string' && promptImageHash.test(image.data) &&
        typeof image.mimeType === 'string' && isPromptImageMime(image.mimeType)) {
      refs.push({ type: 'image', data: image.data, mimeType: image.mimeType })
    }
  }
  if (refs.length && !receipts.has(value.timestamp)) receipts.set(value.timestamp, refs)
}
