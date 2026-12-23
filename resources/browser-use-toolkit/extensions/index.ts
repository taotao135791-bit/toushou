/**
 * toushou-browser-use — tools that drive the 投手 in-app browser panel.
 *
 * The GUI starts a loopback-only HTTP bridge and hands its address (with the
 * session token in the path) to the runtime via the TOUSHOU_BROWSER_USE env
 * var — the same delivery pattern as the approval extension's config. Every
 * tool call maps to one whitelisted bridge action; the GUI executes it on
 * the panel's WebContents and returns JSON. This module never runs page
 * scripts itself, and the bridge never accepts script source either.
 *
 * Reading strategy (see skills/browser-use/SKILL.md): DOM snapshot first,
 * screenshot only when text cannot answer the question.
 */

interface BridgeResult {
  ok: boolean
  error?: string
  url?: string
  title?: string
  text?: string
  reading?: unknown
  verified?: boolean
  readings?: unknown[]
  elements?: Array<{
    ref: number
    tag: string
    type?: string
    text?: string
    value?: string
  }>
  imagePath?: string
  image?: { data?: unknown; mimeType?: unknown }
  truncated?: boolean
  snapshotId?: string
  tabId?: number
  observedAt?: number
}

const BRIDGE = process.env.TOUSHOU_BROWSER_USE

function serializeResult(result: BridgeResult): string {
  const { image: _image, ...metadata } = result
  const projected: BridgeResult = {
    ...metadata,
    ...(typeof result.text === 'string' && result.text.length > 12_000
      ? { text: `${result.text.slice(0, 11_999)}…`, truncated: true }
      : {}),
    ...(result.elements ? { elements: result.elements.slice(0, 80) } : {}),
    ...(result.readings
      ? {
          readings: result.readings.slice(0, 8).map((reading) => {
            if (!reading || typeof reading !== 'object') return reading
            const value = reading as Record<string, unknown>
            return {
              ...value,
              ...(Array.isArray(value.rows)
                ? { rows: value.rows.slice(0, 24), ...(value.rows.length > 24 ? { truncated: true } : {}) }
                : {})
            }
          })
        }
      : {})
  }
  let text = JSON.stringify(projected)
  if (new TextEncoder().encode(text).byteLength <= 24_000) return text
  const fallback: Record<string, unknown> = {
    ok: projected.ok,
    truncated: true,
    truncation: { reason: 'transport-byte-limit' }
  }
  if (projected.error) fallback.error = projected.error
  if (projected.url) fallback.url = projected.url
  if (projected.title) fallback.title = projected.title
  text = JSON.stringify(fallback)
  return new TextEncoder().encode(text).byteLength <= 24_000
    ? text
    : JSON.stringify({ ok: false, truncated: true, error: 'result-too-large' })
}

async function request(body: Record<string, unknown>, signal?: AbortSignal): Promise<BridgeResult> {
  if (!BRIDGE) {
    return {
      ok: false,
      error: 'browser-use bridge unavailable: these tools only work inside the 投手 desktop app'
    }
  }
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  const timeout = setTimeout(onAbort, 20_000)
  if (signal?.aborted) onAbort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const res = await fetch(BRIDGE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      redirect: 'error',
      body: JSON.stringify(body),
      signal: controller.signal
    })
    return (await res.json()) as BridgeResult
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', onAbort)
  }
}

async function call(body: Record<string, unknown>, signal?: AbortSignal, toolCallId?: string): Promise<string> {
  // The bridge binds every action to the runtime tool call that started it.
  return serializeResult(await request({ ...body, ...(toolCallId ? { toolCallId } : {}) }, signal))
}

type ToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: 'image/jpeg' }
type ToolContext = { model?: { input?: unknown } }

interface ToolDef {
  name: string
  label: string
  description: string
  parameters: unknown
  approval?: 'read' | 'write' | 'exec'
  /** OMP 默认把扩展工具挂成 bash 动态命令；HTTP 桥的调用绑定要求直接工具调用。 */
  loadMode?: 'essential'
  execute: (params: Record<string, unknown>, signal?: AbortSignal, toolCallId?: string) => Promise<string>
}

interface ToolHostApi {
  registerTool(tool: {
    name: string
    label: string
    description: string
    parameters: unknown
    approval?: 'read' | 'write' | 'exec'
    loadMode?: 'essential'
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx?: ToolContext
    ) => Promise<{ content: ToolContent[] }>
  }): void
}

function tool(def: ToolDef): Parameters<ToolHostApi['registerTool']>[0] {
  return {
    name: def.name,
    label: def.label,
    description: def.description,
    parameters: def.parameters,
    approval: def.approval,
    loadMode: def.loadMode ?? 'essential',
    execute: async (toolCallId, params, signal) => ({
      content: [{ type: 'text', text: await def.execute(params ?? {}, signal, toolCallId) }]
    })
  }
}

function str(params: Record<string, unknown>, key: string): string {
  const value = params[key]
  return typeof value === 'string' ? value : ''
}

function num(params: Record<string, unknown>, key: string, fallback: number): number {
  const value = params[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export default function browserUseTools(api: ToolHostApi): void {
  api.registerTool(
    tool({
      name: 'browser_navigate',
      label: 'Browser Navigate',
      description:
        '在投手内置浏览器中打开一个 http(s) 网址并等待加载。返回最终 URL 和页面标题。这是浏览器操作的第一步。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          takeover: { type: 'boolean', description: '面板被其他会话占用时传 true 接管（仅 navigate 支持）' }
        },
        required: ['url']
      },
      approval: 'read',
      execute: (p, signal, id) =>
        call({
          action: 'navigate',
          url: str(p, 'url'),
          ...(p.takeover === true ? { takeover: true } : {})
        }, signal, id)
    })
  )

  api.registerTool(
    tool({
      name: 'browser_snapshot',
      label: 'Browser Snapshot',
      description:
        '读取当前页面的源码快照（优先使用这个，不要急着截图）：返回页面正文文本、可交互元素列表，以及 snapshotId/tabId/observedAt。每个元素带 ref；click/type 必须使用同一快照的 snapshotId，页面变化后先重新 snapshot。',
      parameters: { type: 'object', properties: {} },
      approval: 'read',
      execute: (_p, signal, id) => call({ action: 'snapshot' }, signal, id)
    })
  )

  // Legacy Facebook report/history tools are suspended. Main retains local history.

  api.registerTool(
    tool({
      name: 'browser_click',
      label: 'Browser Click',
      description:
        '用真实鼠标事件点击快照中某个 ref 编号的元素（链接/按钮等）。点击后返回新页面的 URL 与标题。',
      parameters: { type: 'object', properties: { ref: { type: 'number' }, snapshotId: { type: 'string' } }, required: ['ref', 'snapshotId'] },
      approval: 'write',
      execute: (p, signal, id) =>
        call({ action: 'click', ref: num(p, 'ref', 0), snapshotId: str(p, 'snapshotId') }, signal, id)
    })
  )

  api.registerTool(
    tool({
      name: 'browser_type',
      label: 'Browser Type',
      description:
        '向某个 ref 编号的输入框输入文本（会先聚焦并选中已有内容），可选 submit=true 在输入后按回车提交。用于搜索框、表单字段。',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'number' },
          snapshotId: { type: 'string' },
          text: { type: 'string' },
          submit: { type: 'boolean' }
        },
        required: ['ref', 'text', 'snapshotId']
      },
      approval: 'write',
      execute: (p, signal, id) =>
        call({ action: 'type', ref: num(p, 'ref', 0), text: str(p, 'text'), submit: p.submit === true, snapshotId: str(p, 'snapshotId') }, signal, id)
    })
  )

  api.registerTool(
    tool({
      name: 'browser_scroll',
      label: 'Browser Scroll',
      description:
        '滚动当前页面（direction: up 或 down，amount 为像素，默认 600）。滚动后内容变化需要重新 snapshot。',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['up', 'down'] },
          amount: { type: 'number' }
        },
        required: ['direction']
      },
      approval: 'read',
      execute: (p, signal, id) =>
        call({
          action: 'scroll',
          direction: str(p, 'direction') === 'up' ? 'up' : 'down',
          amount: num(p, 'amount', 600)
        }, signal, id)
    })
  )

  api.registerTool({
    name: 'browser_screenshot',
    label: 'Browser Screenshot',
    description: '截取当前网页并保存预览。支持图片输入的模型可直接查看返回图片。仅在源码快照无法判断视觉版面或画布内容时使用。',
    parameters: { type: 'object', properties: {} },
    approval: 'read',
    execute: async (_id, _params, signal, _update, ctx) => {
      const toolCallId = _id
      const inputs = ctx?.model?.input
      const visionKnown = Array.isArray(inputs) && inputs.length > 0
      const includeImage = Array.isArray(inputs) && inputs.includes('image')
      const result = await request({ action: 'screenshot', ...(includeImage ? { includeImage: true } : {}), ...(toolCallId ? { toolCallId } : {}) }, signal)
      const content: ToolContent[] = [{ type: 'text', text: serializeResult(result) }]
      const visual = result.image
      if (includeImage && result.ok && visual?.mimeType === 'image/jpeg' &&
          typeof visual.data === 'string' && visual.data.length > 0 && visual.data.length <= 2_000_000) {
        content.push({ type: 'image', mimeType: visual.mimeType, data: visual.data })
      } else if (result.ok) {
        content.push({
          type: 'text',
          text: includeImage
            ? '截图已保存，但图片未能返回给当前模型。'
            : visionKnown
              ? '当前模型不支持图片输入。可读取页面结构，或换用支持视觉的模型查看截图。'
              : '当前模型是否支持图片输入未知。可读取页面结构，或换用支持视觉的模型查看截图。'
        })
      }
      return { content }
    }
  })

  api.registerTool(
    tool({
      name: 'browser_back',
      label: 'Browser Back',
      description: '浏览器后退一步。',
      parameters: { type: 'object', properties: {} },
      approval: 'read',
      execute: (_p, signal, id) => call({ action: 'back' }, signal, id)
    })
  )

  api.registerTool(
    tool({
      name: 'browser_forward',
      label: 'Browser Forward',
      description: '浏览器前进一步。',
      parameters: { type: 'object', properties: {} },
      approval: 'read',
      execute: (_p, signal, id) => call({ action: 'forward' }, signal, id)
    })
  )

  api.registerTool(
    tool({
      name: 'browser_wait',
      label: 'Browser Wait',
      description: '等待指定毫秒（最多 5000）让页面完成动态加载，然后返回当前 URL。',
      parameters: { type: 'object', properties: { ms: { type: 'number' } } },
      approval: 'read',
      execute: (p, signal, id) => call({ action: 'wait', ms: num(p, 'ms', 1000) }, signal, id)
    })
  )
}
