import { beforeEach, expect, it, vi } from 'vitest'
import { windowsChatGptCodexDirectories, windowsCodexDirectories } from './CodexWindowsDiscovery'

const execFile = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ execFile }))
beforeEach(() => execFile.mockReset())

it('finds official standalone and npm directories without waiting for PATH to refresh', () => {
  expect(windowsCodexDirectories({
    CODEX_INSTALL_DIR: 'D:\\Codex CLI\\bin',
    LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
    APPDATA: 'C:\\Users\\tester\\AppData\\Roaming'
  })).toEqual([
    'D:\\Codex CLI\\bin',
    'C:\\Users\\tester\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin',
    'C:\\Users\\tester\\AppData\\Roaming\\npm'
  ])
  expect(windowsCodexDirectories({ CODEX_INSTALL_DIR: '.\\bin', LOCALAPPDATA: 'C:relative', USERPROFILE: 'D:\\Users\\测试' })).toEqual([
    'D:\\Users\\测试\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin',
    'D:\\Users\\测试\\AppData\\Roaming\\npm'
  ])
})

it('looks up the desktop package on a non-system drive with a bounded read-only probe', async () => {
  execFile.mockImplementationOnce((_command, _args, _options, reply) => reply(null, 'D:\\WindowsApps\\OpenAI.Codex_26.900_x64__example\r\nrelative\\directory\r\n'))
  const signal = new AbortController().signal
  await expect(windowsChatGptCodexDirectories({ SystemRoot: 'C:\\Windows' }, signal))
    .resolves.toEqual(['D:\\WindowsApps\\OpenAI.Codex_26.900_x64__example\\app\\resources'])
  expect(execFile).toHaveBeenCalledWith(
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', expect.stringContaining("Get-AppxPackage -Name 'OpenAI.Codex'")],
    expect.objectContaining({ timeout: 4000, windowsHide: true, signal }), expect.any(Function)
  )
  expect(execFile.mock.calls[0][1][4]).toContain("PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0'")
})

it('leaves package discovery optional when the command is blocked or cancelled', async () => {
  execFile.mockImplementationOnce((_command, _args, _options, reply) => reply(new Error('blocked'), ''))
  await expect(windowsChatGptCodexDirectories({ SystemRoot: 'C:\\Windows' })).resolves.toEqual([])
  await expect(windowsChatGptCodexDirectories({ SystemRoot: 'C:\\Windows' }, AbortSignal.abort())).resolves.toEqual([])
  expect(execFile).toHaveBeenCalledOnce()
})
