import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import ExtensionUiDialog from './ExtensionUiDialog'
import type { UiRequest } from '../store'

const state = vi.hoisted(() => ({ language: 'en' as 'en' | 'zh' }))
vi.mock('../store', () => ({ useAppStore: (select: (value: typeof state) => unknown) => select(state) }))

const request = (title:string, message?:string): UiRequest => ({ type:'ui_request',sessionId:'synthetic',id:'test',method:'select',title,message,options:['Allow once','Reject'] })
describe('extension approval display', () => {
  it('puts a human summary first and keeps the received request in collapsed text, not rendered HTML', () => {
    state.language = 'en'
    const raw='Allow tool: write\nPath: /workspace/chat-board.html\nContent: <script>synthetic</script>'
    const html=renderToStaticMarkup(<ExtensionUiDialog sessionId="synthetic" request={request(raw,'Extra context')} />)
    expect(html).toContain('Save HTML file');expect(html).toContain('chat-board.html')
    expect(html).toContain('Technical details (received request)');expect(html).toContain('<details')
    expect(html).toContain('Allow tool: write');expect(html).toContain('Extra context')
    expect(html).toContain('&lt;script&gt;synthetic&lt;/script&gt;');expect(html).not.toContain('<script>')
    expect(html).toContain('Allow once');expect(html).toContain('Reject')
  })
  it('marks a request at the existing runtime limit as potentially truncated', () => {
    state.language = 'en'
    const prefix='Allow tool: write\nPath: chat-board.html\nContent: '
    const html=renderToStaticMarkup(<ExtensionUiDialog sessionId="synthetic" request={request(prefix+'x'.repeat(2000-prefix.length))} />)
    expect(html).toContain('Save HTML file');expect(html).toContain('The received request may have been truncated.')
  })
  it('keeps unknown request details visible and bounds long headings', () => {
    state.language = 'en'
    const title='Unknown operation '+ 'z'.repeat(200)
    const html=renderToStaticMarkup(<ExtensionUiDialog sessionId="synthetic" request={request(title)} />)
    expect(html).toContain(title);expect(html).toContain('max-h-16');expect(html).toContain('max-h-32')
    expect(html).not.toContain('Technical details (received request)')
  })

  it.each([
    ['zh', '点击应用控件', '仅允许这一次', '本会话允许此类操作'],
    ['en', 'Click app control', 'Allow once', 'Allow this action type in this conversation']
  ] as const)('shows the two approval scopes for an OMP click in %s', (language, action, once, conversation) => {
    state.language = language
    const title = 'Allow tool: computer_click'
    const html = renderToStaticMarkup(<ExtensionUiDialog sessionId="synthetic" request={{
      ...request(title), options: ['Approve', 'Approve computer_click for this session', 'Deny']
    }} />)
    expect(html).toContain(`>${action}</h3>`)
    expect(html).toMatch(new RegExp(`<button[^>]+data-dialog-autofocus="true"[^>]*>${once}</button>`))
    expect(html).toContain(`>${conversation}</button>`)
    expect(html).toContain(title)
    expect(html).not.toContain('Approve computer_click for this session')
  })

  it('shows the legacy browser click scope only when the runtime offers it for that tool', () => {
    state.language = 'en'
    const title = 'Allow tool: write\nPath: xd://browser_click\nContent: {"ref":1}'
    const render = (option: string) => renderToStaticMarkup(<ExtensionUiDialog sessionId="synthetic" request={{
      ...request(title), options: ['Approve', option, 'Deny']
    }} />)
    expect(render('Approve browser_click for this session')).toContain('Allow this action type in this conversation')
    const genericWrite = render('Approve write for this session')
    expect(genericWrite).toContain('Approve write for this session')
    expect(genericWrite).not.toContain('Allow this action type in this conversation')
  })
})

describe('board target chooser', () => {
  it('opens with no selections, disables locked boards and prompts for an explicit choice', () => {
    const html = renderToStaticMarkup(<ExtensionUiDialog sessionId="synthetic" request={{
      type: 'ui_request', sessionId: 'synthetic', id: 'board-targets', method: 'board_targets', title: 'ignored',
      boards: [
        { id: 'daily', name: '北美投放日报', description: 'Meta 获客与消耗', suggested: true },
        { id: 'creative', name: '北美素材复盘', suggested: true },
        { id: 'archive', name: '历史归档', locked: true }
      ]
    }} />)
    expect(html).toContain('Choose boards to update')
    expect(html).toContain('Select one or more boards')
    expect(html).toContain('aria-label="Likely matches"')
    expect(html).toContain('aria-label="Other boards"')
    expect(html).toContain('Meta 获客与消耗')
    expect(html.match(/type="checkbox"/g)).toHaveLength(3)
    expect(html).not.toContain('checked=""')
    expect(html).toMatch(/type="checkbox" disabled=""[^>]*>/)
    expect(html).toMatch(/<button type="button" disabled=""[^>]*>Continue update<\/button>/)
  })
})
