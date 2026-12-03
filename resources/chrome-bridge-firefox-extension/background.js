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

let port = null
const tabElements = new Map()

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
  current.onMessage.addListener(message => { void handle(message) })
  current.onDisconnect.addListener(() => {
    port = null
    tabElements.clear()
    setTimeout(connect, 3000)
  })
}

connect()
setInterval(() => connect(), 30000)

async function handle(message) {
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
    case 'tab.navigate': return navigate(params)
    case 'tab.ax': return snapshot(params)
    case 'tab.click': return click(params)
    case 'tab.setValue': return setValue(params)
    case 'tab.info': return tabInfo(params)
    case 'tab.text': return pageText(params)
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
  const tab = await getTab(tabId)
  return { tabId, url: tab.url || '', title: tab.title || '' }
}

async function getTab(tabId) {
  if (!Number.isInteger(tabId)) throw new Error('tabId must be an integer')
  try { return await browser.tabs.get(tabId) } catch { throw new Error('No tab with id ' + tabId) }
}

async function newTab({ url }) {
  const target = typeof url === 'string' && url ? url : undefined
  const tab = await browser.tabs.create({ url: target, active: false })
  return { tabId: tab.id, windowId: tab.windowId, active: Boolean(tab.active), title: tab.title || '', url: tab.url || '' }
}

function waitForComplete(tabId, timeoutMs) {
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
  })
}

async function navigate({ tabId, url }) {
  if (typeof url !== 'string' || !url) throw new Error('url is required')
  await getTab(tabId)
  await browser.tabs.update(tabId, { url })
  const tab = await waitForComplete(tabId, 15000)
  const timedOut = !tab || tab.status !== 'complete'
  return { tabId, url: (tab && tab.url) || url, title: (tab && tab.title) || '', ...(timedOut ? { timeout: true } : {}) }
}

const scripting = browser.scripting

async function inject(tabId, func, args = []) {
  const results = await scripting.executeScript({ target: { tabId }, func, args })
  return results && results[0] ? results[0].result : undefined
}

/** 页面结构提取：在页面上下文里跑，必须是自包含函数。 */
function extractPage() {
  function cssPath(el) {
    if (el.id) return '#' + CSS.escape(el.id)
    const parts = []
    let node = el
    while (node && node.nodeType === 1 && node !== document.body) {
      let part = node.tagName.toLowerCase()
      if (node.parentElement) {
        const siblings = Array.from(node.parentElement.children).filter(child => child.tagName === node.tagName)
        if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')'
      }
      parts.unshift(part)
      node = node.parentElement
    }
    return 'body > ' + parts.join(' > ')
  }
  const lines = []
  const elements = []
  const candidates = document.querySelectorAll('a,button,input,textarea,select,option,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=combobox],[role=textbox],[role=searchbox],h1,h2,h3,h4,h5,h6,li,label')
  let index = 0
  for (const el of candidates) {
    if (index >= 400) break
    const style = getComputedStyle(el)
    // offsetParent 为 null 也会命中 position: fixed 的元素（顶栏/浮层），
    // 改用计算样式 + 尺寸判断，否则吸顶控件会从页面结构里消失。
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue
    const name = String(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.value || el.innerText || el.alt || '')
      .trim().replace(/\s+/g, ' ').slice(0, 100)
    if (!name) continue
    const role = el.getAttribute('role') || el.tagName.toLowerCase()
    const selector = cssPath(el)
    elements.push({ index, role, name, selector })
    lines.push(index + '\t' + role + '\t' + JSON.stringify(name))
    index += 1
  }
  return { title: document.title, url: location.href, text: lines.join('\n'), elements }
}

async function snapshot({ tabId }) {
  const tab = await getTab(tabId)
  const data = await inject(tabId, extractPage)
  if (!data) throw new Error('页面结构读取失败')
  tabElements.set(tabId, data.elements || [])
  return { tabId, title: data.title || tab.title || '', url: data.url || tab.url || '', text: data.text || '', nodes: (data.elements || []).length }
}

function clickInPage(selector, text) {
  const element = selector ? document.querySelector(selector) : null
  if (element) {
    element.scrollIntoView({ block: 'center' })
    element.click()
    return { ok: true, mode: 'selector' }
  }
  const wanted = String(text || '')
  if (!wanted) return { ok: false }
  const candidates = Array.from(document.querySelectorAll('button,a,input,[role=button],[role=link]'))
  const match = candidates.find(node => String(node.innerText || node.value || node.getAttribute('aria-label') || '').trim().includes(wanted))
  if (!match) return { ok: false }
  match.scrollIntoView({ block: 'center' })
  match.click()
  return { ok: true, mode: 'text' }
}

async function click(params) {
  const { tabId, nodeId, text, approved } = params || {}
  await assertAdApproval(tabId, approved)
  await getTab(tabId)
  let elements = tabElements.get(tabId)
  if (!elements || !elements.length) {
    const data = await inject(tabId, extractPage)
    elements = (data && data.elements) || []
    tabElements.set(tabId, elements)
  }
  let target = Number.isInteger(nodeId) ? elements.find(element => element.index === nodeId) : undefined
  if (!target && typeof text === 'string' && text) target = elements.find(element => element.name.includes(text))
  const selector = target ? target.selector : ''
  const result = await inject(tabId, clickInPage, [selector, typeof text === 'string' ? text : ''])
  if (!result || !result.ok) throw new Error('没有找到可点击的元素')
  return { tabId, clicked: { index: target ? target.index : -1, role: target ? target.role : '', name: target ? target.name : text || '', mode: result.mode } }
}

function setValueInPage(selector, placeholder, value) {
  const element = selector
    ? document.querySelector(selector)
    : Array.from(document.querySelectorAll('input, textarea')).find(node => (node.getAttribute('placeholder') || '').includes(String(placeholder || '')))
  if (!element) return { ok: false }
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, String(value || ''))
  element.dispatchEvent(new Event('input', { bubbles: true }))
  element.dispatchEvent(new Event('change', { bubbles: true }))
  return { ok: true, value: element.value }
}

async function setValue(params) {
  const { tabId, selector, placeholder, value, approved } = params || {}
  await assertAdApproval(tabId, approved)
  await getTab(tabId)
  const result = await inject(tabId, setValueInPage, [selector || '', placeholder || '', String(value ?? '')])
  if (!result || !result.ok) throw new Error('没有找到输入框')
  return { tabId, result }
}

function pageTextInPage() {
  return document.body ? document.body.innerText : ''
}

async function pageText({ tabId }) {
  await getTab(tabId)
  const text = await inject(tabId, pageTextInPage)
  return { tabId, text: typeof text === 'string' ? text : '' }
}

async function screenshot({ tabId }) {
  await getTab(tabId)
  const dataUrl = await browser.tabs.captureTab(tabId)
  const data = typeof dataUrl === 'string' && dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : ''
  if (!data) throw new Error('截图失败')
  return { tabId, data }
}
