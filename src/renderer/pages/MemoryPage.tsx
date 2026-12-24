import MemorySection from '../components/MemorySection'
import { useT } from '../i18n'

/** Long-term memory management, opened as its own page (like Connections). */
export default function MemoryPage() {
  const t = useT()
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="app-drag flex h-12 shrink-0 items-center border-b border-line px-4">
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
