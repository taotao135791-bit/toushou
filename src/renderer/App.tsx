import { hasPrimaryModifier } from './lib/platformShortcut'
import { Component, Suspense, lazy, type ErrorInfo, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Routes, Route, useLocation, useNavigate, useNavigationType } from 'react-router-dom'
import { HistorySessionDescriptor, SessionEvent } from '@shared/types'
import { flushComposerDrafts, useAppStore } from './store'
import { activateConversationProject } from './store/projects'
import { translate, useT } from './i18n'
import { useWindowDropGuard } from './lib/useWindowDropGuard'
import { basename } from './lib/path'
import { showNotice } from './lib/notice'
import { finishHistoryResume, historyResumeGrant, openGlobalHistory } from './lib/historyResume'
import { discardStaleHistoryPreview, historyResumeError, markHistoryPreviewFailed, showHistoryPreview } from './lib/historyPreview'
import { beginNavigationIntent, historyPreviewRouteState, isCurrentNavigationIntent, recordRouteNavigation } from './lib/navigationIntent'
import Layout from './components/Layout'
import CommandPalette, { type CommandPaletteHandlers } from './components/CommandPalette'
import ChatPage from './pages/ChatPage'
import SetupWizard from './pages/SetupWizard'

// Route-level code splitting: ChatPage stays in the initial chunk (first
// screen); every secondary page loads on first navigation. Browser and Office
// workspace embeds are lazy too, keeping the large spreadsheet engine off the
// initial chat bundle until the user opens that surface.
const PackagesPage = lazy(() => import('./pages/PackagesPage'))
const PluginAuthorPage = lazy(() => import('./pages/PluginAuthorPage'))
const SettingsPage = lazy(() => import('./pages/SettingsPage'))
import MemorySavedToast from './components/MemorySavedToast'
const BoardsPage = lazy(() => import('./pages/BoardsPage'))
const BrowserPage = lazy(() => import('./pages/BrowserPage'))
const OfficePage = lazy(() => import('./pages/OfficePage'))
const SkillsPage = lazy(() => import('./pages/SkillsPage'))
const ConnectionsPage = lazy(() => import('./pages/ConnectionsPage'))
const MemoryPage = lazy(() => import('./pages/MemoryPage'))
const TasksPage = lazy(() => import('./pages/TasksPage'))

interface RendererErrorBoundaryProps {
  children: ReactNode
}

interface RendererErrorBoundaryState {
  error: Error | null
}

/** Keep a renderer exception from turning the whole desktop window blank. */
class RendererErrorBoundary extends Component<
  RendererErrorBoundaryProps,
  RendererErrorBoundaryState
> {
  state: RendererErrorBoundaryState = { error: null }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[renderer-error]', error, info.componentStack)
    // Land in the main-process file log so user reports are debuggable.
    window.electronAPI.logRendererError(
      `${error.message}\n${info.componentStack ?? ''}`.slice(0, 8_000)
    )
    this.setState({ error })
  }

  render() {
    if (this.state.error) {
      const language = useAppStore.getState().language
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 bg-ink-950 px-6 text-center text-cream">
          <p className="text-sm font-medium">
            {language === 'zh' ? '投手遇到了渲染错误。' : 'TouShou hit a rendering error.'}
          </p>
          <p className="max-w-xl text-xs text-cream-faint">{this.state.error.message}</p>
          <button
            className="rounded-md bg-cream px-3 py-1.5 text-xs text-ink-950"
            onClick={() => window.location.reload()}
          >
            {language === 'zh' ? '重新加载窗口' : 'Reload window'}
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

function App() {
  // File drags that miss every drop zone must not navigate the window.
  useWindowDropGuard()
  // Route changes swap content with a short fade/rise (see .page-enter) —
  // keying by pathname re-runs the entrance on each real navigation only.
  const { pathname, search, hash, state: routeState } = useLocation()
  const navigationType = useNavigationType()
  const setupComplete = useAppStore((s) => s.setupComplete)
  const workspacePanel = useAppStore((s) => s.workspacePanel)
  const t = useT()
  const navigate = useNavigate()
  const navigateRef = useRef(navigate)
  const route = pathname + search + hash
  const previousRoute = useRef(route)

  useLayoutEffect(() => {
    navigateRef.current = navigate
    if (route !== previousRoute.current) {
      previousRoute.current = route
      // A late history restore or analysis launch belongs to the view it started in.
      recordRouteNavigation(navigationType, routeState)
    }
  }, [navigate, navigationType, route, routeState])

  useEffect(() => {
    const {
      setLanguage, setCliAvailable, setSetupComplete, applySessionEvent,
      registerSessions, setScheduledTasks, setWorkspacePanel
    } = useAppStore.getState()
    void Promise.all([window.electronAPI.getStore('theme'), window.electronAPI.getStore('themeSource')]).then(([theme, source]) => {
      if (source === 'system') useAppStore.getState().setThemeSource('system')
      else if (theme === 'dark' || theme === 'light') {
        useAppStore.setState({ theme })
        document.documentElement.classList.toggle('dark', theme === 'dark')
      }
    })
    void useAppStore.getState().loadChatPreferences()
    window.electronAPI.getStore('language').then((language) => {
      setLanguage(language)
    })
    window.electronAPI.getStore('permissionMode').then((mode) => {
      useAppStore.getState().setPermissionMode(mode)
    })
    window.electronAPI.getStore('thinkingAutoExpand').then((value) => {
      if (typeof value === 'boolean') useAppStore.getState().setThinkingAutoExpand(value)
    })
    window.electronAPI.getStore('composerSendMagnetism').then(value => {
      if (typeof value === 'boolean') useAppStore.setState({ composerSendMagnetism: value })
    })
    window.electronAPI.getStore('thinkingCollapseTiming').then((value) => {
      if (value === 'on-complete' || value === 'until-next-input') useAppStore.getState().setThinkingCollapseTiming(value)
    })
    window.electronAPI.getStore('setupComplete').then((complete) => {
      setSetupComplete(complete)
    })
    window.electronAPI.detectCli().then((info) => {
      setCliAvailable(info.available)
    })
    // Runtime-reported settings/auth/model state (profile-aware adapters).
    useAppStore.getState().loadRuntimeOverview()
    useAppStore.getState().loadRuntimeModels()
    window.electronAPI.listPackages().then((packages) => {
      useAppStore.getState().setPackages(packages)
    })
    window.electronAPI.getStore('pinnedSessionIds').then((ids) => {
      useAppStore.getState().setPinnedSessionIds(ids ?? [])
    })
    window.electronAPI.getStore('archivedSessionIds').then((ids) => {
      useAppStore.getState().setArchivedSessionIds(ids ?? [])
    })
    void useAppStore.getState().loadSessionLocks()
    // Unsent composer drafts survive restarts (per session + new chat).
    void useAppStore.getState().hydrateComposerDrafts()
    const unsubscribeDraftFlush = window.electronAPI.onComposerDraftsFlush?.(flushComposerDrafts)

    const syncLiveSessions = () => {
      void window.electronAPI.listSessions().then(registerSessions)
    }
    // Main is authoritative for the in-memory live registry. This also
    // covers a renderer reload and closes the race where a connected event
    // arrives before the create-session response is committed locally.
    syncLiveSessions()
    // Main can push a change while the initial task snapshot is in flight.
    let receivedTaskUpdate = false
    let disposed = false
    const unsubscribeTasks = window.electronAPI.onTasksStateChanged((tasks) => {
      receivedTaskUpdate = true
      setScheduledTasks(tasks)
    })
    void window.electronAPI.listTasks().then((tasks) => {
      if (!disposed && !receivedTaskUpdate) setScheduledTasks(tasks)
    }).catch(() => undefined)

    // Micro-batch streaming text: consecutive assistant message/thinking
    // deltas coalesce inside a 32ms window (one store write + render per
    // batch instead of one per token). Any other event flushes the batch
    // first, so global event order — and thus transcript order — stays exact.
    let pendingDeltas: SessionEvent[] = []
    let flushTimer: ReturnType<typeof setTimeout> | null = null

    const flushDeltas = () => {
      if (flushTimer) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      if (pendingDeltas.length === 0) return
      const batch = pendingDeltas
      pendingDeltas = []
      const merged: SessionEvent[] = []
      for (const event of batch) {
        const last = merged[merged.length - 1]
        if (
          last &&
          last.type === 'message' &&
          event.type === 'message' &&
          last.role === 'assistant' &&
          event.role === 'assistant' &&
          last.sessionId === event.sessionId
        ) {
          last.content += event.content
        } else if (
          last &&
          last.type === 'thinking' &&
          event.type === 'thinking' &&
          last.sessionId === event.sessionId
        ) {
          last.delta += event.delta
        } else {
          merged.push({ ...event })
        }
      }
      for (const event of merged) applySessionEvent(event)
    }

    const onEvent = (event: SessionEvent) => {
      const isDelta =
        (event.type === 'message' && event.role === 'assistant') || event.type === 'thinking'
      if (!isDelta) {
        flushDeltas()
        applySessionEvent(event)
        if (event.type === 'connected') syncLiveSessions()
        return
      }
      pendingDeltas.push(event)
      if (pendingDeltas.length >= 64) {
        flushDeltas()
      } else if (flushTimer === null) {
        flushTimer = setTimeout(flushDeltas, 32)
      }
    }

    const unsubscribe = window.electronAPI.onSessionEvent(onEvent)

    // Computer Use live surface (verified target, throttled preview frames,
    // agent cursor). Main pushes only to this window; the store drops stale
    // runs/frames by epoch and sequence.
    const unsubscribeComputerUse = window.electronAPI.onComputerUseEvent(
      (state) => useAppStore.getState().applyComputerUseEvent(state)
    )

    // Sessions created outside the GUI (Feishu chat routes) announce
    // themselves so the sidebar gets a clickable live row immediately.
    const unsubscribeExternal = window.electronAPI.onExternalSession(
      useAppStore.getState().registerExternalSession
    )

    // Native login flow state (Settings → Authentication)
    const unsubscribeLogin = window.electronAPI.onLoginState((loginState) => {
      useAppStore.setState({ loginState })
      if (
        loginState.status === 'connected' ||
        loginState.status === 'failed' ||
        loginState.status === 'cancelled'
      ) {
        // The flow settled: auth state and model availability may have
        // changed — refresh everything the runtime reports.
        void useAppStore.getState().loadRuntimeOverview(true)
        void useAppStore.getState().loadRuntimeModels()
        void useAppStore.getState().loadModelState()
      }
    })

    // Clicking a completion notification focuses that session's chat
    const unsubscribeNotify = window.electronAPI.onNotifySelectSession((sessionId) => {
      const state = useAppStore.getState()
      if (state.sessions.some((s) => s.id === sessionId)) {
        state.setCurrentSessionId(sessionId)
        navigateRef.current('/')
      }
    })

    // Task-notification clicks after a restart: Main resolved the run to a
    // durable history row (task sessions are titled after their task).
    const unsubscribeNotifyOpenHistory = window.electronAPI.onNotifyOpenHistory((target) => {
      useAppStore.getState().setPendingOpenHistory(target)
    })

    // Deterministic feishu guidance: Main pushes permission gaps and breaker
    // pauses as system pills instead of relying on the model relaying tool
    // errors. Deduped per session+kind so a flailing turn shows one pill.
    // NOTE: no `t` from this render — settings (language) load after mount, so
    // a captured hook translator would freeze these pills in English.
    const authGapSeenAt = new Map<string, number>()
    const unsubscribeFeishuAuthGap = window.electronAPI.onFeishuAuthGap((notice) => {
      const key = `${notice.sessionId}:${notice.kind}`
      const now = Date.now()
      if (now - (authGapSeenAt.get(key) ?? 0) < 10 * 60 * 1000) return
      authGapSeenAt.set(key, now)
      const state = useAppStore.getState()
      if (!state.sessions.some((s) => s.id === notice.sessionId)) return
      state.addMessage(notice.sessionId, {
        id: crypto.randomUUID(),
        role: 'system',
        variant: 'info',
        content:
          notice.kind === 'auth'
            ? `${translate(state.language, 'feishuGap.auth', { capability: notice.capability ?? '' })}\n[[connect:feishu]]`
            : translate(state.language, 'feishuGap.paused')
      })
    })

    // Runtime panels have their own surface and can open alongside the current page.
    const unsubscribePanelOpen = window.electronAPI.onPanelOpen((request) => {
      if (request.panel === 'browser' && request.url) {
        setWorkspacePanel({ kind: 'browser', url: request.url })
      } else if (request.panel === 'office' && request.office) {
        setWorkspacePanel({
          kind: 'office',
          grant: request.office.grant,
          name: request.office.name
        })
      }
    })

    return () => {
      disposed = true
      unsubscribeDraftFlush?.()
      flushDeltas()
      unsubscribeTasks()
      unsubscribe()
      unsubscribeComputerUse()
      unsubscribeExternal()
      unsubscribeNotify()
      unsubscribeNotifyOpenHistory()
      unsubscribeFeishuAuthGap()
      unsubscribeLogin()
      unsubscribePanelOpen()
    }
  }, [])

  // ⌘N goes home with a clean composer from anywhere. No session is created
  // up front — the first sent message creates it (same as the 对话 nav row).
  const [paletteOpen, setPaletteOpen] = useState(false)
  const openingHistory = useRef(false)
  const queuedHistory = useRef<{ target: { uuid: string; cwd: string }; intent: number } | null>(null)

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Same modifier policy as the ⌘K palette below: Ctrl on Windows/Linux,
      // ⌘ on macOS (the sidebar hint is platform-aware via modKeyLabel).
      if (hasPrimaryModifier(e) && !e.isComposing && !e.shiftKey && !e.altKey && !e.repeat && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        setPaletteOpen(false)
        useAppStore.getState().setCurrentSessionId(null)
        navigateRef.current('/')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // ⌘K / Ctrl+K toggles the global command palette from anywhere.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!hasPrimaryModifier(e) || e.isComposing) return
      if (e.shiftKey || e.altKey || e.repeat) return
      if (e.key.toLowerCase() !== 'k') return
      e.preventDefault()
      setPaletteOpen((open) => !open)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // --- command palette execution handlers ----------------------------------
  /**
   * Resume a durable history capability — the palette's mirror of the
   * sidebar's resume flow: prefer the richer history title over the
   * project-dir title Main assigns, fold historical agents into the
   * projection, and retire the opaque history row once a live row exists.
   */
  const resumeHistoryDescriptor = async (info: HistorySessionDescriptor, expectedWorkspace: string, intent: number): Promise<boolean> => {
    if (!isCurrentNavigationIntent(intent)) return false
    const state = useAppStore.getState()
    const access = historyResumeGrant(state, info, expectedWorkspace)
    if (!access.ok) {
      showNotice(access.error === 'loading' ? 'history.loading' : access.error === 'project-not-added' ? 'sidebar.projectNotAdded' : 'history.restoreFailed')
      return false
    }
    const grant = access.grant
    state.seedResumeRecency(info.uuid, info.timestamp)
    const previewId = await showHistoryPreview(info, grant, intent, () => navigate('/', { state: historyPreviewRouteState }))
    try {
      if (!isCurrentNavigationIntent(intent)) return false
      const result = await window.electronAPI.resumeSession(grant.id, info.id)
      if (!result || 'error' in result) {
        if (!isCurrentNavigationIntent(intent)) return false
        markHistoryPreviewFailed(previewId, intent)
        showNotice(historyResumeError(result?.error))
        if (!result) {
          void state.loadHistorySessions(state.currentWorkspace?.id ?? null)
          void state.loadAllHistorySessions()
        }
        return false
      }
      const { session, messages: restored, historicalAgents } = result
      const projectName = basename(grant.displayPath)
      const title =
        (!session.title || session.title === projectName) && info.title !== 'Untitled'
          ? info.title
          : session.title
      const selected = finishHistoryResume(grant, {
        save: () => {
          state.addSession({ ...session, title, lastActivityAt: info.timestamp }, false)
          state.setMessages(session.id, restored)
          if (session.resumedHistoryId === info.id) state.removeHistorySession(info.id)
          state.applyHistoricalAgents(session.id, historicalAgents ?? [])
        },
        currentWorkspace: () => isCurrentNavigationIntent(intent) ? useAppStore.getState().currentWorkspace : null,
        select: () => {
          state.setCurrentSessionId(session.id, intent)
          if (previewId) state.clearSessionPreview(previewId)
          else navigate('/')
        }
      })
      if (!selected && isCurrentNavigationIntent(intent)) showNotice('history.restoredInOtherProject')
      return selected
    } catch {
      if (isCurrentNavigationIntent(intent)) {
        markHistoryPreviewFailed(previewId, intent)
        showNotice('history.restoreFailed')
      }
      return false
    } finally {
      discardStaleHistoryPreview(previewId, intent)
    }
  }

  /**
   * Open a durable row from the palette or another page with the same
   * project grant and history lookup used by the sidebar.
   */
  const openHistoryRecord = async (target: { uuid: string; cwd: string }, intent = beginNavigationIntent()) => {
    if (openingHistory.current) { queuedHistory.current = { target, intent }; return }
    openingHistory.current = true
    try {
      const result = await openGlobalHistory(target, {
        activateProject: cwd => activateConversationProject(cwd, intent, { preserveSession: true }),
        getState: useAppStore.getState,
        activateWorkspace: id => useAppStore.getState().activateRecentWorkspace(id, intent),
        loadHistory: id => useAppStore.getState().loadHistorySessions(id),
        selectLive: id => {
          const state = useAppStore.getState()
          if (!isCurrentNavigationIntent(intent) || !state.sessions.some(session => session.id === id && session.status !== 'error')) return false
          state.setCurrentSessionId(id, intent)
          navigate('/')
          return true
        },
        resume: (info, workspace) => resumeHistoryDescriptor(info, workspace, intent)
      })
      if (!isCurrentNavigationIntent(intent)) return
      if (result === 'loading') showNotice('history.loading')
      else if (result === 'project-not-added') showNotice('sidebar.projectNotAdded')
      else if (result === 'history-unavailable') showNotice('history.restoreFailed')
    } finally {
      openingHistory.current = false
      const queued = queuedHistory.current
      queuedHistory.current = null
      if (queued && isCurrentNavigationIntent(queued.intent)) void openHistoryRecord(queued.target, queued.intent)
    }
  }

  const paletteHandlers: CommandPaletteHandlers = {
    navigate: (path) => {
      beginNavigationIntent()
      navigate(path)
    },
    // Same flow as the sidebar 对话 row and ⌘N: clear the selection; the
    // session is created by the first message.
    newChat: () => {
      setPaletteOpen(false)
      useAppStore.getState().setCurrentSessionId(null)
      navigate('/')
    },
    toggleTheme: () => {
      const state = useAppStore.getState()
      state.setTheme(state.theme === 'dark' ? 'light' : 'dark')
    },
    exportHtml: (sessionId) => {
      void window.electronAPI.exportHtml(sessionId).then((saved) => {
        // Quiet success (ChatPanel owns the inline path chip); a failed
        // export must not look like a silent no-op.
        if (saved) showNotice('palette.exportSaved')
        else showNotice('palette.exportFailed')
      })
    },
    openSession: async (sessionId) => {
      const intent = beginNavigationIntent()
      const state = useAppStore.getState()
      const session = state.sessions.find(item => item.id === sessionId)
      if (!session) return
      if (state.currentWorkspace?.realPath !== session.cwd) {
        const project = await activateConversationProject(session.cwd, intent, { preserveSession: true })
        if (project === 'unavailable') {
          if (isCurrentNavigationIntent(intent)) showNotice('history.restoreFailed')
          return
        }
        if (project === 'legacy') {
          const recent = state.recentWorkspaces.find(row => row.displayPath === session.cwd)
          if (recent) await state.activateRecentWorkspace(recent.id, intent)
        }
      }
      if (!isCurrentNavigationIntent(intent)) return
      if (useAppStore.getState().currentWorkspace?.realPath !== session.cwd) { showNotice('sidebar.projectNotAdded'); return }
      useAppStore.getState().setCurrentSessionId(sessionId, intent)
      navigate('/')
    },
    openHistory: (target) => {
      void openHistoryRecord(target)
    }
  }

  // Cross-page history-open requests (e.g. the task card's 查看运行): the
  // resume flow lives here (workspace switch + grant), pages only know uuid/cwd.
  const pendingOpenHistory = useAppStore((s) => s.pendingOpenHistory)
  useEffect(() => {
    if (!pendingOpenHistory) return
    const target = pendingOpenHistory
    useAppStore.getState().setPendingOpenHistory(null)
    void openHistoryRecord(target)
  }, [pendingOpenHistory])

  if (setupComplete === null) {
    // Settings not loaded yet — avoid flashing the setup wizard
    return (
      <div className="flex h-full items-center justify-center bg-ink-950 text-sm text-cream-faint">
        {t('app.loading')}
      </div>
    )
  }

  if (!setupComplete) {
    return <div className="h-full" data-appearance="lightweight"><SetupWizard /></div>
  }

  const browserPanel = workspacePanel?.kind === 'browser' ? workspacePanel : null
  const officePanel = workspacePanel?.kind === 'office' ? workspacePanel : null

  return (
    <RendererErrorBoundary>
      <Layout>
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center bg-ink-950 text-sm text-cream-faint">
              {t('app.loading')}
            </div>
          }
        >
          {/* Layout 顶部可能有 BridgeBanner/UpdateBanner 横幅：路由容器必须按剩余高度伸缩，
              不能用 h-full，否则横幅出现时页面底部会被顶出窗口、输入框下沿被裁掉。 */}
          <div key={pathname} className="page-enter flex min-h-0 flex-1 flex-col overflow-hidden">
            <Routes>
              <Route path="/" element={<ChatPage />} />
              <Route path="/plugins" element={<PackagesPage />} />
              <Route path="/plugins/new" element={<PluginAuthorPage />} />
              <Route path="/boards" element={<BoardsPage />} />
              <Route path="/browser" element={<BrowserPage initialUrl={browserPanel?.url} />} />
              <Route path="/office" element={<OfficePage initialGrant={officePanel?.grant} initialName={officePanel?.name} />} />
              <Route path="/skills" element={<SkillsPage />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="/connections" element={<ConnectionsPage />} />
              <Route path="/memory" element={<MemoryPage />} />
              <Route path="/tasks" element={<TasksPage />} />
            </Routes>
          </div>
        </Suspense>
      </Layout>
      <MemorySavedToast />
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        handlers={paletteHandlers}
      />
    </RendererErrorBoundary>
  )
}

export default App
