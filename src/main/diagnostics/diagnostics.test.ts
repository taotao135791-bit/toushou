import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiagnosticsFacts } from './collect'
import type { ModelCallResult } from './model'

const electronMock = vi.hoisted(() => ({ dir: '' }))
vi.mock('electron', () => ({
  app: {
    getPath: () => electronMock.dir,
    getVersion: () => '9.9.9',
    isPackaged: false,
    getLocale: () => 'zh-CN'
  },
  dialog: { showSaveDialog: vi.fn(async () => ({ canceled: true })) }
}))

import { getDeviceId, makeReportId } from './ids'
import { buildChecks, evaluateRules } from './rules'
import { buildDiagnosticsMarkdown } from './markdown'
import { parseAnalysisOutput, parseChatOutput } from './model'
import { chatDiagnostics, getDiagnosticsMarkdown, resetDiagnostics, runDiagnostics } from './service'

function facts(overrides: Partial<DiagnosticsFacts> = {}): DiagnosticsFacts {
  const base: DiagnosticsFacts = {
    generatedAt: '2026-12-24T08:00:00.000Z',
    deviceId: 'ABCDEFGHJK',
    app: {
      version: '9.9.9', packaged: false, electron: '33.4.11', node: '20.18.3',
      platform: 'win32', arch: 'x64', osRelease: '10.0.26100', locale: 'zh-CN'
    },
    env: { httpProxy: false, httpsProxy: false, allProxy: false, noProxy: false, noProxyLocalhost: false },
    omp: {
      command: 'omp', available: true, version: '19.3.0', cliVersion: '19.3.0',
      protocol: 1, protocolVersions: [1, 2], profile: 'current', capabilitiesAvailable: true
    },
    bridge: {
      enabled: true, supported: true, planned: false, platformLabel: 'Windows', connected: true,
      browsersKnown: true,
      browsers: [{ browser: 'chrome', version: '0.1.9' }],
      bundledExtensionVersion: '0.1.9', bundledFirefoxVersion: '0.1.5',
      stagedExtensionVersion: '0.1.9', stagedFirefoxVersion: '0.1.5',
      hostExists: true, hostRegistered: true, allowedHosts: 0, blockedHosts: 0
    },
    mcp: { servers: [{ name: 'socialpeta_mcp', transport: 'http', enabled: true, managed: true }] },
    packages: { tracked: 5, userRemoved: [] },
    logs: { tailBytes: 2048, errorLines: [] }
  }
  return { ...base, ...overrides, bridge: { ...base.bridge, ...(overrides.bridge ?? {}) } }
}

let tempDir = ''
beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'toushou-diag-test-'))
  electronMock.dir = tempDir
})
afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
})

describe('diagnostics ids', () => {
  it('creates a stable random device id and collision-resistant report ids', () => {
    const deviceId = getDeviceId()
    expect(deviceId).toMatch(/^[A-Z2-9]{10}$/)
    expect(getDeviceId()).toBe(deviceId)
    const now = new Date(2026, 11, 24, 15, 42, 5)
    const first = makeReportId(deviceId, now, () => 'ABCD')
    expect(first).toBe(`TS-${deviceId.slice(0, 6)}-261224-1542-ABCD`)
    expect(makeReportId(deviceId, now, () => 'WXYZ')).not.toBe(first)
  })
})

describe('diagnostics rules', () => {
  it('produces no causes for a clean environment and all passing checks', () => {
    const clean = facts()
    expect(evaluateRules(clean)).toEqual([])
    expect(buildChecks(clean).every(check => check.status === 'ok' || check.status === 'info')).toBe(true)
  })

  it('flags stale extension copies and browsers running old versions', () => {
    const causes = evaluateRules(facts({
      bridge: {
        enabled: true, supported: true, planned: false, platformLabel: 'Windows', connected: true,
        browsersKnown: true,
        browsers: [{ browser: 'chrome', version: '0.1.4' }, { browser: 'opera', version: '0.1.4' }],
        bundledExtensionVersion: '0.1.9', bundledFirefoxVersion: '0.1.5',
        stagedExtensionVersion: '0.1.6', stagedFirefoxVersion: '0.1.5',
        hostExists: true, hostRegistered: true, allowedHosts: 0, blockedHosts: 0
      }
    }))
    expect(causes.map(cause => cause.id)).toEqual(expect.arrayContaining(['TB-03', 'TB-04']))
    const oldBrowser = causes.find(cause => cause.id === 'TB-04')
    expect(oldBrowser?.evidence.join(' ')).toContain('0.1.4')
    expect(oldBrowser?.workarounds.join(' ')).toContain('刷新')
  })

  it('flags disabled or disconnected bridge, missing runtime and incompatible protocol', () => {
    expect(evaluateRules(facts({ bridge: { ...facts().bridge, enabled: false } })).map(c => c.id)).toContain('TB-01')
    expect(evaluateRules(facts({ bridge: { ...facts().bridge, connected: false, browsers: [] } })).map(c => c.id)).toContain('TB-02')
    expect(evaluateRules(facts({ bridge: { ...facts().bridge, hostExists: false } })).map(c => c.id)).toContain('TB-05')
    expect(evaluateRules(facts({ omp: { ...facts().omp, available: false } })).map(c => c.id)).toContain('TB-06')
    expect(evaluateRules(facts({ omp: { ...facts().omp, protocolVersions: [9] } })).map(c => c.id)).toContain('TB-07')
  })

  it('maps recent error lines to actionable causes and keeps evidence scrubbed', () => {
    const causes = evaluateRules(facts({
      logs: {
        tailBytes: 4096,
        errorLines: [
          '[2026-12-24T08:00:00.000Z] [ERROR] 400 This model\'s maximum context length is 1048576 tokens',
          '[2026-12-24T08:01:00.000Z] [ERROR] request failed: fetch failed ECONNREFUSED (HTTP_PROXY=http://127.0.0.1:7897)',
          '[2026-12-24T08:02:00.000Z] [ERROR] browser bridge: call-unbound',
          '[2026-12-24T08:03:00.000Z] [ERROR] HTTP 429 rate limit exceeded'
        ]
      }
    }))
    const ids = causes.map(cause => cause.id)
    expect(ids).toEqual(expect.arrayContaining(['TB-08', 'TB-10', 'TB-11', 'TB-13']))
    const network = causes.find(cause => cause.id === 'TB-11')
    expect(network?.evidence.some(item => item.includes('ECONNREFUSED'))).toBe(true)
    expect(network?.workarounds.join(' ')).toContain('代理')
  })
})

describe('diagnostics model output parsing', () => {
  it('parses fenced analysis JSON and rejects malformed output', () => {
    const text = '```json\n{"summary":"桥接扩展版本旧","causes":[{"title":"扩展过旧","confidence":"high","evidence":["0.1.4 vs 0.1.9"],"workarounds":["刷新扩展"]}],"questions":["用的哪个浏览器？"]}\n```'
    expect(parseAnalysisOutput(text)).toEqual({
      summary: '桥接扩展版本旧',
      causes: [{ title: '扩展过旧', confidence: 'high', evidence: ['0.1.4 vs 0.1.9'], workarounds: ['刷新扩展'] }],
      questions: ['用的哪个浏览器？']
    })
    expect(parseAnalysisOutput('not json')).toBeNull()
    expect(parseAnalysisOutput('{"summary":"missing causes"}')).toBeNull()
    expect(parseChatOutput('{"reply":"请告诉我用的哪个浏览器","questions":["Chrome 还是 Opera？"]}')).toEqual({
      reply: '请告诉我用的哪个浏览器',
      questions: ['Chrome 还是 Opera？']
    })
  })
})

describe('diagnostics service', () => {
  const successRunner = async (prompt: string): Promise<ModelCallResult> => {
    if (prompt.includes('用户最新补充')) {
      return {
        ok: true,
        model: 'deepseek/deepseek-v4-pro',
        text: JSON.stringify({
          verdict: 'advice',
          reply: '根据你的描述，先刷新浏览器桥接扩展再重试。',
          summary: '桥接扩展版本过旧',
          causes: [{ title: '浏览器扩展版本过旧', confidence: 'high', evidence: ['Chrome 0.1.4'], workarounds: ['刷新扩展'] }],
          questions: []
        })
      }
    }
    return {
      ok: true,
      model: 'deepseek/deepseek-v4-pro',
      text: JSON.stringify({
        summary: '主要问题是桥接扩展版本过旧',
        causes: [{ title: '扩展副本不是最新版', confidence: 'high', evidence: ['本机副本 0.1.6，随应用 0.1.9'], workarounds: ['设置页点刷新扩展文件并刷新浏览器扩展'] }],
        questions: ['你用的是 Chrome 还是 Opera？']
      })
    }
  }

  it('uses the conversation model first and merges rule + model causes', async () => {
    const report = await runDiagnostics({
      deviceId: 'ABCDEFGHJK',
      now: () => new Date(2026, 11, 24, 15, 42),
      random: () => 'Q7M2',
      collect: async () => facts({
        bridge: {
          enabled: true, supported: true, planned: false, platformLabel: 'Windows', connected: true,
          browsersKnown: true,
          browsers: [{ browser: 'chrome', version: '0.1.4' }],
          bundledExtensionVersion: '0.1.9', bundledFirefoxVersion: '0.1.5',
          stagedExtensionVersion: '0.1.6', stagedFirefoxVersion: '0.1.5',
          hostExists: true, hostRegistered: true, allowedHosts: 0, blockedHosts: 0
        }
      }),
      modelRunner: successRunner
    })
    expect(report.reportId).toBe('TS-ABCDEF-261224-1542-Q7M2')
    expect(report.model).toEqual({ used: true, model: 'deepseek/deepseek-v4-pro' })
    expect(report.summary).toContain('桥接扩展')
    expect(report.causes.some(cause => cause.source === 'rule' && cause.id === 'TB-03')).toBe(true)
    expect(report.causes.some(cause => cause.source === 'model' && cause.title === '扩展副本不是最新版')).toBe(true)
    expect(report.questions).toEqual(['你用的是 Chrome 还是 Opera？'])
    expect(getDiagnosticsMarkdown(report.reportId)).toContain('你用的是 Chrome 还是 Opera？')
    expect(resetDiagnostics(report.reportId)).toBe(true)
    expect(getDiagnosticsMarkdown(report.reportId)).toBeNull()
    expect(resetDiagnostics(report.reportId)).toBe(false)
  })

  it('falls back to local rules when the model is unavailable and supports follow-up chat', async () => {
    const failingRunner = async (): Promise<ModelCallResult> => ({ ok: false, reason: '模型分析超时（25 秒）' })
    const collect = async () => facts({ logs: { tailBytes: 100, errorLines: ['[x] [ERROR] fetch failed ECONNREFUSED'] } })
    const report = await runDiagnostics({
      deviceId: 'ABCDEFGHJK', random: () => 'AAAA',
      collect,
      modelRunner: failingRunner
    })
    expect(report.model).toEqual({ used: false, reason: '超时' })
    expect(report.causes.some(cause => cause.id === 'TB-17')).toBe(true)
    expect(report.causes.some(cause => cause.id === 'TB-11')).toBe(true)

    const chat = await chatDiagnostics(report.reportId, '我点发送的时候提示连接失败，换网络也一样', { modelRunner: failingRunner, collect })
    expect(chat.ok).toBe(true)
    if (!chat.ok) return
    expect(chat.reply).toContain('本地规则')
    expect(chat.report.verdict).toBe('advice')
    expect(chat.report.transcript).toHaveLength(2)
    expect(chat.report.transcript[1].source).toBe('fallback')
    const second = await chatDiagnostics(report.reportId, '还是不行', { modelRunner: failingRunner, collect })
    expect(second.ok).toBe(true)
    const third = await chatDiagnostics(report.reportId, '第三次补充', { modelRunner: failingRunner, collect })
    expect(third).toMatchObject({ ok: false, error: expect.stringContaining('2 次') })
  })

  it('recommends sending the report when no rule or model can give a fix', async () => {
    const failingRunner = async (): Promise<ModelCallResult> => ({ ok: false, reason: '模型分析超时（25 秒）' })
    const collect = async () => facts()
    const report = await runDiagnostics({
      deviceId: 'ABCDEFGHJK', random: () => 'CCCC',
      collect,
      modelRunner: failingRunner
    })
    const chat = await chatDiagnostics(report.reportId, '连接页偶尔失败', { modelRunner: failingRunner, collect })
    expect(chat.ok).toBe(true)
    if (!chat.ok) return
    expect(chat.report.verdict).toBe('report')
    expect(chat.reply).toContain('保存')
    expect(chat.report.questions).toEqual([])
    const markdown = getDiagnosticsMarkdown(report.reportId)
    expect(markdown).toContain('需要开发团队进一步排查')
    expect(markdown).toContain('连接页偶尔失败')
  })

  it('clears follow-up questions when the model decides the issue needs the dev team', async () => {
    const reportRunner = async (prompt: string): Promise<ModelCallResult> => ({
      ok: true,
      model: 'deepseek/deepseek-v4-pro',
      text: JSON.stringify(prompt.includes('用户最新补充')
        ? { verdict: 'report', reply: '需要开发团队进一步排查，请保存或复制报告发给团队。', questions: ['不用再问的问题'] }
        : { summary: '待确认', causes: [], questions: [] })
    })
    const collect = async () => facts()
    const report = await runDiagnostics({
      deviceId: 'ABCDEFGHJK', random: () => 'DDDD',
      collect,
      modelRunner: reportRunner
    })
    const chat = await chatDiagnostics(report.reportId, '点刷新后还是失败', { modelRunner: reportRunner, collect })
    expect(chat.ok).toBe(true)
    if (!chat.ok) return
    expect(chat.report.verdict).toBe('report')
    expect(chat.report.questions).toEqual([])
    expect(getDiagnosticsMarkdown(report.reportId)).toContain('需要开发团队进一步排查')
  })

  it('updates causes and replies during model-assisted follow-up, and scrubs secrets in the report', async () => {
    const collect = async () => facts({
      env: { httpProxy: true, httpsProxy: false, allProxy: false, noProxy: false, noProxyLocalhost: false },
      logs: {
        tailBytes: 100,
        errorLines: [
          '[2026-12-24T08:00:00.000Z] [ERROR] Authorization: Bearer secret-token-value-123456789',
          '[2026-12-24T08:01:00.000Z] [ERROR] failed at C:\\Users\\Alice\\AppData\\Roaming\\toushou\\logs\\main.log'
        ]
      }
    })
    const report = await runDiagnostics({
      deviceId: 'ABCDEFGHJK', random: () => 'BBBB',
      collect,
      modelRunner: successRunner
    })
    const chat = await chatDiagnostics(report.reportId, '刚才把 Token 贴错了 Bearer another-secret-token-987654321', { modelRunner: successRunner, collect })
    expect(chat.ok).toBe(true)
    if (!chat.ok) return
    expect(chat.reply).toContain('刷新浏览器桥接扩展')
    expect(chat.report.verdict).toBe('advice')
    expect(chat.report.causes.some(cause => cause.source === 'model' && cause.title === '浏览器扩展版本过旧')).toBe(true)
    const markdown = getDiagnosticsMarkdown(report.reportId)
    expect(markdown).toBeTruthy()
    expect(markdown).toContain(`# 投手故障诊断报告`)
    expect(markdown).toContain(report.reportId)
    expect(markdown).toContain('对话补充')
    expect(markdown).toContain('刚才把 Token 贴错了')
    expect(markdown).toContain('根据你的描述，先刷新浏览器桥接扩展再重试')
    expect(markdown).not.toContain('secret-token-value-123456789')
    expect(markdown).not.toContain('another-secret-token-987654321')
    expect(markdown).not.toContain('Alice')
    expect(markdown).toContain('HTTP_PROXY')
    const direct = buildDiagnosticsMarkdown(report, facts())
    expect(direct).toContain('最近错误/警告摘录')
  })
})
