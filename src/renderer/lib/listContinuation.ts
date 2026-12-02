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
/** ``` / ~~~ fence opener (three or more; an info string may follow). */
const FENCE = /^[ \t]*(`{3,}|~{3,})/

/** 光标所在的完整行是否位于未闭合的代码围栏内（围栏里的 `1. ` 是代码，不是列表）。 */
function insideFence(text: string, lineStart: number): boolean {
  let open: string | null = null
  for (const line of text.slice(0, lineStart).split('\n')) {
    const match = FENCE.exec(line)
    if (!match) continue
    if (!open) open = match[1]
    else if (match[1][0] === open[0] && match[1].length >= open.length) open = null
  }
  return open !== null
}

/**
 * 光标位于第 `caret` 个字符、即将插入换行时，下一行该写什么。
 * 只认整行（允许缩进）以标号开头的列表项；标号必须完整地落在光标之前。
 */
export function listContinuation(text: string, caret: number): ListContinuation | null {
  if (caret < 0 || caret > text.length) return null
  const lineStart = text.lastIndexOf('\n', caret - 1) + 1
  if (insideFence(text, lineStart)) return null
  const lineEnd = text.indexOf('\n', caret)
  const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd)
  const beforeCaret = caret - lineStart
  const task = TASK.exec(line)
  if (task && task[0].length <= beforeCaret) {
    // 续写的任务项一律回到未勾选，避免把上一项的完成状态复制下去。
    return { lineStart, nextMarker: task[1] + task[2] + task[3] + '[ ]' + task[5], empty: line.slice(task[0].length).trim() === '' }
  }
  const ordered = ORDERED.exec(line)
  if (ordered && ordered[0].length <= beforeCaret) {
    const next = Number(ordered[2]) + 1
    return { lineStart, nextMarker: ordered[1] + next + ordered[3] + ordered[4], empty: line.slice(ordered[0].length).trim() === '' }
  }
  const bullet = BULLET.exec(line)
  if (bullet && bullet[0].length <= beforeCaret) {
    return { lineStart, nextMarker: bullet[1] + bullet[2] + bullet[3], empty: line.slice(bullet[0].length).trim() === '' }
  }
  return null
}
