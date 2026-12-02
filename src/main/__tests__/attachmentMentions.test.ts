import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../../shared/types'
import { mentionedAttachmentPaths } from '../attachmentMentions'

describe('attachment path mentions', () => {
  const assistant = (content: string, input?: unknown): ChatMessage => ({
    id: crypto.randomUUID(), role: 'assistant', content, ...(input === undefined ? {} : { toolCall: { tool: 'eval', input } })
  })

  it('recovers the absolute path a reply only names by filename from the tool call that wrote it', () => {
    const messages = [
      assistant('写入 `报告.xlsx` 新 sheet'),
      assistant('', { code: "wb.save(r'D:\\工作\\素材\\TTS\\报告.xlsx')" })
    ]
    expect(mentionedAttachmentPaths(messages, '报告.xlsx')).toEqual(['D:\\工作\\素材\\TTS\\报告.xlsx'])
  })

  it('returns every distinct spelling oldest first so callers can prefer the newest', () => {
    const messages = [
      assistant('', { command: 'python build.py --out "D:/work/old/报告.xlsx"' }),
      assistant('', { code: "open('D:\\work\\new\\报告.xlsx')" }),
      assistant('', { code: "open('D:\\work\\new\\报告.xlsx')" })
    ]
    expect(mentionedAttachmentPaths(messages, '报告.xlsx')).toEqual(['D:/work/old/报告.xlsx', 'D:\\work\\new\\报告.xlsx'])
  })

  it('ignores names that are only part of a longer filename or a relative path', () => {
    const messages = [
      assistant('', { code: "open('D:\\work\\报告.xlsx.bak')" }),
      assistant('', { code: "open('素材\\报告.xlsx')" }),
      assistant('', { code: "open('D:\\work\\周报.xlsx')" })
    ]
    expect(mentionedAttachmentPaths(messages, '报告.xlsx')).toEqual([])
  })

  it('recovers POSIX absolute paths too (macOS test hosts and WSL-style mentions)', () => {
    expect(mentionedAttachmentPaths([assistant('', { code: "open('/srv/reports/报告.xlsx')" })], '报告.xlsx')).toEqual(['/srv/reports/报告.xlsx'])
    expect(mentionedAttachmentPaths([assistant('', { command: 'cat /mnt/d/work/报告.xlsx' })], '报告.xlsx')).toEqual(['/mnt/d/work/报告.xlsx'])
    // 网址里的斜杠不是根：`https://` 的第二个斜杠必须被跳过。
    expect(mentionedAttachmentPaths([assistant('', { url: 'https://example.com/报告.xlsx' })], '报告.xlsx')).toEqual([])
  })

  it('never treats a quote-joined snippet as one path and tolerates missing transcripts', () => {
    expect(mentionedAttachmentPaths([assistant('', { code: 'a = "D:\\work\\x" + "报告.xlsx"' })], '报告.xlsx')).toEqual([])
    expect(mentionedAttachmentPaths(null, '报告.xlsx')).toEqual([])
    expect(mentionedAttachmentPaths([], '')).toEqual([])
  })
})
