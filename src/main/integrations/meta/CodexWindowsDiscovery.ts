import { execFile } from 'node:child_process'
import { win32 as path } from 'node:path'

function localPath(value: string | undefined): value is string {
  return typeof value === 'string' && /^[a-z]:[\\/]/i.test(value)
}

/** Resolve known locations even when an open desktop app has an older PATH. */
export function windowsCodexDirectories(env: NodeJS.ProcessEnv): string[] {
  const { CODEX_INSTALL_DIR, LOCALAPPDATA, APPDATA, USERPROFILE } = env
  const local = localPath(LOCALAPPDATA) ? LOCALAPPDATA : localPath(USERPROFILE) ? path.join(USERPROFILE, 'AppData', 'Local') : undefined
  const roaming = localPath(APPDATA) ? APPDATA : localPath(USERPROFILE) ? path.join(USERPROFILE, 'AppData', 'Roaming') : undefined
  return [
    ...(localPath(CODEX_INSTALL_DIR) ? [path.normalize(CODEX_INSTALL_DIR)] : []),
    ...(local ? [path.join(local, 'Programs', 'OpenAI', 'Codex', 'bin')] : []),
    ...(roaming ? [path.join(roaming, 'npm')] : [])
  ]
}

const PACKAGE_QUERY = [
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false);',
  "Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction Stop",
  "| Where-Object PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0'",
  '| Sort-Object Version -Descending',
  '| Select-Object -ExpandProperty InstallLocation'
].join(' ')

/** Query only the signed-in user's registered ChatGPT/Codex MSIX package. */
export function windowsChatGptCodexDirectories(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string[]> {
  if (!localPath(env.SystemRoot) || signal?.aborted) return Promise.resolve([])
  const powerShell = path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise(resolve => {
    execFile(powerShell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', PACKAGE_QUERY], {
      windowsHide: true, timeout: 4000, maxBuffer: 16_384, encoding: 'utf8', signal
    }, (error, output) => {
      if (error) return resolve([])
      const roots = output.split(/\r?\n/).map(line => line.trim()).filter(localPath)
      resolve(roots.map(root => path.join(root, 'app', 'resources')))
    })
  })
}
