import { createHash } from 'node:crypto'
import { base64DecodedBytes, isPromptImageMime, MAX_IMAGE_COUNT, MAX_TOTAL_IMAGE_BYTES } from '../shared/promptImages'
import { sanitizeImages } from './imageValidation'
import { promptImageHash } from './sessionPromptImageRefs'

interface AssistantRecord {
  role?: unknown
  timestamp?: unknown
  stopReason?: unknown
  content?: unknown
}

export function isFinalAssistantMessage(message: AssistantRecord): boolean {
  if (message.stopReason !== undefined && message.stopReason !== 'stop' && message.stopReason !== 'length') return false
  return !Array.isArray(message.content) || !message.content.some(block => block?.type === 'toolCall')
}

/** Both the RPC message_end and its journal entry carry the same completed message. */
export function assistantReplyKey(message: AssistantRecord | null | undefined): string | undefined {
  if (message?.role !== 'assistant' || !isFinalAssistantMessage(message)) return undefined
  const content = message.content
  const text = typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('')
    : ''
  const timestamp = typeof message.timestamp === 'number' ? message.timestamp : null
  if (text.trim()) return createHash('sha256').update(JSON.stringify([timestamp, text])).digest('hex')
  if (!Array.isArray(content)) return undefined
  // OMP persists the same bytes as SHA-256 blob references. Use their content
  // hashes for a stable fork key whether the image has been hydrated or not.
  const images: string[] = []
  let bytes = 0
  for (const block of content) {
    if (images.length >= MAX_IMAGE_COUNT) break
    if (block?.type !== 'image' || typeof block.mimeType !== 'string' || !isPromptImageMime(block.mimeType) || typeof block.data !== 'string') continue
    const stored = promptImageHash.exec(block.data)?.[1]
    if (stored) {
      images.push(`${block.mimeType}:${stored}`)
      continue
    }
    const inline = sanitizeImages([block])?.[0]
    if (!inline) continue
    bytes += base64DecodedBytes(inline.data)
    if (bytes > MAX_TOTAL_IMAGE_BYTES) break
    const digest = createHash('sha256').update(inline.data, 'base64').digest('hex')
    images.push(`${inline.mimeType}:${digest}`)
  }
  if (!images.length) return undefined
  const hash = createHash('sha256').update(JSON.stringify([timestamp, 'images']))
  for (const image of images) hash.update('\n' + image)
  return hash.digest('hex')
}
