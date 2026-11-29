interface UserImageEvent {
  message?: { role?: unknown; timestamp?: unknown; content?: unknown }
}

interface SessionContext {
  sessionManager?: { putBlobSync?: (data: Buffer) => { ref: string } }
}

interface ChatMediaHistoryApi {
  on(event: 'message_end', handler: (event: UserImageEvent, ctx: SessionContext) => void): void
  appendEntry(type: 'toushou-chat-user-images', data: { timestamp: number; images: ImageReference[] }): void
}

interface ImageReference {
  type: 'image'
  mimeType: string
  data: string
}

// This extension is loaded directly by OMP from the application's resources.
// Keep its limits in step with src/shared/promptImages.ts.
const MAX_COUNT = 4
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_TOTAL_BYTES = 20 * 1024 * 1024
const supportedMime = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const base64 = /^[A-Za-z0-9+/]*={0,2}$/
const blobRef = /^blob:sha256:[a-f0-9]{64}$/

export default function chatMediaHistory(api: ChatMediaHistoryApi): void {
  if (typeof api.appendEntry !== 'function') return
  const processed = new WeakSet<UserImageEvent['message'] & object>()

  api.on('message_end', ({ message }, { sessionManager }) => {
    if (message?.role !== 'user' || !Array.isArray(message.content) || typeof message.timestamp !== 'number' ||
      !Number.isSafeInteger(message.timestamp) || typeof sessionManager?.putBlobSync !== 'function' || processed.has(message)) return
    processed.add(message)

    const images: ImageReference[] = []
    let total = 0
    for (const block of message.content) {
      if (images.length >= MAX_COUNT) break
      if (!block || block.type !== 'image' || typeof block.data !== 'string' || !supportedMime.has(block.mimeType)) continue
      let ref = block.data
      if (!blobRef.test(ref)) {
        if (ref.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || ref.length % 4 !== 0 || !base64.test(ref)) continue
        const padding = ref.endsWith('==') ? 2 : ref.endsWith('=') ? 1 : 0
        const bytes = ref.length * 3 / 4 - padding
        if (bytes <= 0 || bytes > MAX_IMAGE_BYTES || total + bytes > MAX_TOTAL_BYTES) continue
        try { ref = sessionManager.putBlobSync(Buffer.from(ref, 'base64')).ref } catch { continue }
        if (!blobRef.test(ref)) continue
        total += bytes
      }
      images.push({ type: 'image', mimeType: block.mimeType, data: ref })
    }
    if (images.length) {
      // This state entry stays in the transcript when OMP drops image blocks
      // during context maintenance. It never contributes to model context.
      api.appendEntry('toushou-chat-user-images', { timestamp: message.timestamp, images })
    }
  })
}
