export type AdjustError = 'account-access' | 'authorization' | 'browser' | 'network' | 'setup' | 'storage' | 'timeout'

/** The browser flow and OAuth grants stay in Main. */
export interface AdjustConnectionSnapshot {
  status: 'disconnected' | 'connecting' | 'waiting_for_user' | 'connected' | 'expired' | 'failed'
  checkedAt?: number
  canDisconnect: boolean
  error?: AdjustError
}
