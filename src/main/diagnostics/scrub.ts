import { homedir } from 'node:os'
import { app } from 'electron'
import { redactSecrets } from '../lib/logger'

/**
 * Last line of defence before any diagnostics text leaves the app. Callers
 * already pass redacted log lines; this additionally strips local user paths
 * and credential shapes from user-supplied text.
 */
export function scrubDiagnosticsText(raw: string, limit = 20_000): string {
  let text = typeof raw === 'string' ? raw : String(raw ?? '')
  text = redactSecrets(text)
  const replacements: Array<[string, string]> = []
  const home = (() => { try { return homedir() } catch { return '' } })()
  const userData = (() => { try { return app.getPath('userData') } catch { return '' } })()
  if (userData) replacements.push([userData, '<应用数据>'])
  if (home) replacements.push([home, '<用户目录>'])
  for (const [needle, label] of replacements) {
    if (!needle) continue
    text = text.split(needle).join(label)
    const unix = needle.replace(/\\/g, '/')
    if (unix !== needle) text = text.split(unix).join(label)
  }
  text = text
    .replace(/([A-Za-z]:\\Users\\)[^\\\s"'<>]+/g, '$1<用户>')
    .replace(/(\/Users\/)[^/\s"'<>]+/g, '$1<用户>')
    .replace(/(\/home\/)[^/\s"'<>]+/g, '$1<用户>')
  return text.length > limit ? text.slice(0, limit) + '\n…（已截断）' : text
}
