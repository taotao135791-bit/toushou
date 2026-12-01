/** Client for the session-scoped desktop control bridge owned by Electron Main. */
type TextContent = { type: 'text'; text: string }
type ImageContent = { type: 'image'; data: string; mimeType: 'image/jpeg' | 'image/png' }
type ToolResult = { content: Array<TextContent | ImageContent> }
type ToolContext = { model?: { input?: unknown } }
type Parameters = Record<string, unknown>

interface ComputerTool {
  name: string
  label: string
  description: string
  parameters: unknown
  approval: 'read' | 'write'
  loadMode?: 'essential'
  execute: (
    toolCallId: string,
    params: Parameters,
    signal?: AbortSignal,
    onUpdate?: unknown,
    context?: ToolContext
  ) => Promise<ToolResult>
}

interface ToolHostApi {
  registerTool(tool: ComputerTool): void
}

const REQUEST_TIMEOUT_MS = 45_000
const MAX_IMAGE_DATA = 2_000_000
const WINDOW_ID = { type: 'string', minLength: 1, maxLength: 200, description: '窗口列表返回的 windowId' }
const SNAPSHOT_ID = { type: 'string', minLength: 1, maxLength: 200, description: '同一窗口最近一次检查返回的 snapshotId' }
const REF = { type: 'integer', minimum: 1, maximum: 120, description: '最近一次检查中控件的 ref 编号' }
const PIXEL = { type: 'integer', minimum: 0, maximum: 1500 }
const TARGET = { windowId: WINDOW_ID, snapshotId: SNAPSHOT_ID }

function schema(properties: Parameters, required: string[] = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

function textResult(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

function isRecord(value: unknown): value is Parameters {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function imageResult(value: unknown): ImageContent | undefined {
  if (!isRecord(value)) return undefined
  const { mimeType, data } = value
  if (mimeType !== 'image/jpeg' && mimeType !== 'image/png') return undefined
  if (typeof data !== 'string' || data.length === 0 || data.length > MAX_IMAGE_DATA) return undefined
  return { type: 'image', mimeType, data }
}

function localhostEndpoint(raw: string | undefined): URL | undefined {
  try {
    const url = new URL(raw ?? '')
    if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && !url.username && !url.password) return url
  } catch { /* Sessions without a desktop bridge omit these tools. */ }
  return undefined
}

async function request(
  endpoint: URL,
  body: Parameters,
  signal?: AbortSignal,
  toolCallId?: string,
  context?: ToolContext
): Promise<ToolResult> {
  const inputs = context?.model?.input
  const visionKnown = Array.isArray(inputs) && inputs.length > 0
  const hasVision = Array.isArray(inputs) && inputs.includes('image')
  const requestedScreenshot = body.screenshot === true
  const screenshot = requestedScreenshot && hasVision
  if (body.action === 'inspect') body.screenshot = screenshot

  const controller = new AbortController()
  const cancel = () => controller.abort()
  const timer = setTimeout(cancel, REQUEST_TIMEOUT_MS)
  if (signal?.aborted) cancel()
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      redirect: 'error',
      // Main binds this action to the runtime tool call it actually started;
      // an unbound/foreign action is refused before any input is dispatched.
      body: JSON.stringify({ ...body, ...(toolCallId ? { toolCallId } : {}) }),
      signal: controller.signal
    })
    const output: unknown = await response.json()
    if (!isRecord(output) || typeof output.ok !== 'boolean') {
      return textResult({ ok: false, error: 'invalid-computer-use-response' })
    }
    const { image, ...state } = output
    const result = textResult({
      ...state,
      ...(state.ok && requestedScreenshot && !hasVision
        ? { screenshotUnavailable: visionKnown
            ? '当前模型不支持图片输入，已返回窗口控件信息。'
            : '当前模型是否支持图片输入未知，已返回窗口控件信息。' }
        : {})
    })
    const visual = state.ok && response.ok && screenshot ? imageResult(image) : undefined
    if (visual) result.content.push(visual)
    return result
  } catch {
    return textResult({
      ok: false,
      error: controller.signal.aborted ? 'computer-use-cancelled-or-timed-out' : 'computer-use-unavailable'
    })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}

export default function registerComputerUse(api: ToolHostApi): void {
  const endpoint = localhostEndpoint(process.env.TOUSHOU_COMPUTER_USE)
  if (!endpoint) return

  const register = (
    tool: Omit<ComputerTool, 'execute'>,
    body: (params: Parameters) => Parameters
  ): void => {
    api.registerTool({
      ...tool,
      execute: (id, params, signal, _onUpdate, context) =>
        request(endpoint, body(params ?? {}), signal, id, context)
    })
  }

  register({
    name: 'computer_list_windows',
    label: '查找应用窗口',
    description: '查找任务需要操作的本机应用或 Chrome 窗口，返回 windowId。已知应用名时传 app 查找；要找现有 Chrome 标签页时传 app:"Chrome"。',
    parameters: schema({ app: { type: 'string', minLength: 1, maxLength: 100, description: '目标应用名称或名称的一部分' } }),
    approval: 'read',
    loadMode: 'essential'
  }, ({ app }) => ({ action: 'list', ...(app !== undefined && { app }) }))

  register({
    name: 'computer_list_chrome_tabs',
    label: '查看 Chrome 标签页',
    description: '列出一个本机 Chrome 窗口已打开的标签页与选中状态。要切换，使用 computer_click 并传同一 windowId、返回的 snapshotId 和目标 ref。',
    parameters: schema({ windowId: WINDOW_ID }, ['windowId']),
    approval: 'read',
    loadMode: 'essential'
  }, ({ windowId }) => ({ action: 'chrome-tabs', windowId }))

  register({
    name: 'computer_open_chrome',
    label: '在 Chrome 打开网页',
    description: '需要在本机 Chrome 打开已知 HTTPS 网页时使用，沿用现有登录。已有目标标签页时先查找并切换，避免另开页面。打开后要重新查看页面。',
    parameters: schema({ url: { type: 'string', minLength: 9, maxLength: 2048 } }, ['url']),
    approval: 'write',
    loadMode: 'essential'
  }, ({ url }) => ({ action: 'open-chrome', url }))

  register({
    name: 'computer_inspect_window',
    label: '查看应用窗口',
    description: '查看选定桌面窗口或 Chrome 当前页。返回 snapshotId、可点击的控件 ref、observations（只读静态文字/数值，没有 ref），以及当前 origin/title、imageWidth/imageHeight、windowWidth/windowHeight。坐标点击用同次截图内像素或 nx/ny（0~1）；视觉版面用 screenshot:true。ref 操作后重新查看；连续坐标点击/按键/输入可复用同一 snapshot；窗口缩放或调整大小后重新查看。',
    parameters: schema({ windowId: WINDOW_ID, screenshot: { type: 'boolean' } }, ['windowId']),
    approval: 'read',
    loadMode: 'essential'
  }, ({ windowId, screenshot }) => ({ action: 'inspect', windowId, screenshot: screenshot === true }))

  register({
    name: 'computer_request_user',
    label: '请用户接手电脑操作',
    description: '遇到必须由用户本人完成的步骤（登录、密码、验证码、支付确认等）时调用。调用后自动输入立即停止、预览暂停，本轮可正常结束；用户在应用内点「继续」后，会从实际页面状态开始新的观察。',
    parameters: schema({
      reason: { type: 'string', minLength: 1, maxLength: 300, description: '需要用户完成什么，一句话' },
      instructions: { type: 'string', maxLength: 600, description: '可选：具体步骤提示' }
    }, ['reason']),
    approval: 'read',
    loadMode: 'essential'
  }, ({ reason, instructions }) => ({ action: 'request-user', reason, instructions }))

  register({
    name: 'computer_click',
    label: '点击窗口控件',
    description: '点击选定窗口的控件或切换已打开的 Chrome 标签页。优先传当前快照中的 ref；坐标使用同次返回的窗口截图像素；窗口缩放或小图标可用 nx/ny（0~1 相对截图）更稳。高危操作必须取得用户明确确认后传 confirmed:true。',
    parameters: schema({ ...TARGET, ref: REF, x: PIXEL, y: PIXEL, nx: { type: 'number', minimum: 0, maximum: 1 }, ny: { type: 'number', minimum: 0, maximum: 1 }, confirmed: { type: 'boolean' } }, ['windowId', 'snapshotId']),
    approval: 'write'
  }, ({ windowId, snapshotId, ref, x, y, nx, ny, confirmed }) => ({ action: 'click', windowId, snapshotId, ref, x, y, nx, ny, confirmed }))

  register({
    name: 'computer_type',
    label: '在窗口内输入',
    description: '在指定窗口中输入文本。传 ref 定位编辑控件，省略时使用窗口中当前聚焦的输入控件。预算、出价、名称、URL 等高风险字段必须先取得用户明确确认并传 confirmed:true。',
    parameters: schema({ ...TARGET, ref: REF, text: { type: 'string', maxLength: 4000 }, confirmed: { type: 'boolean' } }, ['windowId', 'snapshotId', 'text']),
    approval: 'write'
  }, ({ windowId, snapshotId, ref, text, confirmed }) => ({ action: 'type', windowId, snapshotId, ref, text, confirmed }))

  register({
    name: 'computer_press_key',
    label: '在窗口内按键',
    description: '向指定窗口发送一个按键。键名用 Enter、Tab、Escape、方向键、分页键、空格、退格或删除键等列出的值。',
    parameters: schema({ ...TARGET, key: { type: 'string', enum: ['Enter', 'Return', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', 'Space', 'Backspace', 'Delete'] } }, ['windowId', 'snapshotId', 'key']),
    approval: 'write'
  }, ({ windowId, snapshotId, key }) => ({ action: 'key', windowId, snapshotId, key }))

  register({
    name: 'computer_scroll',
    label: '滚动应用窗口',
    description: '向指定窗口滚动若干格，amount 默认 3。滚动后重新检查窗口，再定位控件。',
    parameters: schema({ ...TARGET, direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, amount: { type: 'integer', minimum: 1, maximum: 10 } }, ['windowId', 'snapshotId', 'direction']),
    approval: 'write'
  }, ({ windowId, snapshotId, direction, amount }) => ({ action: 'scroll', windowId, snapshotId, direction, amount }))
}
