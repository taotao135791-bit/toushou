import type { ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { spawnCommand } from '../command'
import { detectCli, executableSearchDirs } from '../omp/OmpCapabilities'
import { resolveSubprocessEnv } from '../omp/env'
import { LineReader } from '../omp/OmpTransport'
import { scrubDiagnosticsText } from './scrub'

export type ModelCallResult =
  | { ok: true; text: string; model?: string }
  | { ok: false; reason: string }

function reasonText(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.split('\n')[0] : ''
  return scrubDiagnosticsText(text || '模型调用失败', 200)
}

/**
 * One-shot call to the user's configured conversation model through the
 * OMP runtime in headless RPC mode. The process gets NO tools, extensions,
 * skills, project rules or MCP servers, runs in an empty temp directory and
 * receives only the caller-built prompt.
 */
export async function callOmpModel(
  prompt: string,
  options: { timeoutMs?: number; cwd?: string } = {}
): Promise<ModelCallResult> {
  const cli = detectCli()
  if (!cli.available) return { ok: false, reason: '未找到 Oh My Pi 运行时' }
  const cwd = options.cwd ?? path.join(tmpdir(), 'toushou-diagnostics-cwd')
  try { mkdirSync(cwd, { recursive: true }) } catch { /* spawn will report */ }
  const args = [
    '--mode', 'rpc', '--no-ui', '--no-tools', '--no-extensions', '--no-skills',
    '--no-context-files', '--no-rules', '--no-lsp', '--no-session', '--thinking', 'off', '--cwd', cwd
  ]
  const env = resolveSubprocessEnv('inherit', {
    PATH: executableSearchDirs().join(path.delimiter),
    HOME: homedir(),
    FORCE_COLOR: '0',
    NO_COLOR: '1'
  })

  return await new Promise<ModelCallResult>((resolve) => {
    let settled = false
    let text = ''
    let modelLabel: string | undefined
    let stderrTail = ''
    let child: ChildProcess
    const timeoutMs = Math.max(5_000, options.timeoutMs ?? 45_000)
    const finish = (result: ModelCallResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (!result.ok) console.log('[diagnostics-model] unavailable:', result.reason)
      try { child?.stdin?.end() } catch { /* ignore */ }
      try { child?.kill() } catch { /* ignore */ }
      resolve(result)
    }
    const timer = setTimeout(() => finish({ ok: false, reason: `模型分析超时（${Math.round(timeoutMs / 1000)} 秒）` }), timeoutMs)

    const handleFrame = (frame: Record<string, unknown>) => {
      if (frame.type === 'response') {
        if (frame.id === 'state' && frame.success !== false && frame.data && typeof frame.data === 'object') {
          const model = (frame.data as Record<string, unknown>).model as Record<string, unknown> | undefined
          const id = typeof model?.id === 'string' ? model.id : ''
          const provider = typeof model?.provider === 'string' ? model.provider : ''
          if (id) modelLabel = provider ? `${provider}/${id}` : id
        }
        if (frame.id === 'ask' && frame.success === false) {
          finish({ ok: false, reason: reasonText(frame.error) })
        }
        return
      }
      if (frame.type === 'message_update') {
        const ev = frame.assistantMessageEvent as { type?: unknown; delta?: unknown } | undefined
        if (ev?.type === 'text_delta' && typeof ev.delta === 'string') text += ev.delta
        return
      }
      if (frame.type === 'message_end') {
        const msg = frame.message as { role?: unknown; stopReason?: unknown; errorMessage?: unknown } | undefined
        if (msg?.role === 'assistant' && msg.stopReason === 'error') {
          finish({ ok: false, reason: reasonText(msg.errorMessage) })
        }
        return
      }
      if (frame.type === 'prompt_result' && frame.agentInvoked === false) {
        finish({ ok: false, reason: reasonText(frame.error ?? '模型没有开始处理请求') })
        return
      }
      if (frame.type === 'error' && frame.recoverable !== true) {
        finish({ ok: false, reason: reasonText(frame.message) })
        return
      }
      if (frame.type === 'agent_end' && frame.isTerminal !== false) {
        const result = text.trim()
        finish(result ? { ok: true, text: result, model: modelLabel } : { ok: false, reason: '模型没有返回内容' })
      }
    }

    try {
      child = spawnCommand(cli.path ?? cli.command, args, {
        cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
      })
    } catch (error) {
      finish({ ok: false, reason: reasonText(error instanceof Error ? error.message : '无法启动模型运行时') })
      return
    }

    const reader = new LineReader()
    const onLine = (line: string) => {
      const trimmed = line.trim()
      if (!trimmed) return
      try {
        const frame = JSON.parse(trimmed) as Record<string, unknown>
        if (frame && typeof frame === 'object') handleFrame(frame)
      } catch { /* ignore non-JSON progress lines */ }
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      for (const event of reader.push(chunk)) if (event.kind === 'line') onLine(event.line)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2_000)
    })
    child.on('error', (error) => finish({ ok: false, reason: reasonText(error.message) }))
    child.on('close', (code) => {
      const rest = text.trim()
      if (rest) finish({ ok: true, text: rest, model: modelLabel })
      else finish({ ok: false, reason: code === 0 ? '模型没有返回内容' : reasonText(stderrTail || `模型进程退出（${code ?? '未知'}）`) })
    })

    try {
      child.stdin?.write(JSON.stringify({ id: 'state', type: 'get_state' }) + '\n')
      child.stdin?.write(JSON.stringify({ id: 'ask', type: 'prompt', message: prompt }) + '\n')
    } catch {
      finish({ ok: false, reason: '无法向模型发送诊断请求' })
    }
  })
}

export interface ModelAnalysisCause {
  title: string
  confidence: 'high' | 'medium' | 'low'
  evidence: string[]
  workarounds: string[]
}

export interface ModelAnalysis {
  summary?: string
  causes: ModelAnalysisCause[]
  questions: string[]
}

export interface ModelChatReply {
  reply: string
  verdict?: 'advice' | 'report'
  summary?: string
  causes?: ModelAnalysisCause[]
  questions?: string[]
}

function boundedString(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, max) : null
}

function boundedList(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return []
  return value.map(item => boundedString(item, maxChars)).filter((item): item is string => Boolean(item)).slice(0, maxItems)
}

function normalizeCause(raw: unknown): ModelAnalysisCause | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const row = raw as Record<string, unknown>
  const title = boundedString(row.title, 200)
  if (!title) return null
  const confidenceRaw = typeof row.confidence === 'string' ? row.confidence.toLowerCase() : ''
  const confidence = confidenceRaw === 'high' || confidenceRaw === 'low' ? confidenceRaw : 'medium'
  return {
    title,
    confidence,
    evidence: boundedList(row.evidence, 5, 300),
    workarounds: boundedList(row.workarounds, 6, 400)
  }
}

function parseCauses(value: unknown): ModelAnalysisCause[] {
  if (!Array.isArray(value)) return []
  return value.map(normalizeCause).filter((item): item is ModelAnalysisCause => Boolean(item)).slice(0, 5)
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  let cleaned = text.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(cleaned)
  if (fenced) cleaned = fenced[1].trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  } catch { return null }
}

export function parseAnalysisOutput(text: string): ModelAnalysis | null {
  const parsed = extractJsonObject(text)
  if (!parsed) return null
  if (!Array.isArray(parsed.causes)) return null
  return {
    ...(boundedString(parsed.summary, 400) ? { summary: boundedString(parsed.summary, 400)! } : {}),
    causes: parseCauses(parsed.causes),
    questions: boundedList(parsed.questions, 2, 240)
  }
}

export function parseChatOutput(text: string): ModelChatReply | null {
  const parsed = extractJsonObject(text)
  if (!parsed) return null
  const reply = boundedString(parsed.reply, 2_000)
  if (!reply) return null
  const causes = Array.isArray(parsed.causes) ? parseCauses(parsed.causes) : undefined
  const verdict = parsed.verdict === 'advice' || parsed.verdict === 'report' ? parsed.verdict : undefined
  return {
    reply,
    ...(verdict ? { verdict } : {}),
    ...(boundedString(parsed.summary, 400) ? { summary: boundedString(parsed.summary, 400)! } : {}),
    ...(causes && causes.length ? { causes } : {}),
    ...(Array.isArray(parsed.questions) ? { questions: boundedList(parsed.questions, 1, 240) } : {})
  }
}

export function describeModelFailure(reason: string): string {
  if (/未找到 Oh My Pi 运行时/.test(reason)) return '未找到运行时'
  if (/超时/.test(reason)) return '超时'
  if (/没有返回内容/.test(reason)) return '没有返回内容'
  if (/无法启动/.test(reason)) return '无法启动运行时'
  return reason.slice(0, 120)
}
