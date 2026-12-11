import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectRecord, WorkspaceGrant } from '@shared/types'
import { useAppStore } from '../store'
import { activateConversationProject, useProjects } from '../store/projects'
import { beginNavigationIntent } from '../lib/navigationIntent'
import { openGlobalHistory } from '../lib/historyResume'

const project: ProjectRecord = { id: 'alpha', name: 'Alpha', path: '/synthetic/alpha', missing: false, archived: false, isDefault: false, createdAt: 1 }
const grant: WorkspaceGrant = { id: 'grant-alpha', realPath: project.path, displayPath: project.path, source: 'dialog', createdAt: 1 }
let activate: ReturnType<typeof vi.fn>

beforeEach(() => {
  activate = vi.fn(async () => true)
  useProjects.setState({ projects: [{ ...project }], loaded: true, loading: false, pending: null, error: null, refresh: vi.fn(async () => {}), activate })
  useAppStore.setState({ currentWorkspace: null, currentSessionId: null })
})
afterEach(() => { vi.restoreAllMocks() })

describe('Sidebar project entry validation', () => {
  it.each(['missing', 'archived'] as const)('sends a registered %s project through project activation instead of the legacy recent path', async status => {
    useProjects.setState({ projects: [{ ...project, [status]: true }] })
    activate.mockResolvedValue(false)
    const intent = beginNavigationIntent()
    expect(await activateConversationProject(project.path, intent)).toBe('unavailable')
    expect(activate).toHaveBeenCalledWith(project.id, intent, undefined)
  })

  it.each(['missing', 'archived'] as const)('revalidates a registered %s project even when its old workspace grant is current', async status => {
    useAppStore.setState({ currentWorkspace: grant, currentSessionId: 'old-session' })
    useProjects.setState({ projects: [{ ...project, [status]: true }] })
    activate.mockResolvedValue(false)
    const intent = beginNavigationIntent()
    expect(await activateConversationProject(project.path, intent)).toBe('unavailable')
    expect(activate).toHaveBeenCalledWith(project.id, intent, undefined)
  })

  it('keeps current available projects without creating an extra activation', async () => {
    useAppStore.setState({ currentWorkspace: grant })
    expect(await activateConversationProject(project.path, beginNavigationIntent())).toBe('registered')
    expect(activate).not.toHaveBeenCalled()
  })

  it('preserves the legacy path for history folders that were never registered', async () => {
    expect(await activateConversationProject('/synthetic/legacy', beginNavigationIntent())).toBe('legacy')
    expect(activate).not.toHaveBeenCalled()
  })

  it.each([false, true])('opens a recovered conversation in an unlisted recent workspace (default project: %s)', async isDefault => {
    const destination = { ...project, isDefault, path: isDefault ? '/synthetic/default' : '/synthetic/project' }
    const freshGrant = { ...grant, realPath: destination.path, displayPath: destination.path }
    const other = { ...grant, id: 'another-grant', realPath: '/synthetic/other' }
    useAppStore.setState({ currentWorkspace: other, sessionRecords: [], recentWorkspaces: [], historyLoading: false })
    const refresh = vi.fn(async () => { useProjects.setState({ projects: [destination], loaded: true }) })
    useProjects.setState({ projects: [], loaded: isDefault, refresh })
    activate.mockImplementation(async () => { useAppStore.setState({ currentWorkspace: freshGrant }); return true })
    const history = { uuid: 'copy', id: 'capability', title: 'Recovered copy', timestamp: 1 }
    const recent = vi.fn()
    const resume = vi.fn(async () => true)
    const intent = beginNavigationIntent()
    expect(await openGlobalHistory({ uuid: history.uuid, cwd: destination.path }, {
      getState: useAppStore.getState,
      activateProject: cwd => activateConversationProject(cwd, intent, { preserveSession: true }),
      activateWorkspace: recent,
      loadHistory: async id => {
        expect(id).toBe(freshGrant.id)
        useAppStore.setState({ sessionRecords: [{ key: history.uuid, workspaceRealPath: destination.path, title: history.title,
          history, state: 'historical', updatedAt: 1, isLive: false, isResumable: true }] })
      },
      resume
    })).toBe('opened')
    expect(refresh).toHaveBeenCalledOnce()
    expect(recent).not.toHaveBeenCalled()
    expect(resume).toHaveBeenCalledWith(history, destination.path)
  })

  it('does not mistake an unloaded or failed project list for an unregistered legacy folder', async () => {
    const refresh = vi.fn(async () => {})
    useProjects.setState({ projects: [], loaded: false, refresh })
    expect(await activateConversationProject(project.path, beginNavigationIntent())).toBe('unavailable')
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('does not continue after a late activation was superseded by another navigation', async () => {
    let finish!: (value: boolean) => void
    activate.mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve }))
    const pending = activateConversationProject(project.path, beginNavigationIntent())
    beginNavigationIntent()
    useAppStore.setState({ currentWorkspace: grant })
    finish(true)
    expect(await pending).toBe('unavailable')
  })
})
