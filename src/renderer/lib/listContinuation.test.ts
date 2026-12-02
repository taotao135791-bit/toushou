import { describe, expect, it } from 'vitest'
import { listContinuation } from './listContinuation'

describe('list continuation', () => {
  const at = (text: string) => text.length

  it('continues ordered lists with the next number and keeps the delimiter and indent', () => {
    expect(listContinuation('1. 第一项', at('1. 第一项'))).toEqual({ lineStart: 0, nextMarker: '2. ', empty: false })
    expect(listContinuation('前言\n  9) 第九项', at('前言\n  9) 第九项'))).toEqual({ lineStart: 3, nextMarker: '  10) ', empty: false })
    // 中文里常见的全角空格也算标号后的间距
    expect(listContinuation('1.　第一项', at('1.　第一项'))?.nextMarker).toBe('2.　')
  })

  it('repeats unordered markers and resets task items to unchecked', () => {
    expect(listContinuation('- 条目', at('- 条目'))).toEqual({ lineStart: 0, nextMarker: '- ', empty: false })
    expect(listContinuation('* 条目', at('* 条目'))?.nextMarker).toBe('* ')
    expect(listContinuation('+ 条目', at('+ 条目'))?.nextMarker).toBe('+ ')
    expect(listContinuation('- [x] 已完成', at('- [x] 已完成'))?.nextMarker).toBe('- [ ] ')
    expect(listContinuation('  * [ ] 待办', at('  * [ ] 待办'))?.nextMarker).toBe('  * [ ] ')
  })

  it('ends the list when the current item holds only its marker', () => {
    expect(listContinuation('1. 一\n2. ', at('1. 一\n2. '))).toEqual({ lineStart: 5, nextMarker: '3. ', empty: true })
    expect(listContinuation('- ', at('- '))?.empty).toBe(true)
    expect(listContinuation('- [ ] ', at('- [ ] '))?.empty).toBe(true)
    expect(listContinuation('- [ ] ', at('- [ ] '))?.nextMarker).toBe('- [ ] ')
  })

  it('splits a line at the caret and carries the rest into the new item', () => {
    const text = '1. 前半后半'
    const middle = '1. 前半'.length
    expect(listContinuation(text, middle)).toEqual({ lineStart: 0, nextMarker: '2. ', empty: false })
  })

  it('leaves fenced code blocks alone and resumes after the closing fence', () => {
    const fenced = '```\n1. read the file\n```'
    expect(listContinuation(fenced, fenced.indexOf('1. read the file') + '1. read the file'.length)).toBeNull()
    const tilde = '~~~\n- not a list\n~~~'
    expect(listContinuation(tilde, tilde.indexOf('- not a list') + '- not a list'.length)).toBeNull()
    const after = '```\ncode\n```\n1. 第一项'
    expect(listContinuation(after, after.length)?.nextMarker).toBe('2. ')
  })

  it('requires a matching closing fence without trailing text', () => {
    for (const partial of ['```text\n```example\n1. literal', '````\n```\n1. literal', '~~~\n```\n1. literal']) {
      expect(listContinuation(partial, partial.length)).toBeNull()
    }
    const closed = '```text\nliteral\n  ````   \n1. list'
    expect(listContinuation(closed, closed.length)?.nextMarker).toBe('2. ')
  })

  it('protects indented code while continuing nested lists', () => {
    for (const code of ['    1. code', ' \t- code', '- outer\n\n      - code', '- outer\n  ~~~\n  - code']) {
      expect(listContinuation(code, code.length)).toBeNull()
    }
    const nested = '- outer\n  - inner\n    1. item'
    expect(listContinuation(nested, nested.length)?.nextMarker).toBe('    2. ')
    const afterNestedFence = '- outer\n  ~~~\n  code\n  ~~~\n  - item'
    expect(listContinuation(afterNestedFence, afterNestedFence.length)?.nextMarker).toBe('  - ')
  })

  it('ignores non-list lines, bare markers without spacing and carets inside the marker', () => {
    expect(listContinuation('普通段落', at('普通段落'))).toBeNull()
    expect(listContinuation('1.没有空格', at('1.没有空格'))).toBeNull()
    expect(listContinuation('---', at('---'))).toBeNull()
    expect(listContinuation('2026. 年度总结', 1)).toBeNull()
    expect(listContinuation('- [ ] 待办', 3)).toBeNull()
    expect(listContinuation('', 0)).toBeNull()
    expect(listContinuation('abc', 99)).toBeNull()
  })
})
