import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Brain, ChevronRight } from 'lucide-react'
import { useAppStore } from '../store'
import { useT } from '../i18n'

/** Compact Settings entry; the full memory manager lives on /memory. */
export default function MemorySettingsEntry() {
  const t = useT()
  const navigate = useNavigate()
  const cwd = useAppStore((s) => s.currentWorkspace?.realPath ?? null)
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [counts, setCounts] = useState<{ global: number; project: number } | null>(null)

  useEffect(() => {
    let active = true
    void window.electronAPI.getStore('memoryEnabled').then(value => {
      if (active) setEnabled(value !== false)
    }).catch(() => { if (active) setEnabled(true) })
    void window.electronAPI.memoryList(cwd).then(layers => {
      if (active) setCounts({ global: layers.global.length, project: layers.project.length })
    }).catch(() => { if (active) setCounts({ global: 0, project: 0 }) })
    return () => { active = false }
  }, [cwd])

  return (
    <div className="flex items-center justify-between gap-3 py-3">
      <div className="flex min-w-0 items-start gap-2.5">
        <span aria-hidden="true" className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-overlay text-cream-dim">
          <Brain size={15} />
        </span>
        <div className="min-w-0">
          <div className="text-[13px] text-cream">{t('settings.memory.title')}</div>
          <p className="mt-0.5 text-[11px] leading-4 text-cream-faint">
            {enabled === null
              ? t('settings.memory.storageLoading')
              : enabled
                ? `${t('settings.memory.entryOn')} · ${t('settings.memory.entryGlobalCount', { count: counts?.global ?? '…' })}${cwd ? ' · ' + t('settings.memory.entryProjectCount', { count: counts?.project ?? '…' }) : ''}`
                : t('settings.memory.entryOff')}
          </p>
        </div>
      </div>
      <button
        type="button"
        onClick={() => navigate('/memory')}
        className="focus-ring flex min-h-8 shrink-0 items-center gap-1 rounded-full border border-line px-3 py-1.5 text-[12px] text-cream-dim transition-colors hover:bg-overlay hover:text-cream"
      >
        {t('settings.memory.open')}
        <ChevronRight size={13} aria-hidden="true" />
      </button>
    </div>
  )
}
