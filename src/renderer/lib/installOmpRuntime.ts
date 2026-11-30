import { useAppStore } from '../store'

/** Keep receiving installation progress even if the user leaves Settings. */
export async function installOmpRuntime(startingMessage: string, failedMessage: string): Promise<boolean> {
  const { installStatus, setInstallStatus } = useAppStore.getState()
  if (installStatus.type === 'downloading' || installStatus.type === 'installing') return false

  setInstallStatus({ type: 'downloading', progress: 0, message: startingMessage })
  let unsubscribe: (() => void) | undefined
  let failureMessage = failedMessage
  try {
    unsubscribe = window.electronAPI.onInstallStatus((status) => {
      if (status.type === 'error') failureMessage = status.message || failedMessage
      if (status.type === 'downloading' || status.type === 'installing') setInstallStatus(status)
    })
    if (await window.electronAPI.installOmp()) {
      setInstallStatus({ type: 'success' })
      return true
    }
  } catch {
    // The invoke may also fail before Main can send a status event.
  } finally {
    unsubscribe?.()
  }
  setInstallStatus({ type: 'error', message: failureMessage })
  return false
}
