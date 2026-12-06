import { createRoot } from 'react-dom/client'
import type { RecoveryCandidate } from '@shared/sessionRecovery'
import { useAppStore } from '../store'
import SessionRecoverySection from './SessionRecoverySection'

const files: RecoveryCandidate[] = Array.from({ length: 43 }, (_, i) => ({
  id: `file-${i}`, title: `Synthetic conversation ${i}`, timestamp: 1700000000000 + i,
  sourceLabel: `backup-${i}`, recoverable: i !== 0, recoveredCopy: i === 2 || i === 3, reason: i === 0 ? 'No readable messages' : undefined
}))
let model: string
let selectedIds: string[] = []
let globalRefresh = 0
let scopedRefresh = 0
let folderCancelled = false
Object.defineProperty(window, 'electronAPI', { value: {
  scanSessionRecovery: async (choose: boolean) => {
    if (!choose) return { ok: true, candidates: files }
    await new Promise(resolve => setTimeout(resolve, 30))
    folderCancelled = true
    return { ok: false, error: 'cancelled' }
  },
  previewRecoverySource: async (id: string) => ({ ok: true, lines: [`Synthetic offline excerpt ${id}`], truncated: true }),
  recoverSessions: async (ids: string[], selector: string) => {
    model = selector
    selectedIds = [...ids]
    return { ok: true, items: ids.map((id, index) => index === ids.length - 1
      ? { id, status: 'failed', detail: 'Source changed' }
      : { id, status: 'restored', uuid: 'copy-' + id, cwd: '/synthetic/default' }) }
  }
} })
const models = ['vendor/first', 'relay/team/chat'].map(selector => ({
    selector, id: selector.slice(selector.indexOf('/') + 1), provider: selector.split('/')[0], name: selector, reasoning: false, thinking: []
  }))
useAppStore.setState({
  language: 'en', loadRuntimeModels: async () => {}, runtimeModels: [],
  loadAllHistorySessions: async () => { globalRefresh++ }, loadHistorySessions: async () => { scopedRefresh++ }
})
createRoot(document.querySelector('main')!).render(<SessionRecoverySection onConfigureModels={() => {}} />)

async function wait<T>(read: () => T | undefined | null | false): Promise<T> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const value = read()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Fixture timed out: ' + document.body.innerText)
}
function button(text: string) {
  return [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === text)
}
Object.assign(window, { async testRecovery() {
  ;(await wait(() => button('Scan history'))).click()
  await wait(() => document.body.textContent?.includes('43 source files found'))
  const previewButton = document.querySelector<HTMLButtonElement>('button[aria-label="Preview Synthetic conversation 1"]')!
  previewButton.click()
  await wait(() => document.querySelector('[role=region]')?.textContent?.includes('Synthetic offline excerpt file-1'))
  const previewWithoutModel = document.querySelector('select')!.disabled && previewButton.getAttribute('aria-expanded') === 'true'
  const previewTruncated = document.querySelector('[role=region]')!.textContent!.includes('40 entries')
  previewButton.click()
  await wait(() => !document.querySelector('[role=region]'))
  useAppStore.setState({ runtimeModels: models })
  const search = document.querySelector<HTMLInputElement>('input[type=search]')!
  const setSearch = (value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, value)
    search.dispatchEvent(new Event('input', { bubbles: true }))
  }
  setSearch('backup-42')
  const onlyMatch = await wait(() => [...document.querySelectorAll('label')].find(label => label.textContent === 'Select matching originals (1)')?.querySelector('input'))
  onlyMatch.click()
  await wait(() => button('Recover selected (1)'))
  button('Choose folder')!.click()
  await wait(() => folderCancelled && !button('Choose folder')?.disabled && button('Recover selected (1)'))
  setSearch('')
  const selectAll = await wait(() => [...document.querySelectorAll('label')].find(label => label.textContent === 'Select matching originals (40)')?.querySelector('input'))
  selectAll.click()
  await wait(() => button('Recover selected (40)'))
  const copy = [...document.querySelectorAll('li')].find(row => row.querySelector('[title="Synthetic conversation 2"]'))!
  const copyCheckbox = copy.querySelector('input')!
  const skippedCopy = !copyCheckbox.checked && !copyCheckbox.disabled && copy.textContent!.includes('Recovery copy')
  copyCheckbox.click()
  const picker = await wait(() => document.querySelector('select'))
  picker.value = 'relay/team/chat'
  picker.dispatchEvent(new Event('change', { bubbles: true }))
  const restore = await wait(() => {
    const action = button('Recover selected (41)')
    return !action?.disabled && action
  })
  restore.click()
  await wait(() => document.body.textContent?.includes('40 recovered · 0 already recovered · 1 failed'))
  const failedRetryEnabled = !button('Recover selected (1)')?.disabled
  document.querySelector<HTMLButtonElement>('[aria-label="Open Synthetic conversation 1"]')!.click()
  return { sourceCount: files.length, selectedCount: selectedIds.length, skippedCopy, manuallyIncludedCopy: selectedIds.includes('file-2') && !selectedIds.includes('file-3'), model, previewWithoutModel, previewTruncated, failedRetryEnabled, target: useAppStore.getState().pendingOpenHistory, globalRefresh, scopedRefresh }
} })
