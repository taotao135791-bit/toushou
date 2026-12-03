import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import type { HistorySessionDescriptor, HistorySessionRow, ProjectRecord, Session, WorkspaceGrant } from '@shared/types'
import Sidebar from './Sidebar'
import ChatPanel from './ChatPanel'
import { useAppStore } from '../store'
import { useProjects } from '../store/projects'
import { upsertLiveSessionRecord } from '../lib/sessionRegistry'

const pathA = '/synthetic/client-a/project', pathB = '/synthetic/client-b/project', defaultPath = '/synthetic/TouShou workspace'
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const projects: ProjectRecord[] = [{ id: 'default', name: 'TouShou workspace', path: defaultPath, isDefault: true }, { id: 'alpha', name: 'Alpha', path: pathA, isDefault: false }, { id: 'beta', name: 'Beta', path: pathB, isDefault: false }].map(row => ({ ...row, archived: false, missing: false, createdAt: 1 }))
const grant = (id: string): WorkspaceGrant => { const row = projects.find(project => project.id === id)!; return { id: `grant-${id}`, realPath: row.path, displayPath: row.path, source: row.isDefault ? 'default' : 'dialog', createdAt: 1 } }
const live: Session[] = [{ id: 'live-a', cwd: pathA, title: 'Duplicate topic', sessionFile: `/synthetic/${uuid(1)}.jsonl`, createdAt: 100, status: 'idle' }, { id: 'live-b', cwd: pathB, title: 'Beta live conversation', sessionFile: `/synthetic/${uuid(2)}.jsonl`, createdAt: 200, status: 'idle' }]
const rows: HistorySessionRow[] = [
  { uuid: uuid(1), cwd: pathA, title: 'Duplicate topic', timestamp: 100 },
  { uuid: uuid(2), cwd: pathB, title: 'Beta live conversation', timestamp: 200 },
  { uuid: uuid(3), cwd: pathA, title: 'Duplicate topic', timestamp: 110 },
  { uuid: uuid(4), cwd: pathB, title: 'Beta past conversation', timestamp: 210 },
  { uuid: uuid(5), cwd: defaultPath, title: 'No project conversation', timestamp: 300 },
  ...Array.from({ length: 15 }, (_, i) => ({ uuid: uuid(i + 10), cwd: pathA, title: `Alpha prior conversation ${i}`, timestamp: 400 + i }))
]
const fixture = {
  rows, activateCalls: [] as string[], historyCalls: [] as string[], resumeCalls: [] as Array<{ grantId: string; historyId: string; cwd: string }>,
  deleteCalls: 0,
  settings: {} as Record<string, unknown>,
  allowDelete: false,
  allowLockWrite: true,
  locks: new Set<string>(),
  killed: [] as string[],
  forkCalls: [] as Array<{ grantId: string; liveSessionId: string }>,
  finishFork: null as (() => void) | null,
  markRunning(id: string) { useAppStore.getState().setBusy(id, true) },
  endTurn(id: string, failed: boolean) {
    const state = useAppStore.getState()
    state.applySessionEvent(failed
      ? { type: 'error', sessionId: id, turnFailed: true, message: 'Synthetic agent failure' }
      : { type: 'status', sessionId: id, status: 'idle' })
  },
  instructions: new Map([['live-b', 'Synthetic saved instruction']]),
  slowActivation: false, finishActivation: null as (() => void) | null,
  slowCreate: false, finishCreate: null as (() => void) | null,
  creates: [] as string[], sent: [] as Array<{ id: string; text: string }>,
  globalNewChat() { useAppStore.getState().setCurrentSessionId(null) },
  async addBetaHistory() { fixture.rows.push({ uuid: uuid(30), cwd: pathB, title: 'Fresh Beta history', timestamp: 900 }); await useAppStore.getState().loadAllHistorySessions() },
  async addLongHistory() {
    fixture.rows.push(...Array.from({ length: 384 }, (_, i) => ({
      uuid: uuid(1000 + i), cwd: defaultPath, title: `Large history ${i}`, timestamp: 2000 + i
    })))
    await useAppStore.getState().loadAllHistorySessions()
  },
  recoveryHistoryUuid: '', recoveryModels: [] as string[],
  slowResume: false, finishResume: null as (() => void) | null,
  slowHistory: new Set<string>(),
  pendingHistory: new Map<string, () => void>(),
  beginDefaultScan() {
    fixture.slowHistory.add('grant-default')
    fixture.slowHistory.add('grant-beta')
    useAppStore.getState().setCurrentWorkspace(grant('default'))
  },
  releaseHistory(id: string) {
    fixture.slowHistory.delete(id)
    const finish = fixture.pendingHistory.get(id)
    fixture.pendingHistory.delete(id)
    finish?.()
  },
  archivePastConversation() { useAppStore.getState().setSessionArchived(uuid(10), true) },
  caps: new Map<string, { row: HistorySessionRow; grantId: string }>(),
  snapshot: () => ({ current: useAppStore.getState().currentSessionId, workspace: useAppStore.getState().currentWorkspace?.realPath }),
  liveIds: () => useAppStore.getState().sessions.map(session => session.id),
  pinned: () => useAppStore.getState().pinnedSessionIds,
  uuid
}
declare global { interface Window { sidebarFixture: typeof fixture; keptConversationNode?: Element | null } }
window.sidebarFixture = fixture
window.electronAPI = {
  getStore: async (key: string) => key === 'sidebarWidth' ? 260 : key === 'sessionSort' ? 'recent' : key === 'lockedSessionIds' ? [...fixture.locks] : undefined,
  setStore: async (key: string, value: unknown) => { fixture.settings[key] = value; return true },
  sessionInstruction: async (id: string) => fixture.instructions.get(id) ?? '',
  setSessionInstruction: async (id: string, value: string) => { fixture.instructions.set(id, value); return true },
  setSessionLocked: async (id: string, locked: boolean) => {
    if (!fixture.allowLockWrite) return false
    if (locked) fixture.locks.add(id)
    else fixture.locks.delete(id)
    return true
  },
  onTasksStateChanged: () => () => undefined,
  listProjects: async () => structuredClone(projects),
  listRecentWorkspaces: async () => projects.map(row => ({ id: row.id, displayPath: row.path })),
  listAllSessionHistory: async () => structuredClone(fixture.rows),
  listSessionHistory: async (grantId: string): Promise<HistorySessionDescriptor[]> => {
    fixture.historyCalls.push(grantId)
    const generation = fixture.historyCalls.length
    const path = grant(grantId.replace('grant-', '')).realPath
    const read = () => fixture.rows.filter(row => row.cwd === path).map(row => {
      const id = `cap-${generation}-${row.uuid}`
      fixture.caps.set(id, { row, grantId })
      return { id, uuid: row.uuid, title: row.title, timestamp: row.timestamp }
    })
    if (fixture.slowHistory.has(grantId)) return new Promise(resolve => { fixture.pendingHistory.set(grantId, () => resolve(read())) })
    return read()
  },
  activateProject: async (id: string) => {
    fixture.activateCalls.push(id)
    const result = { ok: true, project: projects.find(row => row.id === id), grant: grant(id) }
    if (fixture.slowActivation) return new Promise(resolve => { fixture.finishActivation = () => { fixture.finishActivation = null; resolve(result) } })
    return result
  },
  activateRecentWorkspace: async (id: string) => grant(id),
  runtimeListModels: async () => [
    { provider: 'synthetic', selector: 'synthetic/offline', id: 'offline', name: 'Fixture unavailable' },
    { provider: 'another', selector: 'another/available', id: 'available', name: 'Fixture available' }
  ],
  peekSession: async (_grantId: string, historyId: string) =>
    fixture.caps.get(historyId)?.row.uuid === fixture.recoveryHistoryUuid
      ? { ok: true, messages: [{ id: 'fixture-old', role: 'user', content: 'History recovered from an independent profile.' }] }
      : null,
  resumeSession: (grantId: string, historyId: string, selector?: string) => new Promise(resolve => {
    const cap = fixture.caps.get(historyId)!
    fixture.resumeCalls.push({ grantId, historyId, cwd: cap.row.cwd })
    if (cap.row.uuid === fixture.recoveryHistoryUuid) {
      if (selector) fixture.recoveryModels.push(selector)
      if (selector !== 'another/available') {
        resolve({ error: selector ? 'recovery_model_unavailable' : 'transcript_unavailable' })
      } else {
        const session = { id: 'fixture-recovered-session', cwd: cap.row.cwd, title: 'Recovered synthetic copy',
          createdAt: cap.row.timestamp, status: 'idle', draftSessionUuid: uuid(5000) }
        resolve({ session, messages: [{ id: 'fixture-old', role: 'user', content: 'History recovered from an independent profile.' }], historicalAgents: [] })
      }
      return
    }
    const finish = () => { fixture.finishResume = null; resolve({ session: { id: `resumed-${cap.row.uuid}`, cwd: cap.row.cwd, title: cap.row.title, createdAt: cap.row.timestamp, status: 'idle', sessionFile: `/synthetic/${cap.row.uuid}.jsonl`, resumedHistoryId: historyId }, messages: [], historicalAgents: [] }) }
    if (fixture.slowResume) fixture.finishResume = finish
    else finish()
  }),
  forkSession: (grantId: string, { liveSessionId }: { liveSessionId: string }) => new Promise(resolve => {
    fixture.forkCalls.push({ grantId, liveSessionId })
    fixture.finishFork = () => {
      fixture.finishFork = null
      const source = live.find(session => session.id === liveSessionId)!
      resolve({ session: { ...source, id: 'fixture-fork', title: `${source.title} copy`, sessionFile: `/synthetic/${uuid(90)}.jsonl` }, messages: [], historicalAgents: [] })
    }
  }),
  getSubagents: async () => [],
  sessionTranscript: async () => [],
  getSessionState: async () => null,
  gitInfo: async () => null,
  getModelConfig: async () => ({ defaultThinkingLevel: 'auto' }), listModels: async () => [],
  listCommands: async () => [], getSessionStats: async () => null, checkpointCreate: async () => null, checkpointList: async () => [],
  createSession: async (grantId: string) => {
    fixture.creates.push(grantId)
    const session: Session = { id: `created-${fixture.creates.length}`, cwd: grant(grantId.replace('grant-', '')).realPath, title: 'project', createdAt: 1000, status: 'idle', sessionFile: `/synthetic/${uuid(50 + fixture.creates.length)}.jsonl` }
    if (fixture.slowCreate) return new Promise(resolve => { fixture.finishCreate = () => { fixture.finishCreate = null; resolve(session) } })
    return session
  },
  sendMessage: async (id: string, text: string) => { fixture.sent.push({ id, text }); return true },
  deleteSessionFile: async () => { fixture.deleteCalls += 1; return false },
  deleteSessionByUuid: async (_grantId: string, id: string) => {
    fixture.deleteCalls += 1
    if (!fixture.allowDelete) return false
    fixture.rows = fixture.rows.filter(row => row.uuid !== id)
    return true
  },
  deleteLiveSession: async (_grantId: string, id: string) => {
    const session = live.find(item => item.id === id)
    if (!session || !fixture.allowDelete) return false
    const durableUuid = session.sessionFile?.split('/').at(-1)?.replace(/\.jsonl$/, '')
    if (durableUuid && fixture.locks.has(durableUuid)) return 'locked'
    fixture.deleteCalls += 1
    fixture.killed.push(id)
    fixture.rows = fixture.rows.filter(row => row.uuid !== durableUuid)
    return true
  },
  killSession: async (id: string) => { fixture.killed.push(id); return true }
} as unknown as typeof window.electronAPI
useProjects.setState({ projects, loaded: true, loading: false, pending: null, error: null })
useAppStore.setState({ language: 'en', currentWorkspace: grant('alpha'), currentSessionId: 'live-a', sessions: live, sessionRecords: live.reduce((records, session) => upsertLiveSessionRecord(records, session, 1), [] as ReturnType<typeof upsertLiveSessionRecord>), globalHistory: [], recentWorkspaces: projects.map(row => ({ id: row.id, displayPath: row.path })), cliAvailable: true, scheduledTasks: [], messages: {}, pinnedSessionIds: [], archivedSessionIds: [], unreadSessionIds: {} })
createRoot(document.getElementById('root')!).render(<MemoryRouter><div style={{ display: 'flex', height: '100vh' }}><Sidebar /><main style={{ flex: 1, minWidth: 0 }}><ChatPanel /></main></div></MemoryRouter>)
