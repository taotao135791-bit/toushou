import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { AlertTriangle } from 'lucide-react'
import { useT } from '../i18n'

/**
 * 高风险功能的常驻提示：浏览器桥接开启时，应用顶部持续显示红色警告，
 * 并提供直达设置页关闭它的入口。状态每 10 秒刷新一次，设置页切换后会
 * 立即派发事件更新。
 */
export default function BridgeBanner() {
  const t = useT()
  const navigate = useNavigate()
  const [enabled, setEnabled] = useState(false)
  const [supported, setSupported] = useState<boolean | null>(null)

  useEffect(() => {
    let alive = true
    window.electronAPI.chromeBridgeEnvironment()
      .then(environment => { if (alive) setSupported(environment.supported) })
      .catch(() => undefined)
    return () => { alive = false }
  }, [])

  useEffect(() => {
    let alive = true
    const read = async () => {
      try {
        const policy = await window.electronAPI.chromeBridgePolicyGet()
        if (alive) setEnabled(policy.enabled)
      } catch { /* bridge IPC unavailable */ }
    }
    void read()
    const timer = setInterval(read, 10000)
    const onChanged = () => { void read() }
    window.addEventListener('toushou:bridge-policy-changed', onChanged)
    return () => {
      alive = false
      clearInterval(timer)
      window.removeEventListener('toushou:bridge-policy-changed', onChanged)
    }
  }, [])

  // 平台不支持桥接时（例如尚未接入主机的 macOS）不显示这条警告。
  if (!enabled || supported !== true) return null
  const openSettings = () => {
    navigate('/settings')
    // 设置页是懒加载、桥接区块也要等数据渲染，固定 60ms 往往还找不到节点。
    const scrollWhenReady = (attempt: number) => {
      const element = document.getElementById('settings-nav-chrome-bridge')
      if (element) { element.scrollIntoView({ block: 'start' }); return }
      if (attempt < 25) setTimeout(() => scrollWhenReady(attempt + 1), 100)
    }
    setTimeout(() => scrollWhenReady(0), 60)
  }
  return (
    <div role="alert" className="flex items-center justify-between gap-3 border-b border-red-700/60 bg-red-600 px-4 py-1.5 text-[12px] text-white">
      <span className="flex min-w-0 items-center gap-2">
        <AlertTriangle size={13} aria-hidden="true" />
        <span className="truncate">{t('bridgeBanner.enabled')}</span>
      </span>
      <button type="button" onClick={openSettings}
        className="shrink-0 rounded-md border border-white/40 bg-white/10 px-2.5 py-0.5 text-[12px] text-white hover:bg-white/20">
        {t('bridgeBanner.action')}
      </button>
    </div>
  )
}
