import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import type { AdjustConnectionSnapshot, AdjustError } from '@shared/adjustConnection'
import { useAppStore } from '../store'
import { useT } from '../i18n'
import BrandIcon from './BrandIcon'
import { useConnectionOverviewStatus, type ConnectionOverviewReport } from './connectionOverviewStatus'

const errors: Record<AdjustError, [string, string]> = {
  'account-access': ['该账户的 Adjust MCP 报表工具不可用。请检查所选账户是否已开通 MCP，以及是否有报表权限。', 'Adjust MCP reporting is unavailable for this account. Check that MCP is enabled and that you have reporting access.'],
  authorization: ['Adjust 授权未完成或已失效，请重新连接。', 'Adjust authorization was interrupted or expired. Reconnect to continue.'],
  browser: ['无法打开系统浏览器。请检查默认浏览器设置后重试。', 'Could not open the system browser. Check the default browser settings and retry.'],
  network: ['暂时无法连接 Adjust，请检查网络后重试。', 'Could not reach Adjust. Check your connection and retry.'],
  setup: ['无法启动 Adjust 授权，请刷新连接后重试。', 'Could not start Adjust authorization. Refresh the connection and retry.'],
  storage: ['无法访问保存 Adjust 授权的系统凭据存储。', 'Could not access the system credential store for this authorization.'],
  timeout: ['Adjust 授权已超时，请重新连接。', 'Adjust authorization timed out. Reconnect to continue.']
}

const button = 'focus-ring inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-[12px] text-cream-dim hover:bg-overlay hover:text-cream disabled:opacity-50'
const primaryButton = 'focus-ring min-h-8 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-[rgb(var(--bg-app))] hover:bg-accent-bright disabled:opacity-50'
type Action = 'connect' | 'cancel' | 'check' | 'disconnect'

export default function AdjustConnectionCard({ reportOverviewStatus }: { reportOverviewStatus: ConnectionOverviewReport }) {
  const t = useT()
  const zh = useAppStore(s => s.language === 'zh')
  const [snapshot, setSnapshot] = useState<AdjustConnectionSnapshot>()
  const [error, setError] = useState<AdjustError>()
  const [busy, setBusy] = useState<Action | null>(null)
  const operation = useRef(0)
  const polling = snapshot?.status === 'waiting_for_user' || snapshot?.status === 'connecting'
  useEffect(() => {
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const version = operation.current
    const read = async () => {
      try {
        const value = await window.electronAPI.adjustConnectionStatus()
        if (!current || version !== operation.current) return
        setSnapshot(value)
        if (value.status === 'waiting_for_user' || value.status === 'connecting') timer = setTimeout(read, 1_000)
      } catch {
        if (current && version === operation.current) setError('network')
      }
    }
    if (busy === null) void read()
    return () => { current = false; clearTimeout(timer) }
  }, [busy, polling])

  const status = busy === 'connect' || busy === 'check' ? 'connecting'
    : error ? 'failed' : snapshot?.status ?? 'checking'
  useConnectionOverviewStatus(reportOverviewStatus, 'adjust', status)
  const waiting = status === 'waiting_for_user'
  const connected = status === 'connected'
  const statusLabel = connected ? t('connections.connected')
    : status === 'expired' ? t('connections.overview.expired')
      : status === 'failed' ? t('connections.overview.error')
        : status === 'checking' ? t('connections.checking')
          : status === 'connecting' || waiting ? t('connections.overview.connecting') : t('connections.notConnected')
  const connectionError = error ?? snapshot?.error
  const checkedAt = snapshot?.checkedAt ? new Date(snapshot.checkedAt).toLocaleString(zh ? 'zh-CN' : 'en') : null

  const run = async (action: Action) => {
    if (busy && action !== 'cancel') return
    const version = ++operation.current
    setBusy(action)
    setError(undefined)
    try {
      const api = window.electronAPI
      const next = await ({
        connect: api.adjustConnectionConnect,
        cancel: api.adjustConnectionCancel,
        check: api.adjustConnectionCheck,
        disconnect: api.adjustConnectionDisconnect
      }[action]())
      if (version === operation.current) setSnapshot(next)
    } catch {
      if (version === operation.current) setError('network')
    } finally {
      if (version === operation.current) setBusy(null)
    }
  }

  return <section className="rounded-2xl border border-line bg-ink-850 p-5" aria-labelledby="adjust-heading" aria-busy={busy !== null}>
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0 flex-1 basis-[250px]">
        <div className="flex min-h-10 items-center gap-3">
          <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-overlay"><BrandIcon brand="adjust" size={30} /></div>
          <h2 id="adjust-heading" className="text-[15px] font-semibold text-cream">Adjust</h2>
          <span role="status" className={`text-[12px] font-medium ${connected ? 'text-emerald-700 dark:text-emerald-400' : 'text-cream-dim'}`}>{statusLabel}</span>
        </div>
        <p className="mt-3 text-[12px] leading-5 text-cream-dim">{zh ? '登录 Adjust 后，投手可读取已授权的聚合归因报表。' : 'Sign in to Adjust to give Toushou read access to authorized aggregated attribution reports.'}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {waiting || busy === 'connect' ? <button type="button" className={button} onClick={() => void run('cancel')}>{zh ? '取消授权' : 'Cancel authorization'}</button>
          : !connected && <button type="button" className={primaryButton} disabled={busy !== null || status === 'checking'} onClick={() => void run('connect')}>{zh ? '连接 Adjust' : 'Connect Adjust'}</button>}
        {snapshot?.canDisconnect && !waiting && busy !== 'connect' && <>
          <button type="button" className={button} disabled={busy !== null} onClick={() => void run('check')}>{zh ? '检查连接' : 'Check connection'}</button>
          <button type="button" className={button} disabled={busy !== null} onClick={() => void run('disconnect')}>{t('connections.disconnect')}</button>
        </>}
      </div>
    </div>
    {waiting && <p className="mt-3 text-[12px] leading-5 text-cream-dim">{zh ? '请在浏览器中登录 Adjust 并授权。' : 'Sign in to Adjust in your browser to authorize.'}</p>}
    {connectionError && <p role="alert" className="mt-3 text-[12px] leading-5 text-red-700 dark:text-red-400">{errors[connectionError][zh ? 0 : 1]}</p>}
    {checkedAt && connected && <p className="mt-3 text-[12px] leading-5 text-cream-dim">{zh ? '验证时间' : 'Verified'} <span className="tabular-nums">{checkedAt}</span></p>}
    <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-cream-dim">
      <p>{zh ? '需要 Adjust 账户已开通 MCP。' : 'Your Adjust account must have MCP enabled.'}</p>
      <button type="button" className="focus-ring inline-flex items-center gap-1 rounded hover:text-cream"
        onClick={() => void window.electronAPI.openExternalUrl('https://help.adjust.com/en/article/adjust-mcp')}>
        {zh ? 'Adjust 官方说明' : 'Adjust setup guide'} <ArrowUpRight size={12} aria-hidden="true" />
      </button>
    </div>
  </section>
}
