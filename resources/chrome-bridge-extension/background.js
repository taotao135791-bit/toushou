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
    const host = url.hostname.toLowerCase()
    if (AD_PLATFORM_HOSTS.some(allowed => host === allowed || host.endsWith('.' + allowed))) return true
    return AD_PLATFORM_PATHS.some(rule => (host === rule.hostSuffix || host.endsWith('.' + rule.hostSuffix)) && rule.path.test(url.pathname))
  } catch { return false }
}

async function assertAdApproval(tabId, approved) {
  if (approved === true) return
  const tab = await getTab(tabId)
  if (isAdPlatformUrl(tab.url || '')) throw new Error('广告账户操作需要在投手内完成三次用户确认后才能执行')
}

/** tabId -> { nodes: Array<AxNode>, attached: boolean } */
const tabState = new Map()

// 只注册一次：每次 attach 都加监听会随标签/重连无限累积，并持有整棵 AX 树。
chrome.debugger.onDetach.addListener((source) => {
  const tabId = source && source.tabId
  const state = tabId === undefined ? undefined : tabState.get(tabId)
  if (!state) return
  state.attached = false
  state.nodes = []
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
    void handle(message)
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

async function handle(message) {
  const id = message && message.id
  if (id === undefined) return
  try {
    const result = await dispatch(message.method, message.params || {})
    reply({ id, result })
  } catch (error) {
    reply({ id, error: String(error && error.message ? error.message : error) })
  }
  function reply(payload) {
    if (!port) return
    try { port.postMessage(payload) } catch (error) {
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
    case 'tab.navigate': return navigate(params)
    case 'tab.ax': return snapshot(params)
    case 'tab.click': return click(params)
    case 'tab.setValue': return setValue(params)
    case 'tab.info': return tabInfo(params)
    case 'tab.text': return pageText(params)
    case 'tab.eval': return { tabId: params.tabId, result: await evaluate(params.tabId, params.expression, true) }
    case 'tab.screenshot': return screenshot(params)
    default: throw new Error('Unknown method: ' + method)
  }
}

async function newTab({ url }) {
  const tab = await chrome.tabs.create({ url: typeof url === 'string' && url ? url : undefined, active: false });
  return { tabId: tab.id, windowId: tab.windowId, active: Boolean(tab.active), title: tab.title || '', url: tab.url || '' };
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
  const tab = await getTab(tabId)
  return { tabId, url: tab.url || '', title: tab.title || '' }
}

async function getTab(tabId) {
  if (!Number.isInteger(tabId)) throw new Error('tabId must be an integer')
  const tab = await chrome.tabs.get(tabId).catch(() => null)
  if (!tab) throw new Error('No tab with id ' + tabId)
  return tab
}

async function navigate({ tabId, url }) {
  if (typeof url !== 'string' || !url) throw new Error('url is required')
  await getTab(tabId)
  await chrome.tabs.update(tabId, { url })
  await waitForComplete(tabId)
  const tab = await chrome.tabs.get(tabId)
  return { tabId, url: tab.url, title: tab.title || '' }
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
  const state = tabState.get(tabId) || { nodes: [], attached: false }
  tabState.set(tabId, state)
  if (state.attached) return state
  await new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, '1.3', () => {
      const error = chrome.runtime.lastError
      if (error) reject(new Error(error.message)); else resolve()
    })
  })
  state.attached = true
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
async function snapshot({ tabId }) {
  const tab = await getTab(tabId)
  const state = await ensureAttached(tabId)
  await cdp(tabId, 'Accessibility.enable').catch(() => undefined)
  const { nodes } = await cdp(tabId, 'Accessibility.getFullAXTree')
  state.nodes = nodes || []
  const lines = []
  state.nodes.forEach((node, index) => {
    if (node.ignored) return
    const role = node.role?.value || ''
    const name = node.name?.value || ''
    const value = node.value?.value
    const nameText = typeof name === 'string' ? name : ''
    if (!nameText && !INTERESTING_ROLES.has(role)) return
    const valueText = value === undefined || value === null ? '' : ` = ${JSON.stringify(String(value))}`
    lines.push(`${index}\t${role}\t${JSON.stringify(nameText)}${valueText}`)
  })
  return { tabId, title: tab.title || '', url: tab.url || '', text: lines.join('\n'), nodes: state.nodes.length }
}

async function click(params) {
  const { tabId, nodeId, text, approved } = params || {}
  await assertAdApproval(tabId, approved)
  await getTab(tabId)
  const state = await ensureAttached(tabId)
  if (!state.nodes.length) await snapshot({ tabId })
  let index = Number.isInteger(nodeId) ? nodeId : -1
  if (index < 0 && typeof text === 'string' && text) {
    index = state.nodes.findIndex(node => {
      const name = node.name?.value
      return typeof name === 'string' && name.includes(text) && node.backendDOMNodeId
    })
  }
  if (index < 0) {
    // Fallback for text that is not exposed through AX.
    if (typeof text === 'string' && text) return domClickByText(tabId, text)
    throw new Error('No accessibility node matched')
  }
  const node = state.nodes[index]
  if (!node || !node.backendDOMNodeId) throw new Error('Node has no backendDOMNodeId')
  // 后台标签页（不可见）会吞掉 CDP 合成的鼠标事件；优先用 DOM 点击，
  // 只有 DOM 点击不可用时才回退到真实鼠标事件。
  const domClicked = await domClickNode(tabId, node.backendDOMNodeId).catch(() => false)
  if (domClicked) {
    return { tabId, clicked: { index, role: node.role?.value || '', name: node.name?.value || '', mode: 'dom' } }
  }
  await cdp(tabId, 'DOM.enable').catch(() => undefined)
  const { model } = await cdp(tabId, 'DOM.getBoxModel', { backendNodeId: node.backendDOMNodeId })
  const quad = model.content
  const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4
  const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
  return { tabId, clicked: { index, role: node.role?.value || '', name: node.name?.value || '', x, y } }
}

async function domClickNode(tabId, backendNodeId) {
  await cdp(tabId, 'DOM.enable').catch(() => undefined)
  const { object } = await cdp(tabId, 'DOM.resolveNode', { backendNodeId })
  const objectId = object && object.objectId
  if (!objectId) return false
  const result = await cdp(tabId, 'Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: 'function () { this.click(); return true; }',
    returnByValue: true
  })
  return Boolean(result && result.result && result.result.value === true)
}

async function domClickByText(tabId, text) {
  const expression = `(() => {
    const wanted = ${JSON.stringify(text)};
    const candidates = Array.from(document.querySelectorAll('button, a, input, [role=button], [role=link]'));
    const element = candidates.find(node => (node.innerText || node.value || node.getAttribute('aria-label') || '').trim().includes(wanted));
    if (!element) return { ok: false };
    element.click();
    return { ok: true, tag: element.tagName, text: (element.innerText || element.value || '').trim() };
  })()`
  return { tabId, clicked: await evaluate(tabId, expression, true) }
}

async function setValue(params) {
  const { tabId, selector, placeholder, value, approved } = params || {}
  await assertAdApproval(tabId, approved)
  await getTab(tabId)
  const expression = `(() => {
    const selector = ${JSON.stringify(selector || '')};
    const placeholder = ${JSON.stringify(placeholder || '')};
    const value = ${JSON.stringify(String(value ?? ''))};
    const element = selector
      ? document.querySelector(selector)
      : Array.from(document.querySelectorAll('input, textarea')).find(node => (node.getAttribute('placeholder') || '').includes(placeholder));
    if (!element) return { ok: false };
    const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: element.value };
  })()`
  return { tabId, result: await evaluate(tabId, expression, true) }
}

async function pageText({ tabId }) {
  await getTab(tabId)
  const text = await evaluate(tabId, 'document.body ? document.body.innerText : ""')
  return { tabId, text: typeof text === 'string' ? text : '' }
}

async function screenshot({ tabId }) {
  await getTab(tabId)
  await ensureAttached(tabId)
  await cdp(tabId, 'Page.enable').catch(() => undefined)
  const { data } = await cdp(tabId, 'Page.captureScreenshot', { format: 'png' })
  return { tabId, data }
}

/** Evaluate in the tab. Plain tabs use the debugger Runtime; this works for pages without content-script access. */
async function evaluate(tabId, expression, awaitPromise = false) {
  await ensureAttached(tabId)
  const result = await cdp(tabId, 'Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise
  })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'Evaluation failed')
  return result.result?.value
}
