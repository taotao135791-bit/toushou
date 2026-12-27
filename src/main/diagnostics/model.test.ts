import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() } }))

const mocks = vi.hoisted(() => ({
  cliPath: '/fake/omp-17',
  helpText: '',
  modelArgs: [] as string[][],
  prompts: [] as string[]
}))

vi.mock('../omp/OmpCapabilities', () => ({
  detectCli: () => ({ command: 'omp', path: mocks.cliPath, available: true }),
  executableSearchDirs: () => []
}))

vi.mock('../omp/env', () => ({
  resolveSubprocessEnv: (_mode: string, extra: Record<string, string>) => ({ ...extra })
}))

vi.mock('../command', () => ({
  spawnCommand: (_bin: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter
      stderr: EventEmitter
      stdin: { write: (s: string) => void; end: () => void }
      kill: () => void
    }
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = vi.fn(() => undefined)
    child.stdin = {
      end: () => undefined,
      write: (s: string) => {
        try {
          const frame = JSON.parse(s)
          if (frame.type === 'prompt') {
            mocks.prompts.push(frame.message)
            queueMicrotask(() => {
              child.stdout.emit('data', Buffer.from(JSON.stringify({
                type: 'message_update',
                assistantMessageEvent: { type: 'text_delta', delta: '{"summary":"synthetic","causes":[],"questions":[]}' }
              }) + '\n'))
              child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'agent_end', isTerminal: true }) + '\n'))
            })
          }
        } catch { /* ignore */ }
      }
    }
    queueMicrotask(() => {
      if (args.includes('--help')) {
        child.stdout.emit('data', Buffer.from(mocks.helpText))
        child.emit('close', 0)
      } else {
        mocks.modelArgs.push(args)
        child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'ready', protocolVersion: 1 }) + '\n'))
      }
    })
    return child
  }
}))

import { buildModelArgs, callOmpModel } from './model'

const HELP_17 = '--mode=<value> --no-session --no-tools --no-lsp --thinking=<value> --no-extensions --no-skills --no-rules --cwd=<value>'
const HELP_19 = `${HELP_17} --no-context-files --no-ui`

describe('diagnostics headless model CLI flags', () => {
  it('omits flags not supported by the target OMP binary and includes them on OMP 19.3', () => {
    const oldArgs = buildModelArgs(new Set(['mode', 'no-tools', 'no-session']), '/tmp/diag')
    expect(oldArgs).not.toContain('--no-ui')
    expect(oldArgs).not.toContain('--no-context-files')
    expect(oldArgs).toEqual(expect.arrayContaining(['--mode', 'rpc', '--no-tools', '--no-session', '--thinking', 'off']))

    const newArgs = buildModelArgs(new Set(['no-ui', 'no-context-files']), '/tmp/diag')
    expect(newArgs).toEqual(expect.arrayContaining(['--no-ui', '--no-context-files']))

    const probeFailed = buildModelArgs(null, '/tmp/diag')
    expect(probeFailed).not.toContain('--no-ui')
    expect(probeFailed).not.toContain('--no-context-files')
  })

  it('boots and prompts on an OMP 17.2.7-style binary without newer flags, then removes its temp cwd', async () => {
    mocks.helpText = HELP_17
    mocks.cliPath = '/fake/omp-17-unit'
    mocks.modelArgs.length = 0
    mocks.prompts.length = 0
    const result = await callOmpModel('synthetic prompt')
    expect(result.ok).toBe(true)
    expect(mocks.modelArgs).toHaveLength(1)
    expect(mocks.modelArgs[0]).not.toContain('--no-ui')
    expect(mocks.modelArgs[0]).not.toContain('--no-context-files')
    expect(mocks.prompts).toEqual(['synthetic prompt'])
    const cwdIndex = mocks.modelArgs[0].indexOf('--cwd')
    const spawnedCwd = mocks.modelArgs[0][cwdIndex + 1]
    expect(spawnedCwd.startsWith(path.join(tmpdir(), 'toushou-diag-'))).toBe(true)
    expect(existsSync(spawnedCwd)).toBe(false)
  })

  it('uses headless context-file flags when the binary advertises them (OMP 19.3)', async () => {
    mocks.helpText = HELP_19
    mocks.cliPath = '/fake/omp-19-unit'
    mocks.modelArgs.length = 0
    const result = await callOmpModel('synthetic prompt 2')
    expect(result.ok).toBe(true)
    expect(mocks.modelArgs[0]).toEqual(expect.arrayContaining(['--no-ui', '--no-context-files']))
  })
})
