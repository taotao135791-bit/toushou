import { dialog } from 'electron'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  DiagnosticsCause, DiagnosticsChatResult, DiagnosticsModelInfo, DiagnosticsReport, DiagnosticsSaveResult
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
  collect?: (deviceId: string) => Promise<DiagnosticsFacts>
  modelRunner?: DiagnosticsModelRunner
  now?: () => Date
  deviceId?: string
  random?: () => string
}

interface ReportState {
  report: DiagnosticsReport
  facts: DiagnosticsFacts
  ruleCauses: DiagnosticsCause[]
  modelCauses: DiagnosticsCause[]
  modelUnavailable: DiagnosticsCause | null
}

const MAX_REPORTS = 6
const MAX_USER_MESSAGES = 8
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
  return {
    app: facts.app,
    env: facts.env,
    omp: facts.omp,
    bridge: facts.bridge,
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
    '请判断最可能的原因（按把握程度排序），给出换一台电脑也能照做的规避步骤；证据必须引用提供的事实或日志片段；信息不足时如实说明还需要用户补充什么，不要硬猜。',
    '只输出一个 JSON 对象，不要 Markdown 代码围栏，不要额外文字：',
    '{"summary":"一句话总体判断","causes":[{"title":"原因标题","confidence":"high|medium|low","evidence":["依据"],"workarounds":["步骤"]}],"questions":["还想向用户确认的问题"],"needsMoreInfo":true}',
    '',
    '诊断资料（已脱敏）：',
    payload
  ].join('\n')
}

function chatPrompt(state: ReportState, latest: string): string {
  const facts = JSON.stringify(factsForModel(state.facts)).slice(0, 10_000)
  const causes = combineCauses(state).map(cause => ({
    id: cause.id, source: cause.source, title: cause.title, confidence: cause.confidence
  }))
  const history = state.report.transcript.slice(-12).map(message => (
    `${message.role === 'user' ? '用户' : '诊断助手'}：${scrubDiagnosticsText(message.content, 1200)}`
  ))
  return [
    '你是「投手」桌面应用的只读故障诊断助手，正在和用户对话补充排查信息。不能执行命令、不能修改配置、不能要求用户操作广告账户或把 Token/密码贴出来。',
    '请结合已有诊断资料和对话记录，用简洁中文回复用户最新消息；需要时继续追问关键信息；如果用户提供了新线索，可以更新原因列表和后续问题。',
    '只输出一个 JSON 对象，不要 Markdown 代码围栏，不要额外文字：',
    '{"reply":"回复用户的内容","summary":"可选：更新后的一句话判断","causes":[{"title":"原因","confidence":"high|medium|low","evidence":["依据"],"workarounds":["步骤"]}],"questions":["后续问题"]}',
    '',
    '已有诊断事实：',
    facts,
    '已有原因：',
    JSON.stringify(causes).slice(0, 4_000),
    '',
    '对话记录：',
    ...history.slice(0, -1),
    '',
    '用户最新消息：' + latest,
    '',
    '请只针对用户最新消息回复，输出 JSON。'
  ].join('\n')
}

function offlineChatReply(reason: string): string {
  return [
    `对话模型当前不可用（${reason}）。你的描述已记录到报告里。可以再补充这几项帮助定位：`,
    '1. 当时在做哪一步操作（例如点发送、打开连接页、刷新看板）；',
    '2. 是否每次都能重现，换一台电脑或换个网络是否一样；',
    '3. 报错发生前是否改过代理、浏览器扩展或连接配置；',
    '4. 如果方便，把报错原文或弹窗里的文字写上来（不要贴 Token、密码）。'
  ].join('\n')
}

function publicReport(state: ReportState): DiagnosticsReport {
  refreshReport(state)
  return JSON.parse(JSON.stringify(state.report)) as DiagnosticsReport
}

export async function runDiagnostics(deps: DiagnosticsDeps = {}): Promise<DiagnosticsReport> {
  const now = deps.now?.() ?? new Date()
  const deviceId = deps.deviceId ?? getDeviceId()
  const reportId = makeReportId(deviceId, now, deps.random)
  const facts = await (deps.collect ?? collectDiagnosticsFacts)(deviceId)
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
  if (userCount >= MAX_USER_MESSAGES) return { ok: false, error: '本次补充次数已达上限，请先保存报告发给团队。' }

  const at = new Date().toISOString()
  state.report.transcript.push({ role: 'user', content: message, at })
  const runner = deps.modelRunner ?? ((prompt, options) => callOmpModel(prompt, options))
  let reply = ''
  let source: 'model' | 'fallback' = 'fallback'

  try {
    const result = await runner(chatPrompt(state, message), { timeoutMs: 45_000 })
    if (result.ok) {
      const parsed = parseChatOutput(result.text)
      if (parsed) {
        reply = parsed.reply
        source = 'model'
        state.report.model = { used: true, ...(result.model ? { model: result.model } : {}) }
        if (parsed.causes && parsed.causes.length) {
          state.modelCauses = parsed.causes.map(cause => ({ ...cause, source: 'model' as const }))
        }
        if (parsed.questions) state.report.questions = parsed.questions
        if (parsed.summary) state.report.summary = parsed.summary
        state.modelUnavailable = null
      } else if (result.text.trim()) {
        reply = scrubDiagnosticsText(result.text.trim(), 2_000)
        source = 'model'
        state.report.model = { used: true, ...(result.model ? { model: result.model } : {}) }
        state.modelUnavailable = null
      } else {
        const reason = '模型没有返回内容'
        state.report.model = { used: false, reason }
        state.modelUnavailable = modelUnavailableCause(reason)
        reply = offlineChatReply(reason)
      }
    } else {
      const reason = describeModelFailure(result.reason)
      state.report.model = { used: false, reason }
      state.modelUnavailable = modelUnavailableCause(reason)
      reply = offlineChatReply(reason)
    }
  } catch {
    const reason = '模型调用异常'
    state.report.model = { used: false, reason }
    state.modelUnavailable = modelUnavailableCause(reason)
    reply = offlineChatReply(reason)
  }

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
