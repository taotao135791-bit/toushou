import type { DiagnosticsCause, DiagnosticsCheck, DiagnosticsConfidence, DiagnosticsReport } from '../../shared/diagnostics'
import type { DiagnosticsFacts } from './collect'
import { scrubDiagnosticsText } from './scrub'

const CONFIDENCE_LABEL: Record<DiagnosticsConfidence, string> = { high: '高', medium: '中', low: '低' }
const STATUS_LABEL: Record<DiagnosticsCheck['status'], string> = { ok: '正常', warn: '注意', error: '异常', info: '信息' }

function cell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 400)
}

function bulletList(items: string[], max = 8): string[] {
  return items.filter(Boolean).slice(0, max).map(item => `- ${item}`)
}

function causeBlock(cause: DiagnosticsCause, index: number): string {
  const source = cause.source === 'rule' ? `本地规则${cause.id ? ' ' + cause.id : ''}` : 'AI 分析'
  const lines = [`### ${index}. [${source}] ${scrubDiagnosticsText(cause.title, 200)}（把握：${CONFIDENCE_LABEL[cause.confidence]}）`, '']
  if (cause.evidence.length) {
    lines.push('**依据**', ...bulletList(cause.evidence.map(item => scrubDiagnosticsText(item, 300)), 5), '')
  }
  if (cause.workarounds.length) {
    lines.push('**可以先试**')
    cause.workarounds.slice(0, 6).forEach((item, i) => lines.push(`${i + 1}. ${scrubDiagnosticsText(item, 400)}`))
    lines.push('')
  }
  return lines.join('\n')
}

function factsSummary(facts: DiagnosticsFacts): string[] {
  const bridge = facts.bridge
  const proxy = [
    facts.env.httpProxy && 'HTTP_PROXY', facts.env.httpsProxy && 'HTTPS_PROXY', facts.env.allProxy && 'ALL_PROXY'
  ].filter(Boolean).join('、') || '无'
  const browsers = bridge.browsers.length
    ? bridge.browsers.map(info => `${info.browser}${info.version ? ' ' + info.version : ''}`).join('、')
    : '无'
  const disabledMcp = facts.mcp.servers.filter(server => !server.enabled).map(server => server.name)
  return [
    `- 系统：${facts.app.platform} ${facts.app.osRelease}（${facts.app.arch}），语言 ${facts.app.locale}`,
    `- 应用：投手 ${facts.app.version}，Electron ${facts.app.electron}，Node ${facts.app.node}，${facts.app.packaged ? '安装版' : '开发版'}`,
    `- OMP 运行时：${facts.omp.available ? `可用（${facts.omp.command}${facts.omp.version ? ' ' + facts.omp.version : ''}）` : '未找到'}，RPC 协议：${facts.omp.protocol ?? '未知'}`,
    `- 代理环境变量：${proxy}${facts.env.noProxy ? `；NO_PROXY ${facts.env.noProxyLocalhost ? '包含本机回环' : '未包含本机回环'}` : ''}`,
    `- MCP：共 ${facts.mcp.servers.length} 个，已禁用 ${disabledMcp.length ? disabledMcp.join('、') : '无'}`,
    `- 浏览器桥接：${bridge.enabled ? '已开启' : '已关闭'}，平台${bridge.supported ? '支持' : '未接入'}，已连接浏览器：${browsers}`,
    `- 桥接扩展版本：随应用 Chromium ${bridge.bundledExtensionVersion ?? '未知'} / Firefox ${bridge.bundledFirefoxVersion ?? '未知'}；本机副本 Chromium ${bridge.stagedExtensionVersion ?? '无'} / Firefox ${bridge.stagedFirefoxVersion ?? '无'}；宿主${bridge.hostExists ? '存在' : '缺失'}、${bridge.hostRegistered ? '已注册' : '未注册'}`,
    `- 内置工具包：记录 ${facts.packages.tracked} 个${facts.packages.userRemoved.length ? '，用户移除：' + facts.packages.userRemoved.join('、') : ''}`
  ]
}

export function buildDiagnosticsMarkdown(report: DiagnosticsReport, facts: DiagnosticsFacts): string {
  const lines: string[] = []
  lines.push('# 投手故障诊断报告', '')
  lines.push(`- 报告编号：${report.reportId}`)
  lines.push(`- 设备编号：${report.deviceId}`)
  lines.push(`- 生成时间：${report.generatedAt}`)
  lines.push(`- 应用版本：投手 ${report.appVersion}（${report.platform}）`)
  lines.push(`- 对话模型分析：${report.model.used ? `已使用 ${report.model.model ?? '对话模型'}` : `不可用（${report.model.reason ?? '未知原因'}），以下为本地规则结果`}`)
  if (report.verdict) {
    lines.push(`- 处理结论：${report.verdict === 'report' ? '需要开发团队进一步排查，请保存本报告发给团队' : '已有可先尝试的操作建议'}`)
  }
  lines.push('')

  if (report.summary) {
    lines.push('## 总体判断', '', scrubDiagnosticsText(report.summary, 600), '')
  }

  lines.push('## 初步结论', '')
  if (report.causes.length) {
    report.causes.forEach((cause, index) => lines.push(causeBlock(cause, index + 1)))
  } else {
    lines.push('本地规则暂未命中明确原因。以下是体检查到的信息，请把本报告发给投手团队进一步分析。', '')
  }

  if (report.questions.length) {
    lines.push('## 还想请你确认', '')
    report.questions.slice(0, 2).forEach(question => lines.push(`- ${scrubDiagnosticsText(question, 240)}`))
    lines.push('')
  }

  lines.push('## 体检明细', '', '| 检查项 | 结果 | 说明 |', '| --- | --- | --- |')
  for (const check of report.checks) {
    lines.push(`| ${cell(check.label)} | ${STATUS_LABEL[check.status]} | ${cell(scrubDiagnosticsText(check.detail, 400))} |`)
  }
  lines.push('')

  lines.push('## 环境与配置摘要', '', ...factsSummary(facts).map(line => scrubDiagnosticsText(line, 600)), '')

  lines.push('## 对话补充', '')
  if (report.transcript.length) {
    for (const message of report.transcript.slice(-16)) {
      const who = message.role === 'user' ? '用户' : '诊断助手'
      lines.push(`**${who}**（${message.at}）：${scrubDiagnosticsText(message.content, 2000).replace(/\r?\n/g, ' ')}`, '')
    }
  } else {
    lines.push('（无补充对话）', '')
  }

  lines.push('## 最近错误/警告摘录', '')
  const excerpt = facts.logs.errorLines.slice(-30).map(line => scrubDiagnosticsText(line, 500))
  if (excerpt.length) {
    lines.push('~~~~text', ...excerpt, '~~~~', '')
  } else {
    lines.push('（最近日志中没有错误或警告）', '')
  }

  lines.push('---', '')
  lines.push(`请把这份报告发送给投手团队，报告编号 ${report.reportId} 便于归档。报告只包含脱敏后的环境、错误信息与你在诊断中的补充说明，不包含 Token、密码或日常聊天内容。`)
  const text = lines.join('\n')
  return text.length > 60_000 ? text.slice(0, 60_000) + '\n…（报告过长已截断）' : text
}
