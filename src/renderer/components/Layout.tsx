import { useAppStore } from '../store'
import Sidebar from './Sidebar'
import UpdateBanner from './UpdateBanner'
import BridgeBanner from './BridgeBanner'
import WorkspacePanel from './WorkspacePanel'
import { useLocation, useMatch } from 'react-router-dom'

interface LayoutProps {
  children: React.ReactNode
}

export default function Layout({ children }: LayoutProps) {
  const workspacePanel = useAppStore((state) => state.workspacePanel)
  const location = useLocation()
  const boardsRoute = useMatch('/boards')
  // /browser and /office are the full-page forms of the same Main-owned
  // surfaces (one panel per window) — showing both would double-mount them.
  // On every other route the panel persists so an agent-driven task keeps
  // its live surface while the user visits 看板 or 设置.
  const panelKind = workspacePanel?.kind
  const routeOwnsSurface =
    (location.pathname === '/browser' && panelKind === 'browser') ||
    (location.pathname === '/office' && panelKind === 'office')

  return (
    <div
      className="app-shell flex h-full w-full overflow-hidden bg-ink-950 text-cream"
      data-appearance={boardsRoute ? undefined : 'lightweight'}
    >
      <Sidebar />
      <main className="app-main flex min-w-0 flex-1 flex-col">
        <BridgeBanner />
        <UpdateBanner />
        {children}
      </main>
      {workspacePanel && !routeOwnsSurface ? <WorkspacePanel panel={workspacePanel} /> : null}
    </div>
  )
}
