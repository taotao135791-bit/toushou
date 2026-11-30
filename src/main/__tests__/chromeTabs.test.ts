import { describe, expect, it } from 'vitest'
import { parseChromeTabs } from '../computerUse/chromeTabs'

const snapshot = 's00000001'
const chromeWindow = { role: 'AXWindow', element_index: 0, depth: 0 }
const webArea = { role: 'AXWebArea', element_index: 9, parent_index: 0, in_web_content: true }

function tab(index: number, label: string, selected = false) {
  return {
    actions: ['AXPress', 'AXShowMenu'], depth: 3, enabled: true,
    element_index: index, element_token: `${snapshot}:${index}`, parent_index: 0,
    role: 'AXRadioButton', subrole: 'AXTabButton', label, selected
  }
}

describe('native Chrome tab observations', () => {
  const state = (...elements: object[]) => ({ app_name: 'Google Chrome', snapshot_id: snapshot, elements: [chromeWindow, ...elements] })

  it('shows real tabs in observed order with a stable active label', () => {
    expect(parseChromeTabs(state(
      tab(14, 'Alpha - 内存用量 - 16.9 MB', true),
      tab(16, 'Beta'),
      tab(18, 'Beta')
    ))).toEqual([
      { label: 'Alpha', token: `${snapshot}:14`, selected: true },
      { label: 'Beta', token: `${snapshot}:16`, selected: false },
      { label: 'Beta', token: `${snapshot}:18`, selected: false }
    ])
  })

  it('rejects native-looking webpage controls, unknown parents, and other window buttons', () => {
    expect(parseChromeTabs(state(webArea,
      { ...tab(12, 'ARIA tab'), in_web_content: true, parent_index: 9 },
      { ...tab(13, 'Missing web flag'), parent_index: 9 },
      { ...tab(14, 'Bad parent'), parent_index: 99 },
      { ...tab(15, 'Plain radio button'), subrole: 'AXRadioButton' },
      { ...tab(16, 'New tab button'), role: 'AXButton' },
      { ...tab(17, 'Disabled tab'), enabled: false },
      { ...tab(18, 'Non-pressable tab'), actions: ['AXShowMenu'] }
    ))).toEqual([])
  })

  it('binds controls to the captured snapshot and fails closed for conflicting indexes', () => {
    const fresh = tab(14, 'Fresh tab', true)
    expect(parseChromeTabs(state({ ...fresh, element_token: 's00000000:14' }))).toEqual([])
    expect(parseChromeTabs(state({ ...fresh, element_token: `${snapshot}:15` }))).toEqual([])
    expect(parseChromeTabs(state(fresh, { ...fresh, label: 'Conflicting' }))).toEqual([])
    expect(parseChromeTabs({ ...state(fresh), degraded: true })).toEqual([])
    expect(parseChromeTabs({ ...state(fresh), app_name: 'Electron' })).toEqual([])
  })
})
