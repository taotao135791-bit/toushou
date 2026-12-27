// 投手 Chrome 桥 —— Firefox 版。
// Firefox 没有 chrome.debugger，无法像 Chromium 那样读可访问性树/派发合成鼠标事件；
// 这里用内容脚本（scripting API）读取页面结构（标题、URL、可交互元素与 CSS 选择器），
// 点击/写值通过注入 DOM 操作完成，截图用 tabs.captureTab。
// 协议与 Chromium 扩展一致：{id, method, params} → {id, result|error}。
const HOST_NAME = 'com.toushou.chrome_bridge'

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


let port = null

function connect() {
  if (port) return
  let current
  try {
    current = browser.runtime.connectNative(HOST_NAME)
  } catch {
    return
  }
  port = current
  const hello = () => {
    if (port !== current) return
    try {
      current.postMessage({ id: 0, method: 'hello', params: { browser: 'firefox', extension: browser.runtime.id, version: browser.runtime.getManifest().version } })
    } catch { /* closing */ }
  }
  hello()
  setTimeout(hello, 1000)
  setTimeout(hello, 3000)
  const helloInterval = setInterval(() => { if (port !== current) { clearInterval(helloInterval); return } hello() }, 15000)
  current.onMessage.addListener(message => { void handle(current, message) })
  current.onDisconnect.addListener(() => {
    port = null
    setTimeout(connect, 3000)
  })
}

connect()
setInterval(() => connect(), 30000)

async function handle(connection, message) {
  if (!message || message.id === undefined) return
  let payload
  try {
    payload = { id: message.id, result: await dispatch(message.method, message.params || {}) }
  } catch (error) {
    payload = { id: message.id, error: String(error && error.message ? error.message : error) }
  }
  if (!port) return
  try { port.postMessage(payload) } catch { /* closing */ }
}

async function dispatch(method, params) {
  switch (method) {
    case 'hello_request': {
      try { if (port) port.postMessage({ id: 0, method: 'hello', params: { browser: 'firefox', extension: browser.runtime.id, version: browser.runtime.getManifest().version } }) } catch { /* closing */ }
      return { ok: true }
    }
    case 'ping': return { ok: true, browser: 'firefox', extension: browser.runtime.id }
    case 'tabs.list': return listTabs()
    case 'tabs.new': return newTab(params)
    case 'tab.navigateDocument': return navigate(params)
    case 'tab.ax': return snapshot(params)
    case 'tab.prepare': return prepare(params)
    case 'tab.commit': return commit(params)
    case 'tab.key':
    case 'tab.paste':
      throw new Error('Firefox 暂不支持真实键盘/粘贴操作，请改用 Chrome、Edge、Opera 或 Brave 浏览器')
    case 'tab.info': return tabInfo(params)
    case 'tab.screenshot': return screenshot(params)
    default: throw new Error('Unknown method: ' + method)
  }
}

async function listTabs() {
  const tabs = await browser.tabs.query({})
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
  try { return await browser.tabs.get(tabId) } catch { throw new Error('No tab with id ' + tabId) }
}

async function newTab({ url }) {
  const tab = await browser.tabs.create({ url, active: false })
  await waitForComplete(tab.id)
  return tabResult(await getTab(tab.id))
}

function tabResult(tab) {
  return { tabId: tab.id, windowId: tab.windowId, active: Boolean(tab.active), title: tab.title || '', url: tab.url || '' }
}

function waitForComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let done = false
    let timer = null
    const finish = (tab) => {
      if (done) return
      done = true
      browser.tabs.onUpdated.removeListener(listener)
      if (timer) clearTimeout(timer)
      resolve(tab)
    }
    const listener = (id, info) => {
      if (id !== tabId || info.status !== 'complete') return
      browser.tabs.get(tabId).then(finish).catch(() => finish(null))
    }
    timer = setTimeout(() => {
      browser.tabs.get(tabId).then(finish).catch(() => finish(null))
    }, timeoutMs)
    browser.tabs.onUpdated.addListener(listener)
    browser.tabs.get(tabId).then(tab => { if (tab.status === 'complete') finish(tab) }).catch(() => finish(null))
  })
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

async function runPage(tabId, command, params = {}) {
  const tab = await getTab(tabId)
  if (tab.pendingUrl) throw new Error('页面正在导航，请重新查看')
  const results = await browser.scripting.executeScript({
    target: { tabId }, world: 'ISOLATED', func: pageAccess, args: [command, params]
  })
  const result = results?.[0]?.result
  if (!result) throw new Error('页面已变化，请重新查看后操作')
  if (result.error) throw new Error(result.error)
  return result
}

async function snapshot(params) {
  return { tabId: params.tabId, url: params.url, ...await runPage(params.tabId, 'snapshot', params) }
}

async function prepare(params) {
  return runPage(params.tabId, 'prepare', params)
}

async function screenshot(params) {
  const { tabId } = params
  await runPage(tabId, 'verify', params)
  const dataUrl = await browser.tabs.captureTab(tabId)
  await runPage(tabId, 'verify', params)
  const data = typeof dataUrl === 'string' && dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : ''
  if (!data) throw new Error('截图失败')
  return { tabId, data }
}

async function commit(params) {
  if (isAdPlatformUrl(params.url) && params.approved !== true) {
    throw new Error('广告账户操作需要在投手内完成三次用户确认后才能执行')
  }
  return { tabId: params.tabId, ...await runPage(params.tabId, 'commit', params) }
}

// Runs in the extension's isolated world. Keep the document check and DOM
// action synchronous so a stale approval cannot be applied to a replacement.
function pageAccess(command, params) {
  const key = '__toushouBridgePage'
  if (!globalThis[key]) {
    globalThis[key] = {
      id: Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join(''),
      targets: new Map(), elements: new Map()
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
  if (command === 'snapshot') {
    const candidates = document.querySelectorAll('a,button,input,textarea,select,option,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=combobox],[role=textbox],[role=searchbox],h1,h2,h3,h4,h5,h6,li,label')
    const lines = []
    state.elements.clear()
    const indexBase = crypto.getRandomValues(new Uint32Array(1))[0]
    for (const el of candidates) {
      if (lines.length >= 400) break
      const style = getComputedStyle(el)
      const rect = el.getBoundingClientRect()
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0 || rect.width <= 0 || rect.height <= 0) continue
      const role = el.getAttribute('role') || el.tagName.toLowerCase()
      const index = indexBase + state.elements.size
      state.elements.set(index, el)
      lines.push(index + '\t' + role + '\t' + JSON.stringify(label(el)))
    }
    return { text: lines.join('\n'), nodes: lines.length }
  }
  if (command === 'prepare') {
    if (params.action === 'click' && params.trusted === true) {
      return { error: 'Firefox 暂不支持真实鼠标点击（trusted），请改用 Chrome、Edge、Opera 或 Brave' }
    }
    let element
    if (params.action === 'click') {
      if (Number.isInteger(params.nodeId)) {
        element = this?.ownerDocument === document ? this : state.elements.get(params.nodeId)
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
    state.targets.set(targetId, { element, action: params.action, fingerprint: fingerprint(element), expiresAt: Date.now() + 120000 })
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
