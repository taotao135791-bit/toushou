import { useNavigate } from 'react-router-dom'
import { ArrowLeft } from 'lucide-react'
import MemorySection from '../components/MemorySection'
import { useT } from '../i18n'

/** Long-term memory management, opened from Settings as a next-level page. */
export default function MemoryPage() {
  const t = useT()
  const navigate = useNavigate()
  const back = () => {
    navigate('/settings')
    // Settings is lazy-loaded: scroll back to the memory row once it mounts.
    const scrollWhenReady = (attempt: number) => {
      const element = document.getElementById('settings-nav-memory')
      if (element) { element.scrollIntoView({ block: 'start' }); return }
      if (attempt < 25) setTimeout(() => scrollWhenReady(attempt + 1), 100)
    }
    setTimeout(() => scrollWhenReady(0), 80)
  }
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="app-drag flex h-12 shrink-0 items-center gap-2 border-b border-line px-4">
        <button type="button" onClick={back}
          className="app-no-drag focus-ring flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[13px] font-medium text-cream-dim hover:bg-overlay hover:text-cream">
          <ArrowLeft size={15} aria-hidden="true" />{t('settings.memory.back')}
        </button>
        <h1 className="text-[13px] font-medium text-cream">{t('settings.memory.title')}</h1>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">
        <div className="mx-auto max-w-[760px]">
          <section className="rounded-2xl border border-line bg-ink-850 p-5 shadow-card">
            <MemorySection embedded />
          </section>
        </div>
      </div>
    </div>
  )
}
