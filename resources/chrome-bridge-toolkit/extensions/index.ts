/**
 * 投手 浏览器桥接工具。只调用 Main 拥有的回环桥（TOUSHOU_CHROME_BRIDGE）：
 * 浏览器动作全部由 Main 经原生消息主机转给用户浏览器里的扩展执行，
 * 工具层拿不到管道本身，也看不到别的会话的连接。
 *
 * 多浏览器：扩展连接时会带浏览器标识（chrome/edge/opera/brave/vivaldi/firefox）。
 * 只连了一个浏览器时可以省略 browser；连了多个时必须指定，
 * 先用 toushou_bridge_browsers 查看。
 *
 * 后台语义：操作通过扩展的调试协议在标签页里执行，不抢窗口焦点；
 * 用户仍可以随时手动接管同一个标签页。
 */

interface ToolHostApi {
  registerTool(tool: {
    name: string
    label: string
    description: string
    parameters: unknown
    approval?: 'read' | 'write' | 'exec'
    /** OMP 默认把扩展工具当 discoverable（只能经 eval 间接调用），桥上必须让模型直接调用才能通过调用绑定。 */
    loadMode?: 'essential'
    execute: (toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<{ content: Array<{ type: 'text'; text: string }> }>
  }): void
}

const bridge = process.env.TOUSHOU_CHROME_BRIDGE
const tabIdSchema = { type: 'integer', minimum: 1, description: 'toushou_bridge_tabs 返回的标签页 id' }
const browserSchema = {
  type: 'string',
  enum: ['chrome', 'edge', 'opera', 'brave', 'vivaldi', 'firefox'],
  description: '已连接的浏览器标识。只有一个浏览器连接时可省略；多个连接时先用 toushou_bridge_browsers 查看再指定。'
}

async function call(toolCallId: string, action: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<string> {
  if (!bridge) return JSON.stringify({ ok: false, error: '浏览器桥接只在投手桌面端内可用' })
  if (signal?.aborted) return JSON.stringify({ ok: false, error: 'cancelled' })
  try {
    const response = await fetch(bridge, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      redirect: 'error',
      body: JSON.stringify({ action, toolCallId, ...params }),
      signal
    })
    return JSON.stringify(await response.json())
  } catch {
    return JSON.stringify({ ok: false, error: '浏览器桥接暂时不可用' })
  }
}

function text(value: string) {
  return { content: [{ type: 'text' as const, text: value }] }
}

function withBrowser(params: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { ...extra, ...(typeof params.browser === 'string' && params.browser ? { browser: params.browser } : {}) }
}

export default function chromeBridgeTools(api: ToolHostApi): void {
  api.registerTool({
    name: 'toushou_bridge_status',
    label: '浏览器桥接状态',
    description: '检查投手连上了哪些浏览器（扩展 + 原生消息），以及每个浏览器的标识。连接断开时先让用户打开浏览器或检查扩展，不要自己改用别的浏览器工具。',
    parameters: { type: 'object', properties: {} },
    approval: 'read', loadMode: 'essential',
    execute: async (toolCallId, _params, signal) => text(await call(toolCallId, 'status', {}, signal))
  })

  api.registerTool({
    name: 'toushou_bridge_browsers',
    label: '已连接的浏览器',
    description: '列出当前已连接的浏览器（chrome / edge / opera / brave / vivaldi / firefox）。连接了多个浏览器时，后续工具需要用 browser 参数指定目标。',
    parameters: { type: 'object', properties: {} },
    approval: 'read', loadMode: 'essential',
    execute: async (toolCallId, _params, signal) => text(await call(toolCallId, 'browsers', {}, signal))
  })

  api.registerTool({
    name: 'toushou_bridge_tabs',
    label: '浏览器标签页',
    description: '列出指定浏览器里当前打开的标签页（id、标题、URL）。需要操作已登录网站时，先列标签页找到目标；不要凭空猜 URL 或标签 id。',
    parameters: { type: 'object', properties: { browser: browserSchema } },
    approval: 'read', loadMode: 'essential',
    execute: async (toolCallId, params, signal) => text(await call(toolCallId, 'tabs', withBrowser(params), signal))
  })

  api.registerTool({
    name: 'toushou_bridge_open',
    label: '后台打开网页',
    description: '在指定浏览器里新开一个后台标签页（不抢焦点）并返回 tabId。后续读页面、点击都用这个 tabId。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http/https 地址' },
        browser: browserSchema
      },
      required: ['url']
    },
    approval: 'write', loadMode: 'essential',
    execute: async (toolCallId, params, signal) => text(await call(toolCallId, 'new_tab', withBrowser(params, { url: params.url }), signal))
  })

  api.registerTool({
    name: 'toushou_bridge_read',
    label: '读取网页',
    description:
      '读取指定标签页的可访问性树（带元素编号），这是理解页面结构的主要方式。' +
      '返回内容含标题、URL 和「编号 角色 名称」列表；点击时用编号或可见文本。' +
      '每次点击/输入/滚动之后重新读取，不要复用旧的编号。需要视觉确认时再用截图。',
    parameters: { type: 'object', properties: { tabId: tabIdSchema, browser: browserSchema }, required: ['tabId'] },
    approval: 'read', loadMode: 'essential',
    execute: async (toolCallId, params, signal) => text(await call(toolCallId, 'read', withBrowser(params, { tabId: params.tabId }), signal))
  })

  api.registerTool({
    name: 'toushou_bridge_click',
    label: '点击网页元素',
    description:
      '在指定标签页里点击一个元素：优先按读取结果里的元素编号（nodeId），也可以按可见文本匹配按钮/链接。' +
      '默认使用合成 DOM 点击，后台标签页也能工作；画布/表格页面（Google Sheets 网格、菜单等）需要传 trusted: true：' +
      '向元素中心发送真实鼠标事件（焦点仿真，不切换标签页）。点击后重新读取页面确认结果。' +
      '提交表单、发送消息、支付、删除等外部副作用较大的动作，先向用户确认。' +
      '广告平台页面（Facebook/Google/TikTok Ads）上的点击属于广告账户操作，桥接层会强制要求用户连续确认三次；' +
      '不要尝试绕过或用其它工具完成同类操作。',
    parameters: {
      type: 'object',
      properties: {
        tabId: tabIdSchema,
        nodeId: { type: 'integer', minimum: 0, description: '读取结果里的元素编号' },
        text: { type: 'string', maxLength: 200, description: '可见文本（与 nodeId 二选一）' },
        trusted: { type: 'boolean', description: '画布/表格页面需要真实鼠标事件时传 true；普通按钮留空（DOM 点击，可后台）' },
        browser: browserSchema
      },
      required: ['tabId']
    },
    approval: 'write', loadMode: 'essential',
    execute: async (toolCallId, params, signal) => text(await call(toolCallId, 'click', withBrowser(params, { tabId: params.tabId, nodeId: params.nodeId, text: params.text, trusted: params.trusted }), signal))
  })

  api.registerTool({
    name: 'toushou_bridge_type',
    label: '填写网页输入框',
    description:
      '给指定标签页里的输入框写值。用 CSS 选择器（selector）或占位符（placeholder）定位；写入后触发 input/change 事件，' +
      '输入事件可能被页面监听。向外部提供数据或提交前按高风险动作规则向用户确认。' +
      '广告平台页面上的输入属于广告账户操作，桥接层会强制要求用户连续确认三次；不要尝试绕过。',
    parameters: {
      type: 'object',
      properties: {
        tabId: tabIdSchema,
        selector: { type: 'string', maxLength: 300, description: 'CSS 选择器' },
        placeholder: { type: 'string', maxLength: 120, description: '输入框占位符（与 selector 二选一）' },
        value: { type: 'string', description: '要写入的文本' },
        browser: browserSchema
      },
      required: ['tabId', 'value']
    },
    approval: 'write', loadMode: 'essential',
    execute: async (toolCallId, params, signal) => text(await call(toolCallId, 'type', withBrowser(params, { tabId: params.tabId, selector: params.selector, placeholder: params.placeholder, value: params.value }), signal))
  })

  api.registerTool({
    name: 'toushou_bridge_key',
    label: '按下键盘按键',
    description:
      '向指定标签页当前获得焦点的元素发送真实键盘事件（CDP），适合普通输入框和 Google Sheets 这类画布界面：' +
      '先 click（画布页面传 trusted: true）让目标获得焦点，再按键。通过焦点仿真在后台标签页生效，不抢窗口焦点。' +
      '支持 Enter、Tab、Escape、Backspace、Delete、方向键（ArrowUp/ArrowDown/ArrowLeft/ArrowRight）、' +
      'Home/End/PageUp/PageDown、Space，以及单个字母或数字；组合键用 modifiers（如 Ctrl+V、Ctrl+A、Shift+Tab），count 可重复（如方向键 ×N）。' +
      '广告平台页面上的按键属于广告账户操作，桥接层会强制要求连续确认三次。',
    parameters: {
      type: 'object',
      properties: {
        tabId: tabIdSchema,
        key: { type: 'string', maxLength: 20, description: 'Enter/Tab/Escape/Backspace/Delete/ArrowUp/ArrowDown/ArrowLeft/ArrowRight/Home/End/PageUp/PageDown/Space，或单个字母/数字' },
        modifiers: { type: 'array', maxItems: 4, items: { type: 'string', enum: ['Ctrl', 'Shift', 'Alt', 'Meta'] }, description: '组合键修饰符' },
        count: { type: 'integer', minimum: 1, maximum: 50, description: '重复次数，默认 1' },
        browser: browserSchema
      },
      required: ['tabId', 'key']
    },
    approval: 'write', loadMode: 'essential',
    execute: async (toolCallId, params, signal) => text(await call(toolCallId, 'key', withBrowser(params, {
      tabId: params.tabId, key: params.key, modifiers: params.modifiers, count: params.count
    }), signal))
  })

  api.registerTool({
    name: 'toushou_bridge_paste',
    label: '粘贴文本',
    description:
      '把一段文本写入系统剪贴板，并在指定标签页当前获得焦点处发送真实 Ctrl+V 粘贴（1 秒后恢复原剪贴板内容）。' +
      '适合 Google Sheets 等画布表格（焦点仿真，不切换标签页）：先 click(trusted: true) 目标或名称框让它获得焦点，再 paste；' +
      'TSV（制表符分隔多列、换行分隔多行）可一次写入整块单元格。广告平台页面上的粘贴属于广告账户操作，桥接层会强制要求连续确认三次。',
    parameters: {
      type: 'object',
      properties: {
        tabId: tabIdSchema,
        text: { type: 'string', maxLength: 200000, description: '要粘贴的文本（可包含制表符和换行）' },
        browser: browserSchema
      },
      required: ['tabId', 'text']
    },
    approval: 'write', loadMode: 'essential',
    execute: async (toolCallId, params, signal) => text(await call(toolCallId, 'paste', withBrowser(params, {
      tabId: params.tabId, text: params.text
    }), signal))
  })

  api.registerTool({
    name: 'toushou_bridge_navigate',
    label: '导航标签页',
    description: '把指定标签页导航到新的 http/https 地址并等待页面加载完成。已有同名页面时不要重复导航（会丢用户填到一半的内容）。',
    parameters: {
      type: 'object',
      properties: {
        tabId: tabIdSchema,
        url: { type: 'string', description: 'http/https 地址' },
        browser: browserSchema
      },
      required: ['tabId', 'url']
    },
    approval: 'write', loadMode: 'essential',
    execute: async (toolCallId, params, signal) => text(await call(toolCallId, 'navigate', withBrowser(params, { tabId: params.tabId, url: params.url }), signal))
  })

  api.registerTool({
    name: 'toushou_bridge_screenshot',
    label: '网页截图',
    description: '截取指定标签页的可见区域，保存为本地 PNG 并返回文件路径。只在需要视觉确认时使用。截图包含原始画面，每次需要用户确认。',
    parameters: { type: 'object', properties: { tabId: tabIdSchema, browser: browserSchema }, required: ['tabId'] },
    approval: 'read', loadMode: 'essential',
    execute: async (toolCallId, params, signal) => text(await call(toolCallId, 'screenshot', withBrowser(params, { tabId: params.tabId }), signal))
  })
}
