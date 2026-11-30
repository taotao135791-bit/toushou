import { isGoogleChrome } from './browserTarget'

export interface ChromeTab {
  label: string
  token: string
  selected: boolean
}

type Node = Record<string, unknown>

function isNative(row: Node): boolean {
  return row.in_web_content === undefined || row.in_web_content === false
}

function tabLabel(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').trim()
    .replace(/\s+-\s+(?:Memory usage|内存用量|記憶體用量)\s+-\s+[\d.,]+\s*[KMGT]B$/i, '')
    .trimEnd().slice(0, 180)
}

/** Selectable tab controls from a fresh native Chrome window observation. */
export function parseChromeTabs(state: Node): ChromeTab[] {
  const snapshot = state.snapshot_id
  if (state.degraded === true || typeof state.app_name !== 'string' || !isGoogleChrome(state.app_name) ||
      typeof snapshot !== 'string' || !/^s[0-9a-f]{8}$/.test(snapshot) || !Array.isArray(state.elements)) return []

  const rows = new Map<number, Node>()
  for (const row of state.elements) {
    if (!row || typeof row !== 'object' || !Number.isSafeInteger(row.element_index) || row.element_index < 0) continue
    if (rows.has(row.element_index)) return []
    rows.set(row.element_index, row)
  }

  const tabs: ChromeTab[] = []
  for (const [index, row] of rows) {
    // Cua flattens non-actionable Chrome tab-strip containers on macOS.
    // Webpage ARIA tabs have the same AXRadioButton/AXTabButton role pair.
    if (!isNative(row) || row.enabled !== true || typeof row.selected !== 'boolean' ||
        !(row.role === 'AXTab' || (row.role === 'AXRadioButton' && row.subrole === 'AXTabButton')) ||
        !Array.isArray(row.actions) || !row.actions.includes('AXPress') || row.element_token !== `${snapshot}:${index}`) continue
    if (typeof row.parent_index !== 'number' || !Number.isSafeInteger(row.parent_index)) continue
    const parent = rows.get(row.parent_index)
    if (!parent || !isNative(parent)) continue
    const window = parent.role === 'AXTabGroup' && typeof parent.parent_index === 'number'
      ? rows.get(parent.parent_index)
      : parent
    if (!window || window.role !== 'AXWindow' || !isNative(window) || window.depth !== 0) continue

    const label = tabLabel(row.label) || tabLabel(row.title)
    if (label) tabs.push({ label, token: row.element_token, selected: row.selected })
  }
  return tabs
}
