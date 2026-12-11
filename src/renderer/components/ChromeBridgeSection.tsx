import { useEffect, useState } from 'react'
import { useT } from '../i18n'
import JellyToggle from './effects/JellyToggle'

interface BridgePolicy {
  enabled: boolean
  allowedHosts: string[]
  blockedHosts: string[]
}

interface SetupTarget {
  browser: string
  url: string
  installed: boolean
  staged: boolean
  stagedVersion?: string
  stagedPath?: string
  importPath?: string
}

interface BridgeEnvironment {
  platform: 'win32' | 'darwin' | 'other'
  label: string
  supported: boolean
  planned: boolean
  installMode: 'registry' | 'files'
  nativeHostDirs: Record<string, string[]>
}

const BROWSER_LABELS: Record<string, string> = {
  chrome: 'Chrome',
  edge: 'Edge',
  opera: 'Opera',
  brave: 'Brave',
  vivaldi: 'Vivaldi',
  firefox: 'Firefox'
}

/**
 * 设置页的浏览器桥接控制：总开关（一键断桥）、扩展安装/引导、
 * 站点白/黑名单、审计日志入口。
 * 关闭时 Main 会停掉命名管道并踢掉所有浏览器主机连接，任何桥接动作都会被拒绝。
 */
export default function ChromeBridgeSection() {
  const t = useT()
  const [policy, setPolicy] = useState<BridgePolicy | null>(null)
  const [browsers, setBrowsers] = useState<Array<{ browser: string; version?: string }>>([])
  const [targets, setTargets] = useState<SetupTarget[]>([])
  const [copied, setCopied] = useState('')
  const [openError, setOpenError] = useState('')
  const [openHint, setOpenHint] = useState('')
  const [staged, setStaged] = useState<Record<string, { extensionPath: string; importPath: string; version: string; hostRegistered: boolean; error?: string }>>({})
  const [guide, setGuide] = useState('')
  const [staging, setStaging] = useState('')
  const [pathCopied, setPathCopied] = useState('')
  const [checks, setChecks] = useState<Record<string, { responsive: boolean; version?: string; error?: string }>>({})
  const [unknownCount, setUnknownCount] = useState(0)
  const [checking, setChecking] = useState(false)
  const [checkSummary, setCheckSummary] = useState('')
  const [environment, setEnvironment] = useState<BridgeEnvironment | null>(null)
  const [envChecking, setEnvChecking] = useState(false)
  const [allowed, setAllowed] = useState('')
  const [blocked, setBlocked] = useState('')
  const [saved, setSaved] = useState(false)
  const [pending, setPending] = useState(false)

  const refreshInfo = async () => {
    const info = await window.electronAPI.chromeBridgeInfo()
    setBrowsers(info.browsers ?? [])
  }

  const applySetup = (setup: SetupTarget[]) => {
    setTargets(setup)
    // 用磁盘上的副本状态初始化“已安装”，避免重启后又显示成未安装。
    setStaged(prev => {
      const next: typeof prev = {}
      for (const target of setup) {
        if (!target.staged || !target.stagedPath || !target.importPath) continue
        next[target.browser] = {
          extensionPath: target.stagedPath,
          importPath: target.importPath,
          version: target.stagedVersion ?? '',
          hostRegistered: prev[target.browser]?.hostRegistered ?? true
        }
      }
      return next
    })
  }

  const load = async () => {
    const [next, info, setup, env] = await Promise.all([
      window.electronAPI.chromeBridgePolicyGet(),
      window.electronAPI.chromeBridgeInfo(),
      window.electronAPI.chromeBridgeSetupTargets(),
      window.electronAPI.chromeBridgeEnvironment()
    ])
    setPolicy(next)
    setAllowed(next.allowedHosts.join('\n'))
    setBlocked(next.blockedHosts.join('\n'))
    setBrowsers(info.browsers ?? [])
    applySetup(setup)
    setEnvironment(env)
  }

  useEffect(() => { void load().catch(() => undefined) }, [])

  const toggle = async (enabled: boolean) => {
    setOpenError('')
    setPending(true)
    try {
      const next = await window.electronAPI.chromeBridgeSetEnabled(enabled)
      if (!next) return
      setPolicy(next)
      await refreshInfo()
      window.dispatchEvent(new Event('toushou:bridge-policy-changed'))
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : String(error))
    } finally { setPending(false) }
  }

  const save = async () => {
    setSaved(false)
    setOpenError('')
    try {
      const next = await window.electronAPI.chromeBridgePolicySet(allowed.split('\n'), blocked.split('\n'))
      if (!next) return
      setPolicy(next)
      setAllowed(next.allowedHosts.join('\n'))
      setBlocked(next.blockedHosts.join('\n'))
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : String(error))
    }
  }

  const openPage = async (target: SetupTarget) => {
    setOpenError('')
    setOpenHint('')
    const result = await window.electronAPI.chromeBridgeOpenExtensionPage(target.browser)
    if (!result.opened) {
      await navigator.clipboard.writeText(result.url).catch(() => undefined)
      setOpenError(result.error ?? t('settings.chromeBridge.openFailed'))
      return
    }
    // 新版 Chromium 会忽略命令行里的 chrome:// 地址，所以把地址一并复制并提示粘贴。
    await navigator.clipboard.writeText(result.url).catch(() => undefined)
    setOpenHint(t('settings.chromeBridge.openHint', { url: result.url }))
  }

  const copyUrl = async (target: SetupTarget) => {
    await navigator.clipboard.writeText(target.url)
    setCopied(target.browser)
    setTimeout(() => setCopied(''), 2000)
  }

  const install = async (target: SetupTarget) => {
    setOpenError('')
    setStaging(target.browser)
    try {
      const result = await window.electronAPI.chromeBridgePrepareExtension(target.browser)
      if (!result) return
      setStaged(prev => ({ ...prev, [target.browser]: result }))
      setGuide(target.browser)
      await navigator.clipboard.writeText(result.importPath).catch(() => undefined)
      setPathCopied(target.browser)
      setTimeout(() => setPathCopied(''), 2000)
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : String(error))
    } finally {
      setStaging('')
    }
  }

  const copyImportPath = async (target: SetupTarget) => {
    const entry = staged[target.browser]
    if (!entry) return
    await navigator.clipboard.writeText(entry.importPath)
    setPathCopied(target.browser)
    setTimeout(() => setPathCopied(''), 2000)
  }

  const guideSteps = (target: SetupTarget) => target.browser === 'firefox'
    ? ['firefoxStep1', 'firefoxStep2', 'firefoxStep3', 'firefoxStep4'] as const
    : ['chromiumStep1', 'chromiumStep2', 'chromiumStep3', 'chromiumStep4', 'chromiumStep5'] as const

  const check = async () => {
    setChecking(true)
    setCheckSummary('')
    try {
      // 只刷新连接与探测；不要重载表单，避免覆盖用户未保存的站点规则。
      await refreshInfo()
      const probes = await window.electronAPI.chromeBridgeProbe()
      const map: Record<string, { responsive: boolean; version?: string; error?: string }> = {}
      for (const probe of probes) map[probe.browser] = probe
      setChecks(map)
      setUnknownCount(probes.filter(probe => probe.browser === 'unknown').length)
      setCheckSummary(probes.length === 0
        ? t('settings.chromeBridge.checkNone')
        : t('settings.chromeBridge.checkSummary', {
          ok: probes.filter(probe => probe.responsive).length,
          total: probes.length
        }))
    } finally {
      setChecking(false)
    }
  }

  const detectEnvironment = async () => {
    setEnvChecking(true)
    try {
      setEnvironment(await window.electronAPI.chromeBridgeEnvironment())
    } finally {
      setEnvChecking(false)
    }
  }

  const enabled = policy?.enabled ?? false
  const environmentStatus = (env: BridgeEnvironment) => env.supported
    ? t('settings.chromeBridge.envSupported', { label: env.label })
    : env.planned
      ? t('settings.chromeBridge.envPlanned', { label: env.label })
      : t('settings.chromeBridge.envUnsupported', { label: env.label })
  return (
    <>
      <div className="flex items-center justify-between gap-3 py-2.5">
        <div className="min-w-0">
          <div className="text-[13px] text-cream">{t('settings.chromeBridge.envTitle')}</div>
          <div className={`mt-0.5 text-[11px] ${environment && !environment.supported ? 'text-amber-600' : 'text-cream-faint'}`}>
            {environment ? environmentStatus(environment) : t('settings.chromeBridge.envUnknown')}
          </div>
        </div>
        <button type="button" onClick={() => void detectEnvironment()} disabled={envChecking}
          className="shrink-0 rounded-lg border border-line bg-overlay px-2.5 py-1 text-[11px] text-cream hover:bg-overlay-strong disabled:opacity-50">
          {envChecking ? t('settings.chromeBridge.envChecking') : t('settings.chromeBridge.envDetect')}
        </button>
      </div>
      {environment && !environment.supported && (
        <div className="py-2.5">
          {environment.planned && (
            <>
              <p className="text-[11px] text-amber-600">{t('settings.chromeBridge.macPending')}</p>
              <div className="mt-2 text-[13px] text-cream">{t('settings.chromeBridge.macDirsTitle')}</div>
              <div className="mt-1 space-y-1">
                {Object.entries(environment.nativeHostDirs).map(([browser, dirs]) => (
                  <div key={browser} className="flex flex-wrap items-center gap-2">
                    <span className="w-16 text-[12px] text-cream">{BROWSER_LABELS[browser] ?? browser}</span>
                    <span className="break-all font-mono text-[10px] text-cream-faint">{dirs.join('  |  ')}</span>
                    <button type="button" onClick={() => void navigator.clipboard.writeText(dirs.join('\n'))}
                      className="rounded-lg border border-line bg-overlay px-2 py-0.5 text-[10px] text-cream hover:bg-overlay-strong">
                      {t('settings.chromeBridge.copyDir')}
                    </button>
                  </div>
                ))}
              </div>
              <p className="mt-2 text-[11px] text-cream-dim">{t('settings.chromeBridge.macSteps')}</p>
            </>
          )}
          {!environment.planned && (
            <p className="text-[11px] text-amber-600">{t('settings.chromeBridge.envUnsupported', { label: environment.label })}</p>
          )}
        </div>
      )}
      {environment?.supported === true && (
        <>
      <div className="flex items-center justify-between gap-3 py-2.5">
        <div className="min-w-0">
          <div className="text-[13px] text-cream">{t('settings.chromeBridge.enable')}</div>
          <div className="mt-0.5 text-[11px] text-cream-faint">{t('settings.chromeBridge.hint')}</div>
        </div>
        <JellyToggle size="sm" checked={enabled} disabled={pending} onChange={(value) => void toggle(value)}
          aria-label={t('settings.chromeBridge.enable')} />
      </div>
      {!enabled && <p className="pb-2.5 text-[11px] text-amber-600">{t('settings.chromeBridge.disabledNote')}</p>}
      <div className="py-2.5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[13px] text-cream">{t('settings.chromeBridge.setupTitle')}</div>
            <div className="mt-0.5 text-[11px] text-cream-faint">{t('settings.chromeBridge.setupHint')}</div>
          </div>
          <button type="button" onClick={() => void check()} disabled={checking}
            className="shrink-0 rounded-lg border border-line bg-overlay px-2.5 py-1 text-[11px] text-cream hover:bg-overlay-strong disabled:opacity-50">
            {checking ? t('settings.chromeBridge.checking') : t('settings.chromeBridge.check')}
          </button>
        </div>
        {checkSummary && <p className="mt-1 text-[11px] text-cream-dim">{checkSummary}</p>}
        {unknownCount > 0 && <p className="mt-1 text-[11px] text-amber-600">{t('settings.chromeBridge.unknownHint', { count: unknownCount })}</p>}
        <div className="mt-1.5 space-y-1.5">
          {targets.map((target) => {
            const entry = staged[target.browser]
            const probe = checks[target.browser]
            const connected = browsers.some(browser => browser.browser === target.browser)
            const status = probe
              ? (probe.responsive ? t('settings.chromeBridge.rowResponsive') : t('settings.chromeBridge.rowSilent'))
              : connected ? t('settings.chromeBridge.rowConnected') : t('settings.chromeBridge.rowDisconnected')
            const statusClass = probe
              ? (probe.responsive ? 'text-green-600' : 'text-amber-600')
              : connected ? 'text-cream-dim' : 'text-cream-faint'
            return (
              <div key={target.browser}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`w-16 text-[12px] ${target.installed ? 'text-cream' : 'text-cream-faint'}`}>
                    {BROWSER_LABELS[target.browser] ?? target.browser}
                  </span>
                  <span className={`w-20 text-[10px] ${statusClass}`}>{status}</span>
                  <button type="button" onClick={() => void install(target)} disabled={!target.installed || staging === target.browser}
                    className="rounded-lg border border-accent/40 bg-accent/10 px-2 py-1 text-[11px] text-cream hover:bg-accent/20 disabled:opacity-40">
                    {staging === target.browser
                      ? t('settings.chromeBridge.install')
                      : entry ? t('settings.chromeBridge.reinstall') : t('settings.chromeBridge.install')}
                  </button>
                  <button type="button" onClick={() => void openPage(target)} disabled={!target.installed}
                    className="rounded-lg border border-line bg-overlay px-2 py-1 text-[11px] text-cream hover:bg-overlay-strong disabled:opacity-40">
                    {t('settings.chromeBridge.openPage')}
                  </button>
                  <button type="button" onClick={() => void copyUrl(target)}
                    className="rounded-lg border border-line bg-overlay px-2 py-1 text-[11px] text-cream hover:bg-overlay-strong">
                    {copied === target.browser ? t('settings.chromeBridge.copied') : t('settings.chromeBridge.copyUrl')}
                  </button>
                  <button type="button" onClick={() => void window.electronAPI.chromeBridgeRevealExtension(target.browser)}
                    className="rounded-lg border border-line bg-overlay px-2 py-1 text-[11px] text-cream hover:bg-overlay-strong">
                    {t('settings.chromeBridge.reveal')}
                  </button>
                  {!target.installed && <span className="text-[11px] text-cream-faint">{t('settings.chromeBridge.notInstalled')}</span>}
                </div>
                {guide === target.browser && entry && (
                  <div className="mt-1 rounded-lg border border-line bg-ink-800/60 px-3 py-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="text-[12px] text-cream">{t('settings.chromeBridge.stagedTitle', { version: entry.version })}</div>
                      <button type="button" onClick={() => setGuide('')}
                        className="shrink-0 text-[11px] text-cream-faint hover:text-cream">
                        {t('settings.chromeBridge.closeGuide')}
                      </button>
                    </div>
                    <div className="mt-1 break-all font-mono text-[10px] text-cream-faint">
                      {target.browser === 'firefox'
                        ? t('settings.chromeBridge.manifestPath')
                        : t('settings.chromeBridge.targetFolder')}{entry.extensionPath}
                    </div>
                    {!entry.hostRegistered && (
                      <p className="mt-1 text-[11px] text-amber-600">{t('settings.chromeBridge.hostFailed', { error: entry.error ?? '' })}</p>
                    )}
                    <ol className="mt-1.5 list-decimal space-y-0.5 pl-4 text-[11px] text-cream-dim">
                      {guideSteps(target).map((key) => (
                        <li key={key}>{t(`settings.chromeBridge.${key}`, { version: entry.version })}</li>
                      ))}
                    </ol>
                    <p className="mt-1.5 text-[10px] text-cream-faint">{t('settings.chromeBridge.stagedOldCopy')}</p>
                    <div className="mt-1.5 flex flex-wrap gap-2">
                      <button type="button" onClick={() => void openPage(target)}
                        className="rounded-lg border border-line bg-overlay px-2 py-1 text-[11px] text-cream hover:bg-overlay-strong">
                        {t('settings.chromeBridge.openPage')}
                      </button>
                      <button type="button" onClick={() => void copyImportPath(target)}
                        className="rounded-lg border border-line bg-overlay px-2 py-1 text-[11px] text-cream hover:bg-overlay-strong">
                        {pathCopied === target.browser ? t('settings.chromeBridge.pathCopied') : t('settings.chromeBridge.copyImportPath')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
        {openError && <p className="mt-1.5 text-[11px] text-amber-600">{openError}</p>}
        {openHint && <p className="mt-1.5 text-[11px] text-cream-dim">{openHint}</p>}
      </div>
      <div className="py-2.5">
        <div className="text-[13px] text-cream">{t('settings.chromeBridge.browsers')}</div>
        <div className="mt-1 flex flex-wrap gap-1.5">
          {browsers.length === 0
            ? <span className="text-[11px] text-cream-faint">{t('settings.chromeBridge.none')}</span>
            : browsers.map((browser, index) => (
              <span key={browser.browser + index} className="rounded-full border border-line bg-overlay px-2 py-0.5 text-[11px] text-cream-dim">
                {browser.browser}{browser.version ? ' · ' + browser.version : ''}
              </span>
            ))}
        </div>
      </div>
      <div className="py-2.5">
        <label className="block text-[13px] text-cream" htmlFor="chrome-bridge-allow">{t('settings.chromeBridge.allow')}</label>
        <textarea id="chrome-bridge-allow" value={allowed} onChange={(event) => setAllowed(event.target.value)} rows={3}
          placeholder={'example.com\n*.internal.example'}
          className="mt-1 w-full resize-y rounded-lg border border-line bg-ink-800 px-2.5 py-1.5 font-mono text-[12px] text-cream outline-none focus:border-accent disabled:opacity-50" />
        <label className="mt-2 block text-[13px] text-cream" htmlFor="chrome-bridge-block">{t('settings.chromeBridge.block')}</label>
        <textarea id="chrome-bridge-block" value={blocked} onChange={(event) => setBlocked(event.target.value)} rows={3}
          placeholder={'bank.example.com'}
          className="mt-1 w-full resize-y rounded-lg border border-line bg-ink-800 px-2.5 py-1.5 font-mono text-[12px] text-cream outline-none focus:border-accent disabled:opacity-50" />
        <div className="mt-2 flex items-center gap-2">
          <button type="button" onClick={() => void save()}
            className="rounded-lg border border-line bg-overlay px-3 py-1.5 text-[12px] text-cream hover:bg-overlay-strong disabled:opacity-50">
            {t('settings.chromeBridge.save')}
          </button>
          {saved && <span className="text-[11px] text-green-600">{t('settings.chromeBridge.saved')}</span>}
        </div>
      </div>
      <div className="flex items-center justify-between gap-3 py-2.5">
        <div className="text-[11px] text-cream-faint">{t('settings.chromeBridge.auditHint')}</div>
        <button type="button" onClick={() => void window.electronAPI.chromeBridgeOpenAudit()}
          className="rounded-lg border border-line bg-overlay px-3 py-1.5 text-[12px] text-cream hover:bg-overlay-strong">
          {t('settings.chromeBridge.audit')}
        </button>
      </div>
        </>
      )}
    </>
  )
}
