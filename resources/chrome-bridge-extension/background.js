// Toushou browser bridge PoC — Chrome side.
// Mirrors the ChatGPT desktop bridge: the extension is a thin automation
// surface. The desktop app (via the native messaging host) drives tabs,
// reads the accessibility tree, clicks and screenshots.
//
// Protocol: framed JSON is handled by Chrome's native messaging. Each request
// from the app is { id, method, params }; each reply is { id, result } or
// { id, error }.

const HOST_NAME = 'com.toushou.chrome_bridge'

// 广告平台域名：这些页面上的点击/输入属于广告账户操作（开启/关闭/暂停/
// 删除/发布/调整预算等），必须由投手主进程完成三次用户确认后才带 approved。
const AD_PLATFORM_HOSTS = [
  'adsmanager.facebook.com', 'business.facebook.com', 'ads.google.com', 'ads.tiktok.com', 'business.tiktok.com',
  'ads.linkedin.com', 'business.linkedin.com', 'ads.snapchat.com', 'ads.x.com', 'ads.twitter.com',
  'advertising.amazon.com', 'advertising.amazon.cn', 'ads.pinterest.com', 'ads.microsoft.com', 'ui.ads.microsoft.com',
  'ads.yandex.com', 'ads.reddit.com'
]
// 挂在主域下的广告后台（LinkedIn Campaign Manager）。
const AD_PLATFORM_PATHS = [{ hostSuffix: 'linkedin.com', path: /^\/(campaignmanager|ads)(\/|$)/i }]

function isAdPlatformUrl(raw) {
  try {
    const url = new URL(raw)
    const host = url.hostname.toLowerCase().replace(/\.$/, '')
    if (AD_PLATFORM_HOSTS.some(allowed => host === allowed || host.endsWith('.' + allowed))) return true
    return AD_PLATFORM_PATHS.some(rule => (host === rule.hostSuffix || host.endsWith('.' + rule.hostSuffix)) && rule.path.test(url.pathname))
  } catch { return false }
}


/** tabId → current AX references and attachment state. */
const tabState = new Map()

// 只注册一次：每次 attach 都加监听会随标签/重连无限累积，并持有整棵 AX 树。
chrome.debugger.onDetach.addListener(source => {
  if (source?.tabId !== undefined) tabState.delete(source.tabId)
})
chrome.tabs.onRemoved.addListener((tabId) => { tabState.delete(tabId) })

let port = null

function detectBrowser() {
  const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || ''
  if (/OPR\//.test(ua)) return 'opera'
  if (/Edg\//.test(ua)) return 'edge'
  if (/Brave\//.test(ua)) return 'brave'
  if (/Vivaldi\//.test(ua)) return 'vivaldi'
  return 'chrome'
}

function connect() {
  if (port) return
  try {
    port = chrome.runtime.connectNative(HOST_NAME)
  } catch {
    port = null
    return
  }
  const current = port
  const hello = () => {
    if (port !== current) return
    try {
      current.postMessage({ id: 0, method: 'hello', params: { browser: detectBrowser(), extension: chrome.runtime.id, version: chrome.runtime.getManifest().version } })
    } catch { /* port closing */ }
  }
  hello()
  setTimeout(hello, 1000)
  setTimeout(hello, 3000)
  const helloInterval = setInterval(() => { if (port !== current) { clearInterval(helloInterval); return } hello() }, 15000)
  current.onMessage.addListener((message) => {
    void handle(current, message)
  })
  current.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message
    if (error) console.debug('[toushou] native host disconnected:', error)
    port = null
    tabState.clear()
    setTimeout(connect, 3000)
  })
}

chrome.runtime.onInstalled.addListener(connect)
chrome.runtime.onStartup.addListener(connect)
chrome.alarms.create('toushou-keepalive', { periodInMinutes: 0.5 })
chrome.alarms.onAlarm.addListener(() => connect())
connect()

async function handle(connection, message) {
  const id = message && message.id
  if (id === undefined) return
  try {
    const result = await dispatch(message.method, message.params || {})
    reply({ id, result })
  } catch (error) {
    reply({ id, error: String(error && error.message ? error.message : error) })
  }
  function reply(payload) {
    if (port !== connection) return
    try { connection.postMessage(payload) } catch (error) {
      console.debug('[toushou] reply failed:', String(error))
    }
  }
}

async function dispatch(method, params) {
  switch (method) {
    case 'hello_request': {
      try { if (port) port.postMessage({ id: 0, method: 'hello', params: { browser: detectBrowser(), extension: chrome.runtime.id, version: chrome.runtime.getManifest().version } }) } catch { /* closing */ }
      return { ok: true }
    }
    case 'ping': return { ok: true, extension: chrome.runtime.id, version: chrome.runtime.getManifest().version }
    case 'tabs.list': return listTabs()
    case 'tabs.new': return newTab(params)
    case 'tab.navigateDocument': return navigate(params)
    case 'tab.ax': return snapshot(params)
    case 'tab.prepare': return prepare(params)
    case 'tab.commit': return commit(params)
    case 'tab.key': return keyAction(params)
    case 'tab.paste': return pasteAction(params)
    case 'tab.info': return tabInfo(params)
    case 'tab.screenshot': return screenshot(params)
    default: throw new Error('Unknown method: ' + method)
  }
}

async function newTab({ url }) {
  const tab = await chrome.tabs.create({ url, active: false })
  await waitForComplete(tab.id)
  return tabResult(await getTab(tab.id))
}

function tabResult(tab) {
  return { tabId: tab.id, windowId: tab.windowId, active: Boolean(tab.active), title: tab.title || '', url: tab.url || '' }
}

async function listTabs() {
  const tabs = await chrome.tabs.query({})
  return tabs.map(tab => ({
    tabId: tab.id,
    windowId: tab.windowId,
    active: Boolean(tab.active),
    title: tab.title || '',
    url: tab.url || ''
  }))
}

async function tabInfo({ tabId }) {
  return { tabId, ...await runPage(tabId, 'identity') }
}

async function getTab(tabId) {
  if (!Number.isInteger(tabId)) throw new Error('tabId must be an integer')
  const tab = await chrome.tabs.get(tabId).catch(() => null)
  if (!tab) throw new Error('No tab with id ' + tabId)
  return tab
}

async function navigate(params) {
  const { tabId } = params
  const { unchanged } = await runPage(tabId, 'navigate', params)
  if (unchanged) return tabResult(await getTab(tabId))
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    const tab = await getTab(tabId)
    if (tab.status === 'complete' && !tab.pendingUrl) {
      const current = await runPage(tabId, 'identity').catch(() => undefined)
      if (current && (current.documentId !== params.documentId || current.url !== params.url)) {
        return { ...tabResult(tab), url: current.url, title: current.title }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('浏览器尚未确认导航结果，请查看当前页签')
}

function waitForComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let done = false
    const finish = (status) => {
      if (done) return
      done = true
      chrome.tabs.onUpdated.removeListener(listener)
      clearTimeout(timer)
      resolve(status)
    }
    const listener = (updatedId, info) => {
      if (updatedId === tabId && info.status === 'complete') finish('complete')
    }
    chrome.tabs.onUpdated.addListener(listener)
    const timer = setTimeout(() => finish('timeout'), timeoutMs)
    chrome.tabs.get(tabId).then(tab => { if (tab.status === 'complete') finish('complete') }).catch(() => finish('missing'))
  })
}

async function ensureAttached(tabId) {
  const state = tabState.get(tabId) || { nodes: new Map(), attached: false }
  tabState.set(tabId, state)
  if (state.attached) return state
  await new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, '1.3', () => {
      const error = chrome.runtime.lastError
      if (error) reject(new Error(error.message)); else resolve()
    })
  })
  state.attached = true
  // 与 ChatGPT/Codex 浏览器桥相同的做法：后台标签页默认是 hidden/不可输入，
  // 开启焦点仿真后页面保持可见、聚焦（不切换标签页、不抢窗口焦点），
  // CDP 的真实鼠标、键盘与剪贴板粘贴事件才能送达。
  await cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined)
  return state
}

function cdp(tabId, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params || {}, (result) => {
      const error = chrome.runtime.lastError
      if (error) reject(new Error(method + ': ' + error.message)); else resolve(result)
    })
  })
}

const INTERESTING_ROLES = new Set([
  'button', 'link', 'textbox', 'combobox', 'checkbox', 'radio', 'tab', 'menuitem',
  'heading', 'listitem', 'option', 'switch', 'slider', 'searchbox', 'textarea'
])

/**
 * Accessibility snapshot, the same primary reading surface the ChatGPT app
 * uses. Nodes are numbered and clickable by index; the full node table is
 * kept for backendNodeId-based mouse events.
 */
async function snapshot(params) {
  const tabId = params.tabId
  await runPage(tabId, 'verify', params)
  const state = await ensureAttached(tabId)
  await cdp(tabId, 'Accessibility.enable').catch(() => undefined)
  const { nodes } = await cdp(tabId, 'Accessibility.getFullAXTree')
  await runPage(tabId, 'verify', params)
  state.documentId = params.documentId
  state.nodes.clear()
  const indexBase = crypto.getRandomValues(new Uint32Array(1))[0]
  const lines = []
  const visibleNodes = nodes || []
  visibleNodes.forEach((node, index) => {
    if (node.ignored || lines.length >= 400) return
    const role = node.role?.value || ''
    const name = node.name?.value
    const nameText = typeof name === 'string' ? name.slice(0, 160) : ''
    if (!nameText && !INTERESTING_ROLES.has(role)) return
    // AX values can contain saved/autofilled form data. Only return labels.
    const reference = indexBase + index
    if (node.backendDOMNodeId) state.nodes.set(reference, node.backendDOMNodeId)
    lines.push(reference + '\t' + role + '\t' + JSON.stringify(nameText))
  })
  return { tabId, url: params.url, text: lines.join('\n'), nodes: nodes?.length ?? 0 }
}

async function prepare(params) {
  let backendNodeId
  if (params.action === 'click' && Number.isInteger(params.nodeId)) {
    const state = tabState.get(params.tabId)
    backendNodeId = state?.documentId === params.documentId ? state.nodes.get(params.nodeId) : undefined
    if (!backendNodeId) throw new Error('控件编号已失效，请重新读取页面')
  }
  return runPage(params.tabId, 'prepare', params, backendNodeId)
}

async function runPage(tabId, command, params = {}, backendNodeId) {
  const tab = await getTab(tabId)
  if (tab.pendingUrl) throw new Error('页面正在导航，请重新查看')
  await ensureAttached(tabId)
  const { frameTree } = await cdp(tabId, 'Page.getFrameTree')
  const { executionContextId } = await cdp(tabId, 'Page.createIsolatedWorld', {
    frameId: frameTree.frame.id, worldName: 'ToushouBridge'
  })
  const request = {
    functionDeclaration: pageAccess.toString(),
    arguments: [{ value: command }, { value: params }],
    returnByValue: true
  }
  let objectId
  try {
    if (backendNodeId) {
      const { object } = await cdp(tabId, 'DOM.resolveNode', { backendNodeId, executionContextId })
      objectId = object?.objectId
      if (!objectId) throw new Error('控件已失效，请重新读取页面')
    }
    const response = await cdp(tabId, 'Runtime.callFunctionOn', { ...request, ...(objectId ? { objectId } : { executionContextId }) })
    const result = response.result?.value
    if (response.exceptionDetails || !result) throw new Error('页面已变化，请重新查看后操作')
    if (result.error) throw new Error(result.error)
    return result
  } finally {
    if (objectId) await cdp(tabId, 'Runtime.releaseObject', { objectId }).catch(() => undefined)
  }
}

async function screenshot(params) {
  const { tabId } = params
  await runPage(tabId, 'verify', params)
  await cdp(tabId, 'Page.enable').catch(() => undefined)
  const { data } = await cdp(tabId, 'Page.captureScreenshot', { format: 'png' })
  await runPage(tabId, 'verify', params)
  return { tabId, data }
}

async function commit(params) {
  if (isAdPlatformUrl(params.url) && params.approved !== true) {
    throw new Error('广告账户操作需要在投手内完成三次用户确认后才能执行')
  }
  const outcome = await runPage(params.tabId, 'commit', params)
  const click = outcome && outcome.clicked
  if (params.action === 'click' && click && click.mode === 'mouse') {
    const x = Number(click.x), y = Number(click.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('无法确定点击位置')
    await runPage(params.tabId, 'verify', params)
    await cdp(params.tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await cdp(params.tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
    await cdp(params.tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
  }
  return { tabId: params.tabId, ...outcome }
}

const MODIFIER_BITS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 }
const NAMED_KEYS = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' }
}

function keyDefinition(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (/^[a-zA-Z]$/.test(trimmed)) {
    const upper = trimmed.toUpperCase()
    const lower = trimmed.toLowerCase()
    return { key: lower, upperKey: upper, code: 'Key' + upper, vk: upper.charCodeAt(0), text: lower, upperText: upper }
  }
  if (/^[0-9]$/.test(trimmed)) return { key: trimmed, code: 'Digit' + trimmed, vk: trimmed.charCodeAt(0), text: trimmed }
  return NAMED_KEYS[trimmed.toLowerCase()] || null
}

function modifierMask(raw) {
  if (raw === undefined || raw === null) return 0
  if (!Array.isArray(raw) || raw.length > 4) throw new Error('不支持的修饰键')
  let mask = 0
  for (const item of raw) {
    if (typeof item !== 'string' || !(item.toLowerCase() in MODIFIER_BITS)) throw new Error('不支持的修饰键')
    mask |= MODIFIER_BITS[item.toLowerCase()]
  }
  return mask
}

async function sendKey(tabId, def, modifiers, commands) {
  const hasCommandModifier = (modifiers & (1 | 2 | 4)) !== 0
  const shift = (modifiers & 8) !== 0
  const text = hasCommandModifier ? undefined : (shift && def.upperText ? def.upperText : def.text)
  const base = {
    key: shift && def.upperKey ? def.upperKey : def.key,
    code: def.code, windowsVirtualKeyCode: def.vk, nativeVirtualKeyCode: def.vk, modifiers
  }
  if (Array.isArray(commands) && commands.length) {
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base, commands })
  } else if (text) await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base, text, unmodifiedText: text })
  else await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base })
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base })
}

async function keyAction(params) {
  if (isAdPlatformUrl(params.url) && params.approved !== true) {
    throw new Error('广告账户操作需要在投手内完成三次用户确认后才能执行')
  }
  const def = keyDefinition(params.key)
  if (!def) throw new Error('不支持的按键')
  const modifiers = modifierMask(params.modifiers)
  const count = params.count === undefined ? 1 : params.count
  if (!Number.isInteger(count) || count < 1 || count > 50) throw new Error('按键次数需要在 1 到 50 之间')
  await runPage(params.tabId, 'verify', params)
  for (let i = 0; i < count; i++) {
    // Re-check document + approval + sensitive focus before every key (navigation mid-loop).
    if (isAdPlatformUrl(params.url) && params.approved !== true) throw new Error('广告账户操作需要在投手内完成三次用户确认后才能执行')
    await runPage(params.tabId, 'input-guard', params)
    await sendKey(params.tabId, def, modifiers)
  }
  return { tabId: params.tabId, pressed: { key: def.key, modifiers: params.modifiers || [], count } }
}

// Serialized into the page's isolated world via Runtime.callFunctionOn. Self-contained on purpose.
function pasteWatchInPage(mode, expectedUrl) {
  const KEY = '__toushouPasteWatch'
  if (location.href !== expectedUrl) return { pasteObserved: false }
  if (mode === 'arm') {
    const prev = globalThis[KEY]
    if (prev) { prev.cancel(); if (globalThis[KEY] === prev) delete globalThis[KEY] }
    let finish = null
    let timer = null
    let listener = null
    const state = {
      cancel: () => {
        document.removeEventListener('paste', listener, true)
        clearTimeout(timer)
      },
      promise: new Promise(resolve => {
        finish = seen => {
          state.cancel()
          resolve({ pasteObserved: seen })
        }
      })
    }
    listener = () => { setTimeout(() => finish(true), 200) }
    timer = setTimeout(() => finish(false), 2500)
    document.addEventListener('paste', listener, true)
    globalThis[KEY] = state
    return { armed: true }
  }
  const state = globalThis[KEY]
  delete globalThis[KEY]
  return state ? state.promise : Promise.resolve({ pasteObserved: false })
}

async function pasteAction(params) {
  if (isAdPlatformUrl(params.url) && params.approved !== true) {
    throw new Error('广告账户操作需要在投手内完成三次用户确认后才能执行')
  }
  await runPage(params.tabId, 'verify', params)
  await runPage(params.tabId, 'input-guard', params)
  const { frameTree } = await cdp(params.tabId, 'Page.getFrameTree')
  const { executionContextId } = await cdp(params.tabId, 'Page.createIsolatedWorld', {
    frameId: frameTree.frame.id, worldName: 'ToushouBridge'
  })
  // 1) 同步挂上 paste 监听并等 CDP 确认返回：保证监听器先于 Ctrl+V 就位，无需猜测 sleep。
  const armed = await cdp(params.tabId, 'Runtime.callFunctionOn', {
    functionDeclaration: pasteWatchInPage.toString(),
    arguments: [{ value: 'arm' }, { value: params.url }],
    returnByValue: true, executionContextId
  })
  if (armed.exceptionDetails || armed.result?.value?.armed !== true) throw new Error('页面已变化，无法准备粘贴')
  const collect = () => cdp(params.tabId, 'Runtime.callFunctionOn', {
    functionDeclaration: pasteWatchInPage.toString(),
    arguments: [{ value: 'collect' }, { value: params.url }],
    returnByValue: true, awaitPromise: true, executionContextId
  }).then(response => response.result?.value?.pasteObserved === true).catch(() => false)
  try {
    // 2) Ctrl+V（显式 paste 命令，兼容画布表格）：Main 此时持有目标文本剪贴板。
    await sendKey(params.tabId, { key: 'v', code: 'KeyV', vk: 86 }, 2, ['paste'])
    // 3) 等页面真正收到 paste 事件并留出异步读取窗口后返回，Main 才恢复原剪贴板。
    const pasted = await collect()
    return { tabId: params.tabId, pasted }
  } catch (error) {
    await collect()
    throw error
  }
}

// Runs in the extension's isolated world. Keep the document check and DOM
// action synchronous so a stale approval cannot be applied to a replacement.
function pageAccess(command, params) {
  const key = '__toushouBridgePage'
  if (!globalThis[key]) {
    globalThis[key] = {
      id: Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join(''),
      targets: new Map()
    }
    addEventListener('pagehide', () => { delete globalThis[key] }, { once: true })
  }
  const state = globalThis[key]
  if (!['http:', 'https:'].includes(location.protocol)) return { error: '只支持 HTTP 和 HTTPS 页面' }
  if (command === 'identity') return { documentId: state.id, url: location.href, title: document.title.slice(0, 240) }
  if (state.id !== params.documentId || location.href !== params.url) return { error: '页面已变化，请重新查看后操作' }
  if (command === 'verify') return { ok: true }
  if (command === 'navigate') {
    const target = new URL(params.targetUrl)
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
      return { error: '只支持未包含登录凭据的 HTTP 和 HTTPS 页面' }
    }
    if (target.href === location.href) return { unchanged: true }
    // Initiate the navigation in the same isolated document that passed the check.
    location.assign(target.href)
    return { unchanged: false }
  }
  const label = el => {
    const actionInput = el instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(el.type)
    const formControl = ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable || el.getAttribute('role') === 'textbox'
    const visibleLabel = actionInput ? el.getAttribute('value') : formControl ? '' : el.innerText
    return String(el.getAttribute('aria-label') || el.getAttribute('placeholder') || visibleLabel || el.alt || el.tagName)
      .trim().replace(/\s+/g, ' ').slice(0, 160)
  }
  const isSensitive = el => el instanceof HTMLInputElement &&
    (el.type === 'password' || /(^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc)(\s|$)/i.test(el.autocomplete))
  const fingerprint = el => JSON.stringify([
    el.tagName, label(el), el.getAttribute('role'), el.getAttribute('type'),
    el.getAttribute('href'), el.getAttribute('formaction'), el.form?.action,
    el.form?.method, el.getAttribute('name')
  ])
  if (command === 'input-guard') {
    let active = document.activeElement
    while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement
    if (active && isSensitive(active)) {
      return { error: '当前焦点位于密码/验证码/支付卡等敏感输入框，已拒绝键盘或粘贴操作' }
    }
    return { ok: true }
  }
  if (command === 'prepare') {
    let element
    if (params.action === 'click') {
      if (Number.isInteger(params.nodeId)) {
        element = this?.ownerDocument === document ? this : undefined
      } else {
        const matches = Array.from(document.querySelectorAll('button,a,input,[role=button],[role=link]')).filter(el =>
          label(el).includes(params.text)
        )
        if (matches.length !== 1) return { error: '请先读取页面并选择唯一控件' }
        element = matches[0]
      }
    } else if (params.action === 'type') {
      element = params.selector ? document.querySelector(params.selector) :
        Array.from(document.querySelectorAll('input, textarea')).find(el => (el.getAttribute('placeholder') || '').includes(params.placeholder))
    }
    if (!element || !element.isConnected || element.ownerDocument !== document || isSensitive(element) || element.disabled ||
        (params.action === 'click' && typeof element.click !== 'function') ||
        (params.action === 'type' && (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) || element.readOnly))) {
      return { error: '没有找到可操作的安全控件，请重新查看页面' }
    }
    const targetId = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
    if (state.targets.size >= 32) state.targets.delete(state.targets.keys().next().value)
    state.targets.set(targetId, { element, action: params.action, trusted: params.trusted === true, fingerprint: fingerprint(element), expiresAt: Date.now() + 120000 })
    return { targetId, label: label(element) }
  }
  if (command === 'commit') {
    const target = state.targets.get(params.targetId)
    state.targets.delete(params.targetId)
    const element = target?.element
    if (!target || target.action !== params.action || target.expiresAt < Date.now() || !element.isConnected ||
        element.ownerDocument !== document || element.disabled || isSensitive(element) || fingerprint(element) !== target.fingerprint) {
      return { error: '待确认的控件已变化，请重新查看页面' }
    }
    if (params.action === 'click') {
      // 默认走合成 DOM 点击，后台标签页也能工作；只有画布/表格页面显式传
      // trusted=true 时才返回中心坐标，由扩展通过 CDP 发送真实鼠标事件（不切换标签页）。
      if (target.trusted === true) {
        let rect = element.getBoundingClientRect()
        const viewportWidth = typeof innerWidth === 'number' ? innerWidth : 0
        const viewportHeight = typeof innerHeight === 'number' ? innerHeight : 0
        const offscreen = () => viewportWidth > 0 && viewportHeight > 0 && rect.width > 0 && rect.height > 0 &&
          (rect.bottom <= 0 || rect.right <= 0 || rect.top >= viewportHeight || rect.left >= viewportWidth)
        if (typeof element.scrollIntoView === 'function' && (rect.width <= 0 || rect.height <= 0 || offscreen())) {
          try { element.scrollIntoView({ block: 'center', inline: 'center' }) } catch { /* keep original rect */ }
          rect = element.getBoundingClientRect()
        }
        const rightEdge = viewportWidth > 0 ? Math.min(rect.right, viewportWidth) : rect.right
        const bottomEdge = viewportHeight > 0 ? Math.min(rect.bottom, viewportHeight) : rect.bottom
        const leftEdge = Math.max(rect.left, 0)
        const topEdge = Math.max(rect.top, 0)
        const x = (leftEdge + rightEdge) / 2
        const y = (topEdge + bottomEdge) / 2
        if (rightEdge > leftEdge && bottomEdge > topEdge && Number.isFinite(x) && Number.isFinite(y)) {
          return { clicked: { mode: 'mouse', x, y } }
        }
      }
      element.click()
      return { clicked: { mode: 'dom' } }
    }
    if (element.readOnly) return { error: '输入框已变为只读' }
    const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, String(params.value ?? ''))
    element.dispatchEvent(new Event('input', { bubbles: true }))
    element.dispatchEvent(new Event('change', { bubbles: true }))
    return { result: { ok: true } }
  }
  return { error: '未知的页面操作' }
}
