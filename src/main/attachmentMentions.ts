import { chatAttachment } from '../shared/chatAttachment'
import { replyAttachmentPaths } from '../shared/replyAttachmentPaths'
import type { ChatMessage } from '../shared/types'

/**
 * 回复里经常只出现文件名（模型交付时的常见写法），真正落盘的绝对路径
 * 藏在同一对话的工具调用参数里。Windows 信任模型据此把裸文件名还原成
 * 用户实际能点开的文件——只认对话本身用过的路径，不猜目录。
 */

/** How far back from a filename mention its root may start. */
const PATH_WINDOW = 1024
/** Invalid in a path (Windows forbids these); seeing one means the slice is not one path. */
const NOT_A_PATH = /[\u0000-\u001f\u007f<>"|?*]/
/** Platform-independent absolute test (the mention may use either separator). */
const ABSOLUTE = /^(?:\/(?!\/)|[a-z]:[\\/])/i
/** A single message may repeat a name many times; no need to scan them all. */
const MAX_OCCURRENCES = 64
/** Characters that may immediately precede an absolute POSIX path root. */
const ROOT_DELIMITER = /[\s"'`(\[{=,;]/

/** Absolute spellings (drive-rooted or POSIX-rooted) ending exactly at `end`, nearest root first. */
function pathEndingAt(text: string, end: number): string[] {
  const start = Math.max(0, end - PATH_WINDOW)
  const window = text.slice(start, end)
  const roots: number[] = []
  // Nearest drive root: `X:\` or `X:/`. The letter must start a word — a URL
  // scheme (`https://`) otherwise looks like drive `s:`.
  for (let at = window.lastIndexOf(':'); at > 0; at = window.lastIndexOf(':', at - 1)) {
    if (!/^[A-Za-z]:$/.test(window.slice(at - 1, at + 1))) continue
    if (at >= 2 && /[\p{L}\p{N}_]/u.test(window[at - 2])) continue
    if (window[at + 1] !== '\\' && window[at + 1] !== '/') continue
    roots.push(at - 1)
    break
  }
  // Nearest POSIX root: `/` after a delimiter, never the second half of a
  // scheme or drive (`D:/`, `https://`). macOS tests and WSL-style mentions
  // both rely on this form.
  for (let at = window.lastIndexOf('/'); at > 0; at = window.lastIndexOf('/', at - 1)) {
    if (window[at + 1] === '/' || window[at - 1] === ':') continue
    if (!ROOT_DELIMITER.test(window[at - 1])) continue
    roots.push(at)
    break
  }
  // A path spelling that starts the watched text has no delimiter before it.
  if (start === 0 && window[0] === '/' && window[1] !== '/') roots.push(0)
  roots.sort((a, b) => b - a)
  return roots
    .map(root => window.slice(root))
    .filter(candidate => !NOT_A_PATH.test(candidate))
}

/** Every string inside a tool call's arguments (nested objects/arrays included). */
function argumentStrings(value: unknown, out: string[], depth = 0): void {
  if (typeof value === 'string') out.push(value)
  else if (depth >= 8) return
  else if (Array.isArray(value)) for (const item of value) argumentStrings(item, out, depth + 1)
  else if (value && typeof value === 'object') for (const item of Object.values(value)) argumentStrings(item, out, depth + 1)
}

function mentionedAttachmentPaths(messages: ChatMessage[], name: string): string[] {
  const suffix = name.toLowerCase()
  const found: string[] = []
  const seen = new Set<string>()
  for (const message of messages) {
    const strings: string[] = []
    if (message.toolCall?.isError !== false) continue
    argumentStrings(message.toolCall.input, strings)
    for (const text of strings) {
      const lower = text.toLowerCase()
      if (!lower.includes(suffix)) continue
      let occurrences = 0
      for (let at = lower.indexOf(suffix); at >= 0 && occurrences < MAX_OCCURRENCES; at = lower.indexOf(suffix, at + 1), occurrences++) {
        // A longer name (报告.xlsx.bak) must not be mistaken for this one.
        if (/[\p{L}\p{N}_.\-]/u.test(text[at + name.length] ?? '')) continue
        for (const candidate of pathEndingAt(text, at + name.length)) {
          const file = chatAttachment(candidate)
          if (!file || file.remote || file.sandbox || !ABSOLUTE.test(file.target)) continue
          if (file.name.toLowerCase() !== suffix) continue
          const key = file.target.replace(/\//g, '\\').toLowerCase()
          if (seen.has(key)) continue
          seen.add(key)
          found.push(file.target)
        }
      }
    }
  }
  return found
}

export function isAttachmentReplyKey(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f\d]{64}$/.test(value)
}

/** Verify the rendered reference against one completed reply in the authorized journal. */
export async function attachmentPathFromReply(
  messages: ChatMessage[] | null | undefined, replyKey: unknown, target: unknown
): Promise<string | null | undefined> {
  if (!messages || !isAttachmentReplyKey(replyKey)) return
  const file = chatAttachment(target)
  if (!file || file.remote || file.sandbox) return
  const end = messages.findIndex(message => message.replyKey === replyKey && message.role === 'assistant' && !message.toolCall)
  if (end < 0 || messages.slice(end + 1).some(message => message.replyKey === replyKey)) return
  const { files } = await replyAttachmentPaths(messages[end].content)
  if (!files.has(file.target)) return
  if (ABSOLUTE.test(file.target) || /^~[\\/]/.test(file.target)) return file.target
  if (file.target !== file.name) return
  let start = end
  while (start > 0 && messages[start - 1].role !== 'user' && !messages[start - 1].replyKey) start--
  const mentions = mentionedAttachmentPaths(messages.slice(start, end), file.name)
  return mentions.length === 1 ? mentions[0] : mentions.length > 1 ? null : undefined
}
