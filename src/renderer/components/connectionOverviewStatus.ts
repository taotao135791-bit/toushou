import { useEffect } from 'react'
import type { ConnectionStatus } from '@shared/connections'

export type ConnectionOverviewId = 'feishu-direct' | 'dingtalk' | 'tiktok' | 'meta' | 'appsflyer' | 'adjust' | 'figma'
export type ConnectionOverviewStatus = ConnectionStatus | 'checking' | 'expired'
export type ConnectionOverviewReport = (id: ConnectionOverviewId, status: ConnectionOverviewStatus) => void

export function useConnectionOverviewStatus(
  report: ConnectionOverviewReport | undefined, id: ConnectionOverviewId, status: ConnectionOverviewStatus
) {
  useEffect(() => { report?.(id, status) }, [report, id, status])
}
