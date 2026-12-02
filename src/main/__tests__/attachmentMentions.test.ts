import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../../shared/types'
import { attachmentPathFromReply } from '../attachmentMentions'

const first = 'a'.repeat(64)
const second = 'b'.repeat(64)
const name = '报告.xlsx'
const reply = (replyKey = first, content = '[报告](' + name + ')'): ChatMessage => ({ id: replyKey, role: 'assistant', content, replyKey })
const tool = (input: unknown, isError = false): ChatMessage => ({
  id: crypto.randomUUID(), role: 'assistant', content: '', toolCall: { tool: 'eval', input, isError }
})
const user: ChatMessage = { id: 'u', role: 'user', content: '交付本周报告' }

describe('attachment paths from a completed reply', () => {
  it('uses the originating tool turn when later replies deliver a different file with the same name', async () => {
    const older = 'D:\\work\\old\\' + name
    const newer = 'D:/work/new/' + name
    const messages = [user, tool({ code: "wb.save(r'" + older + "')" }), reply(), user, tool({ command: 'python build.py --out "' + newer + '"' }), reply(second)]
    await expect(attachmentPathFromReply(messages, first, name)).resolves.toBe(older)
    await expect(attachmentPathFromReply(messages, second, name)).resolves.toBe(newer)
    await expect(attachmentPathFromReply(messages, undefined, name)).resolves.toBeUndefined()
    await expect(attachmentPathFromReply(messages, 'f'.repeat(64), name)).resolves.toBeUndefined()
  })

  it('rejects ambiguous paths, including when the first path is mentioned again', async () => {
    const a = 'C:/work/one/' + name
    const b = 'C:/work/two/' + name
    await expect(attachmentPathFromReply([user, tool(a), tool(b), tool(a), reply()], first, name)).resolves.toBeNull()
    await expect(attachmentPathFromReply([user, tool(a), tool(a), reply()], first, name)).resolves.toBe(a)
  })

  it('requires the requested reference in the reply and does not rewrite a relative directory', async () => {
    const preceding = [user, tool('D:/work/' + name)]
    await expect(attachmentPathFromReply([...preceding, reply(first, '处理完成')], first, name)).resolves.toBeUndefined()
    await expect(attachmentPathFromReply([...preceding, reply(first, '[报告](archive/' + name + ')')], first, 'archive/' + name)).resolves.toBeUndefined()
    await expect(attachmentPathFromReply([...preceding, reply(), user, reply()], first, name)).resolves.toBeUndefined()
    await expect(attachmentPathFromReply([reply(first, '[报告](D:/work/' + name + ')')], first, 'D:/work/' + name)).resolves.toBe('D:/work/' + name)
  })

  it('rejects failed operations, raw prose, URL and partial filename matches', async () => {
    const messages = [
      user,
      tool('D:/work/' + name, true),
      { ...user, id: 'text', role: 'assistant' as const, content: 'D:/work/' + name },
      tool('D:/work/' + name + '.bak'),
      tool('work/' + name),
      tool('https://example.com/' + name),
      tool('a = "D:\\work\\x" + "' + name + '"'),
      reply()
    ]
    await expect(attachmentPathFromReply(messages, first, name)).resolves.toBeUndefined()
    await expect(attachmentPathFromReply(null, first, name)).resolves.toBeUndefined()
  })

  it('recognizes a POSIX absolute path in completed tool arguments', async () => {
    const file = '/srv/reports/' + name
    await expect(attachmentPathFromReply([user, tool({ code: "open('" + file + "')" }), reply()], first, name)).resolves.toBe(file)
  })
})
