import { dialog } from 'electron'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  DiagnosticsBridgeSnapshot, DiagnosticsCause, DiagnosticsChatResult, DiagnosticsModelInfo, DiagnosticsReport, DiagnosticsSaveResult
} from '../../shared/diagnostics'
import { collectDiagnosticsFacts, type DiagnosticsFacts } from './collect'
import { getDeviceId, makeReportId } from './ids'
import { buildDiagnosticsMarkdown } from './markdown'
import {
  callOmpModel, describeModelFailure, parseAnalysisOutput, parseChatOutput, type ModelCallResult
} from './model'
import { buildChecks, evaluateRules } from './rules'
import { scrubDiagnosticsText } from './scrub'

export type DiagnosticsModelRunner = (prompt: string, options?: { timeoutMs?: number }) => Promise<ModelCallResult>

export interface DiagnosticsDeps {
  collect?: (deviceId: string, bridge?: DiagnosticsBridgeSnapshot) => Promise<DiagnosticsFacts>
  bridge?: DiagnosticsBridgeSnapshot
  modelRunner?: DiagnosticsModelRunner
  now?: () => Date
  deviceId?: string
  random?: () => string
}

interface ReportState {
  report: DiagnosticsReport
  facts: DiagnosticsFacts
  bridge?: DiagnosticsBridgeSnapshot
  ruleCauses: DiagnosticsCause[]
  modelCauses: DiagnosticsCause[]
  modelUnavailable: DiagnosticsCause | null
}

const MAX_REPORTS = 6
const MAX_USER_MESSAGES = 2
const states = new Map<string, ReportState>()

function remember(state: ReportState): void {
  states.delete(state.report.reportId)
  states.set(state.report.reportId, state)
  while (states.size > MAX_REPORTS) {
    const oldest = states.keys().next().value
    if (oldest === undefined) break
    states.delete(oldest)
  }
}

function modelUnavailableCause(reason: string): DiagnosticsCause {
  return {
    id: 'TB-17',
    title: '内置诊断未能调用对话模型分析',
    confidence: 'low',
    evidence: [`原因：${reason}`, '本地规则体检结果仍完整可用'],
    workarounds: ['检查 设置 中的模型配置、额度和网络/代理后重试；', '不影响使用本地规则结果和导出报告。'],
    source: 'rule'
  }
}

function combineCauses(state: Pick<ReportState, 'ruleCauses' | 'modelUnavailable' | 'modelCauses'>): DiagnosticsCause[] {
  return [...state.ruleCauses, ...(state.modelUnavailable ? [state.modelUnavailable] : []), ...state.modelCauses]
}

function refreshReport(state: ReportState): void {
  state.report.causes = combineCauses(state)
}

function factsForModel(facts: DiagnosticsFacts): Record<string, unknown> {
  const { allowedHosts, blockedHosts, ...bridgeRest } = facts.bridge
  return {
    app: facts.app,
    env: facts.env,
    omp: facts.omp,
    bridge: {
      ...bridgeRest,
      sitePolicy: {
        allowedRules: allowedHosts,
        blockedRules: blockedHosts,
        note: '规则数量为 0 表示未设置该规则，不是故障：允许规则为空时不按站点限制；阻止规则为空时不阻止任何站点'
      }
    },
    mcp: facts.mcp,
    packages: facts.packages,
    errorLines: facts.logs.errorLines.slice(-25).map(line => line.slice(0, 300)),
    errorLineCount: facts.logs.errorLines.length
  }
}

function analysisPrompt(facts: DiagnosticsFacts, ruleCauses: DiagnosticsCause[]): string {
  const rules = ruleCauses.map(cause => ({
    id: cause.id, title: cause.title, confidence: cause.confidence, evidence: cause.evidence, workarounds: cause.workarounds
  }))
  const payload = JSON.stringify({ facts: factsForModel(facts), localRules: rules }, null, 1).slice(0, 24_000)
  return [
    '你是「投手」桌面应用的只读故障诊断助手。你只能根据下面提供的脱敏环境事实、近 24 小时错误日志和本地规则初步结果进行分析，不能执行命令、不能修改配置、不能编造或引用未提供的事实。',
    '请判断最可能的原因（按把握程度排序），给出换一台电脑也能照做的规避步骤；证据必须引用提供的事实或日志片段；信息不足时如实说明，不要硬猜。',
    'questions 只放真正必要、用户容易回答的问题，最多 2 个；没有必要时给空数组，不要罗列泛泛的确认项。',
    '只输出一个 JSON 对象，不要 Markdown 代码围栏，不要额外文字：',
    '{"summary":"一句话总体判断","causes":[{"title":"原因标题","confidence":"high|medium|low","evidence":["依据"],"workarounds":["步骤"]}],"questions":[],"needsMoreInfo":false}',
    '',
    '诊断资料（已脱敏）：',
    payload
  ].join('\n')
}

function keywordsOf(message: string): string[] {
  const raw = message.match(/[A-Za-z0-9_.-]{3,}|[一-鿿]{2,}/g) ?? []
  return [...new Set(raw.map(word => word.toLowerCase()))].slice(0, 12)
}

function relevantLogLines(facts: DiagnosticsFacts, message: string): string[] {
  const words = keywordsOf(message)
  if (!words.length) return []
  return facts.logs.errorLines.filter(line => {
    const lower = line.toLowerCase()
    return words.some(word => lower.includes(word))
  }).slice(-10).map(line => line.slice(0, 260))
}

function chatPrompt(state: ReportState, latest: string): string {
  const facts = JSON.stringify(factsForModel(state.facts)).slice(0, 10_000)
  const causes = combineCauses(state).map(cause => ({
    id: cause.id, source: cause.source, title: cause.title, confidence: cause.confidence, workarounds: cause.workarounds
  }))
  const history = state.report.transcript.slice(-8).map(message => (
    `${message.role === 'user' ? '用户' : '诊断助手'}：${scrubDiagnosticsText(message.content, 800)}`
  ))
  const matchedLogs = relevantLogLines(state.facts, latest)
  return [
    '你是「投手」桌面应用的只读故障诊断助手。用户对你的诊断结果补充了一条情况，系统也已经重新采集了最新环境和近 24 小时错误日志。',
    '你的目标是一次性给出明确处理结论，不要陪用户无限聊天：',
    '- 不要泛泛而谈、不要重复已有信息、不要连续追问；questions 默认给空数组，只有确实缺少一个关键且用户容易回答的信息时才放 1 个问题。',
    '- 如果能给出可操作的处理办法：verdict 设为 "advice"，reply 用简短条目给出用户可以直接照着做的步骤（不超过 200 字）。',
    '- 如果证据显示需要开发团队进一步排查或修复：verdict 设为 "report"，reply 直接告诉用户“需要开发团队进一步排查，请保存或复制报告发给团队”，并用一句话说明报告里已包含哪些关键线索；不要再追问。',
    '- 不能执行命令、不能修改配置、不能要求用户操作广告账户或把 Token/密码贴出来。',
    '只输出一个 JSON 对象，不要 Markdown 代码围栏，不要额外文字：',
    '{"verdict":"advice|report","reply":"给用户的结论","summary":"可选：更新后的一句话判断","causes":[{"title":"原因","confidence":"high|medium|low","evidence":["依据"],"workarounds":["步骤"]}],"questions":[]}',
    '',
    '最新诊断事实：',
    facts,
    '已有原因：',
    JSON.stringify(causes).slice(0, 4_000),
    ...(matchedLogs.length ? ['与补充内容相关的日志：', ...matchedLogs] : []),
    '',
    '之前的对话：',
    ...history.slice(0, -1),
    '',
    '用户最新补充：' + latest,
    '',
    '请结合最新事实直接给出最终结论，输出 JSON。'
  ].join('\n')
}

function decideVerdict(reply: string, hasRuleAdvice: boolean): 'advice' | 'report' {
  if (/保存.{0,6}报告|复制.{0,6}报告|发给.{0,6}(团队|开发)|开发团队|需要开发/.test(reply)) return 'report'
  if (hasRuleAdvice) return 'advice'
  return /先试|可以尝试|请先|建议|步骤|刷新|重启|检查/.test(reply) ? 'advice' : 'report'
}

function offlineChatOutcome(
  reason: string, ruleCauses: DiagnosticsCause[], reportId: string
): { reply: string; verdict: 'advice' | 'report' } {
  const top = ruleCauses[0]
  if (top && top.workarounds.length) {
    return {
      verdict: 'advice',
      reply: `对话模型当前不可用（${reason}），但本地规则仍指向：${top.title}。可以先试：${top.workarounds.slice(0, 2).join('；')}。如果做完仍未解决，请保存报告发给团队排查。`
    }
  }
  return {
    verdict: 'report',
    reply: `已记录你的补充并刷新了最新日志。当前没有可直接执行的处理办法，这需要开发团队进一步排查：请点击「保存 Markdown 报告」或「复制报告内容」把报告（${reportId}）发给团队。`
  }
}

function publicReport(state: ReportState): DiagnosticsReport {
  refreshReport(state)
  return JSON.parse(JSON.stringify(state.report)) as DiagnosticsReport
}

export async function runDiagnostics(deps: DiagnosticsDeps = {}): Promise<DiagnosticsReport> {
  const now = deps.now?.() ?? new Date()
  const deviceId = deps.deviceId ?? getDeviceId()
  const reportId = makeReportId(deviceId, now, deps.random)
  const facts = await (deps.collect ?? collectDiagnosticsFacts)(deviceId, deps.bridge)
  const checks = buildChecks(facts)
  const ruleCauses = evaluateRules(facts)

  const state: ReportState = {
    report: {
      reportId,
      deviceId,
      generatedAt: now.toISOString(),
      appVersion: facts.app.version,
      platform: `${facts.app.platform} ${facts.app.osRelease} (${facts.app.arch})`,
      checks,
      causes: ruleCauses,
      model: { used: false },
      questions: [],
      transcript: []
    },
    facts,
    bridge: deps.bridge,
    ruleCauses,
    modelCauses: [],
    modelUnavailable: null
  }

  const runner = deps.modelRunner ?? ((prompt, options) => callOmpModel(prompt, options))
  let modelInfo: DiagnosticsModelInfo = { used: false }
  try {
    const result = await runner(analysisPrompt(facts, ruleCauses), { timeoutMs: 45_000 })
    if (result.ok) {
      const parsed = parseAnalysisOutput(result.text)
      if (parsed) {
        modelInfo = { used: true, ...(result.model ? { model: result.model } : {}) }
        state.modelCauses = parsed.causes.map(cause => ({ ...cause, source: 'model' as const }))
        state.report.questions = parsed.questions
        if (parsed.summary) state.report.summary = parsed.summary
        state.modelUnavailable = null
      } else {
        modelInfo = { used: false, reason: '模型返回格式无法解析' }
      }
    } else {
      modelInfo = { used: false, reason: describeModelFailure(result.reason) }
    }
  } catch {
    modelInfo = { used: false, reason: '模型调用异常' }
  }
  state.report.model = modelInfo
  if (!modelInfo.used) state.modelUnavailable = modelUnavailableCause(modelInfo.reason ?? '模型不可用')
  refreshReport(state)
  remember(state)
  return publicReport(state)
}

export async function chatDiagnostics(
  reportId: unknown, rawMessage: unknown, deps: DiagnosticsDeps = {}
): Promise<DiagnosticsChatResult> {
  if (typeof reportId !== 'string' || !reportId) return { ok: false, error: '缺少报告编号，请重新体检。' }
  const state = states.get(reportId)
  if (!state) return { ok: false, error: '报告已过期，请重新体检。' }
  if (typeof rawMessage !== 'string') return { ok: false, error: '请输入要补充的情况。' }
  const message = scrubDiagnosticsText(rawMessage.trim(), 4_000)
  if (!message) return { ok: false, error: '请输入要补充的情况。' }
  const userCount = state.report.transcript.filter(item => item.role === 'user').length
  if (userCount >= MAX_USER_MESSAGES) return { ok: false, error: `本次补充已有 ${MAX_USER_MESSAGES} 次，请保存报告发给团队进一步排查。` }

  state.report.transcript.push({ role: 'user', content: message, at: new Date().toISOString() })
  // Supplementing a report re-collects fresh facts and recent logs automatically.
  try {
    const collector = deps.collect ?? collectDiagnosticsFacts
    const fresh = await collector(state.report.deviceId, state.bridge)
    state.facts = fresh
    state.report.checks = buildChecks(fresh)
    state.ruleCauses = evaluateRules(fresh)
  } catch { /* keep the facts collected when the report was built */ }

  const runner = deps.modelRunner ?? ((prompt, options) => callOmpModel(prompt, options))
  let reply = ''
  let source: 'model' | 'fallback' = 'fallback'
  let verdict: 'advice' | 'report' = 'report'
  const offline = (reason: string) => {
    const outcome = offlineChatOutcome(reason, state.ruleCauses, state.report.reportId)
    reply = outcome.reply
    verdict = outcome.verdict
    state.report.questions = []
  }

  try {
    const result = await runner(chatPrompt(state, message), { timeoutMs: 45_000 })
    if (result.ok) {
      const parsed = parseChatOutput(result.text)
      if (parsed) {
        reply = parsed.reply
        source = 'model'
        state.report.model = { used: true, ...(result.model ? { model: result.model } : {}) }
        state.modelUnavailable = null
        verdict = parsed.verdict ?? decideVerdict(reply, state.ruleCauses.length > 0)
        state.report.questions = verdict === 'report' ? [] : (parsed.questions ?? [])
        if (parsed.causes && parsed.causes.length) {
          state.modelCauses = parsed.causes.map(cause => ({ ...cause, source: 'model' as const }))
        }
        if (parsed.summary) state.report.summary = parsed.summary
      } else if (result.text.trim()) {
        reply = scrubDiagnosticsText(result.text.trim(), 2_000)
        source = 'model'
        state.report.model = { used: true, ...(result.model ? { model: result.model } : {}) }
        state.modelUnavailable = null
        verdict = decideVerdict(reply, state.ruleCauses.length > 0)
        state.report.questions = []
      } else {
        const reason = '模型没有返回内容'
        state.report.model = { used: false, reason }
        state.modelUnavailable = modelUnavailableCause(reason)
        offline(reason)
      }
    } else {
      const reason = describeModelFailure(result.reason)
      state.report.model = { used: false, reason }
      state.modelUnavailable = modelUnavailableCause(reason)
      offline(reason)
    }
  } catch {
    const reason = '模型调用异常'
    state.report.model = { used: false, reason }
    state.modelUnavailable = modelUnavailableCause(reason)
    offline(reason)
  }

  state.report.verdict = verdict
  state.report.transcript.push({ role: 'assistant', content: reply, at: new Date().toISOString(), source })
  refreshReport(state)
  remember(state)
  return { ok: true, reply, report: publicReport(state) }
}

export function getDiagnosticsMarkdown(reportId: unknown): string | null {
  if (typeof reportId !== 'string') return null
  const state = states.get(reportId)
  if (!state) return null
  return buildDiagnosticsMarkdown(publicReport(state), state.facts)
}

/** Drop one in-memory report (closing the report view or leaving the page). */
export function resetDiagnostics(reportId: unknown): boolean {
  if (typeof reportId !== 'string' || !reportId) return false
  return states.delete(reportId)
}

export async function saveDiagnosticsReport(reportId: unknown): Promise<DiagnosticsSaveResult> {
  if (typeof reportId !== 'string' || !states.has(reportId)) return { ok: false, error: '报告已过期，请重新体检。' }
  const markdown = getDiagnosticsMarkdown(reportId)
  if (!markdown) return { ok: false, error: '报告已过期，请重新体检。' }
  const safeId = reportId.replace(/[^A-Za-z0-9-]/g, '')
  const result = await dialog.showSaveDialog({
    title: '保存投手诊断报告',
    defaultPath: `toushou-diagnostics-${safeId}.md`,
    filters: [{ name: 'Markdown', extensions: ['md'] }]
  })
  if (result.canceled || !result.filePath) return { ok: false, error: 'cancelled' }
  try {
    const target = path.extname(result.filePath) ? result.filePath : result.filePath + '.md'
    await writeFile(target, markdown, 'utf8')
    return { ok: true, path: target }
  } catch {
    return { ok: false, error: '写入报告失败，请检查目标文件夹权限。' }
  }
}
