import { fromMarkdown } from 'mdast-util-from-markdown'

/**
 * Markdown 列表的自动续写（做法对齐 ChatGPT 桌面端的输入框）：
 * 在列表项末尾换行时自动补下一个标号；空列表项换行则结束列表。
 * 纯函数，便于单测；Composer 只负责把结果写回 textarea。
 */

export interface ListContinuation {
  /** 当前行在文本中的起点（空项退出列表时要删掉整行前缀）。 */
  lineStart: number
  /** 新行应写入的完整前缀（缩进 + 标号 + 空格）。 */
  nextMarker: string
  /** 当前行只有标号没有内容——再换行应当结束列表。 */
  empty: boolean
}

/** `- [ ] ` / `* [x] `：任务列表优先于普通无序列表匹配。 */
const TASK = /^([ \t]*)([-*+])([ \t　]+)\[([ xX])\]([ \t　]+)/
/** `1. ` / `1) ` */
const ORDERED = /^([ \t]*)(\d{1,9})([.)])([ \t　]+)/
/** `- ` / `* ` / `+ ` */
const BULLET = /^([ \t]*)([-*+])([ \t　]+)/
const CODE_INDENT = /^(?: {4}| {0,3}\t)/

interface MarkdownNode {
  type: string
  position?: ReturnType<typeof fromMarkdown>['position']
  children?: MarkdownNode[]
}

function insideCode(source: string, markerOffset: number): boolean {
  // Reuse the Markdown grammar for fences and list-relative indentation.
  // If the parser cannot handle a draft, leave Shift+Enter to the textarea.
  try {
    let node: MarkdownNode = fromMarkdown(source)
    for (;;) {
      const child = node.children?.find(({ position }) =>
        markerOffset >= (position?.start.offset ?? Infinity) &&
        markerOffset < (position?.end.offset ?? -Infinity)
      )
      if (!child) return false
      if (child.type === 'code') return true
      node = child
    }
  } catch {
    return true
  }
}

/**
 * 光标位于第 `caret` 个字符、即将插入换行时，下一行该写什么。
 * 只认整行（允许缩进）以标号开头的列表项；标号必须完整地落在光标之前。
 */
export function listContinuation(text: string, caret: number): ListContinuation | null {
  if (caret < 0 || caret > text.length) return null
  const lineStart = text.lastIndexOf('\n', caret - 1) + 1
  const lineEnd = text.indexOf('\n', caret)
  const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd)
  const task = TASK.exec(line)
  const ordered = task ? null : ORDERED.exec(line)
  const marker = task ?? ordered ?? BULLET.exec(line)
  if (!marker || marker[0].length > caret - lineStart) return null

  const preceding = text.slice(0, lineStart)
  if ((CODE_INDENT.test(line) || preceding.includes('```') || preceding.includes('~~~')) &&
    insideCode(preceding + line, lineStart + marker[1].length)) return null

  let nextMarker = marker[0]
  if (task) {
    // 续写的任务项一律回到未勾选，避免把上一项的完成状态复制下去。
    nextMarker = task[1] + task[2] + task[3] + '[ ]' + task[5]
  } else if (ordered) {
    const next = Number(ordered[2]) + 1
    nextMarker = ordered[1] + next + ordered[3] + ordered[4]
  }
  return { lineStart, nextMarker, empty: line.slice(marker[0].length).trim() === '' }
}
