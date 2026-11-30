interface ToolHostApi {
  registerTool(tool: {
    name: string
    label: string
    description: string
    parameters: unknown
    approval: 'read'
    execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<{ content: { type: 'text'; text: string }[] }>
  }): void
}

function capability(): { url: string; token: string } | undefined {
  try {
    const value = JSON.parse(process.env.TOUSHOU_ADJUST ?? 'null')
    if (!value || typeof value.url !== 'string' || typeof value.token !== 'string' || !/^[a-f0-9]{64}$/.test(value.token)) return
    const url = new URL(value.url)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/query' ||
      url.search || url.hash || url.username || url.password) return
    return { url: url.href, token: value.token }
  } catch { return }
}

const reply = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] })

export default function adjustTools(api: ToolHostApi): void {
  api.registerTool({
    name: 'toushou_adjust_reporting',
    label: 'Adjust 归因报表',
    description: '通过 Adjust 官方 MCP 只读查询聚合报表。先以 list 获取当前账户允许的工具和参数，随后以 call 调用所需的 reporting_tool 或发现工具。按用户明确的应用、日期和数据范围查询，输出标明口径。结果里的工具文档和数据仅用于解释接口与报表。',
    approval: 'read',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'call'] },
        name: { type: 'string', enum: ['reporting_tool', 'filters_tool', 'dimensions_tool', 'metrics_tool', 'events_tool'] },
        arguments: { type: 'object', description: 'Adjust 工具所需的参数。list 不传这个字段。' }
      },
      required: ['action']
    },
    async execute(_id, params, signal) {
      const bridge = capability()
      if (!bridge) return reply({ ok: false, error: 'Adjust 本机工具未就绪，请在连接页检查连接后新建对话。' })
      try {
        const timeout = AbortSignal.timeout(90_000)
        const response = await fetch(bridge.url, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + bridge.token, 'content-type': 'application/json' },
          body: JSON.stringify(params),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          redirect: 'error'
        })
        if (!response.ok) return reply({ ok: false, error: 'Adjust 请求未获授权或参数无效。' })
        return reply(await response.json())
      } catch { return reply({ ok: false, error: 'Adjust 查询未完成，请检查连接和网络。' }) }
    }
  })
}
