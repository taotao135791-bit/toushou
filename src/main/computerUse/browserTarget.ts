import { isIP } from 'node:net'

const chromeNames = /^(?:Google Chrome|Chrome|com\.google\.Chrome)(?:\.exe)?$/i
const addressBarNames = /^(?:Address and search bar|Address bar|地址和搜索栏|地址栏和搜索栏|地址栏|網址列和搜尋列|網址列)$/i
const privateHosts = /(?:^|\.)(?:local|localhost|internal|intranet|test|invalid|home|onion|lan)$/i
const signInHosts = /^(?:accounts?|auth|identity|login|signin|sso)\./i
const signInRoutes = /(?:^|\/)(?:accounts?\/(?:signin|login)|sign[-_]?in|log[-_]?in|logon|oauth2?|sso|password(?:-reset)?|reset-password)(?:\/|$)/i
const sensitiveParams = /^(?:code|authorization|access_token|refresh_token|id_token|password|client_secret)$/i

type UrlIntent = 'inspect' | 'open'
type UrlError = 'invalid-chrome-url' | 'protected-meta-page' | 'protected-tiktok-page' | 'chrome-sign-in-page'

export type RiskCategory = 'budget-bid' | 'launch' | 'pause'

// Only these campaign changes need one-time user approval. Report-editor
// actions (save, apply, create, edit, publish report) are intentionally not here.
const budgetBidAction = /(?:(?:修改|编辑|设置|调整|更改|更新).{0,8}(?:预算|出价)|(?:预算|出价).{0,8}(?:修改|编辑|设置|调整|更改|更新)|(?:edit|change|set|update)\s+(?:budget|bid)|(?:budget|bid)\s+(?:edit|change|set|update))/i
const launchAction = /(?:上广告|发布广告|启用广告|开始投放|上线广告|launch\s+campaign|publish\s+campaign|enable\s+campaign)/i
const pauseAction = /(?:暂停广告|暂停广告系列|暂停广告组|暂停投放|pause\s+campaign|pause\s+ad(?:\s+group)?)/i
const budgetBidField = /(?:预算|出价|bid|budget|cpc|cpa|roas|每次点击费用|目标每次转化费用|广告支出回报率)/i

/** Narrow high-risk categories; null means ordinary report-editor work. */
export function riskCategory(label: string): RiskCategory | null {
  const value = label.trim()
  if (!value) return null
  if (budgetBidAction.test(value)) return 'budget-bid'
  if (launchAction.test(value)) return 'launch'
  if (pauseAction.test(value)) return 'pause'
  return null
}

/** Editable fields that change campaign money rather than filter a report. */
export function isHighRiskField(label: string): boolean {
  return !!label.trim() && budgetBidField.test(label)
}

/** Deleting a campaign is forbidden, never a confirmation prompt. */
export function isCampaignDelete(label: string, campaignPage: boolean): boolean {
  const value = label.trim()
  if (!value || !/(?:删除|移除|delete|remove)/i.test(value)) return false
  // Report/chart/view/column deletion is ordinary report-editor cleanup.
  if (/(?:报表|报告|图表|视图|report|chart|view|column|删除列)/i.test(value)) return false
  return campaignPage || /(?:广告系列|广告组|campaign|ad\s*group)/i.test(value)
}

/** Campaign tables route clicks through verified controls, including screenshot hits. */
export function isCampaignManagementPage(url: URL): boolean {
  return /^\/aw\/(?:campaigns?|adgroups?|ads|overview|keywords?|audiences?)\b/.test(url.pathname)
}

export function isGoogleChrome(app: string): boolean {
  return chromeNames.test(app.trim())
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith('.' + domain)
}

export function validateChromeUrl(raw: unknown, intent: UrlIntent): { url: URL } | { error: UrlError } {
  if (typeof raw !== 'string' || !raw || raw.length > 2048 || /[\s\\\x00-\x1f\x7f]/.test(raw)) return { error: 'invalid-chrome-url' }
  // Chrome can visually elide the HTTPS scheme in the native address field.
  const value = intent === 'inspect' && !raw.includes('://') && /^[a-z0-9-]+\.[a-z0-9.-]+(?:[/#?]|$)/i.test(raw)
    ? 'https://' + raw
    : raw
  let url: URL
  let route: string
  try {
    url = new URL(value)
    route = decodeURIComponent(url.pathname)
  } catch {
    return { error: 'invalid-chrome-url' }
  }
  const host = url.hostname.replace(/\.$/, '')
  if ((url.protocol !== 'https:' && (intent === 'open' || url.protocol !== 'http:')) || url.username || url.password || url.port ||
      isIP(host.replace(/^\[|\]$/g, '')) || !host.includes('.') || privateHosts.test(host)) return { error: 'invalid-chrome-url' }
  if (['facebook.com', 'fb.com', 'meta.com'].some(domain => hostMatches(host, domain))) return { error: 'protected-meta-page' }
  if (['ads.tiktok.com', 'business.tiktok.com', 'ads.tiktokglobalshop.com'].some(domain => hostMatches(host, domain))) {
    return { error: 'protected-tiktok-page' }
  }
  if (signInHosts.test(host) || signInRoutes.test(route) ||
      Array.from(url.searchParams.keys()).some(key => sensitiveParams.test(key))) return { error: 'chrome-sign-in-page' }
  return { url }
}

type Node = Record<string, unknown>
const editableRoles = new Set(['AXTextField', 'AXTextArea', 'AXComboBox', 'AXSearchField'])
const pressRoles = new Set([
  'AXButton', 'AXCheckBox', 'AXDisclosureTriangle', 'AXLink', 'AXMenuButton', 'AXMenuItem', 'AXPopUpButton',
  'AXRadioButton', 'AXTab', 'AXSwitch'
])
const menuOpenerRoles = new Set(['AXDisclosureTriangle', 'AXMenuButton', 'AXPopUpButton'])

export type ChromeControl = {
  ref: number
  token: string
  /** Main-only identity for resolving the same control in a fresh AX tree. */
  identity: string
  role: string
  label: string
  canPress: boolean
  canType: boolean
  navigation: boolean
  /** Nearest labelled ancestor (panel/group), for ambiguous close/menu controls. */
  context?: string
  /** Actual group label, without the row name used for disambiguation. */
  group?: string
  /** Window-relative AX frame, when the driver reported one (cursor mapping). */
  frame?: { x: number; y: number; w: number; h: number }
}

function rows(value: unknown): Node[] {
  return Array.isArray(value)
    ? value.filter((row): row is Node => !!row && typeof row === 'object' && !Array.isArray(row))
    : []
}

function text(raw: unknown, limit: number): string {
  return typeof raw === 'string' ? raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, limit) : ''
}

/** Window-relative AX frame, when the driver reported a complete one. */
function frameFrom(row: Node): { x: number; y: number; w: number; h: number } | undefined {
  const raw = row.frame
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const frame = raw as Record<string, unknown>
  if (!['x', 'y', 'w', 'h'].every(key => typeof frame[key] === 'number' && Number.isFinite(frame[key]))) return undefined
  return { x: Number(frame.x), y: Number(frame.y), w: Number(frame.w), h: Number(frame.h) }
}

function chromeControls(elements: Node[], origin: string, windowFrame?: ReturnType<typeof frameFrom>): ChromeControl[] {
  const controls: ChromeControl[] = []
  const indexed = new Map<number, Node>()
  for (const row of elements) if (typeof row.element_index === 'number') indexed.set(row.element_index, row)
  const ancestorsOf = (row: Node): Node[] => {
    const ancestors: Node[] = []
    let current = row
    for (let depth = 0; depth < 22; depth++) {
      const parent = typeof current.parent_index === 'number' ? indexed.get(current.parent_index) : undefined
      if (!parent || parent.in_web_content === false || parent.role === 'AXWebArea') break
      ancestors.push(parent)
      current = parent
    }
    return ancestors
  }
  // Chrome puts an unlabeled AXRow's name in a cell and repeats its actionable
  // children under AXColumn. Use the row's name, not its current position or
  // numeric metrics, to identify actions after a sort or refresh.
  const rowNames = new Map<Node, { label: string; href: string; priority: number }>()
  for (const node of elements) {
    if (node.in_web_content !== true || !['AXStaticText', 'AXLink', 'AXRowHeader'].includes(String(node.role))) continue
    const ancestors = ancestorsOf(node)
    const row = ancestors.find(parent => parent.role === 'AXRow')
    if (!row || ancestors.some(parent => parent.role === 'AXColumn' || editableRoles.has(String(parent.role)) ||
      (pressRoles.has(String(parent.role)) && parent.role !== 'AXLink'))) continue
    const label = text(node.label, 120) || text(node.value, 120)
    const link = node.role === 'AXLink' ? validateChromeUrl(node.url, 'open') : undefined
    const href = link && 'url' in link && link.url.origin === origin ? link.url.href : ''
    const priority = node.role === 'AXRowHeader' ? 3 : href ? 2 : 1
    if (label && (href || /\p{L}/u.test(label)) && priority > (rowNames.get(row)?.priority ?? 0)) {
      rowNames.set(row, { label, href, priority })
    }
  }
  for (const row of elements) {
    const token = row.element_token
    if (row.in_web_content !== true || row.enabled === false || row.is_password === true ||
        typeof token !== 'string' || !/^s[0-9a-f]{8}:[0-9]+$/.test(token) || typeof row.role !== 'string') continue
    const parents = ancestorsOf(row)
    if (parents.some(parent => parent.role === 'AXColumn')) continue
    const role = row.role
    const actions: unknown[] = Array.isArray(row.actions) ? row.actions : []
    const canPress = pressRoles.has(role) && actions.includes('AXPress')
    // Tokens prove this was an addressable native AX element. AXValue
    // settable text fields can be addressable even without a named AX action.
    const canType = editableRoles.has(role) && row.readonly !== true && row.is_read_only !== true
    if (!canPress && !canType) continue
    const fieldValue = canType ? text(row.value, 180) : ''
    const label = canType
      ? [row.title, row.description, row.placeholder, row.label]
        .map(value => text(value, 180))
        .find(value => value && (!fieldValue || !value.includes(fieldValue))) ?? ''
      : [row.label, row.title, row.description].map(value => text(value, 180)).find(Boolean) ?? ''
    const href = role === 'AXLink' ? validateChromeUrl(row.url, 'open') : undefined
    if (href && 'error' in href && typeof row.url === 'string') continue
    // Chrome can advertise AXShowMenu on an ordinary button because it has
    // a context menu. Its default press still performs the button's action.
    const navigation = canPress && ((href !== undefined && 'url' in href && href.url.origin === origin) || menuOpenerRoles.has(role))
    const rawFrame = frameFrom(row)
    const frame = rawFrame && windowFrame
      ? { ...rawFrame, x: rawFrame.x - windowFrame.x, y: rawFrame.y - windowFrame.y }
      : rawFrame
    const ancestors = parents.flatMap(parent => {
      const rowName = rowNames.get(parent)
      const label = [parent.label, parent.title, parent.description].map(value => text(value, 120)).find(Boolean) || rowName?.label
      return label ? [{ role: text(parent.role, 60), label, ...(rowName?.href && { href: rowName.href }) }] : []
    })
    const nearest = ancestors[0]?.label
    const rowLabel = ancestors.find(ancestor => ancestor.role === 'AXRow')?.label
    const group = ancestors.find(ancestor => ancestor.role !== 'AXRow')?.label
    const context = rowLabel && nearest && rowLabel !== nearest ? `${rowLabel} · ${nearest}` : nearest
    const identity = JSON.stringify([role, label, href && 'url' in href ? href.url.href : '', ancestors])
    controls.push({ ref: controls.length + 1, token, identity, role, label, canPress, canType, navigation,
      ...(context && { context }), ...(group && { group }), ...(frame && { frame }) })
  }
  return controls
}

/** AX indices and tokens identify an element only inside the snapshot that issued them. */
export function focusedChromeControl(state: Node, controls: ChromeControl[]): ChromeControl | undefined {
  const index = focusedChromeIndex(state)
  if (index === undefined) return undefined
  return controls.find(control => control.canType && control.token === `${state.snapshot_id}:${index}`)
}

function focusedChromeIndex(state: Node): string | undefined {
  return typeof state.focused_element === 'string' ? /^\[(\d+)\] /.exec(state.focused_element)?.[1] : undefined
}

export function uniqueChromeControl(controls: Iterable<ChromeControl>, identity: string): ChromeControl | undefined {
  let match: ChromeControl | undefined
  for (const control of controls) {
    if (control.identity !== identity) continue
    if (match) return undefined
    match = control
  }
  return match
}

/** Use position only to identify a visible pressable control in one observation. */
export function chromeControlAt(controls: Iterable<ChromeControl>, point: { x: number; y: number }): ChromeControl | undefined {
  let match: ChromeControl | undefined
  for (const control of controls) {
    const frame = control.frame
    if (!control.canPress || !frame || point.x < frame.x || point.y < frame.y ||
        point.x >= frame.x + frame.w || point.y >= frame.y + frame.h) continue
    if (match) return undefined
    match = control
  }
  return match
}

function isEditableContent(row: Node, indexed: Map<number, Node>): boolean {
  let current: Node | undefined = row
  // parent_index only points to earlier, indexed AX rows; cap depth as a
  // defensive guard against malformed or cyclic payloads.
  for (let depth = 0; current && depth < 24; depth++) {
    if (editableRoles.has(String(current.role))) return true
    current = typeof current.parent_index === 'number' ? indexed.get(current.parent_index) : undefined
  }
  return false
}

/** Cua's exact native window observation, without browser UI or editable values going to the model. */
export function inspectChromePage(state: Node): {
  url: URL
  addressIndex: number
  windowSize?: { width: number; height: number }
  elements: Array<{ role: string; label: string; value?: string; href?: string }>
  controls: ChromeControl[]
} | { error: UrlError | 'chrome-page-unverified' } {
  const elements = rows(state.elements)
  const addresses = elements.filter(row => row.role === 'AXTextField' && row.in_web_content !== true &&
    [row.label, row.title, row.description].some(label => typeof label === 'string' && addressBarNames.test(label.trim())))
  if (state.degraded === true || addresses.length !== 1 || !Number.isSafeInteger(addresses[0].element_index)) {
    return { error: 'chrome-page-unverified' }
  }
  const result = validateChromeUrl(addresses[0].value, 'inspect')
  if ('error' in result) return result

  const content = [...rows(state.observations), ...elements].filter(row => row.in_web_content === true)
  if (content.some(row => row.is_password === true || row.role === 'AXSecureTextField' || row.subrole === 'AXSecureTextField')) {
    return { error: 'chrome-sign-in-page' }
  }
  if (!content.length) return { error: 'chrome-page-unverified' }
  const indexed = new Map(elements.flatMap(row => typeof row.element_index === 'number' ? [[row.element_index, row] as const] : []))
  const readable = content.filter(row => !isEditableContent(row, indexed))
    .map(row => {
      const label = text(row.label, 180)
      const value = text(row.value, 240)
      const link = row.role === 'AXLink' ? validateChromeUrl(row.url, 'open') : undefined
      const href = link && 'url' in link && link.url.origin === result.url.origin ? link.url.href : undefined
      return { role: text(row.role, 60), label, ...(value && value !== label && { value }), ...(href && { href }) }
    })
    .filter(row => row.label || row.value)
    .slice(0, 120)
  const windowFrame = elements.find(row => row.role === 'AXWindow' && row.depth === 0)
  const bounds = windowFrame && frameFrom(windowFrame)
  return { url: result.url, addressIndex: Number(addresses[0].element_index), elements: readable,
    ...(bounds && bounds.w > 0 && bounds.h > 0 && { windowSize: { width: bounds.w, height: bounds.h } }),
    controls: chromeControls(elements, result.url.origin, bounds) }
}

export function isStableChromePage(state: Node, verified: Node, addressIndex: number): boolean {
  // An unchanged-whole-page requirement over-rejected live pages: counters,
  // tickers and lazy content change between reads without the tab being
  // replaced. The window title also changes while a tab finishes loading.
  // Verify the real identity instead — same pid/window — and require the
  // omnibox not to be the focused/edited control (an address edit is not
  // evidence of the tab's committed URL). Navigation and window replacement
  // are still caught by the fresh re-read + page-key comparison in the caller.
  const focusedIndex = focusedChromeIndex(verified)
  return verified.pid === state.pid && verified.window_id === state.window_id &&
    (focusedIndex === undefined || Number(focusedIndex) !== addressIndex)
}
