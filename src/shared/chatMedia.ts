export interface ChatMediaPreview {
  kind: 'image' | 'video'
  thumbnailUrl?: string
  playbackUrl?: string
  duration?: number
}
