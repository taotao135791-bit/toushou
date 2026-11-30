import { AlertCircle } from 'lucide-react'
import { OMP_TARGET_VERSION } from '@shared/ompRuntime'
import type { InstallStatus } from '@shared/types'
import { useT } from '../i18n'

const stageText = {
  checking: 'setup.installChecking',
  verifying: 'setup.installVerifying',
  preparing: 'setup.installPreparing'
} as const

export default function OmpInstallProgress({ status }: { status: InstallStatus }) {
  const t = useT()
  if (status.type === 'idle' || status.type === 'success') return null

  if (status.type === 'error') {
    const fallback = t('setup.installFailed')
    const hasDetails = status.message && status.message !== fallback && status.message !== t('settings.ompUpdateDetectFailed')
    return (
      <div className="flex min-w-0 items-start gap-2 break-words text-left text-xs leading-5 text-red-500">
        <AlertCircle size={14} className="mt-0.5 shrink-0" />
        <div className="min-w-0">
          <p role="alert">{hasDetails ? fallback : status.message || fallback}</p>
          {hasDetails && (
            <details>
              <summary className="focus-ring cursor-pointer text-cream-dim">{t('setup.installDetails')}</summary>
              <p className="whitespace-pre-wrap">{status.message}</p>
            </details>
          )}
        </div>
      </div>
    )
  }

  const stage = status.type === 'downloading'
    ? t('setup.downloadingPercent', { version: OMP_TARGET_VERSION, progress: Math.round(status.progress) })
    : t(status.stage ? stageText[status.stage] : 'setup.installing', { version: OMP_TARGET_VERSION })
  return (
    <div className="w-full space-y-2 text-xs text-cream-dim">
      {status.type === 'downloading' && (
        <progress
          className="block h-1.5 w-full accent-accent"
          aria-label={t('setup.downloading')}
          max={100}
          value={status.progress}
        />
      )}
      <p role="status">{stage}</p>
    </div>
  )
}
