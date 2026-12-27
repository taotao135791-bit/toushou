/**
 * Toushou boards tools. This package only calls the Main-owned loopback
 * bridge; board storage never leaves the app. Boards are the LOCAL canvas:
 * the agent may list, inspect, create and reshape them directly and report
 * back. The ad platforms themselves stay strictly read-only — no tool here
 * can adjust, create or delete actual ad content, ever.
 */
interface ToolHostApi {
  registerTool(tool: {
    name: string
    label: string
    description: string
    parameters: unknown
    approval?: 'read' | 'write' | 'exec'
    loadMode?: 'essential'
    execute: (toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<{ content: Array<{ type: 'text'; text: string }> }>
  }): void
}

const bridge = process.env.TOUSHOU_BOARDS

async function call(params: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  if (!bridge) return JSON.stringify({ ok: false, error: '看板工具只在投手桌面端内可用' })
  try {
    const response = await fetch(bridge, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal
    })
    // Main already returns bounded JSON with explicit truncation metadata;
    // slicing here would corrupt JSON and hide a large account scope.
    return JSON.stringify(await response.json())
  } catch {
    return JSON.stringify({ ok: false, error: '看板工具暂时不可用' })
  }
}

const WIDGET_TYPES = [
  'clock', 'note', 'counter', 'fb-reading', 'fb-reading-summary', 'fb-report-reading',
  'google-report-reading', 'tt-reading', 'meta-reading', 'reading-module', 'gauge', 'chart-line', 'chart-bar', 'table', 'funnel', 'analysis', 'todo', 'link', 'file'
]

const TEMPLATES = ['meta', 'tiktok', 'tiktok-af', 'fb-daily-v2', 'ads', 'daily', 'blank']
const GRANULARITIES = ['account', 'campaign', 'adgroup', 'ad', 'creative']
const BOARD_ID = { type: 'string', minLength: 1, maxLength: 100 }
const BOARD_IDS = { type: 'array', minItems: 1, maxItems: 50, uniqueItems: true, items: BOARD_ID }

const BUILD_ID = { type: 'string', description: 'board_build_begin返回的本次buildId；新建和编辑草稿期间每次读写必须携带，不能复用旧轮次ID' }
const HEX_COLOR = { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' }
const CANVAS_STYLE = { type: 'object', properties: { background: HEX_COLOR, grid: { type: 'string', enum: ['none', 'dots', 'lines'] } }, additionalProperties: false }
const WIDGET_STYLE = {
  type: 'object',
  properties: {
    accent: HEX_COLOR, surface: HEX_COLOR, text: HEX_COLOR, border: HEX_COLOR,
    radius: { type: 'integer', minimum: 0, maximum: 32 }, padding: { type: 'integer', minimum: 6, maximum: 32 },
    titleAlign: { type: 'string', enum: ['left', 'center', 'right'] }, shadow: { type: 'string', enum: ['none', 'soft', 'strong'] }
  },
  additionalProperties: false
}
const GRID_FIELDS = { x: { type: 'integer', minimum: 0, maximum: 11 }, y: { type: 'integer', minimum: 0 }, w: { type: 'integer', minimum: 1, maximum: 12 }, h: { type: 'integer', minimum: 1, maximum: 20 } }
const FULL_LAYOUT = { type: 'object', properties: GRID_FIELDS, required: ['x', 'y', 'w', 'h'], additionalProperties: false }
const MASTER_SCOPE = {
  type: 'object',
  properties: { range: { type: 'string', enum: ['yesterday', 'today', 'last3', 'last7', 'last30'] }, metrics: { type: 'array', minItems: 1, maxItems: 6, uniqueItems: true, items: { type: 'string', enum: ['spend', 'cpi', 'cpm', 'ctr', 'cpa', 'balance'] } } },
  required: ['range', 'metrics'], additionalProperties: false
}
const DATE_SCOPE = {
  anyOf: [
    { type: 'object', properties: { mode: { const: 'inherit' } }, required: ['mode'], additionalProperties: false },
    { type: 'object', properties: { mode: { const: 'lookback' }, days: { type: 'integer', minimum: 1, maximum: 30 }, anchor: { const: 'reportEnd' } }, required: ['mode', 'days', 'anchor'], additionalProperties: false },
    { type: 'object', properties: { mode: { const: 'absolute' }, start: { type: 'string', format: 'date' }, end: { type: 'string', format: 'date' } }, required: ['mode', 'start', 'end'], additionalProperties: false }
  ],
  description: '模块日期：省略或inherit跟随报表；lookback以报表截止日向前取days天；absolute固定历史日期且仍可刷新。昨日日报中的七日趋势用lookback/days:7/anchor:reportEnd，不改变日报主范围。'
}

/** 标准看板模板，仅在用户明确要求时选择。 */
const TEMPLATE_HELP = {
  meta: 'Meta Ads 原生读数：meta-reading 经 Main 调用只读 MCP，选择已授权账户、随总控切换日期、刷新并联动指标及每日趋势。',
  tiktok: 'TikTok 常用起点：媒体指标、按日趋势、分活动对比和 TT 读数模块；指标和图表绑定「TikTok 报表」。可按任务调整组合与顺序，日期沿用总控。',
  'tiktok-af': 'TikTok+AF 标配：TT 读数、TikTok 趋势与 AF 安装、日活、次留。提供 afPrefix（产品/市场短名）与已核实的 afScope；本轮同应用、TikTok 归因、地区和日期口径的数据会在验收前自动绑定。应用或次留事件无法确认时保留已核实的数据，明确哪些指标缺失。',
  'fb-daily-v2': 'FB 投放日报：按产品关联已保存报表，自动获取并核验报表读数。',
  ads: '海外广告投放（占位演示数据）：KPI 行 + 趋势 + 渠道对比 + 预算 + 清单。',
  daily: '日常通用：时钟 + 便签 + 待办。',
  blank: '空白看板。'
}

export default function boardsTools(api: ToolHostApi): void {
  for (const operation of [
    { action: 'board_edit_targets', label: '选择要编辑的看板', approval: 'read' as const, description: '在现有看板上继续编辑时，先用此工具确认本轮目标，再开始草稿或取数。用户说“把转化趋势放首屏”“给这个业务的日报加复盘便签”等延续请求，也按编辑处理。先用toushou_boards_list了解已保存的看板；如能从本轮话语和会话上下文识别相关看板，用candidateBoardIds标注候选。应用可识别用户明确指定的单一看板；目标有歧义时由用户在应用中勾选一个或多个。只使用返回的targetBoardIds；用户取消或无法确认目标时停止本轮编辑。', properties: { candidateBoardIds: { ...BOARD_IDS, description: '可选。已保存且与本轮业务有关的看板ID，用于提示候选；省略则由应用展示现有看板' } }, required: [] as string[] },
    { action: 'board_build_begin', label: '准备看板', approval: 'read' as const, description: '创建本次私有草稿，应用依据真实用户消息冻结要求。编辑已有看板时先调用toushou_board_edit_targets，使用返回的全部targetBoardIds或省略两项沿用该选择；逐块用board_get(buildId,boardId)读回结构再增量修改。每块板保留自己的ID、布局、未指定的模块及日期、数据绑定；只需要改外观或已有绑定可满足时无需重新取数。新建看板省略目标参数。草稿不会出现在正式看板列表；只读查询无需草稿。返回board-build-request-required时不要原样重试：当前用户消息是问句或只读请求，按hint向用户要一条明确的建板/改板指令，等新消息到达后再调用。', properties: { targetBoardId: { ...BOARD_ID, description: '单选兼容参数；与targetBoardIds二选一' }, targetBoardIds: { ...BOARD_IDS, description: '编辑时传应用确认为本轮目标的完整集合；也可直接省略以沿用确认结果' } }, required: [] as string[] },
    { action: 'board_build_status', label: '查看看板进度', approval: 'read' as const, description: '查看本次看板草稿、冻结的用户要求与数据缺口。不能通过修改check参数降低本次要求。', properties: { buildId: { type: 'string' } }, required: [] as string[] },
    { action: 'board_build_preflight', label: '核对看板数据', approval: 'read' as const, description: '按应用保存的原始任务要求核对本次草稿与数据证据，返回各目标的缺口。确认需要的粒度、ID、指标、日期历史及来源绑定；活动级数据不能代替素材或广告级。接口能力与当前缓存列分开核对，未通过时补齐实际缺口。部分来源确实不可用时，保留所有已核对读数和明确的缺项，尝试带allowPartial提交。', properties: { buildId: { type: 'string' } }, required: ['buildId'] },
    { action: 'board_build_commit', label: '保存看板', approval: 'write' as const, description: '一次验收并保存本轮草稿。多选时整体保存，应用分别核对所选看板的冻结要求、适用数据和原版本。AppsFlyer、媒体账户或个别指标确实查不到时，最后使用allowPartial:true保存所有能独立核对的数字，缺项留空并说明原因。应用仍会拒绝错误的账户、日期、粒度或无证据数据。只有成功且published:true才可报告已保存；status:partial代表已保存部分数据，必须写明缺项。由boards（单板兼容board）给出正式看板入口。失败保留草稿，不另建替代板。返回conflict时先abort旧草稿，再begin回读新版本重新应用本次修改。', properties: { buildId: { type: 'string' }, allowPartial: { type: 'boolean', description: '已尝试获取缺项仍不可用时设为true，保留全部可核对的数据' } }, required: ['buildId'] },
    { action: 'board_build_abort', label: '取消看板草稿', approval: 'read' as const, description: '放弃本次未发布的看板草稿，保留原有看板与数据。用户取消或明确改任务时使用，不删除正式板。', properties: { buildId: { type: 'string' } }, required: ['buildId'] }
  ]) {
    api.registerTool({ name: `toushou_${operation.action}`, label: operation.label, description: operation.description,
      parameters: { type: 'object', properties: operation.properties, required: operation.required, additionalProperties: false },
      approval: operation.approval,
      execute: async (_id, params, signal) => ({ content: [{ type: 'text', text: await call({ ...params, action: operation.action }, signal) }] })
    })
  }
  api.registerTool({
    name: 'toushou_meta_accounts', label: '查看 Meta 授权账户',
    description: '通过已连接的 Meta（官方授权或 API Token 直连）发现广告账户。可按产品（结合本机 Meta 看板绑定）、账户名或简称（如 iOS4）、以及 iOS/Android 筛选。账户状态表示账号状态，是否有投放用报表中的 delivery 核对。仅查询当前授权范围。',
    parameters: {
      type: 'object',
      properties: {
        product: { type: 'string', maxLength: 120 },
        search: { type: 'string', maxLength: 120, description: '账户名、简称或账户 ID' },
        platforms: { type: 'array', maxItems: 2, items: { type: 'string', enum: ['ios', 'android'] } }
      },
      additionalProperties: false
    },
    approval: 'read', loadMode: 'essential',
    execute: async (_id, params, signal) => ({ content: [{ type: 'text', text: await call({ ...params, action: 'meta_list_accounts' }, signal) }] })
  })
  api.registerTool({
    name: 'toushou_meta_report', label: '查询 Meta 广告报表',
    description: 'Meta/FB 对话多指标和多账户只读报表。明确账户时传 accountIds。以产品和端查询时传 product 和 platforms，例如产品名 + ios/android，系统按授权列表和看板绑定匹配账户，并默认用指定期间内的消耗或展示识别有投放的账户。可查指定指标或 all 官方指标，可查期间汇总或逐日、账户/广告系列/广告组/广告。各账户独立返回。unknown/partial 表示证据有缺口，missingMetrics 或 unavailable 的指标保留未知。数字使用 Meta 返回的口径。',
    parameters: {
      type: 'object',
      properties: {
        accountIds: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'string', pattern: '^(act_)?[0-9]{1,30}$' } },
        product: { type: 'string', maxLength: 120, description: '产品名，与 accountIds 二选一' },
        platforms: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', enum: ['ios', 'android'] } },
        startDate: { type: 'string', format: 'date' },
        endDate: { type: 'string', format: 'date' },
        level: { type: 'string', enum: ['ad_account', 'campaign', 'adset', 'ad'], default: 'ad_account' },
        interval: { type: 'string', enum: ['total', 'day'], default: 'total' },
        metrics: { anyOf: [{ const: 'all' }, { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string' } }], description: 'Meta 指标字段/别名，或 all。省略查询消耗、展示、点击、CTR。' },
        activeOnly: { type: 'boolean', description: '筛选日期范围内有投放的账户。产品查询默认开启。' }
      },
      required: ['startDate', 'endDate'],
      additionalProperties: false
    },
    approval: 'read', loadMode: 'essential',
    execute: async (_id, params, signal) => ({ content: [{ type: 'text', text: await call({ ...params, action: 'meta_read_report' }, signal) }] })
  })
  api.registerTool({
    name: 'toushou_meta_daily_spend', label: '查询 Meta 单日消耗',
    description: '在投手桌面对话中通过已连接的 Meta（官方授权或 API Token 直连），读取一个广告账户在一个明确日期的账户级消耗。返回账户 ID、日期、币种、消耗和账户时区（如有）。只接受明确的账户 ID 和日期，无明细不代表消耗为零。',
    parameters: {
      type: 'object',
      properties: {
        accountId: { type: 'string', pattern: '^(act_)?[0-9]{1,30}$', description: 'Meta 广告账户 ID，数字文本，可带 act_ 前缀' },
        date: { type: 'string', format: 'date', description: '按广告账户统计日的 YYYY-MM-DD' }
      },
      required: ['accountId', 'date'],
      additionalProperties: false
    },
    approval: 'read',
    loadMode: 'essential',
    execute: async (_id, params, signal) => ({ content: [{ type: 'text', text: await call({ ...params, action: 'meta_read_daily_spend' }, signal) }] })
  })
  api.registerTool({
    name: 'toushou_board_meta_accounts', label: '查看 Meta 账户',
    description: '通过现有 Meta 连接只读列出已授权账户，供新建或设置原生Meta看板时选择。只使用当前任务明确指定的账户；有多个同样适用的账户时简短询问，不随意选择第一项。把确认的真实账户ID写入meta-reading组件config.accountId，随后board_refresh真实取数。未连接或没有权限时说明实际缺口。此工具不会新建看板或修改广告。',
    parameters: { type: 'object', properties: {}, additionalProperties: false }, approval: 'read',
    execute: async () => ({ content: [{ type: 'text', text: await call({ action: 'board_meta_accounts' }) }] })
  })
  api.registerTool({
    name: 'toushou_board_refresh', label: '刷新看板数据',
    description: '按看板保存的账户及日期统一刷新媒体与三方数据。先在看板明确绑定 TikTok 账户 ID 或 Meta 账户。传boardId，应用一次计算报表及各模块的实际日期、安排查询并返回本次结果，模型不要逐个计算日期。返回精简结果：每个来源只有状态/窗口/行列概况，不含数据行；需要具体数值用数字卡绑定数据集展示，不要试图从返回里读明细。新建/修改时先开始草稿、保存查询绑定和组件，再刷新当前草稿。某来源不可用时保留其余已核对数字，最后用allowPartial提交。七日趋势与昨日指标可有各自窗口；失败、空数据和旧请求均不补零。纯样式调整及明确固定数字快照无需取数。',
    parameters: { type: 'object', properties: { boardId: { type: 'string' }, buildId: BUILD_ID }, required: ['boardId'], additionalProperties: false }, approval: 'write',
    execute: async (_id, params) => ({ content: [{ type: 'text', text: await call({ ...params, action: 'board_refresh' }) }] })
  })
  api.registerTool({
    name: 'toushou_boards_list',
    label: '列出看板',
    description:
      '列出投手的全部看板（名称/组件数/是否锁定）和看板数据集概况（名称/行数/列结构）。' +
      '用户问"我有哪些看板"或某个项目的数据在哪时先用它。用户要继续改同一业务的看板时，可用返回的名称和真实ID为toushou_board_edit_targets提示相关候选。',
    parameters: { type: 'object', properties: { buildId: BUILD_ID }, required: [] },
    approval: 'read',
    execute: async (_id, params) => ({ content: [{ type: 'text', text: await call({ ...params, action: 'boards_list' }) }] })
  })

  api.registerTool({
    name: 'toushou_board_get',
    label: '查看看板',
    description: '查看一块看板的结构、updatedAt、总控与已保存的画布/模块样式。定制前先回读最新版本，保留未要求改变的数据绑定和组件。普通看板返回组件配置；读数快照看板返回有界的所选账户摘要和证据引用，包含账户名称及 ID。' +
      '\n仅当用户要求从已保存快照提议对话高光时，读取 reading-snapshot 组件 config.evidence：boardId、widgetId、revision 与 accounts（最多50个账户及序号）。' +
      '每条观察只能引用状态 ok 且 sourceAt 非空的账户和非空 metrics 值；金额须有币种，上期消耗须有对应前期窗口。失败、未知、已省略账户不得引用。' +
      '同一观察不要跨平台、跨币种金额或不同日期比较；不要推断因果。' +
      '\n用一个 ```board-highlights JSON 代码块提议：{"version":1,"boardId":"...","widgetId":"...","revision":"sha256:...","highlights":[{"text":"供人工审核的观察","evidence":[{"accountIndex":1,"metric":"spend","value":123}]}]}。' +
      'accountIndex 使用 evidence.accounts 的 index，metric 仅可为 spend、previousSpend、impressions、clicks、conversions，value 必须与对应数字完全一致；示例 123 必须替换为实际证据。' +
      '可包含账户名和账户 ID；不要包含网址或额外字段，不要编造空值；如果无证据则解释缺口，不输出该代码块。高光文本由用户审核，引用数字经应用校验但不代表自然语言结论已验证；禁止声称已自动应用或已修改广告。' +
      '新快照只能由用户在读数界面保存，不能由模型凭空创建。',
    parameters: {
      type: 'object',
      properties: {
        buildId: BUILD_ID,
        boardId: { type: 'string', description: '看板 ID（与 name 二选一）' },
        name: { type: 'string', description: '看板名称（与 boardId 二选一）' }
      },
      required: []
    },
    approval: 'read',
    execute: async (_id, params) => ({ content: [{ type: 'text', text: await call({ action: 'board_get', ...params }) }] })
  })

  api.registerTool({
    name: 'toushou_board_check',
    label: '检查生成看板',
    description: '按应用冻结的原始用户要求检查草稿，工具参数不能降低冻结要求；多选编辑时，可传boardId检查其中一块，最终由board_build_commit整体验收保存。也可只读检查已保存看板的实际完成度，返回status、missing和issues，不修改看板或填补数据。所有生成并保存的看板都须在交付前执行检查；未执行不得声称验收通过。无具体方向的商业看板完成后用mode="default"检查可刷新数据、趋势、漏斗、分析和三方对应，日报再传daily:true检查表格。用户明确用途、风格、结构、参考或后续定制时用mode="custom"（默认），仅在required指定本次用户明确要求的能力；不要按默认清单补回用户删除或不需要的模块。用户明确固定数字或快照时用custom，优先counter，传required:[]；data在这里专指可刷新来源，不代表任意数字。若快照误传required:["data"]导致missing:data，应纠正本次验收要求后重查，不把预期未通过当作交付结论。' +
      '用户明确账户/活动/广告组/广告/素材粒度时必须传granularity；可接受广告或素材时传["ad","creative"]（OR），不能因为数据源只有活动级就改传campaign或省略约束。dimensions传返回结构中本次必须一起展示的精确列名（AND），例如实际ID列与花费、转化列；检查真实表格可见列或图表分组及当前有效ID，不以标题或隐藏字段充数。没有所需粒度时明确未完成/blocked，不擅自交付活动级替代板并称已完成。' +
      '检查实际组件和数据绑定，不以标题、占位点、手填数字、静态note或HTML文字冒充能力。只有passed:true且status为ready才算完整通过；否则在同一轮修复missing/issues指向的绑定、筛选或组件，再次检查。日期问题直接复用check.window的精确start/end重拉，不重新推算“近几天”；看板名和组件标题的已知日期错位也在同一轮改正。源权限、连接或无数据仍受阻时，提交可核验并可独立展示的读数，使用allowPartial:true及部分交付说明；没有可核对数值时明确说明受阻。检查通过也不等于完成了真实平台对账。',
    parameters: {
      type: 'object',
      properties: {
        buildId: BUILD_ID,
        boardId: { type: 'string' }, name: { type: 'string', description: '看板名称，与boardId二选一' },
        mode: { type: 'string', enum: ['default', 'custom'], default: 'custom', description: '默认custom只验当前定制意图；仅无具体方向的商业方案用default' },
        required: { type: 'array', maxItems: 6, uniqueItems: true, items: { type: 'string', enum: ['data', 'trend', 'funnel', 'analysis', 'third-party', 'table'] }, description: '本次明确要求的能力；data=来自可刷新数据源的数值。固定数字快照传[]，不要因用户提到数字就传data；不强套默认模块' },
        daily: { type: 'boolean', description: '日报要求表格；其他任务不自动加日报结构' },
        granularity: { anyOf: [{ type: 'string', enum: GRANULARITIES }, { type: 'array', minItems: 1, maxItems: 5, uniqueItems: true, items: { type: 'string', enum: GRANULARITIES } }], description: '仅用户明确指定粒度时必传；单个为必须该级，数组为可接受的OR（ad或creative）；campaign不能代替ad/creative，必须真实显示有效ID' },
        dimensions: { type: 'array', minItems: 1, maxItems: 12, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 200 }, description: '本次须一起显示的精确数据列名（AND），含所需ID和指标；以实际表格可见列/图表分组与指标验收，隐藏字段不算' }
      },
      additionalProperties: false
    },
    approval: 'read',
    execute: async (_id, params) => ({ content: [{ type: 'text', text: await call({ ...params, action: 'board_check' }) }] })
  })

  api.registerTool({
    name: 'toushou_board_create',
    label: '新建看板',
    description:
      '仅用于独立新建看板。继续编辑已有看板时先toushou_board_edit_targets，选定后增量修改。新建时先board_build_begin取得本次草稿；本工具只在草稿中建板。需要取数时由board_refresh统一安排，随后board_build_preflight核对并board_build_commit正式保存。draft:true不代表已交付。不触碰广告平台。\n' +
      '没有具体方向时，默认使用本地前端模块（可独立拖动、缩放的指标、图表与内容模块）。用户指定用途、风格、结构、参考或后续定制时优先满足该要求，不套回默认模板，不重置已有看板。用户明确要求自定义报告或整页布局时可使用 file；普通业务数据请求不自动改成静态 HTML。\n' +
      '业务数据看板默认可刷新：保留查询条件，指标和图表绑定数据源，日期切换实际重查；只有用户明确要求固定/快照时才使用 manual 固定值。不要把一次查询结果手填成默认看板，不要用大段说明卡堆砌技术参数或防御文案；首屏只留关键指标、短来源/日期标签与2–3条业务 highlight，来源细节和失败诊断按需查看。\n' +
      '用户直接给定固定数字且未要求实时查询时，优先用counter呈现该快照，用custom验收，不强加趋势或实时来源。用户明确素材/广告等数据粒度时，先核对实际ID列、查询能力与当前行；缺少所需粒度就报告未完成，不擅自用活动级数据替代。验收granularity与dimensions沿用用户任务，不随现有数据降级。\n' +
      '仅无具体方向的广告业务看板采用兜底完成度：可刷新的关键数据、真实日期粒度趋势、当前业务定义的阶段漏斗、基于证据的简短分析、已接入三方数据及其与广告后台的指标对应；日报还必须有表格。按客户目标选择派生方案，预算、素材、获客、收入、留存与日报的重点和布局不同；这不是强制所有看板使用同一模块清单或顺序。无数据、缺权限或组件能力不足时明确未完成项，不能用占位数或静态说明假充。\n' +
      '漏斗阶段和业务名称来自当前项目的真实事件与已确认映射，不能照搬其他客户；跨源阶段读数不自动等同于同一批用户的转化率。广告后台与三方分别保留指标定义、事件映射、统计范围和币种，按已确认业务口径对应；源时区不同本身不是故障。\n' +
      '未指定平台与结构时默认创建空白看板；无具体结构要求的 TT/TikTok 可从 tiktok 开始、Meta 可从 meta 开始、FB 已保存报表可从 fb-daily-v2 开始。用户自定义结构可选 blank 并按需接入读数与数据绑定；平台不决定唯一外观。可选模板：\n' +
      Object.entries(TEMPLATE_HELP).map(([id, help]) => `- ${id}：${help}`).join('\n') +
      '\n保存和刷新 TikTok 看板前，核对本业务的广告主数字 ID，并以逗号分隔的字符串保存在 advertiserIds；未明确账户范围时先请用户选择。看板刷新按已保存的账户范围读取。' +
      '\nMeta 模板已内置 meta-reading 和自动绑定的卡片。先用board_meta_accounts读取已授权账户，按本次任务确认账户并写入meta-reading的config.accountId；也保留模块中的账户选择。不要把其卡片改为 manual 或替换成固定快照。缺失指标不补零，时区以模块实际显示为准。不需要生成 HTML/CSV 文件。\n' +
      '\nTikTok 模板可能需要报表数据；只有用户明确要求读取时才调用 touhou_tiktok_update。要求展示账户/应用业务数据的看板已包含读取意图，按指定范围获取并绑定；只是新建空白画布时不自动查询广告账户。' +
      '\n创建或修改后回读 board_get，再用toushou_board_check核对实际保存的数据绑定、具体日期、趋势日期列、漏斗阶段来源、分析引用与日报表格。无方向方案用mode="default"；明确的定制用mode="custom"并只声明本次required，不能借验收重置为默认模板。按用户信息优先级组织紧凑连续的内容，检查无意义的整行/半屏空洞、重复读数和过多技术note并在同轮整理；布局可自由定制，不新增统一模块顺序。所有已保存生成结果都要检查，未执行不得声称验收通过；已知标题日期错误与check.window在同轮修正。查询配方和组件配置通过，不等于真实生成已验收；不能把未测项目报告为通过。',
    parameters: {
      type: 'object',
      properties: {
        buildId: BUILD_ID,
        name: { type: 'string', description: '看板名称；缺省用所选起点名称' },
        template: { type: 'string', enum: TEMPLATES, description: '无具体方向时选合适起点；显式用途、风格、结构或参考优先，可用 blank 自由组合数据模块。模板不是平台限制。' },
        afPrefix: { type: 'string', description: '仅 template=tiktok-af 必填：产品/市场短名（1–40 字符，如 Lemon8泰国）。' },
        afScope: {
          type: 'object',
          description: '仅 template=tiktok-af 使用。先从已授权 AppsFlyer 应用或查询计划核实 appId 与用户需要的地区，次留填写已确认的自定义事件。',
          required: ['appId'],
          additionalProperties: false,
          properties: {
            appId: { type: 'string', description: '已核实的 AppsFlyer 应用 ID' },
            countries: { type: 'array', items: { type: 'string' }, description: '地区代码。全部地区时省略。' },
            retentionEvent: { type: 'string', description: '已确认的自定义次留事件名。未知时省略。' }
          }
        },
        description: { type: 'string', description: '可选看板说明' },
        masterScope: { ...MASTER_SCOPE, description: '本次用户要求的日期范围与媒体指标；先统一总控，再让媒体和三方查询使用具体起止日期，保存scope不等于已经重查数据' },
        style: { ...CANVAS_STYLE, description: '可选画布样式：background为六位十六进制色，grid为none/dots/lines；按用户要求配置，不影响数据刷新' },
        advertiserIds: { type: 'string', description: '指定账户时必填：数字广告主 ID 字符串，多个 ID 用逗号分隔；读数与数据卡都按这些 ID 筛选。' },
        advertiserName: { type: 'string', description: '可选显示名称；提供名称时也必须提供对应 advertiserIds，数据卡按 ID 而不是名称筛选。' },
        advertiserNames: {
          type: 'array',
          description:
            '可选显示名称数组，必须同时提供对应 advertiserIds。先从 TikTok 授权账户中核实 ID；读数与数据卡均按 ID 筛选。币种不同时金额合计卡会显示 — 并标 MIX，计数指标正常合计。'
        }
      },
      required: ['buildId']
    },
    approval: 'write',
    execute: async (_id, params) => ({ content: [{ type: 'text', text: await call({ action: 'board_create', ...params }) }] })
  })

  api.registerTool({
    name: 'toushou_board_add_widget',
    label: '看板加组件',
    description: '按用户用途、结构和风格增量添加组件，不因一次修改套回默认模板。向已有看板添加一个组件（默认自动找空位；可提供位置和样式；配置不合法会被整体拒绝）。明确固定数字用counter，config:{source:"manual",value:12}（替换为用户指定值）；不要传manual:true。活指标 counter 使用 config:{source:"dataset",datasetId:"实际ID",metric:"实际列名",op:"sum"}；chart-line/chart-bar 另传 dimension:"实际维度列名"，趋势必须绑定真实日期列，不能把分活动类别或合成点数叫时间趋势。table 使用 config:{source:"dataset",datasetId:"实际ID",columns:["实际列名"],pageSize:20}，columns可省略、最多12列，pageSize为5–100，可传sortColumn/sortDirection；日报保留真实逐日/活动明细，不拿一串指标卡代替表格。funnel 使用 config:{source:"dataset",stages:[{label:"业务阶段",datasetId:"实际ID",metric:"实际列名",op:"sum"}]}，2–12个阶段可各绑不同数据集，可按真实列filterColumn/filterValue(s)筛选；阶段来自当前客户定义，不能手填value或把跨源阶段比值自动叫用户转化率。analysis 使用 config:{source:"dataset",datasetId:"实际ID",metric:"实际列名",dimension:"实际维度列名",op:"sum"}，dimension可省略，随最新数据产生最多3条描述性highlight，不编造因果；绑定当前任务目标事件/指标，若发现数据含多个事件须先过滤目标或另拉目标事件查询，不能混合不同事件的sum当优化成效；无方向方案的分析优先用它。note仅供补充AI解释或说明，内容不会随数据重算，不把旧note当新日期分析，不自动堆成长口径便签。reading-module 专用于引用已保存快照：先 board_get 获取已保存的 reading-snapshot 或 reading-module 的 boardId 和 widgetId，再通过 source 引用；不能自己提供或伪造 snapshot。仅 reading-module 的 config 传 module，kind 为 metric、spend-chart、coverage 或 note；metric 还需 metric（spend、impressions、clicks、conversions）与从0开始的 accountIndex，spend-chart 需 chart（bar、pie、donut），note 需 text。该类型是保存时的快照，不能冒充实时活卡。用户明确要求自定义报告或整页布局时可添加 file，config:{"filePath":"report.html"}，路径相对于已授权工作区，文件类型须受支持；普通业务请求不自动替换成静态文件。layout 的 w 范围1–12、h范围1–20，x/y须一起传且位置不能重叠。成功添加读数模块或 HTML file 后，应用会自动尝试在对话显示实际预览及“打开看板”；简短回复，无需搜索源码、协议、执行 shell、写额外文件或编造围栏来展示预览。看板写操作（建板/加改删组件/改名/调样式）返回精简回执（看板概况+受影响组件ID），不含全量看板；要看完整看板用 board_get，验收用 board_check。',
    parameters: {
      type: 'object',
      properties: {
        buildId: BUILD_ID,
        boardId: { type: 'string' },
        name: { type: 'string', description: '看板名称（与 boardId 二选一）' },
        type: { type: 'string', enum: WIDGET_TYPES },
        title: { type: 'string', description: '可选：组件标题' },
        dateScope: DATE_SCOPE,
        config: { type: 'object', description: '组件配置；reading-module 仅提供 module，不提供 snapshot。file 必须使用 config: {"filePath":"report.html"}，filePath 是已授权工作区内的相对路径，文件类型须受支持。不要使用 path、file 或 src 代替 filePath。' },
        source: { type: 'object', properties: { boardId: { type: 'string' }, widgetId: { type: 'string' } }, required: ['boardId', 'widgetId'], description: 'reading-module 必填，现有保存的读数来源。' },
        layout: { type: 'object', properties: GRID_FIELDS, required: ['w', 'h'], additionalProperties: false, description: '可选网格尺寸与位置；x/y必须成对，省略时自动找空位，不允许重叠。' },
        style: { anyOf: [WIDGET_STYLE, { type: 'null' }], description: '模块颜色、圆角、内边距、标题对齐和阴影；null清除模块自定义样式。只接受受支持的设计token，不接受CSS。' }
      },
      required: ['type', 'buildId']
    },
    approval: 'write',
    execute: async (_id, params) => ({ content: [{ type: 'text', text: await call({ action: 'board_add_widget', ...params }) }] })
  })

  api.registerTool({
    name: 'toushou_board_remove_widget',
    label: '看板删组件',
    description: '从本轮已确认的目标看板移除一个指定组件。用 toushou_board_get 回读这块板并取得 widgetId；保留用户未要求移除的组件。',
    parameters: {
      type: 'object',
      properties: {
        buildId: BUILD_ID,
        boardId: { type: 'string' },
        name: { type: 'string', description: '看板名称（与 boardId 二选一）' },
        widgetId: { type: 'string' }
      },
      required: ['widgetId', 'buildId']
    },
    approval: 'write',
    execute: async (_id, params) => ({ content: [{ type: 'text', text: await call({ action: 'board_remove_widget', ...params }) }] })
  })

  api.registerTool({
    name: 'toushou_board_update_widget',
    label: '看板改组件',
    description: '按用户要求修改本轮已确认看板上的单个模块标题、位置、样式或配置。config增量合并并整体校验；仅改外观时省略config，保留实时绑定。多个模块同时换布局/样式使用toushou_board_customize原子预览/应用。例如“把消耗和安装指标移到首屏”只调对应布局，“复盘加一条备注”用便签；如要新增花费趋势，核对现有数据源的日期和花费列，必要时按实际窗口查询，禁止用占位数字或别的业务口径。改看板名用toushou_board_rename。',
    parameters: {
      type: 'object',
      properties: {
        buildId: BUILD_ID,
        boardId: { type: 'string' },
        name: { type: 'string', description: '看板名称（与 boardId 二选一）' },
        widgetId: { type: 'string' },
        title: { type: 'string', description: '可选：新标题' },
        dateScope: DATE_SCOPE,
        config: { type: 'object', description: '可选：要覆盖的配置字段；仅改外观时省略，保留原数据绑定' },
        layout: { ...FULL_LAYOUT, description: '可选完整网格位置与尺寸，需同时传x/y/w/h' },
        style: { anyOf: [WIDGET_STYLE, { type: 'null' }], description: '可选模块样式；null清除自定义样式' }
      },
      required: ['widgetId', 'buildId']
    },
    approval: 'write',
    execute: async (_id, params) => ({ content: [{ type: 'text', text: await call({ action: 'board_update_widget', ...params }) }] })
  })

  api.registerTool({
    name: 'toushou_board_customize',
    label: '定制看板样式与结构',
    description: '按用户明确的风格、结构或参考对现有看板做原子定制。先board_get取得updatedAt及现有组件，提交version:1、expectedUpdatedAt与要改的widgetId；默认preview:true只预览不保存，核对预览符合本次用户要求后可直接preview:false应用，无需重复询问已经授权的定制。同一版本整体校验与保存，冲突时重新回读，不以旧布局覆盖新改动。不接受任意config修改或数据绑定替换，不重建模板；仅按用户本次日期要求可传受控masterScope，同步原生读数范围，纯样式修改省略masterScope。日期保存不代表查询完成，之后按具体日期重查原媒体和三方查询，并用board_check核对实际窗口。预览不等于已应用，应用后回读核对。',
    parameters: {
      type: 'object',
      properties: {
        buildId: BUILD_ID,
        version: { type: 'integer', enum: [1] }, boardId: { type: 'string' }, name: { type: 'string', description: '看板名称，与boardId二选一' },
        expectedUpdatedAt: { type: 'integer', minimum: 0, description: '刚回读board_get的updatedAt' },
        preview: { type: 'boolean', default: true, description: '默认true仅预览；false应用本次原子修改' },
        masterScope: { ...MASTER_SCOPE, description: '仅本次要求改日期时传；纯样式定制省略，保持原日期与数据绑定' },
        style: { anyOf: [CANVAS_STYLE, { type: 'null' }], description: '可选画布样式；null清除自定义画布样式' },
        widgets: { type: 'array', maxItems: 100, items: { type: 'object', properties: { widgetId: { type: 'string' }, title: { type: 'string' }, dateScope: DATE_SCOPE, layout: FULL_LAYOUT, style: { anyOf: [WIDGET_STYLE, { type: 'null' }] } }, required: ['widgetId'], additionalProperties: false } }
      },
      required: ['version', 'expectedUpdatedAt', 'buildId'], additionalProperties: false
    },
    approval: 'write',
    execute: async (_id, params) => ({ content: [{ type: 'text', text: await call({ ...params, action: 'board_customize' }) }] })
  })

  api.registerTool({
    name: 'toushou_board_rename',
    label: '看板改名',
    description: '重命名一块看板（不能与其他看板重名）。',
    parameters: {
      type: 'object',
      properties: {
        buildId: BUILD_ID,
        boardId: { type: 'string' },
        name: { type: 'string', description: '当前看板名称（与 boardId 二选一）' },
        newName: { type: 'string' }
      },
      required: ['newName', 'buildId']
    },
    approval: 'write',
    execute: async (_id, params) => ({ content: [{ type: 'text', text: await call({ action: 'board_rename', ...params }) }] })
  })

  api.registerTool({
    name: 'toushou_dataset_import',
    label: '导入看板数据集',
    description:
      '把一个 CSV/XLSX 文件导入为看板数据集（文件须位于当前会话的授权工作区；列结构自动识别）。\n' +
      '关键用法：name 传「TikTok 报表」时为替换式导入——模板看板的指标卡/趋势图都按这个名字绑定，导入完成后整块看板立即点亮。' +
      '本工具只用于导入用户明确提供的报表文件；TikTok 数据的获取一律走 touhou_tiktok_update（MCP），它失败就如实报错，禁止用 CSV/文件/computer use 绕路。',
    parameters: {
      type: 'object',
      properties: {
        buildId: BUILD_ID,
        filePath: { type: 'string', description: '当前会话已授权工作区内的 CSV/XLSX 路径' },
        name: { type: 'string', description: '目标数据集名称；传「TikTok 报表」为替换式导入' }
      },
      required: ['filePath']
    },
    approval: 'write',
    execute: async (_id, params) => ({ content: [{ type: 'text', text: await call({ action: 'dataset_import', ...params }) }] })
  })
  api.registerTool({
    name: 'toushou_af_dataset_pull',
    label: '拉取 AppsFlyer 数据集',
    description:
      '拉取 AppsFlyer 官方归因数据写入「AF-{name}」数据集，并保留完整查询条件。卡片绑定返回的 dataset.id，日期切换和刷新按看板实际范围重查。默认建活卡，仅用户明确要求固定快照时才手填数值。\n' +
      '支持多维：groupings 可含 Geo / Event name / Campaign ID / Media source / Date（最多 4 个）；metrics 可用 Count / Unique users / Active users / Revenue 等官方指标；basis 支持 activity（活动日期）或 ltv（生命周期）。\n' +
      '用法要求：\n' +
      '1. name 起短且能区分应用/范围的名字（如 产品A注册）；数据集叫 AF-{name}，卡片标题用用户熟悉的简短业务名。\n' +
      '2. 无具体方向的媒体×AF 业务看板包含媒体基础读数与 AF 活数据；按当前实际媒体选择读数来源，不因使用 AF 就强制 TikTok。显式用途、风格、结构、参考和后续定制优先，模板仅为起点；已有板增量添加所需数据，保留未要求修改的内容。\n' +
      '3. 仅沿用当前客户、项目已确认的 appId 和事件映射。用户使用业务名称时，先发现实际事件，按当前映射、名称和业务含义选择唯一最匹配的候选，再将准确 eventName 保存；自定义事件不限 af_ 前缀。只有同样合理的候选不止一个时才简短询问，不要求用户提供字段。禁止从其他客户复制事件名、阶段命名或漏斗定义。Install/App Active/Session 是内置事件。安装量来自官方附带的 Installs 列，查询使用 Count 等受支持的指标。\n' +
      '4. 首次拉取用 startDate/endDate 与看板总控具体日期对齐，后续沿用此查询条件重查；days 备用默认近7个完整日（截至昨天）。geo=true 仅增加 Geo 维度；countries 过滤地区，全部地区应省略过滤，绝不传 Geo=["all"]。最多4个维度。\n' +
      '5. 新业务方案显式传 mediaSources，使用当前App真实发现并已确认的媒体名称；[]为该App全部授权来源，省略仅兼容旧TikTok调用。不要根据媒体品牌猜接口别名，非TikTok方案不得省略后错标来源。\n' +
      '6. 返回的 dataset.columns 是可绑定的列名。事件次数等可加指标可用 op="sum"；独立用户用完整日期范围的专用总量查询，不把多日或多分组去重数相加。首屏只保留关键数字/highlight，不创建大段口径、防御词或原始查询参数说明卡。\n' +
      '7. 同一时间窗要拉多张数据集时，用 pulls 一次提交 2–8 条（每条含 name/appId 及形状参数；days/startDate/endDate 传顶层），返回的 datasets 数组逐条绑定——比逐张调用快得多（省多轮模型往返）。失败的条目看各自 ok/error，成功的照常绑定。\n' +
      '8. 同一数据集 10 分钟内已按同一配方+同一窗口成功拉过时，调用会直接返回复用（reused:true），不消耗调用额度；数据集的真实拉取时间以返回的 dataset 信息为准，不要向用户重复报告为"刚拉取"。\n' +
      '9. tiktok-af 模板使用 afScope 的 appId 和 countries，以总控日期查询，mediaSources=["tiktokglobal_int"]、groupings=["Date"]、basis="activity"。基础读数用 metrics=["Active users"]，AppsFlyer 自动返回安装量。日活不可用时可以用 metrics=["Count"] 查可用的安装量。已确认的次留事件另用 eventName 和 metrics=["Count"]。基础和次留可同批拉，name 可读即可。',
    parameters: {
      type: 'object',
      properties: {
        buildId: BUILD_ID,
        pulls: {
          type: 'array',
          minItems: 2,
          maxItems: 8,
          description: '批量模式：2–8 个条目数组，每个条目 {name, appId, eventName?, basis?, metrics?, groupings?, geo?, countries?, mediaSources?}；窗口参数传顶层。返回 {datasets:[{name, ok, datasetId, columns, binding?, error?}]}',
          items: { type: 'object', properties: { name: { type: 'string' }, appId: { type: 'string' } }, required: ['name', 'appId'] }
        },
        name: { type: 'string', description: '短名（1-60 字符），包含必要的应用/范围以避免重名；数据集叫 AF-{name}' },
        appId: { type: 'string', description: 'AppsFlyer App ID' },
        eventName: { type: 'string', description: '发现并匹配后的准确自定义事件名，不限前缀；业务词由助手匹配，不要求用户报字段' },
        days: { type: 'integer', description: '未指定日期时拉最近 N 个完整日（1-366，默认7，截至昨天）' },
        startDate: { type: 'string', description: 'YYYY-MM-DD，与 endDate 一起传，按看板总控的实际日期首次拉取' },
        endDate: { type: 'string', description: 'YYYY-MM-DD，与 startDate 一起传，最长366天' },
        basis: { type: 'string', enum: ['activity', 'ltv'], description: 'activity=活动日期口径（默认），ltv=生命周期口径' },
        metrics: { type: 'array', description: '官方指标名数组，默认 ["Count","Unique users"]；可用 Active users / Revenue 等，安装量读取官方附带的 Installs 列', items: { type: 'string' } },
        groupings: { type: 'array', description: '维度数组（最多4个），默认按事件类型选；可用 Geo / Event name / Campaign ID / Campaign / Media source / Date', items: { type: 'string' } },
        geo: { type: 'boolean', description: 'true 时附加 Geo 维度（总维度最多4），不代表地区过滤' },
        countries: { type: 'array', items: { type: 'string' }, description: '可选地区筛选；全部地区时省略，不传字面值 all' },
        mediaSources: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 200 }, description: '当前App真实媒体名称；[]为全部授权来源，省略仅兼容旧TikTok调用；新业务方案显式传入并保留到刷新配方' }
      },
      // 顶层 name/appId 不设 required：pulls 批量模式下它们本来就不该传。
      // 单张缺参时主进程返回带修复提示的 invalid-input（比 schema 拒单更能
      // 引导模型改对——实测 schema 硬拒会让模型整体退回逐张拉，慢 3 倍）。
    },
    approval: 'write',
    execute: async (_id, params, signal) => ({ content: [{ type: 'text', text: await call({ action: 'af_dataset_pull', ...params }, signal) }] })
  })
  api.registerTool({
    name: 'toushou_af_query_plan',
    label: '预审 AppsFlyer 查询',
    description:
      '宽泛的 AF 需求先花 1 次调用拿到该应用的维度清单（可用事件名、渠道、地区、日期覆盖），确认后再分组调用 toushou_af_dataset_pull——避免大范围查询反复烧官方调用额度。只读，不写数据集、不改看板；用户已明确事件/渠道/地区且范围很小可跳过预审直接拉取。',
    parameters: {
      type: 'object',
      properties: {
        buildId: BUILD_ID,
        appId: { type: 'string', description: 'AppsFlyer App ID（必填）' },
        days: { type: 'integer', description: '预审窗口：最近 N 个完整日（1-366，默认7，截至昨天）' },
        mediaSources: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 200 }, description: '当前 App 的媒体来源名称；省略或 [] 表示全部授权来源' },
        countries: { type: 'array', items: { type: 'string' }, description: '可选地区筛选' }
      },
      required: ['appId']
    },
    approval: 'read',
    execute: async (_id, params, signal) => ({ content: [{ type: 'text', text: await call({ action: 'af_query_plan', ...params }, signal) }] })
  })
}
