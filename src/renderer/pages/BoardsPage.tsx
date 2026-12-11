import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import GridLayout, { Layout, WidthProvider } from 'react-grid-layout'
import {
  Activity,
  BarChart3,
  ChartBar,
  ChartLine,
  Check,
  Clock,
  Database,
  File,
  FileSpreadsheet,
  FileUp,
  Gauge,
  Hash,
  LayoutGrid,
  Link2,
  ListTodo,
  Loader2,
  Lock,
  LockOpen,
  MessageSquareText,
  MessageSquarePlus,
  Maximize,
  Minimize,
  Copy,
  MoreHorizontal,
  Palette,
  Pencil,
  Plus,
  RefreshCw,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  StickyNote,
  Trash2,
  X,
  GripVertical,
  type LucideIcon
} from 'lucide-react'
import { BoardDataset, BoardDesignSpec, BoardMasterScope, BoardStyle, BoardWidget, BoardWidgetStyle, KanbanBoard, WidgetType } from '@shared/types'
import BoardsIcon from '../components/BoardsIcon'
import { FB_READING_SUMMARY_ACCOUNT_LIMIT, FB_READING_SUMMARY_METRICS } from '@shared/fbReading'
import { formatReadingWindow } from '@shared/todayReading'
import { fbReadingMetricLabel } from './boards/metricLabel'
import type { FbReadingAccountEntry } from '@shared/fbReading'
import {
  BOARD_LIMITS,
  GRID_COLS,
  GRID_MAX_H,
  WIDGET_DEFAULT_SIZES,
  applyMasterScope,
  compactWidgets,
  MASTER_SCOPED_WIDGET_TYPES,
  composeBoard,
  metaAdsPreset,
  isEmptyMetaStarter,
  createBoard,
  createWidget,
  detectPreset,
  findFreeSlot,
  reflowWidgets,
  ttWindowForMasterRange,
  type BoardPresetId
} from '@shared/boards'
import { buildBoardCardsPrompt, buildBoardChatPrompt, buildBoardEditPrompt } from '@shared/boardChat'
import { DatasetImportError } from '@shared/datasets'
import { useT, I18nKey } from '../i18n'
import { useAppStore } from '../store'
import { ConfirmDialog, type ConfirmDialogRequest } from '../components/ConfirmDialog'
import { createSessionForCurrentProject } from '../lib/session'
import { beginNavigationIntent } from '../lib/navigationIntent'
import { deliverBoardReading } from '../lib/readingAnalysis'
import {
  BOARD_READING_METRIC_LABELS,
  BOARD_READING_RANGE_LABELS,
  buildBoardReadingPrompt,
  type BoardReadingMetric,
  type BoardReadingRange
} from '../lib/boardReading'
import { WidgetBody } from './boards/WidgetBody'
import { managedReadingStatus } from './boards/readingStatus'
import { widgetCardStyle } from './boards/widgetCardStyle'
import { reloadLatestDataset, type DatasetReloadState } from '../lib/latestDatasetReload'
import { afBindingHasRefreshSource, boardAppsFlyerDatasetIds, boardMasterWindow, boardRefreshWindow, boardScopeCounts, boardScopeSummary, boardScopedBoardTitle, boardScopedWidgetTitle, datasetsForBoardWindow, isAppsFlyerDataset } from '../lib/boardRefreshScope'
import { boardWidgetDatasetBindings } from '@shared/boardDataWidgets'
import { boardRefreshWidgetDatasets, dropBoardRefreshSource, type BoardRefreshResult } from '@shared/boardRefresh'
import { boardRefreshPlanKey, boardReportWindow, boardWidgetWindow, type BoardWidgetDateScope } from '@shared/boardWindows'
import { tiktokAccountDate } from '@shared/tiktokReport'
import { combineTikTokScopes, nextTikTokScopeExpiry, tiktokScopeMatchesDataset, type VerifiedTikTokScope } from '../lib/tiktokDatasetScope'
import { WidgetConfigPanel } from './boards/WidgetConfigPanel'
import { UndoableDeleteBanner, useUndoableDelete } from '../components/UndoableDelete'
import { resizeWidgetLayout, resolveResizeStop, shouldRevealMovedWidget } from './boards/widgetSizing'
import { FbReadingAccountManager } from './boards/FbReadingAccountManager'
import { BoardDesignDialog } from './boards/BoardDesignDialog'
import { boardCanvasStyle } from './boards/boardCanvasStyle'
import BrandIcon from '../components/BrandIcon'
import HoldToDelete from '../components/effects/HoldToDelete'
import MenuPortal from '../components/MenuPortal'
import { TodayReading } from './boards/TodayReading'
import 'react-grid-layout/css/styles.css'
import 'react-resizable/css/styles.css'

/** Only a changed query window on an actual source needs an upstream refresh. */
/** The board's data freshness: latest refresh stamp across bound datasets. */
function boardDataRefreshedAt(board: KanbanBoard, datasets: BoardDataset[]): number | null {
  let latest: number | null = null
  const consider = (dataset: BoardDataset | undefined): void => {
    if (!dataset) return
    const stamp = dataset.refreshedAt ?? dataset.appsflyer?.attemptedAt ?? dataset.createdAt
    if (stamp && (latest === null || stamp > latest)) latest = stamp
  }
  for (const widget of board.widgets) {
    const config = widget.config as Record<string, unknown> | undefined
    if (config?.source === 'dataset' && (typeof config.datasetId === 'string')) {
      consider(datasets.find(item => item.id === config.datasetId || item.name === config.datasetId))
    }
    if (widget.type === 'tt-reading') consider(datasets.find(item => item.name === 'TikTok 报表'))
  }
  return latest
}

/** MM-DD HH:mm in local time — same display in both UI languages. */
function formatRefreshStamp(epochMs: number): string {
  const date = new Date(epochMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function boardScopeNeedsRefresh(previous: KanbanBoard, next: KanbanBoard, datasets: BoardDataset[], now: number, plan?: BoardRefreshResult, sourceOnly = false): boolean {
  return next.widgets.some(widget => {
    if (widget.dateScope?.mode === 'absolute' || (!widget.dateScope && widget.config.independent === true)) return false
    const bindings = boardWidgetDatasetBindings(widget)
    const hasSource = widget.type === 'tt-reading' ||
      (widget.type === 'meta-reading' && typeof widget.config.accountId === 'string' && widget.config.accountId !== '') ||
      (widget.type === 'fb-reading' && !!widget.config.account) ||
      (widget.type === 'fb-reading-summary' && Array.isArray(widget.config.accounts) && widget.config.accounts.length > 0) ||
      widget.type === 'fb-report-reading' || bindings.some(binding => {
        if (binding.datasetId.startsWith('meta-reading:')) {
          const reader = next.widgets.find(item => item.type === 'meta-reading' && item.id === binding.datasetId.slice('meta-reading:'.length))
          if (!reader || !reader.config.accountId) return false
          // A card without its own policy inherits the reader's independent range.
          if (!widget.dateScope && (reader.config.independent === true || (reader.dateScope && reader.dateScope.mode !== 'inherit'))) return false
          return true
        }
        const dataset = datasets.find(item => item.id === binding.datasetId || item.name === binding.datasetId)
        if (binding.datasetId === 'TikTok 报表' || dataset?.name === 'TikTok 报表' || !!dataset?.appsflyer?.specId) return true
        // Legacy AF recipes can be resolved by Main from datasetName without
        // writing a specId to the original dataset. Trust only a matching
        // source in this board's last plan, never the dataset name alone.
        return afBindingHasRefreshSource(plan, previous.id, widget.id, binding.datasetId, dataset)
      })
    if (!hasSource) return false
    const oldWidget = previous.widgets.find(item => item.id === widget.id)
    if (!oldWidget) return false
    if (sourceOnly) return true
    const prior = plan?.widgets.find(item => item.widgetId === widget.id)?.window ?? boardWidgetWindow(previous, oldWidget, now)
    const window = boardWidgetWindow(next, widget, now)
    return prior.start !== window.start || prior.end !== window.end
  })
}

/**
 * Widget-grid boards page. Local-first: every committed mutation is
 * persisted immediately as a whole-board upsert (boards are small; drag and
 * resize hover never save — only dragStop/resizeStop do). Widgets are always
 * draggable/resizable. The bottom capsule toolbar mirrors the reference
 * recording: describe-a-board, add widget, tidy, refresh, fullscreen, more.
 */

const Grid = WidthProvider(GridLayout)

const WIDGET_GALLERY: { type: WidgetType; Icon: LucideIcon }[] = [
  { type: 'clock', Icon: Clock },
  { type: 'note', Icon: StickyNote },
  { type: 'counter', Icon: Hash },
  { type: 'fb-report-reading', Icon: FileSpreadsheet },
  { type: 'google-report-reading', Icon: FileSpreadsheet },
  { type: 'gauge', Icon: Gauge },
  { type: 'chart-line', Icon: ChartLine },
  { type: 'chart-bar', Icon: ChartBar },
  { type: 'table', Icon: FileSpreadsheet },
  { type: 'funnel', Icon: BarChart3 },
  { type: 'analysis', Icon: Activity },
  { type: 'todo', Icon: ListTodo },
  { type: 'link', Icon: Link2 },
  { type: 'file', Icon: File }
]

/** Types that get their config panel opened right after being added. */
const CONFIG_ON_ADD: readonly WidgetType[] = ['note', 'counter', 'gauge', 'chart-line', 'chart-bar', 'table', 'funnel', 'analysis', 'link', 'file', 'tt-reading', 'google-report-reading']

/** Metric set a master scope starts from — range pills seed it, and the
 * metrics popover previews it before any master scope exists. */
const DEFAULT_MASTER_METRICS: readonly string[] = ['spend', 'cpi', 'cpm']

/** New-board template menu: blank keeps the inline name input, presets pre-lay-out widgets. */
const TEMPLATE_OPTIONS: { preset: BoardPresetId; labelKey: I18nKey }[] = [
  { preset: 'fb-daily-v2', labelKey: 'boards.template.fbDaily2' },
  { preset: 'tiktok', labelKey: 'boards.template.tiktok' },
  { preset: 'meta', labelKey: 'boards.template.meta' },
  { preset: 'blank', labelKey: 'boards.template.blank' },
  { preset: 'ads', labelKey: 'boards.template.ads' },
  { preset: 'daily', labelKey: 'boards.template.daily' },
  { preset: 'finance', labelKey: 'boards.template.finance' }
]

function widgetNameKey(type: WidgetType): I18nKey {
  return `boards.widget.${type}` as I18nKey
}

/** Stable dataset-import error codes → i18n (see shared/datasets.ts). */
const DATASET_ERROR_KEYS: Record<DatasetImportError, I18nKey> = {
  'invalid-path': 'boards.datasets.error.invalidPath',
  'unsupported-type': 'boards.datasets.error.unsupportedType',
  'file-too-large': 'boards.datasets.error.tooLarge',
  'read-failed': 'boards.datasets.error.readFailed',
  'parse-failed': 'boards.datasets.error.parseFailed',
  empty: 'boards.datasets.error.empty',
  'dataset-limit': 'boards.datasets.error.limit',
  'dataset-cache-limit': 'boards.datasets.error.writeFailed',
  'dataset-store-unreadable': 'boards.datasets.error.storeUnreadable',
  'write-failed': 'boards.datasets.error.writeFailed',
  // Main-internal writer path only (TikTok 报表 refresh) — never user-facing here.
  'invalid-name': 'boards.datasets.error.invalidName',
  'incomplete-advertiser-info': 'boards.datasets.error.incompleteAdvertiserInfo',
  'legacy-dataset': 'boards.datasets.syncFailed',
  'row-limit': 'boards.datasets.syncFailed',
  'invalid-scope': 'boards.datasets.syncFailed',
  'ambiguous-dataset': 'boards.datasets.syncFailed',
  'not-found': 'boards.datasets.syncFailed',
  superseded: 'boards.datasets.syncSuperseded'
}

function hasFileDrag(e: DragEvent): boolean {
  return e.dataTransfer?.types.includes('Files') ?? false
}

/**
 * The design file supplies defaults; the widget's own style wins field by
 * field, and anything neither provides keeps the built-in fallbacks inside
 * widgetCardStyle/boardCanvasStyle.
 */
function mergeWidgetStyle(
  design: BoardWidgetStyle | undefined,
  style: BoardWidgetStyle | undefined
): BoardWidgetStyle | undefined {
  if (!design) return style
  return { ...design, ...style }
}

function ToolButton({
  title,
  active,
  onClick,
  children
}: {
  title: string
  active?: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      className={`flex h-8 w-8 items-center justify-center rounded-full transition ${
        active ? 'bg-cream text-ink-950' : 'text-cream-dim hover:bg-overlay hover:text-cream'
      }`}
    >
      {children}
    </button>
  )
}

export default function BoardsPage() {
  const t = useT()
  const navigate = useNavigate()
  const location = useLocation()
  const language = useAppStore((state) => state.language)
  const theme = useAppStore((state) => state.theme)
  const plannerEnabled = typeof window.electronAPI.boardRefresh === 'function'
  const inChatView = useAppStore((state) => state.workspacePanel) === null
  const setWorkspacePanel = useAppStore((state) => state.setWorkspacePanel)
  const [boards, setBoardsState] = useState<KanbanBoard[] | null>(null)
  const boardsRef = useRef<KanbanBoard[] | null>(null)
  // Advance the local base immediately, including two edits in one event batch.
  const setBoards = (update: SetStateAction<KanbanBoard[] | null>) => {
    const next = typeof update === 'function' ? update(boardsRef.current) : update
    boardsRef.current = next
    setBoardsState(next)
  }
  const [boardsLoadFailed, setBoardsLoadFailed] = useState(false)
  const [boardsLoadGeneration, setBoardsLoadGeneration] = useState(0)
  const [htmlCleanupFailed, setHtmlCleanupFailed] = useState(false)
  const [currentId, setCurrentId] = useState<string | null>(null)
  const [autoEditWidgetId, setAutoEditWidgetId] = useState<string | null>(null)
  // Drag-to-reorder board tabs: the id rides the DOM event (no re-render churn).
  const dragBoardId = useRef<string | null>(null)
  const [surface, setSurface] = useState<'today' | 'board'>('today')
  const activeView = useRef<{ boardId: string | null; surface: 'today' | 'board' }>({ boardId: currentId, surface })
  activeView.current = { boardId: currentId, surface }
  const lastResize = useRef<{ id: string; width: number; height: number } | null>(null)
  const [creating, setCreating] = useState(false)
  const [newBoardName, setNewBoardName] = useState('')
  const [createMenuOpen, setCreateMenuOpen] = useState(false)
  const [composeOpen, setComposeOpen] = useState(false)
  const [composeText, setComposeText] = useState('')
  const [readingOpen, setReadingOpen] = useState(false)
  const [readingAct, setReadingAct] = useState('')
  const [readingRange, setReadingRange] = useState<BoardReadingRange>('last7')
  const [readingMetrics, setReadingMetrics] = useState<BoardReadingMetric[]>(['spend', 'cpi'])
  const [readingSubmitting, setReadingSubmitting] = useState(false)
  const [readingError, setReadingError] = useState<I18nKey | null>(null)
  const [boardMenuOpen, setBoardMenuOpen] = useState(false)
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false)
  const undoableDelete = useUndoableDelete()
  const [aiWidgetBoardId, setAiWidgetBoardId] = useState<string | null>(null)
  const aiWidgetRequest = useRef<string | null>(null)
  const [aiWidgetInstruction, setAiWidgetInstruction] = useState('')
  const [aiWidgetBusy, setAiWidgetBusy] = useState(false)
  const [aiWidgetProposal, setAiWidgetProposal] = useState<{ type: string; title: string; config: Record<string, unknown>; reason: string } | null>(null)
  const [aiWidgetError, setAiWidgetError] = useState<string | null>(null)
  const dismissAiWidget = useCallback(() => {
    aiWidgetRequest.current = null
    setAiWidgetBoardId(null)
    setAiWidgetInstruction('')
    setAiWidgetBusy(false)
    setAiWidgetProposal(null)
    setAiWidgetError(null)
  }, [])
  useEffect(() => {
    if (aiWidgetBoardId && (aiWidgetBoardId !== currentId || surface !== 'board')) dismissAiWidget()
  }, [aiWidgetBoardId, currentId, surface, dismissAiWidget])
  const [galleryOpen, setGalleryOpen] = useState(false)
  const [masterMetricsOpen, setMasterMetricsOpen] = useState(false)
  const [masterMetricsDraft, setMasterMetricsDraft] = useState<string[]>([])
  const [readingAccounts, setReadingAccounts] = useState<FbReadingAccountEntry[]>([])
  const readingAccount = readingAccounts.find((account) => account.act === readingAct)
  useEffect(() => {
    if (!readingOpen) return
    let active = true
    void window.electronAPI.listFbReadingAccounts().then((accounts) => {
      if (active) setReadingAccounts(accounts)
    }).catch(() => {
      if (active) setReadingAccounts([])
    })
    return () => { active = false }
  }, [readingOpen])
  const [readingPickerOpen, setReadingPickerOpen] = useState(false)
  const [readingPicked, setReadingPicked] = useState<Set<string>>(new Set())
  const [readingManagerOpen, setReadingManagerOpen] = useState(false)
  const [readingFilter, setReadingFilter] = useState('')
  const readingFilterQuery = readingFilter.trim().toLowerCase()
  const visibleReadingAccounts = readingFilterQuery === ''
    ? readingAccounts
    : readingAccounts.filter(
        (entry) => entry.alias.toLowerCase().includes(readingFilterQuery) || entry.act.includes(readingFilterQuery)
      )
  const [boardRefreshBusy, setBoardRefreshBusy] = useState(false)
  const [boardRefreshProgress, setBoardRefreshProgress] = useState({ done: 0, total: 0 })
  const [detailOpen, setDetailOpen] = useState(false)
  const [detailName, setDetailName] = useState('')
  const [detailDesc, setDetailDesc] = useState('')
  const [detailStyle, setDetailStyle] = useState<BoardStyle>({})
  const [configWidgetId, setConfigWidgetId] = useState<string | null>(null)
  const [toast, setToast] = useState<{ ok: boolean; text: string } | null>(null)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const [datasets, setDatasets] = useState<BoardDataset[]>([])
  const [afRefresh, setAfRefresh] = useState<Record<string, { pending: boolean; failed: boolean; unbound: boolean; empty: boolean; partial: boolean }>>({})
  const [planResults, setPlanResults] = useState<Record<string, BoardRefreshResult>>({})
  const [planPending, setPlanPending] = useState<Record<string, boolean>>({})
  const [metaDisconnected, setMetaDisconnected] = useState(false)
  const metaConnectionWasDisconnected = useRef(false)
  const boardRefreshInFlight = useRef(new Set<string>())
  const automaticRefreshKey = useRef('')
  const [scopeRefreshPending, setScopeRefreshPending] = useState(false)
  const [refreshBlocked, setRefreshBlocked] = useState<Record<string, string>>({})
  const [refreshRevision, setRefreshRevision] = useState(0)
  const manualScopeChange = useRef<{ boardId: string; range: BoardMasterScope['range'] } | null>(null)
  const [datasetsLoadFailed, setDatasetsLoadFailed] = useState(false)
  const [ttSyncFailures, setTtSyncFailures] = useState<Record<string, boolean>>({})
  const [ttScopes, setTtScopes] = useState<Record<string, VerifiedTikTokScope | null>>({})
  const [ttVerifiedSnapshot, setTtVerifiedSnapshot] = useState<{ scope: VerifiedTikTokScope; datasets: BoardDataset[] } | null>(null)
  const ttScopeGeneration = useRef<Record<string, number>>({})
  const ttDatasetEpoch = useRef(0)
  /** First snapshot not in yet: cards show skeletons, not "no data" flashes. */
  const [datasetsReady, setDatasetsReady] = useState(false)
  const [datasetsOpen, setDatasetsOpen] = useState(false)
  const [fileDrag, setFileDrag] = useState(false)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [design, setDesign] = useState<BoardDesignSpec | null>(null)
  const [designOpen, setDesignOpen] = useState(false)
  const boardAreaRef = useRef<HTMLDivElement>(null)
  const boardScrollRef = useRef<HTMLDivElement>(null)
  const revealTargetRef = useRef<{ boardId: string; widgetId: string; index?: number } | null>(null)
  const [revealTarget, setRevealTarget] = useState<{ boardId: string; widgetId: string; index?: number } | null>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const saveFailedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fileDragDepth = useRef(0)
  const datasetReloadState = useRef<DatasetReloadState>({ generation: 0, latest: null })
  const boardSaveGeneration = useRef(new Map<string, number>())
  const boardSaves = useRef(new Map<string, Promise<void>>())
  const [boardNow, setBoardNow] = useState(Date.now)

  const current = boards?.find((b) => b.id === currentId) ?? null
  const candidatePlan = current ? planResults[current.id] : undefined
  const expectedReport = current ? boardReportWindow(current, boardNow) : undefined
  const accountCalendarKey = candidatePlan?.sources.flatMap(source => source.accountWindows?.map(window => tiktokAccountDate(boardNow, window.timezone)) ?? []).join(',') ?? ''
  const currentPlan = current && candidatePlan?.planKey === boardRefreshPlanKey(current) && candidatePlan.reportWindow.start === expectedReport?.start && candidatePlan.reportWindow.end === expectedReport.end && candidatePlan.sources.every(source => !source.accountWindows?.some(window => tiktokAccountDate(boardNow, window.timezone) !== window.endDate)) && !planPending[current.id] ? candidatePlan : undefined
  useEffect(() => {
    const next = new Date(boardNow); next.setHours(24, 0, 0, 0)
    const expiries = candidatePlan?.sources.flatMap(source => source.accountWindows && source.proofs ? [nextTikTokScopeExpiry({ widgetId: source.key, advertiserIdsConfig: '', range: '1', proofs: source.proofs, windows: source.accountWindows }, boardNow)] : []).filter((value): value is number => value !== null && value > boardNow) ?? []
    const at = Math.min(next.getTime(), ...expiries)
    const timer = setTimeout(() => setBoardNow(Date.now()), Math.max(1, at - Date.now() + 1))
    return () => clearTimeout(timer)
  }, [boardNow, candidatePlan])
  useEffect(() => window.electronAPI.onMetaAdsStatus?.(status => {
    const reconnected = metaConnectionWasDisconnected.current && status.connected
    metaConnectionWasDisconnected.current = !status.connected
    setMetaDisconnected(!status.connected)
    if (!status.connected) setPlanResults(previous => Object.fromEntries(Object.entries(previous).flatMap(([id, result]) => {
      const remaining = dropBoardRefreshSource(result, 'meta')
      return remaining ? [[id, remaining]] : []
    })))
    else if (reconnected) setRefreshRevision(revision => revision + 1)
  }), [])
  const retryHtmlCleanup = async () => {
    try { const result = await window.electronAPI.cleanupOrphanedHtmlBoards(); setHtmlCleanupFailed(!result.ok); if (result.ok && htmlCleanupFailed) setBoardsLoadGeneration(generation => generation + 1) }
    catch { setHtmlCleanupFailed(true) }
  }
  useEffect(() => {
    void retryHtmlCleanup()
    const stopResize = () => document.documentElement.classList.remove('board-grid-resizing')
    window.addEventListener('mouseup', stopResize)
    window.addEventListener('blur', stopResize)
    return () => { window.removeEventListener('mouseup', stopResize); window.removeEventListener('blur', stopResize); stopResize() }
  }, [])
  useEffect(() => {
    const params = new URLSearchParams(location.search)
    const boardId = params.get('evidenceBoard'), widgetId = params.get('evidenceWidget')
    const revision = params.get('evidenceRevision'), index = Number(params.get('evidenceIndex'))
    if (!boardId || !widgetId || !revision || !Number.isSafeInteger(index) || index < 1 || index > 50) return
    let alive = true
    void (async () => {
      const result = await window.electronAPI.getBoardHighlightEvidence({ boardId, widgetId })
      if (!alive) return
      if (!result.ok || result.evidence.revision !== revision || result.evidence.accounts[index - 1]?.status !== 'ok') {
        setToast({ ok: false, text: language === 'zh' ? '证据已过期或不可用，请重新分析当前快照。' : 'Evidence is stale or unavailable. Analyze the current snapshot again.' })
        return
      }
      const list = await window.electronAPI.listBoards()
      if (!alive) return
      setBoards(list); setCurrentId(boardId); setSurface('board')
      const target = { boardId, widgetId, index }
      revealTargetRef.current = target; setRevealTarget(target)
    })().catch(() => { if (alive) setToast({ ok: false, text: language === 'zh' ? '无法核对证据，请重试。' : 'Could not verify evidence. Retry.' }) })
    return () => { alive = false }
  }, [location.search, language])
  useEffect(() => {
    const params = new URLSearchParams(location.search)
    const boardId = params.get('board'), widgetId = params.get('widget')
    if (!boardId || params.has('evidenceBoard')) return
    let alive = true
    void window.electronAPI.listBoards().then(list => {
      if (!alive) return
      const board = list.find(item => item.id === boardId)
      if (!board || (widgetId && !board.widgets.some(widget => widget.id === widgetId))) {
        setToast({ ok: false, text: language === 'zh' ? '看板或模块已不存在。' : 'The board or module no longer exists.' }); return
      }
      setBoards(list); setCurrentId(boardId); setSurface('board')
      const target = widgetId ? { boardId, widgetId } : null
      revealTargetRef.current = target; setRevealTarget(target)
    }).catch(() => { if (alive) setToast({ ok: false, text: language === 'zh' ? '无法打开看板，请重试。' : 'Could not open the board. Retry.' }) })
    return () => { alive = false }
  }, [location.search, language])
  useEffect(() => {
    if (!revealTarget || surface !== 'board' || currentId !== revealTarget.boardId) return
    // Let the grid commit its final position before measuring the card.
    let secondFrame = 0
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        if (revealTargetRef.current !== revealTarget) return
        const container = boardScrollRef.current
        const card = Array.from(container?.querySelectorAll<HTMLElement>('[data-board-widget-id]') ?? [])
          .find(element => element.dataset.boardWidgetId === revealTarget.widgetId)
        if (!container || !card) return
        const top = container.scrollTop + card.getBoundingClientRect().top - container.getBoundingClientRect().top - 12
        container.scrollTo({ top: Math.max(0, top), behavior: 'auto' })
        if (revealTarget.index) {
          const row = card.querySelector<HTMLElement>(`[data-reading-account-index="${revealTarget.index}"]`)
          row?.scrollIntoView({ block: 'nearest' }); row?.focus({ preventScroll: true })
        } else (document.querySelector<HTMLElement>('.widget-config input, .widget-config textarea, .widget-config select') ?? card).focus({ preventScroll: true })
        revealTargetRef.current = null
        setRevealTarget(null)
      })
    })
    return () => { cancelAnimationFrame(firstFrame); cancelAnimationFrame(secondFrame) }
  }, [revealTarget, surface, currentId, current])
  const ttWidgets = current?.widgets.filter(widget => widget.type === 'tt-reading') ?? []
  const metaWidgets = current?.widgets.filter(widget => widget.type === 'meta-reading') ?? []
  const hasCurrentMetaDataset = current?.widgets.flatMap(boardWidgetDatasetBindings).some(binding => binding.datasetId.startsWith('meta-reading:')) ?? false
  const hasCurrentTtDataset = current?.widgets.flatMap(boardWidgetDatasetBindings).some(binding => {
    const id = binding.datasetId
    return id === 'TikTok 报表' || datasets.some(dataset => dataset.id === id && dataset.name === 'TikTok 报表')
  }) ?? false
  const candidateTtScope = useMemo(() => {
    if (!current) return null
    const combined = combineTikTokScopes(ttScopes, current.widgets)
    return combined && (!current.masterScope || ttWindowForMasterRange(current.masterScope.range) === combined.range) ? combined : null
  }, [current, ttScopes])
  const currentTtScope = ttVerifiedSnapshot?.scope === candidateTtScope && ttVerifiedSnapshot.datasets === datasets ? candidateTtScope : null
  const ttScopeConflict = ttWidgets.length > 1 && !candidateTtScope

  useEffect(() => {
    let active = true
    const epoch = ttDatasetEpoch.current
    if (!candidateTtScope) { setTtVerifiedSnapshot(null); return }
    const dataset = datasets.find((item) => item.name === 'TikTok 报表')
    if (!dataset) { setTtVerifiedSnapshot(null); return }
    void tiktokScopeMatchesDataset(candidateTtScope, dataset).then((valid) => {
      if (active && epoch === ttDatasetEpoch.current) setTtVerifiedSnapshot(valid ? { scope: candidateTtScope, datasets } : null)
    })
    return () => { active = false }
  }, [candidateTtScope, datasets])
  const fallbackStatus = current ? ttSyncFailures[`fallback:${current.id}`] : undefined
  const ttFailed = currentPlan ? currentPlan.sources.some(source => source.kind === 'tiktok' && !['updated', 'empty'].includes(source.status)) : fallbackStatus === true || ttWidgets.some(widget => ttSyncFailures[widget.id] === true)
  const ttVerifiedThisSession = currentPlan ? currentPlan.sources.some(source => source.kind === 'tiktok') && !ttFailed : ttWidgets.length ? ttWidgets.every(widget => ttSyncFailures[widget.id] === false) : fallbackStatus === false

  useEffect(() => {
    if (!currentTtScope) return
    const now = Date.now()
    const expiry = nextTikTokScopeExpiry(currentTtScope, now)
    if (expiry === null) return
    const timer = setTimeout(() => {
      setTtScopes((scopes) => {
        const next = { ...scopes }
        for (const id of currentTtScope.memberWidgetIds ?? [currentTtScope.widgetId]) next[id] = null
        return next
      })
    }, Math.max(0, expiry - now + 1))
    return () => clearTimeout(timer)
  }, [currentTtScope])

  useEffect(() => {
    let alive = true
    const datasetGeneration = ++datasetReloadState.current.generation
    void (async () => {
      const [boardResult, datasetResult] = await Promise.allSettled([
        window.electronAPI.listBoards(),
        window.electronAPI.listBoardDatasets()
      ])
      if (!alive) return
      if (boardResult.status === 'fulfilled') {
        const list = boardResult.value
        setBoards(list)
        setBoardsLoadFailed(false)
        setCurrentId((id) => (id && list.some((b) => b.id === id) ? id : (list[0]?.id ?? null)))
      } else {
        setBoards([])
        setCurrentId(null)
        setBoardsLoadFailed(true)
      }
      if (!alive || datasetGeneration !== datasetReloadState.current.generation) return
      if (datasetResult.status === 'fulfilled') {
        setDatasets(datasetResult.value)
        setDatasetsLoadFailed(false)
      } else {
        setDatasets([])
        setDatasetsLoadFailed(true)
      }
      setDatasetsReady(true)
    })()
    return () => {
      alive = false
    }
  }, [boardsLoadGeneration])

  useEffect(() => {
    const onChange = () => setIsFullscreen(document.fullscreenElement !== null)
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  // TT reading modules write their rows into the shared dataset in Main (one
  // pipeline), so a successful read only needs the renderer to RELOAD the
  // snapshot — a second refreshNow here raced the reading's own pull and
  // surfaced bogus "refresh failed" toasts. Debounced: one reload per burst.
  const datasetRepullTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    const onTtRefreshed = () => {
      ttDatasetEpoch.current += 1
      setTtVerifiedSnapshot(null)
      if (datasetRepullTimer.current) clearTimeout(datasetRepullTimer.current)
      datasetRepullTimer.current = setTimeout(() => {
        datasetRepullTimer.current = null
        void refreshDatasets()
      }, 400)
    }
    const onSyncStatus = (event: Event) => {
      const detail = (event as CustomEvent<{id?: string; failed?: boolean; scope?: VerifiedTikTokScope | null}>).detail
      if (typeof detail?.id !== 'string') return
      const id = detail.id
      const generation = (ttScopeGeneration.current[id] ?? 0) + 1
      ttScopeGeneration.current[id] = generation
      setTtScopes(current => ({ ...current, [id]: null }))
      setTtSyncFailures(current => ({ ...current, [id]: detail.failed === true }))
      if (detail.scope) {
        const scope = detail.scope
        void refreshDatasets().then((ok) => {
          if (ttScopeGeneration.current[id] !== generation) return
          setTtScopes(current => ({ ...current, [id]: ok ? scope : null }))
          if (!ok) setTtSyncFailures(current => ({ ...current, [id]: true }))
        })
      }
    }
    let refreshingReport = false
    const offReport = window.electronAPI.onTiktokReportStatus?.((status) => {
      if (status.refreshing) refreshingReport = true
      else if (refreshingReport) {
        refreshingReport = false
        if (!status.lastError) onTtRefreshed()
      }
    })
    const offDataset = window.electronAPI.onTtReadingDatasetChanged?.(onTtRefreshed)
    window.addEventListener('tt-reading:sync-status', onSyncStatus)
    window.addEventListener('tt-reading:refreshed', onTtRefreshed)
    return () => {
      offReport?.()
      offDataset?.()
      window.removeEventListener('tt-reading:sync-status', onSyncStatus)
      window.removeEventListener('tt-reading:refreshed', onTtRefreshed)
      if (datasetRepullTimer.current) clearTimeout(datasetRepullTimer.current)
    }
  }, [])

  // Board design defaults: load once, then follow the file (dialog saves,
  // chat "apply", and external edits all broadcast boards:design-changed).
  useEffect(() => {
    let alive = true
    window.electronAPI
      .getBoardDesign()
      .then((doc) => {
        if (alive) setDesign(doc.spec)
      })
      .catch(() => {})
    const off = window.electronAPI.onBoardDesignChanged((change) => setDesign(change.spec))
    return () => {
      alive = false
      off()
    }
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimer.current) clearTimeout(toastTimer.current)
      if (saveFailedTimer.current) clearTimeout(saveFailedTimer.current)
    }
  }, [])

  const flashSaveFailed = () => {
    setSaveFailed(true)
    if (saveFailedTimer.current) clearTimeout(saveFailedTimer.current)
    saveFailedTimer.current = setTimeout(() => setSaveFailed(false), 3000)
  }

  const flashToast = (text: string, ok = true) => {
    setToast({ ok, text })
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), 2500)
  }

  const reloadBoards = () => {
    setBoards(null)
    setBoardsLoadFailed(false)
    setBoardsLoadGeneration((generation) => generation + 1)
  }

  const persist = (board: KanbanBoard, expectedUpdatedAt: number | null = null) => {
    const generation = (boardSaveGeneration.current.get(board.id) ?? 0) + 1
    boardSaveGeneration.current.set(board.id, generation)
    const pending = window.electronAPI
      .saveBoard(board, expectedUpdatedAt)
      .then((result) => {
        if (!result.ok && boardSaveGeneration.current.get(board.id) === generation) {
          if (result.error === 'html-cleanup-failed') { setHtmlCleanupFailed(true); flashToast(language === 'zh' ? '看板已保存，但 HTML 副本清理失败，请重试。' : 'Board saved, but HTML copy cleanup failed. Retry.', false) }
          else if (result.error === 'conflict') flashToast(language === 'zh' ? '看板已被更新，已重新载入；请核对后重试修改。' : 'The board changed. It was reloaded; review it before retrying.', false)
          flashSaveFailed()
          reloadBoards()
        }
      })
      .catch(() => {
        if (boardSaveGeneration.current.get(board.id) === generation) {
          flashSaveFailed()
          reloadBoards()
        }
      })
    boardSaves.current.set(board.id, pending)
    void pending.finally(() => { if (boardSaves.current.get(board.id) === pending) boardSaves.current.delete(board.id) })
  }

  /** Apply a pure mutation to one board, update state and persist the whole board. */
  const mutateBoard = (boardId: string, fn: (board: KanbanBoard) => KanbanBoard) => {
    const board = boardsRef.current?.find((b) => b.id === boardId)
    if (!board) return
    const next = { ...fn(board), updatedAt: Math.max(Date.now(), board.updatedAt + 1) }
    setBoards((prev) => (prev ?? []).map((b) => (b.id === boardId ? next : b)))
    persist(next, board.updatedAt)
  }

  const closeMenus = () => {
    setCreateMenuOpen(false)
    setBoardMenuOpen(false)
    setToolsMenuOpen(false)
    setGalleryOpen(false)
    setMasterMetricsOpen(false)
    setReadingPickerOpen(false)
    setPendingConfirm(null)
  }

  // The toolbar menus are transient controls, so keyboard users need the
  // same predictable dismissal path as pointer users clicking the backdrop.
  useEffect(() => {
    if (
      !createMenuOpen &&
      !boardMenuOpen &&
      !toolsMenuOpen &&
      !galleryOpen &&
      !readingPickerOpen &&
      !masterMetricsOpen
    ) {
      return
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setCreateMenuOpen(false)
      setBoardMenuOpen(false)
      setToolsMenuOpen(false)
      setGalleryOpen(false)
      setReadingPickerOpen(false)
      setMasterMetricsOpen(false)
      setDatasetsOpen(false)
      setDetailOpen(false)
      setComposeOpen(false)
      setPendingConfirm(null)
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [createMenuOpen, boardMenuOpen, toolsMenuOpen, galleryOpen, readingPickerOpen, masterMetricsOpen, datasetsOpen, detailOpen, composeOpen])

  const [duplicatingBoard, setDuplicatingBoard] = useState(false)
  const [renamingBoardId, setRenamingBoardId] = useState<string | null>(null)
  const [tabRenameDraft, setTabRenameDraft] = useState('')
  const commitBoardRename = () => {
    const id = renamingBoardId
    const name = tabRenameDraft.trim()
    if (!id || !name) return
    mutateBoard(id, (b) => ({ ...b, name }))
    setRenamingBoardId(null)
    setToast({ ok: true, text: language === 'zh' ? '看板已重命名。' : 'Board renamed.' })
  }
  const duplicateBoard = async (id: string) => {
    const source = (boards ?? []).find(b => b.id === id)
    if (!source || duplicatingBoard) return
    setDuplicatingBoard(true)
    try {
      const copy = {
        ...createBoard(t('boards.duplicateName', { name: source.name })),
        description: source.description,
        style: source.style,
        masterScope: source.masterScope,
        widgets: source.widgets
      }
      const result = await window.electronAPI.saveBoard(copy)
      if (!result.ok) {
        setToast({ ok: false, text: language === 'zh' ? '复制看板失败，请重试。' : 'Duplicate board failed. Retry.' })
        return
      }
      const list = await window.electronAPI.listBoards()
      setBoards(list)
      switchBoard(copy.id)
      setToast({ ok: true, text: language === 'zh' ? '看板已复制。' : 'Board duplicated.' })
    } catch {
      setToast({ ok: false, text: language === 'zh' ? '复制看板失败，请重试。' : 'Duplicate board failed. Retry.' })
    } finally {
      setDuplicatingBoard(false)
    }
  }

  const switchBoard = (id: string) => {
    revealTargetRef.current = null
    setRevealTarget(null)
    closeMenus()
    setPendingConfirm(null)
    setConfigWidgetId(null)
    setSurface('board')
    setCurrentId(id)
  }

  const retryBoardLoad = () => {
    reloadBoards()
  }

  const openCreate = () => {
    if (boardsLoadFailed || boards === null) return
    if (boards.length >= BOARD_LIMITS.maxBoards) {
      flashToast(t('boards.boardLimit'), false)
      return
    }
    setCreating(true)
  }

  // ------------------------------------------------------------------ boards

  const commitCreate = () => {
    const name = newBoardName.trim()
    setCreating(false)
    setNewBoardName('')
    if (!name || boardsLoadFailed || boards === null) return
    if (boards.length >= BOARD_LIMITS.maxBoards) {
      flashToast(t('boards.boardLimit'), false)
      return
    }
    const board = createBoard(name)
    setBoards((prev) => [...(prev ?? []), board])
    switchBoard(board.id)
    persist(board)
  }

  /**
   * FB 日报 is laid out from the user's own account registry. With no
   * accounts yet the board starts empty and the account picker opens on it.
   */
  const composeForUser = async (description: string, preset?: BoardPresetId) => {
    const id = preset ?? detectPreset(description)
    const accounts = id === 'fb-daily'
      ? await window.electronAPI.listFbReadingAccounts().catch(() => [])
      : []
    const composed = composeBoard(description, (key) => t(key as I18nKey), id, Array.isArray(accounts) ? accounts : [])
    return { composed, needsAccounts: id === 'fb-daily' && composed.widgets.length === 0 }
  }

  /** Template menu pick: blank keeps the inline name flow, presets pre-lay-out widgets. */
  const createFromPreset = async (preset: BoardPresetId) => {
    if (boardsLoadFailed || boards === null || boards.length >= BOARD_LIMITS.maxBoards) {
      flashToast(t('boards.boardLimit'), false)
      return
    }
    const { composed, needsAccounts } = await composeForUser('', preset)
    const board = { ...createBoard(composed.name), ...(composed.masterScope ? { masterScope: composed.masterScope } : {}), widgets: composed.widgets }
    setBoards((prev) => [...(prev ?? []), board])
    switchBoard(board.id)
    persist(board)
    if (needsAccounts) openReadingPicker()
  }

  /** Describe-a-board submit: deterministic local preset, added as a new board. */
  const handleCompose = async (preset?: BoardPresetId) => {
    if (boardsLoadFailed || boards === null || boards.length >= BOARD_LIMITS.maxBoards) {
      flashToast(t('boards.boardLimit'), false)
      return
    }
    const description = composeText.trim()
    const { composed, needsAccounts } = await composeForUser(description, preset)
    const board = {
      ...createBoard(composed.name),
      ...(description ? { description } : {}),
      ...(composed.masterScope ? { masterScope: composed.masterScope } : {}),
      widgets: composed.widgets
    }
    setComposeOpen(false)
    setComposeText('')
    setBoards((prev) => [...(prev ?? []), board])
    switchBoard(board.id)
    persist(board)
    if (needsAccounts) openReadingPicker()
  }

  const openDetail = () => {
    if (!current) return
    setDetailName(current.name)
    setDetailDesc(current.description ?? '')
    setDetailStyle(current.style ?? {})
    setBoardMenuOpen(false)
    setDetailOpen(true)
  }

  const saveDetail = () => {
    const name = detailName.trim()
    if (!name || !current) return
    const description = detailDesc.trim()
    mutateBoard(current.id, (b) => {
      const { style: _previousStyle, ...rest } = b
      return {
        ...rest,
        name,
        description: description || undefined,
        ...(Object.keys(detailStyle).length > 0 ? { style: detailStyle } : {})
      }
    })
    setDetailOpen(false)
  }

  /**
   * Real delete, run when the countdown finalizes. Success must not rebuild
   * state from the render-time `boards` snapshot (boards may have been added
   * during the wait); failure restores the visually-deleted board — otherwise
   * a board that still exists on disk stays hidden until reload.
   */
  const performDeleteBoardById = async (id: string, rollback: () => void): Promise<void> => {
    let failure: string | null = null
    try {
      const result = await window.electronAPI.deleteBoard(id)
      if (!result.ok) failure = result.error ?? 'save-failed'
    } catch {
      failure = 'save-failed'
    }
    if (failure) {
      rollback()
      // The lock race (locked between the renderer check and the IPC)
      // deserves its own hint, not a generic save failure.
      if (failure === 'board-locked') flashToast(t('boards.lockedNoDelete'), false)
      else if (failure === 'html-cleanup-failed') { setHtmlCleanupFailed(true); flashToast(language === 'zh' ? '看板已删除，但 HTML 副本清理失败，请重试清理。' : 'Board deleted, but HTML cleanup failed. Retry cleanup.', false) }
      else flashSaveFailed()
      return
    }
    setBoards((prev) => (prev ?? []).filter((b) => b.id !== id))
  }

  const toggleBoardLock = () => {
    if (!currentId) return
    mutateBoard(currentId, (b) => ({ ...b, locked: b.locked !== true }))
  }

  // Board deletion goes through the centered dialog (and never fires for a
  // locked board) — one stray click on a tab's × must not lose the board.
  const requestDeleteBoard = () => {
    if (!current) return
    if (current.locked === true) {
      flashToast(t('boards.lockedNoDelete'), false)
      return
    }
    setBoardMenuOpen(false)
    // 乐观删除：看板立即从界面消失；10 秒内可撤销（原样放回），到期才真正删除。
    // 到期删除失败时同样原样放回并提示——绝不留下"界面上已删、磁盘上还在"的幽灵。
    const board = current
    const wasCurrent = currentId === board.id
    const originalIndex = Math.max(0, (boards ?? []).findIndex((b) => b.id === board.id))
    const putBack = () => {
      setBoards((prev) => {
        const without = (prev ?? []).filter((b) => b.id !== board.id)
        const index = Math.min(originalIndex, without.length)
        return [...without.slice(0, index), board, ...without.slice(index)]
      })
      if (wasCurrent) setCurrentId(board.id)
    }
    undoableDelete.schedule({
      key: `board:${board.id}`,
      title: board.name,
      visualDelete: () => {
        setBoards((prev) => (prev ?? []).filter((b) => b.id !== board.id))
        if (wasCurrent) setCurrentId((boardsRef.current ?? []).filter((b) => b.id !== board.id)[0]?.id ?? null)
        setDetailOpen(false)
      },
      restore: putBack,
      execute: async () => { await performDeleteBoardById(board.id, putBack) }
    })
  }

  // ----------------------------------------------------------------- widgets

  /** AI 卡片生成：调默认对话模型拿提案，用户确认后走与手动添加相同的落板路径。 */
  const runAiWidget = async () => {
    const instruction = aiWidgetInstruction.trim()
    if (!instruction || !current || current.id !== aiWidgetBoardId || aiWidgetRequest.current) return
    const boardId = current.id
    const requestId = crypto.randomUUID()
    aiWidgetRequest.current = requestId
    const isCurrentRequest = () => aiWidgetRequest.current === requestId &&
      activeView.current.boardId === boardId && activeView.current.surface === 'board'
    setAiWidgetBusy(true)
    setAiWidgetError(null)
    setAiWidgetProposal(null)
    try {
      const result = await window.electronAPI.boardAiWidget({
        requestId,
        instruction,
        context: {
          widgets: current.widgets.map(widget => ({ type: widget.type, title: widget.title })),
          datasets: datasets.map(dataset => ({ id: dataset.id, name: dataset.name, columns: dataset.columns, rowCount: dataset.rows.length }))
        }
      })
      if (!isCurrentRequest()) return
      if (result?.ok) setAiWidgetProposal(result.proposal)
      else setAiWidgetError(result?.error ?? 'failed')
    } catch {
      if (isCurrentRequest()) setAiWidgetError('failed')
    } finally {
      if (aiWidgetRequest.current === requestId) {
        aiWidgetRequest.current = null
        setAiWidgetBusy(false)
      }
    }
  }

  const applyAiWidget = () => {
    if (!current || current.id !== aiWidgetBoardId || !aiWidgetProposal) return
    const type = aiWidgetProposal.type as WidgetType
    if (!WIDGET_DEFAULT_SIZES[type]) { setAiWidgetError('invalid-output'); return }
    const size = WIDGET_DEFAULT_SIZES[type]
    const widget = createWidget(type, aiWidgetProposal.title, findFreeSlot(current.widgets, size.w, size.h), aiWidgetProposal.config)
    mutateBoard(current.id, (b) => {
      const ms = b.masterScope
      return { ...b, widgets: [...b.widgets, ms ? applyMasterScope(widget, ms) : widget] }
    })
    dismissAiWidget()
    setConfigWidgetId(widget.id)
    const target = { boardId: current.id, widgetId: widget.id }
    revealTargetRef.current = target
    setRevealTarget(target)
  }

  const addWidget = (type: WidgetType) => {
    if (!current) return
    if (current.widgets.length >= BOARD_LIMITS.maxWidgets) {
      setGalleryOpen(false)
      flashToast(t('boards.widgetLimit'), false)
      return
    }
    const size = WIDGET_DEFAULT_SIZES[type]
    const widget = createWidget(type, t(widgetNameKey(type)), findFreeSlot(current.widgets, size.w, size.h))
    setGalleryOpen(false)
    mutateBoard(current.id, (b) => {
      const ms = b.masterScope
      return { ...b, widgets: [...b.widgets, ms ? applyMasterScope(widget, ms) : widget] }
    })
    if (CONFIG_ON_ADD.includes(type)) setConfigWidgetId(widget.id)
    const target = { boardId: current.id, widgetId: widget.id }
    revealTargetRef.current = target
    setRevealTarget(target)
  }

  const openReadingPicker = () => {
    setGalleryOpen(false)
    setReadingPicked(new Set())
    setReadingManagerOpen(readingAccounts.length === 0)
    setReadingPickerOpen(true)
  }

  const handleReadingAccountsChange = (entries: FbReadingAccountEntry[]) => {
    setReadingAccounts(entries)
    setReadingPicked((prev) => new Set([...prev].filter((act) => entries.some((entry) => entry.act === act))))
  }

  const handleReadingAccountsAdded = (entries: FbReadingAccountEntry[]) => {
    setReadingPicked((prev) => new Set([...prev, ...entries.map((entry) => entry.act)]))
  }

  const handleReadingAccountsRemoved = (acts: string[]) => {
    const removed = new Set(acts)
    setReadingPicked((prev) => new Set([...prev].filter((act) => !removed.has(act))))
  }

  const addFbReadingWidgets = () => {
    if (!current) return
    const picked = readingAccounts.filter((entry) => readingPicked.has(entry.act))
    if (picked.length === 0) return
    const created: BoardWidget[] = []
    const widgets = [...current.widgets]
    for (const entry of picked) {
      if (widgets.length + created.length >= BOARD_LIMITS.maxWidgets) break
      const size = WIDGET_DEFAULT_SIZES['fb-reading']
      const slot = findFreeSlot([...widgets, ...created], size.w, size.h)
      created.push(
        createWidget('fb-reading', t('boards.reading.moduleName'), slot, {
          account: entry.alias,
          act: entry.act,
          businessId: entry.businessId,
          range: 'last7',
          metrics: ['spend', 'balance', 'cpi']
        })
      )
    }
    mutateBoard(current.id, (b) => {
      const ms = b.masterScope
      return { ...b, widgets: [...b.widgets, ...(ms ? created.map((w) => applyMasterScope(w, ms)) : created)] }
    })
    setReadingPickerOpen(false)
    setReadingPicked(new Set())
    if (created.length < picked.length) flashToast(t('boards.widgetLimit'), false)
  }

  const addFbReadingSummaryWidget = () => {
    if (!current) return
    const picked = readingAccounts.filter((entry) => readingPicked.has(entry.act))
    if (picked.length === 0) return
    if (picked.length > FB_READING_SUMMARY_ACCOUNT_LIMIT) {
      flashToast(t('boards.reading.accounts.tooMany').replace('{max}', String(FB_READING_SUMMARY_ACCOUNT_LIMIT)), false)
      return
    }
    const size = WIDGET_DEFAULT_SIZES['fb-reading-summary']
    if (current.widgets.length >= BOARD_LIMITS.maxWidgets) {
      setReadingPickerOpen(false)
      flashToast(t('boards.widgetLimit'), false)
      return
    }
    const slot = findFreeSlot(current.widgets, size.w, size.h)
    const widget = createWidget('fb-reading-summary', t('boards.reading.summary.moduleName'), slot, {
      accounts: picked.map((entry) => ({ alias: entry.alias, act: entry.act, businessId: entry.businessId })),
      range: 'last7',
      metrics: ['spend', 'balance', 'cpi', 'cpm']
    })
    mutateBoard(current.id, (b) => {
      const ms = b.masterScope
      return { ...b, widgets: [...b.widgets, ms ? applyMasterScope(widget, ms) : widget] }
    })
    setReadingPickerOpen(false)
    setReadingPicked(new Set())
  }

  // Serial board-level refresh: each module runs its own bounded pipeline
  // and reports completion; the hard cap keeps one stuck module from
  // freezing the whole queue.
  const refreshReadingModules = async (board = current) => {
    if (!board || boardRefreshInFlight.current.has(board.id)) return
    setScopeRefreshPending(false)
    // Main resolves every dataset window and queries TT coverage/AF slots.
    // Legacy browser readers keep their existing bounded UI pipeline.
    const widgets = board.widgets.filter(
      (widget) => (MASTER_SCOPED_WIDGET_TYPES.includes(widget.type) || widget.type === 'google-report-reading') &&
        (!plannerEnabled || !['tt-reading', 'meta-reading'].includes(widget.type))
    )
    const boardBindings = board.widgets.flatMap(boardWidgetDatasetBindings)
    const hasDatasetBound = boardBindings.length > 0
    const hasTtDatasetBound = boardBindings.some(binding => {
      const id = binding.datasetId
      return id === 'TikTok 报表' || datasets.some(dataset => dataset.id === id && dataset.name === 'TikTok 报表')
    })
    const afDatasetIds = boardAppsFlyerDatasetIds(board, datasets)
    const hasManagedSource = plannerEnabled && (hasTtDatasetBound || afDatasetIds.length > 0 || board.widgets.some(widget => widget.type === 'tt-reading' || widget.type === 'meta-reading') || boardBindings.some(binding => binding.datasetId.startsWith('meta-reading:')))
    if (widgets.length === 0 && !hasDatasetBound && !hasManagedSource) return
    boardRefreshInFlight.current.add(board.id)
    setBoardRefreshBusy(true)
    setBoardRefreshProgress({ done: 0, total: Math.max(widgets.length, 1) })
    const sourceTask = (async () => {
      if (!hasManagedSource) { await refreshDatasets(); return }
      setPlanPending(state => ({ ...state, [board.id]: true }))
      if (afDatasetIds.length) setAfRefresh(state => ({ ...state, [board.id]: { pending: true, failed: false, unbound: false, empty: false, partial: false } }))
      try {
        // Wait for the local date/config write; Main reads authoritative storage.
        await boardSaves.current.get(board.id)
        const saved = (await window.electronAPI.listBoards()).find(item => item.id === board.id)
        if (saved && boardRefreshPlanKey(saved) !== boardRefreshPlanKey(board)) {
          automaticRefreshKey.current = ''
          setScopeRefreshPending(true)
          setRefreshBlocked(state => ({ ...state, [board.id]: language === 'zh' ? '看板配置仍在保存，稍后再刷新。' : 'Board still saving. Refresh again shortly.' }))
          return
        }
        setRefreshBlocked(state => { const next = { ...state }; delete next[board.id]; return next })
        const result = await window.electronAPI.boardRefresh({ boardId: board.id })
        if (result.status !== 'superseded') setPlanResults(state => ({ ...state, [board.id]: result }))
        const af = result.sources.filter(source => source.kind === 'appsflyer')
        if (afDatasetIds.length) setAfRefresh(state => ({ ...state, [board.id]: { pending: false, failed: af.some(source => !['updated', 'empty'].includes(source.status)), unbound: af.some(source => source.status === 'unbound'), empty: af.length > 0 && af.every(source => source.status === 'empty'), partial: af.some(source => source.partial === true) } }))
        setTtSyncFailures(state => ({ ...state, [`fallback:${board.id}`]: result.sources.some(source => source.kind === 'tiktok' && !['updated', 'empty'].includes(source.status)) }))
      } catch {
        setPlanResults(state => { const next = { ...state }; delete next[board.id]; return next })
        if (afDatasetIds.length) setAfRefresh(state => ({ ...state, [board.id]: { pending: false, failed: true, unbound: false, empty: false, partial: false } }))
        setTtSyncFailures(state => ({ ...state, [`fallback:${board.id}`]: true }))
      } finally {
        setPlanPending(state => ({ ...state, [board.id]: false }))
      }
      await refreshDatasets()
    })()
    if (widgets.length === 0) {
      await sourceTask
      boardRefreshInFlight.current.delete(board.id)
      setBoardRefreshBusy(boardRefreshInFlight.current.size > 0)
      setBoardRefreshProgress({ done: 1, total: 1 })
      return
    }
    for (let index = 0; index < widgets.length; index += 1) {
      const widget = widgets[index]
      const isMeta = widget.type === 'meta-reading'
      const isTt = widget.type === 'tt-reading'
      const isGoogle = widget.type === 'google-report-reading'
      const isReport = widget.type === 'fb-report-reading' || isGoogle
      const doneEvent = isMeta ? 'meta-reading:module-done' : isGoogle ? 'google-report-reading:module-done' : isTt ? 'tt-reading:module-done' : isReport ? 'fb-report-reading:module-done' : 'fb-reading:module-done'
      const refreshEvent = isMeta ? 'meta-reading:board-refresh' : isGoogle ? 'google-report-reading:board-refresh' : isTt ? 'tt-reading:board-refresh' : isReport ? 'fb-report-reading:board-refresh' : 'fb-reading:board-refresh'
      await new Promise<void>((resolve) => {
        let settled = false
        const finish = () => {
          if (settled) return
          settled = true
          window.removeEventListener(doneEvent, onDone)
          clearTimeout(cap)
          resolve()
        }
        const onDone = (event: Event) => {
          const detail = (event as CustomEvent).detail as { widgetId?: string }
          if (detail?.widgetId === widget.id) finish()
        }
        const accountCount =
          widget.type === 'fb-reading-summary' && Array.isArray(widget.config.accounts)
            ? Math.max(1, widget.config.accounts.length)
            : 1
        const cap = setTimeout(finish, isTt ? 60_000 : isReport ? 180_000 : 180_000 * accountCount)
        window.addEventListener(doneEvent, onDone)
        window.dispatchEvent(new CustomEvent(refreshEvent, { detail: { widgetId: widget.id } }))
      })
      setBoardRefreshProgress({ done: index + 1, total: widgets.length })
    }
    await sourceTask
    boardRefreshInFlight.current.delete(board.id)
    setBoardRefreshBusy(boardRefreshInFlight.current.size > 0)
  }

  // Update inherited reading scopes; explicit per-widget date scopes remain.
  const saveMasterScope = (next: BoardMasterScope) => {
    if (!currentId) return
    if (current?.masterScope?.range !== next.range) {
      manualScopeChange.current = { boardId: currentId, range: next.range }
      if (current) {
        const proposed = { ...current, masterScope: next, widgets: current.widgets.map(widget => applyMasterScope(widget, next)) }
        const changed = boardScopeNeedsRefresh(current, proposed, datasets, boardNow, candidatePlan)
        // Without a prior plan, keep an already-pending refresh until it runs.
        setScopeRefreshPending(changed || (!candidatePlan && scopeRefreshPending && boardScopeNeedsRefresh(current, proposed, datasets, boardNow, undefined, true)))
      }
    }
    mutateBoard(currentId, (b) => ({
      ...b,
      masterScope: next,
      widgets: b.widgets.map((widget) => applyMasterScope(widget, next))
    }))
  }
  const master = current?.masterScope ?? null
  const currentAfDatasetIds = current ? boardAppsFlyerDatasetIds(current, datasets) : []
  const afDatasetKey = currentAfDatasetIds.join(',')
  const currentAfWindow = current ? boardRefreshWindow(current, datasets, new Date(boardNow)) : boardMasterWindow('last7', new Date(boardNow))
  const currentAfRefresh = current ? afRefresh[current.id] : undefined
  // Only the plan's own captured rows are trusted for its managed bindings.
  const snapshotFallback = useMemo(() => plannerEnabled ? datasets.map(dataset =>
    isAppsFlyerDataset(dataset) || dataset.name === 'TikTok 报表' || dataset.id.startsWith('meta-reading:') ? { ...dataset, rows: [] } : dataset
  ) : datasets, [datasets, plannerEnabled])
  const currentWidgets = current?.widgets
  const capturedWidgetDatasets = useMemo(() => {
    const projected = new Map<string, BoardDataset[]>()
    if (!currentPlan || !currentWidgets) return projected
    const capturedIds = new Set(currentPlan.widgets.map(view => view.widgetId))
    for (const widget of currentWidgets) {
      if (capturedIds.has(widget.id)) projected.set(widget.id, boardRefreshWidgetDatasets(currentPlan, widget, snapshotFallback))
    }
    return projected
  }, [currentPlan, currentWidgets, snapshotFallback])
  const scopeCounts = current ? boardScopeCounts(current, datasets, candidatePlan) : { live: 0, fixed: 0, independent: 0, lookback: 0, unbound: 0 }
  // 用户拍板：看板不自动刷新（旧逻辑"点进看板就刷"已移除）——一切刷新都
  // 由用户手动触发（刷新按钮/重试）。这里只负责把陈旧提示状态摆正：
  // 切换看板或跨天导致生效口径变化时，亮起"待刷新"提示等用户点按钮。
  useEffect(() => {
    if (surface !== 'board' || !current || !datasetsReady) { automaticRefreshKey.current = ''; return }
    if (!afDatasetKey && (!plannerEnabled || (!hasCurrentTtDataset && !ttWidgets.length && !hasCurrentMetaDataset && !metaWidgets.length))) return
    if (metaDisconnected && !afDatasetKey && !hasCurrentTtDataset && !ttWidgets.length) return
    const key = `${boardRefreshPlanKey(current)}:${expectedReport?.start}:${expectedReport?.end}:${accountCalendarKey}:${refreshRevision}`
    const manual = manualScopeChange.current
    if (manual) {
      if (manual.boardId !== current.id) manualScopeChange.current = null
      else {
        if (manual.range !== current.masterScope?.range) return
        manualScopeChange.current = null
        automaticRefreshKey.current = key
        return
      }
    }
    if (currentPlan && automaticRefreshKey.current) { automaticRefreshKey.current = key; return }
    if (automaticRefreshKey.current === key || boardRefreshBusy) return
    // 不再自动调用 refreshReadingModules：已有生效结果(currentPlan)时仅
    // 记录键；数据陈旧/口径变化时亮提示，由用户决定何时刷新。
    if (currentPlan) { automaticRefreshKey.current = key; return }
    const needsRefresh = boardScopeNeedsRefresh(current, current, datasets, boardNow, candidatePlan)
    if (needsRefresh) setScopeRefreshPending(true)
    automaticRefreshKey.current = key
  }, [surface, current?.id, current ? boardRefreshPlanKey(current) : '', expectedReport?.start, expectedReport?.end, accountCalendarKey, refreshRevision, master?.range, afDatasetKey, hasCurrentTtDataset, ttWidgets.length, hasCurrentMetaDataset, metaWidgets.length, metaDisconnected, datasetsReady, boardRefreshBusy])
  useEffect(() => {
    manualScopeChange.current = null
    setScopeRefreshPending(false)
  }, [current?.id])
  const snapshotIndependent = !!current?.widgets.some(widget => widget.type === 'reading-snapshot') && !current.widgets.some(widget => MASTER_SCOPED_WIDGET_TYPES.includes(widget.type))
  const readingModuleCount = current
    ? current.widgets.filter((widget) => MASTER_SCOPED_WIDGET_TYPES.includes(widget.type)).length
    : 0
  const refreshableReadingCount = readingModuleCount + (current?.widgets.filter((widget) => widget.type === 'google-report-reading').length ?? 0)
  /** AF dataset cards are live too: the master refresh re-pulls their specs. */
  const hasAfDatasetCards = currentAfDatasetIds.length > 0
  const showMasterRefresh = !snapshotIndependent && (refreshableReadingCount > 0 || hasAfDatasetCards)
  const browserReadingCount = current
    ? current.widgets.filter((widget) => widget.type === 'fb-reading' || widget.type === 'fb-reading-summary').length
    : 0
  /** First-time master metrics: keep what the board's reading modules already
   * show instead of silently replacing their columns with the default —
   * picking a date range must not rewrite metrics the user never saw. */
  const seedMasterMetrics = (): string[] => {
    const first = current?.widgets.find(
      (widget) => widget.type === 'fb-reading' || widget.type === 'fb-reading-summary'
    )
    const raw = first?.config.metrics
    const metrics = Array.isArray(raw) ? (raw as string[]) : []
    return metrics.length > 0 ? [...metrics] : [...DEFAULT_MASTER_METRICS]
  }

  // A reading body's "edit module" next step opens its own config panel.
  useEffect(() => {
    const onConfigure = (event: Event) => {
      const detail = (event as CustomEvent).detail as { widgetId?: string }
      if (typeof detail?.widgetId === 'string') setConfigWidgetId(detail.widgetId)
    }
    window.addEventListener('board-widget:configure', onConfigure)
    return () => window.removeEventListener('board-widget:configure', onConfigure)
  }, [])

  const removeWidget = (widgetId: string) => {
    if (!currentId) return
    setConfigWidgetId((id) => (id === widgetId ? null : id))
    mutateBoard(currentId, (b) => ({ ...b, widgets: b.widgets.filter((w) => w.id !== widgetId) }))
  }
  // Permanent board-surface deletions share one centered ConfirmDialog
  // (board / widget / clear-all / dataset) — explicit Cancel or Escape, never
  // the un-cancellable armed two-click, never a blocking native confirm.
  const [pendingConfirm, setPendingConfirm] = useState<ConfirmDialogRequest | null>(null)

  const updateWidgetConfig = (widgetId: string, config: Record<string, unknown>) => {
    if (!currentId) return
    mutateBoard(currentId, (b) => ({
      ...b,
      widgets: b.widgets.map((w) => (w.id === widgetId ? { ...w, config } : w))
    }))
  }

  const saveWidgetConfig = async (
    widgetId: string,
    patch: { title: string; config: Record<string, unknown>; style?: BoardWidgetStyle; dateScope?: BoardWidgetDateScope; dimensions?: { width: number; height: number }; expectedUpdatedAt: number }
  ): Promise<boolean> => {
    if (!currentId) return false
    const base = boardsRef.current?.find(board => board.id === currentId)
    const currentWidget = base?.widgets.find(widget => widget.id === widgetId)
    if (!base || !currentWidget || base.updatedAt !== patch.expectedUpdatedAt) {
      flashToast(language === 'zh' ? '看板已变化，请核对后重新打开设置。' : 'The board changed. Review it and reopen settings.', false)
      return false
    }
    const layout = patch.dimensions ? resizeWidgetLayout(currentWidget, base.widgets, patch.dimensions.width, patch.dimensions.height) : null
    if (patch.dimensions && !layout) { flashToast(language === 'zh' ? '尺寸无效，请输入范围内的整数。' : 'Invalid dimensions. Enter whole numbers in range.', false); return false }
    const moved = layout && (layout.x !== currentWidget.layout.x || layout.y !== currentWidget.layout.y)
    const widgets = base.widgets.map(w => {
      if (w.id !== widgetId) return w
      const { style: _previousStyle, ...rest } = w
      const updated = { ...rest, title: patch.title, config: patch.config, ...(patch.dateScope ? { dateScope: patch.dateScope } : {}), ...(layout ? { layout } : {}), ...(patch.style ? { style: patch.style } : {}) }
      return patch.dateScope?.mode === 'inherit' && base.masterScope ? applyMasterScope(updated, base.masterScope) : updated
    })
    const next = { ...base, widgets, updatedAt: Math.max(Date.now(), base.updatedAt + 1) }
    try {
      const result = await window.electronAPI.saveBoard(next, patch.expectedUpdatedAt)
      if (!result.ok && result.error !== 'html-cleanup-failed') {
        flashToast(result.error === 'conflict' ? (language === 'zh' ? '看板已变化，设置草稿仍保留。' : 'The board changed. Your settings draft is preserved.') : (language === 'zh' ? '保存失败，设置草稿仍保留。' : 'Save failed. Your settings draft is preserved.'), false)
        return false
      }
      const latest = boardsRef.current?.find(board => board.id === base.id)
      if (latest?.updatedAt === base.updatedAt) setBoards(prev => (prev ?? []).map(board => board.id === base.id ? next : board))
      else reloadBoards()
      if (!result.ok) { setHtmlCleanupFailed(true); flashToast(language === 'zh' ? '看板已保存，但 HTML 副本清理失败。' : 'Board saved, but HTML cleanup failed.', false) }
      else if (moved) flashToast(language === 'zh' ? '模块已移动到空位，避免重叠。' : 'The card moved to an open space to avoid overlap.')
      setConfigWidgetId(id => id === widgetId ? null : id)
      if (shouldRevealMovedWidget(activeView.current, base.id, !!moved)) {
        const target = { boardId: base.id, widgetId }
        revealTargetRef.current = target; setRevealTarget(target)
      }
      return true
    } catch {
      flashToast(language === 'zh' ? '保存失败，设置草稿仍保留。' : 'Save failed. Your settings draft is preserved.', false)
      return false
    }
  }

  /** RGL fires this with the full layout on drag/resize stop; persist only real changes. */
  const handleLayoutStop = (layout: Layout[]) => {
    const base = boardsRef.current?.find(board => board.id === currentId)
    if (!base) return
    const byId = new Map(layout.map((l) => [l.i, l]))
    let changed = false
    const widgets = base.widgets.map((w) => {
      const l = byId.get(w.id)
      if (!l) return w
      const x = Math.max(0, Math.min(GRID_COLS - 1, Math.floor(l.x)))
      const y = Math.max(0, Math.floor(l.y))
      const width = Math.max(1, Math.min(GRID_COLS - x, Math.floor(l.w)))
      const height = Math.max(1, Math.min(GRID_MAX_H, Math.floor(l.h)))
      if (x === w.layout.x && y === w.layout.y && width === w.layout.w && height === w.layout.h) {
        return w
      }
      changed = true
      return { ...w, layout: { x, y, w: width, h: height } }
    })
    if (!changed) return
    const next = { ...base, widgets, updatedAt: Math.max(Date.now(), base.updatedAt + 1) }
    setBoards((prev) => (prev ?? []).map((b) => (b.id === next.id ? next : b)))
    persist(next, base.updatedAt)
  }

  // ----------------------------------------------------------------- toolbar

  const handleTidy = () => {
    if (!current) return
    mutateBoard(current.id, (b) => ({ ...b, widgets: compactWidgets(b.widgets) }))
    flashToast(t('boards.tidied'))
  }

  const handleRefresh = () => {
    if (current && (refreshableReadingCount > 0 || hasAfDatasetCards || hasCurrentTtDataset)) {
      void refreshReadingModules()
      return
    }
    if (current && !current.widgets.some(widget => boardWidgetDatasetBindings(widget).length > 0)) {
      flashToast(scopeCounts.unbound > 0
        ? (language === 'zh' ? '看板数据尚未接通刷新。' : 'Board data is not connected for refresh.')
        : (language === 'zh' ? '当前看板没有可刷新的数据。' : 'This board has no refreshable data.'), false)
      return
    }
    void refreshDatasets().then((ok) => {
      flashToast(ok ? (language === 'zh' ? '已重新载入本地数据。' : 'Local data reloaded.') : t('boards.datasets.loadFailed'), ok)
    })
  }

  const handleResetLayout = () => {
    if (!current) return
    setToolsMenuOpen(false)
    mutateBoard(current.id, (b) => ({ ...b, widgets: reflowWidgets(b.widgets) }))
  }

  const performClearWidgets = () => {
    if (!current) return
    setToolsMenuOpen(false)
    setConfigWidgetId(null)
    mutateBoard(current.id, (b) => ({ ...b, widgets: [] }))
  }

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen()
    else void boardAreaRef.current?.requestFullscreen()
  }

  /** Send a bounded, reviewable board/schema summary into the composer. */
  const askAgentAboutBoard = () => {
    if (!current) return
    closeMenus()
    const store = useAppStore.getState()
    const prompt = buildBoardChatPrompt(current, datasets, language)
    // The question is about THIS board — it lands in a fresh conversation, not
    // in whatever session happens to be selected right now.
    store.setCurrentSessionId(null)
    store.setComposerPrefill(prompt)
    navigate('/')
  }

  const editBoardInChat = () => {
    if (!current || current.locked) return
    closeMenus()
    const store = useAppStore.getState()
    store.setCurrentSessionId(null)
    store.setComposerAutosend(false)
    store.setComposerPrefill(buildBoardEditPrompt(current, language))
    navigate('/')
  }

  const connectBoardAfRefresh = () => {
    if (!current) return
    closeMenus()
    const selected = new Set(currentAfDatasetIds)
    const context = buildBoardChatPrompt(current, datasets.filter(dataset => selected.has(dataset.id)), language)
    const task = language === 'zh'
      ? `请接通看板「${current.name}」（ID: ${current.id}）的 AppsFlyer 自动刷新。先读取这块看板及当前已保存的 AF 查询，发现可用事件，把卡片业务名称匹配到最合适的事件，并将卡片绑定到可按总控日期重查的数据集。保留现有布局、指标及其它来源；不要用固定数字代替查询，不修改广告。`
      : `Connect AppsFlyer refresh for board "${current.name}" (ID: ${current.id}). Read this board and its saved AF queries, discover available events, match the business labels to the closest events, and bind its cards to datasets queried over the board date range. Preserve layout, metrics and other sources. Do not replace queries with fixed numbers or change ads.`
    const store = useAppStore.getState()
    store.setCurrentSessionId(null)
    store.setComposerPrefill(`${task}\n\n${context}`)
    navigate('/')
  }

  /**
   * Hand the agent the bounded ```board-cards brief (a composer DRAFT, never
   * auto-sent). Its reply renders as a proposal card in chat; only an explicit
   * Apply — validated again in Main — can add widgets to a board. The brief
   * carries this board's bounded snapshot so the agent works from real
   * context instead of asking for sources on an empty workspace.
   */
  const askAgentToProposeCards = () => {
    closeMenus()
    const store = useAppStore.getState()
    store.setCurrentSessionId(null)
    store.setComposerPrefill(
      buildBoardCardsPrompt(
        language,
        current ? { board: current, datasets } : undefined
      )
    )
    navigate('/')
  }

  /**
   * One-click reading (Phase A): create the NEW session here so the launch can
   * be tracked by id, then hand the prompt to the existing composer
   * prefill + autosend path. The button's phase is projected from the same
   * messages/busy slices the chat uses — never from a timer.
   */
  const submitBoardReading = async () => {
    if (readingSubmitting || !readingAccount) return
    const prompt = buildBoardReadingPrompt(readingAccount, readingRange, readingMetrics)
    if (!prompt) {
      setReadingError('boards.reading.needMetric')
      return
    }
    const intent = beginNavigationIntent()
    setReadingSubmitting(true)
    setReadingError(null)
    try {
      const sessionId = await createSessionForCurrentProject(undefined, intent)
      if (!sessionId) {
        setReadingError('boards.reading.createFailed')
        setReadingSubmitting(false)
        return
      }
      const delivery = deliverBoardReading(sessionId, prompt, intent)
      if (delivery === 'failed') { setReadingError('boards.reading.createFailed'); setReadingSubmitting(false); return }
      setReadingOpen(false)
      setReadingSubmitting(false)
      if (delivery === 'foreground') navigate('/')
    } catch (err) {
      console.error('Board reading session creation failed:', err)
      setReadingError('boards.reading.createFailed')
      setReadingSubmitting(false)
    }
  }

  const toggleReadingMetric = (metric: BoardReadingMetric) => {
    setReadingMetrics((prev) =>
      prev.includes(metric) ? prev.filter((m) => m !== metric) : [...prev, metric]
    )
  }

  // ---------------------------------------------------------------- datasets

  const refreshDatasets = (): Promise<boolean> => reloadLatestDataset(
    datasetReloadState.current,
    () => window.electronAPI.listBoardDatasets(),
    (next) => { setDatasets(next); setDatasetsLoadFailed(false); setDatasetsReady(true) },
    () => { setDatasetsLoadFailed(true); setDatasetsReady(true) }
  )

  /** Import one picked/dropped file through Main's one-use FileGrant. */
  const importDatasetGrant = async (fileGrantId: string) => {
    try {
      const result = await window.electronAPI.importBoardDataset(fileGrantId)
      if (result.ok) {
        await refreshDatasets()
        const rows = result.dataset.rows.length
        const cols = result.dataset.columns.length
        flashToast(
          t('boards.datasets.imported', { name: result.dataset.name, rows, cols }) +
            (result.truncated ? t('boards.datasets.truncatedNote') : '')
        )
      } else {
        flashToast(t(DATASET_ERROR_KEYS[result.error] ?? 'boards.datasets.error.parseFailed'), false)
      }
    } catch {
      flashToast(t('boards.datasets.importFailed'), false)
    }
  }

  const handleImportPick = async () => {
    setToolsMenuOpen(false)
    try {
      const grant = await window.electronAPI.selectBoardDatasetFile()
      if (grant) await importDatasetGrant(grant.id)
    } catch {
      flashToast(t('boards.datasets.importFailed'), false)
    }
  }

  // Finder file drags get a full-page overlay (same pattern as PackagesPage).
  useEffect(() => {
    const onDragEnter = (e: DragEvent) => {
      if (!hasFileDrag(e)) return
      e.preventDefault()
      fileDragDepth.current += 1
      setFileDrag(true)
    }
    const onDragOver = (e: DragEvent) => {
      if (hasFileDrag(e)) e.preventDefault()
    }
    const onDragLeave = (e: DragEvent) => {
      if (!hasFileDrag(e)) return
      fileDragDepth.current = Math.max(0, fileDragDepth.current - 1)
      if (fileDragDepth.current === 0) setFileDrag(false)
    }
    const onDrop = (e: DragEvent) => {
      if (!hasFileDrag(e)) return
      e.preventDefault()
      fileDragDepth.current = 0
      setFileDrag(false)
      const files = e.dataTransfer?.files
      if (!files?.length) return
      void (async () => {
        for (const file of Array.from(files)) {
          try {
            // eslint-disable-next-line no-await-in-loop
            const grant = await window.electronAPI.grantDroppedBoardDatasetFile(file)
            // eslint-disable-next-line no-await-in-loop
            if (grant) await importDatasetGrant(grant.id)
          } catch {
            flashToast(t('boards.datasets.importFailed'), false)
          }
        }
      })()
    }
    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const openDatasetsPanel = () => {
    setToolsMenuOpen(false)
    setRenamingId(null)
    setPendingConfirm(null)
    setDatasetsOpen(true)
  }

  const commitRenameDataset = async () => {
    const id = renamingId
    const name = renameDraft.trim()
    setRenamingId(null)
    if (!id || !name) return
    try {
      const result = await window.electronAPI.renameBoardDataset(id, name)
      if (!result.ok) {
        flashToast(t('boards.datasets.renameFailed'), false)
        return
      }
      await refreshDatasets()
    } catch {
      flashToast(t('boards.datasets.renameFailed'), false)
    }
  }

  // Dataset deletion permanently removes the file — dialog confirm (below).
  const deleteDataset = async (id: string) => {
    try {
      const result = await window.electronAPI.deleteBoardDataset(id)
      if (!result.ok) {
        flashToast(t('boards.datasets.deleteFailed'), false)
        return
      }
      await refreshDatasets()
    } catch {
      flashToast(t('boards.datasets.deleteFailed'), false)
    }
  }

  // ------------------------------------------------------------------ render

  const gridLayout: Layout[] = useMemo(
    () =>
      (current?.widgets ?? []).map((w) => ({
        i: w.id,
        x: w.layout.x,
        y: w.layout.y,
        w: w.layout.w,
        h: w.layout.h,
        minW: 2,
        minH: 2,
        maxW: GRID_COLS,
        maxH: GRID_MAX_H
      })),
    [current]
  )

  const renderWidget = (widget: BoardWidget) => {
    const effectiveStyle = mergeWidgetStyle(design?.widget, widget.style)
    const padding = effectiveStyle?.padding ?? 12
    const boardId = current?.id ?? ''
    const widgetTitle = boardScopedWidgetTitle(widget, master, language) || t(widgetNameKey(widget.type))
    const bindings = boardWidgetDatasetBindings(widget)
    const widgetSources = bindings.map(({ datasetId }) => {
      const data = datasets.find(item => item.id === datasetId) ?? datasets.find(item => item.name === datasetId)
      const name = data?.name ?? datasetId
      return { id: data?.id ?? datasetId, af: data ? isAppsFlyerDataset(data) : name.startsWith('AF-') || name === 'AppsFlyer 报表', tt: name === 'TikTok 报表', meta: datasetId.startsWith('meta-reading:') }
    })
    const tiktokDataset = widgetSources.some(source => source.tt)
    const managedSource = plannerEnabled && (widget.type === 'tt-reading' || widget.type === 'meta-reading' || widgetSources.some(source => source.af || source.tt || source.meta))
    const view = currentPlan?.widgets.find(item => item.widgetId === widget.id)
    const widgetWindow = view?.window ?? (current ? boardWidgetWindow(current, widget, boardNow) : undefined)
    const pending = planPending[boardId] === true
    const usesCardWindow = plannerEnabled || master || widget.dateScope || widget.config.independent === true
    const cachedWindow = usesCardWindow && widgetWindow ? widgetWindow : currentAfWindow
    const cachedAfIds = widgetSources.filter(source => source.af).map(source => source.id)
    const afCacheBlocked = pending || currentAfRefresh?.pending === true || currentAfRefresh?.failed === true || currentAfRefresh?.unbound === true
    const cacheBase = managedSource && widgetSources.some(source => source.meta)
      ? datasets.filter(dataset => !dataset.id.startsWith('meta-reading:')) : datasets
    const capturedDatasets = capturedWidgetDatasets.get(widget.id)
    let widgetDatasets = cacheBase
    if (capturedDatasets) widgetDatasets = capturedDatasets
    else if (cachedAfIds.length) widgetDatasets = datasetsForBoardWindow(cacheBase, cachedAfIds, cachedWindow, afCacheBlocked)
    const customTtWindow = widget.dateScope?.mode === 'absolute' || widget.dateScope?.mode === 'lookback' || widget.config.independent === true
    const verifiedTtWindow = !customTtWindow || currentTtScope?.windows.every(window => window.startDate === widgetWindow?.start && window.endDate === widgetWindow?.end)
    const cachedTtScope = !pending && !ttFailed && verifiedTtWindow ? currentTtScope : null
    const truncated = bindings.some(binding => widgetDatasets.some(dataset => dataset.truncated && (dataset.id === binding.datasetId || dataset.name === binding.datasetId)))
    const widgetBrand = widget.type === 'tt-reading' ? 'tiktok' : widget.type === 'google-report-reading' ? 'google' : ['meta-reading', 'fb-reading', 'fb-reading-summary', 'fb-report-reading'].includes(widget.type) ? 'facebook' : null
    return (
    <div
      key={widget.id}
      data-board-widget-id={widget.id}
      tabIndex={-1}
      style={widgetCardStyle(effectiveStyle)}
      className="board-widget group/widget relative flex flex-col overflow-hidden border border-line bg-ink-850"
    >
      <div
        style={{
          paddingLeft: padding,
          paddingRight: padding,
          paddingTop: Math.max(6, Math.round(padding * 0.7)),
          paddingBottom: 4
        }}
        className="flex shrink-0 items-center gap-1.5"
      >
        <span
          className="widget-drag-handle flex h-7 w-4 shrink-0 cursor-grab items-center justify-center text-cream-faint opacity-0 transition-opacity group-hover/widget:opacity-100 group-focus-within/widget:opacity-100 active:cursor-grabbing"
          title={t('boards.dragHint')}
        >
          <GripVertical size={12} />
        </span>
        {widgetBrand && <BrandIcon brand={widgetBrand} size={16} />}
        <span
          title={widgetTitle}
          style={{ textAlign: effectiveStyle?.titleAlign ?? 'left' }}
          className="min-w-0 flex-1 truncate text-[12px] font-medium leading-5 text-cream-dim"
        >
          {widgetTitle}
        </span>
        {truncated && <span role="status" title={language === 'zh' ? '数据超出导入上限，当前读数基于已保存部分。' : 'The input exceeded the import limit. Figures use the portion saved.'} className="shrink-0 text-[10px] text-amber-600 dark:text-amber-400">{language === 'zh' ? '数据已截断' : 'Data truncated'}</span>}
        <div
          className={`flex shrink-0 items-center gap-0.5 transition focus-within:opacity-100 ${widget.type === 'reading-module' || widget.type === 'file' ? 'opacity-100' : 'opacity-0 group-hover/widget:opacity-100'}`}
        >
          <button
            type="button"
            onClick={() => setConfigWidgetId(widget.id)}
            title={t('boards.widgetSettings')}
            aria-label={`${t('boards.widgetSettings')} · ${widgetTitle}`}
            className="focus-ring flex h-7 w-7 items-center justify-center rounded-md text-cream-faint transition-colors hover:bg-overlay hover:text-cream"
          >
            <Settings2 size={12} />
          </button>
          <button
            type="button"
            onClick={() =>
              setPendingConfirm({
                title: t('boards.widgetDeleteDialog.title'),
                body: t('boards.widgetDeleteDialog.body', { name: widgetTitle }),
                danger: true,
                onConfirm: () => removeWidget(widget.id)
              })
            }
            title={t('boards.deleteWidget')}
            aria-label={`${t('boards.deleteWidget')} · ${widgetTitle}`}
            className="focus-ring flex h-7 w-7 items-center justify-center rounded-md text-cream-faint transition-colors hover:bg-red-500/15 hover:text-red-500"
          >
            <X size={12} />
          </button>
        </div>
      </div>
      <div
        style={{ paddingLeft: padding, paddingRight: padding, paddingBottom: Math.max(8, padding), paddingTop: 2 }}
        className="min-h-0 flex-1"
      >
        <WidgetBody
          key={widget.id}
          widget={widget}
          datasets={widgetDatasets}
          datasetsLoading={!datasetsReady || (managedSource && pending)}
          verifiedDatasetSnapshot={managedSource && !!view}
          allowMetaDatasetFallback={!managedSource}
          managedReading={plannerEnabled && widget.type === 'tt-reading' ? { status: managedReadingStatus({ viewStatus: view?.status, planPending: planPending[boardId] === true, failed: ttFailed }), ...(view?.ttSummary ? { summary: view.ttSummary } : {}) } : undefined}
          managedMetaReading={plannerEnabled && widget.type === 'meta-reading' ? { status: metaDisconnected ? 'failed' : managedReadingStatus({ viewStatus: view?.status, planPending: planPending[boardId] === true, failed: ttFailed }), ...(view?.metaSummary && !metaDisconnected ? { summary: view.metaSummary } : {}), ...(view?.metaAccounts ? { accounts: view.metaAccounts, partial: view.metaAccountsPartial } : {}), error: metaDisconnected ? (language === 'zh' ? 'Meta 已断开，请重新连接。' : 'Meta disconnected. Reconnect in Connections.') : view?.nativeSourceKey ? currentPlan?.sources.find(source => source.key === view.nativeSourceKey)?.error : undefined } : undefined}
          onManagedRefresh={() => { void refreshReadingModules(current) }}
          ttScope={cachedTtScope}
          ttScopeConflict={ttScopeConflict}
          ttScopeRequired={(plannerEnabled && tiktokDataset) || ttWidgets.length > 0 || widget.config.requireVerifiedTtScope === true}
          boardId={boardId}
          onConfigChange={(config) => updateWidgetConfig(widget.id, config)}
          onSnapshotSaved={(board, openAi, widgetId) => { setBoards(prev => (prev ?? []).some(item => item.id === board.id) ? (prev ?? []).map(item => item.id === board.id ? board : item) : [...(prev ?? []), board]); switchBoard(board.id); if (openAi) setAutoEditWidgetId(widgetId ?? board.widgets.find(item => item.type === 'reading-snapshot')?.id ?? null) }}
          autoOpenAi={autoEditWidgetId === widget.id}
          onAiOpened={() => setAutoEditWidgetId(null)}
          showReadingSource={revealTarget?.widgetId === widget.id && !!revealTarget.index}
          masterWindow={managedSource || widget.dateScope ? widgetWindow : master ? master.range === 'today' ? { ...boardMasterWindow('today'), latestDay: true } : boardMasterWindow(master.range) : undefined}
        />
      </div>
      {configWidgetId === widget.id && (
        <WidgetConfigPanel
          key={widget.id}
          widget={widget}
          boardUpdatedAt={current?.updatedAt ?? 0}
          datasets={datasets}
          masterScope={master}
          onClose={() => setConfigWidgetId(null)}
          onSave={(patch) => saveWidgetConfig(widget.id, patch)}
        />
      )}
    </div>
    )
  }

/** 看板页签的"三个点"二级菜单：锁定 / 复制 / 长按删除（悬浮浮现）。 */
function BoardTabMenu({ locked, duplicating, itemClass, labels, onToggleLock, onDuplicate, onDelete, onRename }: {
  locked: boolean
  duplicating: boolean
  itemClass: string
  labels: { lock: string; unlock: string; duplicate: string; del: string; rename: string }
  onToggleLock: () => void
  onDuplicate: () => void
  onDelete: () => void
  onRename: () => void
}) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation()
          setOpen((v) => !v)
        }}
        className="focus-ring shrink-0 rounded-full p-0.5 text-cream-faint opacity-0 scale-90 transition-[background-color,opacity,transform] group-hover:opacity-100 group-hover:scale-100 group-focus-within:opacity-100 focus:opacity-100 hover:bg-overlay hover:text-cream"
      >
        <MoreHorizontal size={10} />
      </button>
      <MenuPortal open={open} triggerRef={triggerRef} onClose={() => setOpen(false)} align="end" width={168} placement="bottom">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            setOpen(false)
            onToggleLock()
          }}
          className={`${itemClass} ${locked ? 'text-accent' : 'text-cream-dim hover:bg-overlay hover:text-cream'}`}
        >
          {locked ? <Lock size={12} /> : <LockOpen size={12} />}
          {locked ? labels.unlock : labels.lock}
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            setOpen(false)
            onRename()
          }}
          className={`${itemClass} text-cream-dim hover:bg-overlay hover:text-cream`}
        >
          <Pencil size={12} />
          {labels.rename}
        </button>
        <button
          type="button"
          disabled={duplicating}
          onClick={(e) => {
            e.stopPropagation()
            setOpen(false)
            onDuplicate()
          }}
          className={`${itemClass} text-cream-dim hover:bg-overlay hover:text-cream disabled:opacity-50`}
        >
          <Copy size={12} />
          {labels.duplicate}
        </button>
        <HoldToDelete
          disabled={locked}
          onConfirm={() => {
            setOpen(false)
            onDelete()
          }}
          ariaLabel={labels.del}
          label={labels.del}
          title={locked ? labels.del : undefined}
          className={`${itemClass} ${locked ? 'text-cream-faint/50' : 'text-red-500/80 hover:bg-red-500/10 hover:text-red-500'} data-[holding=true]:bg-red-500/10`}
        >
          <Trash2 size={12} />
        </HoldToDelete>
      </MenuPortal>
    </>
  )
}

const menuItemClass =
    'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition'

  const zh = language === 'zh'
  const refreshLabel = boardRefreshBusy
    ? t('boards.master.refreshBusy', boardRefreshProgress)
    : t('boards.master.refresh')
  const rangeStatus = current && !snapshotIndependent && !boardRefreshBusy
    ? refreshBlocked[current.id] || (scopeRefreshPending ? t('boards.scope.pendingRefresh') : '')
    : ''
  const afState = hasAfDatasetCards ? currentAfRefresh : undefined
  let afStatus = ''
  if (afState?.pending && !showMasterRefresh) afStatus = zh ? 'AF 更新中…' : 'Updating AF…'
  else if (afState?.unbound) afStatus = zh ? 'AF 尚未接通刷新' : 'AF refresh is not connected'
  else if (afState && !scopeRefreshPending && !rangeStatus) {
    if (afState.failed) afStatus = zh ? 'AF 更新失败' : 'AF update failed'
    else if (afState.empty) afStatus = t(afState.partial ? 'boards.af.emptyToday' : 'boards.af.empty')
    else if (afState.partial) afStatus = t('boards.af.partial')
  }
  let tiktokStatus = ''
  if (!snapshotIndependent && !boardRefreshBusy && !rangeStatus) {
    if (ttFailed && (hasCurrentTtDataset || ttWidgets.length > 0 || !afState?.failed)) {
      tiktokStatus = zh ? '部分数据刷新失败，请重试。' : 'Some data could not be refreshed. Try again.'
    } else if (hasCurrentTtDataset && !ttVerifiedThisSession) {
      tiktokStatus = zh ? '请刷新以核对 TikTok 数据。' : 'Refresh to verify TikTok data.'
    }
  }
  // User decision: the confusing "old data backed up" notice is gone — the
  // board header shows the one honest data-refresh timestamp instead.
  const coverage = current?.partialDelivery
  const coverageLabels: Record<string, string> = {
    data: zh ? '完整指标' : 'full metrics',
    trend: zh ? '趋势' : 'trend',
    funnel: zh ? '漏斗' : 'funnel',
    analysis: zh ? '分析' : 'analysis',
    'third-party': zh ? '三方归因（如 AF）' : 'third-party attribution (such as AF)',
    table: zh ? '明细' : 'table',
    'dataset-truncated': zh ? '导入数据超过上限' : 'import exceeded the size limit',
    'table-columns-partial': zh ? '部分表格指标' : 'some table columns',
    'intent-measure-missing:spend': zh ? '花费' : 'spend',
    'intent-measure-missing:conversion': zh ? '转化' : 'conversions',
    'intent-measure-missing:revenue': zh ? '收入' : 'revenue'
  }
  const gaps = coverage ? [...new Set([...coverage.missing, ...coverage.issues].flatMap(code => coverageLabels[code] ? [coverageLabels[code]] : []))] : []
  const coverageStatus = coverage ? (zh
    ? `保存时仅有部分数据${gaps.length ? ` · 缺项：${gaps.join('、')}` : ' · 部分读数或来源暂不可用'}`
    : `Partial data at save · ${gaps.length ? `missing: ${gaps.join(', ')}` : 'some readings or sources were unavailable'}`) : ''
  const ttCoverage = currentPlan?.sources.filter(source => source.kind === 'tiktok' && source.partial && source.coverage).map(source => {
    const { available, requested } = source.coverage!
    return zh ? `TikTok 已核对 ${available}/${requested} 个账户 · 仅显示成功账户` : `TikTok verified ${available}/${requested} accounts · showing successful accounts`
  }) ?? []
  const ttUnbound = currentPlan?.sources.some(source => source.kind === 'tiktok' && source.status === 'unbound')
  const metaMissing = currentPlan?.sources.some(source => source.kind === 'meta' && !['updated', 'empty'].includes(source.status))
  const statusMessages = [
    { id: 'coverage', message: coverageStatus, warning: true },
    { id: 'range', message: rangeStatus, warning: true },
    { id: 'tiktok', message: tiktokStatus, warning: ttFailed },
    { id: 'tt-unbound', message: ttUnbound ? (zh ? '请为看板指定 TikTok 账户。' : 'Select TikTok accounts for this board.') : '', warning: true },
    ...[...new Set(ttCoverage)].map((message, index) => ({ id: `tt-coverage-${index}`, message, warning: true })),
    { id: 'af', message: afStatus, warning: afState?.failed },
    { id: 'meta', message: metaMissing ? (zh ? '部分 Meta 数据暂不可用。' : 'Some Meta data is unavailable.') : '', warning: true }
  ].filter(item => item.message)

  return (
    <div className="relative flex h-full flex-col overflow-hidden">
      <UndoableDeleteBanner pending={undoableDelete.pending} remaining={undoableDelete.remaining} onUndo={undoableDelete.cancel} onConfirm={undoableDelete.confirm} />
      {renamingBoardId && (
        // 居中重命名对话框：背板不点击取消（误触不能吃掉改了一半的名字），
        // ✕/Escape 取消，Enter/保存提交——与侧栏会话重命名同一契约。
        <div className="dialog-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t('boards.rename')}
            className="dialog-panel w-96 rounded-xl border border-line bg-ink-900 p-4 shadow-pop"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-2 text-[12px] font-medium text-cream">{t('boards.rename')}</div>
            <input
              autoFocus
              value={tabRenameDraft}
              onChange={(e) => setTabRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitBoardRename()
                if (e.key === 'Escape') setRenamingBoardId(null)
              }}
              maxLength={60}
              aria-label={t('boards.rename')}
              className="w-full rounded-lg border border-line bg-ink-850 px-2.5 py-1.5 text-[13px] text-cream outline-none transition focus:border-accent/50"
            />
            <div className="mt-3 flex justify-end gap-1.5">
              <button
                onClick={() => setRenamingBoardId(null)}
                className="rounded-full border border-line px-3 py-1 text-[11.5px] text-cream-dim transition hover:border-ink-600 hover:text-cream"
              >
                {t('boards.renameCancel')}
              </button>
              <button
                onClick={commitBoardRename}
                disabled={!tabRenameDraft.trim()}
                className="rounded-full bg-cream px-3 py-1 text-[11.5px] font-medium text-ink-950 transition hover:opacity-90 disabled:opacity-40"
              >
                {t('boards.renameSave')}
              </button>
            </div>
          </div>
        </div>
      )}
      <header className="app-drag relative z-30 flex h-12 shrink-0 items-center gap-2 border-b border-line px-4">
        <BoardsIcon size={15} className="shrink-0 text-accent" />
        <span className="shrink-0 text-[13px] font-medium text-cream">{t('boards.title')}</span>
        <div className="app-no-drag ml-1 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          <button
            type="button"
            aria-current={surface === 'today' ? 'true' : undefined}
            onClick={() => {
              revealTargetRef.current = null
              setRevealTarget(null)
              closeMenus()
              setSurface('today')
            }}
            className={`focus-ring shrink-0 rounded-full border px-3 py-1 text-[12px] leading-[18px] transition ${
              surface === 'today'
                ? 'border-line bg-ink-850 text-cream shadow-card'
                : 'border-transparent text-cream-faint hover:bg-overlay hover:text-cream-dim'
            }`}
          >
            {t('boards.today.tab')}
          </button>
          {(boards ?? []).map((b) => {
            const active = surface === 'board' && b.id === currentId
            const locked = b.locked === true
            return (
              <div
                key={b.id}
                draggable
                onDragStart={(e) => {
                  dragBoardId.current = b.id
                  e.dataTransfer.effectAllowed = 'move'
                }}
                onDragOver={(e) => {
                  if (dragBoardId.current && dragBoardId.current !== b.id) e.preventDefault()
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  const from = dragBoardId.current
                  dragBoardId.current = null
                  if (!from || from === b.id) return
                  setBoards((prev) => {
                    const list = prev ?? []
                    const fromIndex = list.findIndex((item) => item.id === from)
                    const toIndex = list.findIndex((item) => item.id === b.id)
                    if (fromIndex < 0 || toIndex < 0) return prev
                    const next = [...list]
                    const [moved] = next.splice(fromIndex, 1)
                    next.splice(toIndex, 0, moved)
                    void window.electronAPI.reorderBoards(next.map((item) => item.id))
                    return next
                  })
                }}
                onDragEnd={() => {
                  dragBoardId.current = null
                }}
                onClick={() => switchBoard(b.id)}
                title={t('boards.tabDragHint')}
                className={`group flex max-w-[200px] shrink-0 cursor-pointer items-center gap-1 rounded-full border px-3 py-1 text-[12px] transition ${
                  active
                    ? 'border-line bg-ink-850 text-cream shadow-card'
                    : 'border-transparent text-cream-faint hover:bg-overlay hover:text-cream-dim'
                }`}
              >
                <button
                  type="button"
                  aria-current={active ? 'true' : undefined}
                  className="focus-ring flex min-w-0 items-center gap-1 rounded-sm text-left"
                >
                  {locked && !active && <Lock size={10} className="shrink-0 text-cream-faint" aria-hidden="true" />}
                  <span className="truncate">{boardScopedBoardTitle(b)}</span>
                </button>
                {active && (
                  <BoardTabMenu
                    locked={locked}
                    duplicating={duplicatingBoard}
                    itemClass={menuItemClass}
                    labels={{
                      lock: t('boards.lock'),
                      unlock: t('boards.unlock'),
                      duplicate: t('boards.duplicate'),
                      del: t('boards.deleteBoard'),
                      rename: t('boards.rename')
                    }}
                    onToggleLock={toggleBoardLock}
                    onDuplicate={() => void duplicateBoard(b.id)}
                    onDelete={requestDeleteBoard}
                    onRename={() => { setRenamingBoardId(b.id); setTabRenameDraft(boardScopedBoardTitle(b)) }}
                  />
                )}
              </div>
            )
          })}
        </div>
        {creating ? (
          <div className="app-no-drag flex shrink-0 items-center gap-1">
            <input
              autoFocus
              value={newBoardName}
              onChange={(e) => setNewBoardName(e.target.value)}
              onBlur={() => {
                // Clicking anywhere else used to CREATE a board from whatever
                // half-typed draft was in the box. Blur now cancels; Enter or
                // the confirm button commits.
                setCreating(false)
                setNewBoardName('')
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitCreate()
                if (e.key === 'Escape') {
                  setCreating(false)
                  setNewBoardName('')
                }
              }}
              maxLength={BOARD_LIMITS.maxNameLength}
              placeholder={t('boards.newBoardPlaceholder')}
              className="w-32 rounded-full border border-line bg-ink-850 px-3 py-1 text-[12px] text-cream outline-none transition placeholder:text-cream-faint focus:border-accent/50"
            />
            <button
              onMouseDown={(e) => e.preventDefault()}
              onClick={commitCreate}
              disabled={!newBoardName.trim()}
              title={t('boards.save')}
              className="rounded-full p-1.5 text-cream-dim transition hover:bg-overlay hover:text-cream disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Check size={13} />
            </button>
            <button
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setCreating(false)
                setNewBoardName('')
              }}
              title={t('boards.cancel')}
              className="rounded-full p-1.5 text-cream-faint transition hover:bg-overlay hover:text-cream"
            >
              <X size={13} />
            </button>
          </div>
        ) : (
          <div className="app-no-drag relative shrink-0">
            <button
              onClick={() => {
                closeMenus()
                setCreateMenuOpen(!createMenuOpen)
              }}
              disabled={boardsLoadFailed}
              title={t('boards.newTab')}
              className="rounded-full p-1.5 text-cream-faint transition hover:bg-overlay hover:text-cream disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Plus size={13} />
            </button>
            {createMenuOpen && (
              <div className="absolute right-0 top-8 z-30 w-44 rounded-xl border border-line bg-ink-900 p-1 shadow-pop">
                <div className="px-2.5 pb-1 pt-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-cream-faint">
                  {t('boards.newTemplate')}
                </div>
                {TEMPLATE_OPTIONS.map(({ preset, labelKey }) => (
                  <button
                    key={preset}
                    onClick={() => {
                      setCreateMenuOpen(false)
                      if (preset === 'blank') openCreate()
                      else void createFromPreset(preset)
                    }}
                    className={`${menuItemClass} text-cream-dim hover:bg-overlay hover:text-cream`}
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {saveFailed && (
          <span className="shrink-0 text-[11px] text-red-500">{t('boards.saveFailed')}</span>
        )}
        {datasetsLoadFailed && (
          <button
            onClick={() => void refreshDatasets()}
            title={t('boards.retry')}
            className="shrink-0 text-[11px] text-red-500 underline-offset-2 transition hover:underline"
          >
            {t('boards.datasets.loadFailed')} · {t('boards.retry')}
          </button>
        )}
        <button
          onClick={() => setDesignOpen(true)}
          title={t('boards.design.open')}
          className="app-no-drag shrink-0 rounded-md p-1.5 text-cream-faint transition hover:bg-overlay hover:text-cream"
        >
          <Palette size={14} />
        </button>
        {surface === 'board' && current && (
          <div className="app-no-drag relative shrink-0">
            <button
              onClick={() => {
                closeMenus()
                setBoardMenuOpen(!boardMenuOpen)
              }}
              title={t('boards.boardMenu')}
              className="rounded-md p-1.5 text-cream-faint transition hover:bg-overlay hover:text-cream"
            >
              <MoreHorizontal size={14} />
            </button>{boardMenuOpen && (
              <div className="absolute right-0 top-9 z-30 w-44 rounded-xl border border-line bg-ink-900 p-1 shadow-pop">
                <button
                  onClick={openDetail}
                  className={`${menuItemClass} text-cream-dim hover:bg-overlay hover:text-cream`}
                >
                  <Pencil size={12} />
                  {t('boards.editDetail')}
                </button>
                <button
                  onClick={askAgentAboutBoard}
                  className={`${menuItemClass} text-cream-dim hover:bg-overlay hover:text-cream`}
                >
                  <MessageSquareText size={12} />
                  {t('boards.chat.ask')}
                </button>
                <button
                  onClick={editBoardInChat}
                  disabled={current.locked}
                  className={`${menuItemClass} text-cream-dim hover:bg-overlay hover:text-cream disabled:opacity-50`}
                >
                  <MessageSquarePlus size={12} />
                  {t('boards.chat.edit')}
                </button>
                <button
                  onClick={askAgentToProposeCards}
                  className={`${menuItemClass} text-cream-dim hover:bg-overlay hover:text-cream`}
                >
                  <BoardsIcon size={12} />
                  {t('boards.cards.propose')}
                </button>
                <HoldToDelete
                  onConfirm={requestDeleteBoard}
                  ariaLabel={t('boards.deleteBoard')}
                  label={t('boards.deleteBoard')}
                  className={`${menuItemClass} text-red-500/80 hover:bg-red-500/10 hover:text-red-500 data-[holding=true]:bg-red-500/10`}
                >
                  <Trash2 size={12} />
                </HoldToDelete>
              </div>
            )}
          </div>
        )}
      </header>
      {htmlCleanupFailed && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2 text-[12px] text-cream-dim"><p>{language === 'zh' ? '无法核对或清理已删除看板的 HTML 副本，请重试。' : 'Could not check or clean up HTML copies of deleted boards. Retry.'}</p><button type="button" className="focus-ring rounded-full border border-line px-3 py-1" onClick={() => void retryHtmlCleanup()}>{language === 'zh' ? '重试清理' : 'Retry cleanup'}</button></div>}
      {surface === 'board' && current && (
        <div className={statusMessages.length ? 'flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-[12px]' : undefined}>
          <div role="status" className="flex flex-wrap gap-x-3 gap-y-1 text-cream-dim">
            {statusMessages.map(({ id, message, warning }) => <span key={id} className={warning ? 'text-amber-700 dark:text-amber-300' : undefined}>{message}</span>)}
          </div>
          {afStatus && afState?.failed && (
            <button type="button" className="focus-ring rounded-full border border-line px-2.5 py-1" onClick={afState.unbound ? connectBoardAfRefresh : () => void refreshReadingModules()}>
              {afState.unbound ? (zh ? '接通刷新' : 'Connect refresh') : t('boards.retry')}
            </button>
          )}
        </div>
      )}
      {surface === 'board' && current && !snapshotIndependent && boardDataRefreshedAt(current, datasets) !== null && (
        <p className="px-4 py-2 text-[12px] text-cream-faint">
          {t('boards.dataRefreshedAt', { time: formatRefreshStamp(boardDataRefreshedAt(current, datasets)!) })}
        </p>
      )}
      {surface === 'board' && current && snapshotIndependent && <p className="border-b border-line px-4 py-2 text-[12px] text-cream-dim">{language === 'zh' ? '已保存的快照使用固定日期。可回到“今日”选择其他日期，再保存为新看板。' : 'Saved snapshots keep their original dates. Return to Today to choose dates and save a new board.'}</p>}
      {surface === 'board' && current && !snapshotIndependent && (
        <div className="app-no-drag relative z-20 flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b border-line bg-ink-900/60 px-4 py-1.5">
          <span className="shrink-0 text-[12px] leading-[18px] text-cream-faint">{t('boards.master.label')}</span>
          <div className="flex items-center gap-1">
            {(
              [
                ['yesterday', t('boards.master.range.yesterday')],
                ['today', t('boards.master.range.today')],
                ['last3', t('boards.master.range.last3')],
                ['last7', t('boards.master.range.last7')],
                ['last30', t('boards.master.range.last30')]
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                onClick={() => saveMasterScope({ range: value, metrics: master?.metrics ?? seedMasterMetrics() })}
                title={formatReadingWindow(boardMasterWindow(value))}
                aria-label={`${label} · ${formatReadingWindow(boardMasterWindow(value))}`}
                aria-pressed={master?.range === value}
                className={`focus-ring rounded-full border px-2.5 py-1 text-[12px] leading-[18px] transition ${
                  master?.range === value
                    ? 'border-accent/60 bg-accent-soft text-accent'
                    : 'border-line text-cream-dim hover:text-cream'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {master && (
            <span className="shrink-0 text-[12px] leading-[18px] tabular-nums text-cream-faint">
              {formatReadingWindow(boardMasterWindow(master.range))}
            </span>
          )}
          <div className="relative">
            <button
              onClick={() => {
                closeMenus()
                setMasterMetricsDraft(master?.metrics ?? seedMasterMetrics())
                setMasterMetricsOpen(!masterMetricsOpen)
              }}
              className="focus-ring flex items-center gap-1 rounded-full border border-line px-2.5 py-1 text-[12px] leading-[18px] text-cream-dim transition hover:text-cream"
            >
              <SlidersHorizontal size={11} />
              {t('boards.master.metrics')}
              {master ? ` · ${master.metrics.length}` : ''}
            </button>
            {masterMetricsOpen && (
              <div className="absolute left-0 top-8 z-40 w-60 rounded-xl border border-line bg-ink-900 p-2 shadow-pop">
                <div className="flex flex-wrap gap-1">
                  {FB_READING_SUMMARY_METRICS.map((value) => {
                    const active = masterMetricsDraft.includes(value)
                    return (
                      <button
                        key={value}
                        onClick={() =>
                          setMasterMetricsDraft((prev) =>
                            prev.includes(value) ? prev.filter((metric) => metric !== value) : [...prev, value]
                          )
                        }
                        className={`rounded-full border px-2.5 py-1 text-[11px] transition ${
                          active
                            ? 'border-accent/60 bg-accent-soft text-accent'
                            : 'border-line text-cream-dim hover:text-cream'
                        }`}
                      >
                        {fbReadingMetricLabel(t, value)}
                      </button>
                    )
                  })}
                </div>
                <div className="mt-2 flex justify-end gap-1.5 border-t border-line pt-2">
                  <button
                    onClick={() => setMasterMetricsOpen(false)}
                    className="rounded-full border border-line px-2.5 py-1 text-[11px] text-cream-dim transition hover:border-ink-600 hover:text-cream"
                  >
                    {t('boards.cancel')}
                  </button>
                  <button
                    onClick={() => {
                      if (masterMetricsDraft.length === 0) return
                      saveMasterScope({ range: master?.range ?? 'last7', metrics: masterMetricsDraft })
                      setMasterMetricsOpen(false)
                    }}
                    disabled={masterMetricsDraft.length === 0}
                    className="rounded-full bg-cream px-2.5 py-1 text-[11px] font-medium text-ink-950 transition hover:opacity-90 disabled:opacity-40"
                  >
                    {t('boards.save')}
                  </button>
                </div>
              </div>
            )}
          </div>
          {master ? (
            boardScopeSummary(scopeCounts, language) && <span className="min-w-0 text-[12px] leading-[18px] text-cream-faint">{boardScopeSummary(scopeCounts, language)}</span>
          ) : readingModuleCount > 0 ? (
            <span className="min-w-0 truncate text-[12px] leading-[18px] text-cream-faint" title={t('boards.master.unsetHint')}>{t('boards.master.unsetHint')}</span>
          ) : (
            <span className="min-w-0 truncate text-[12px] leading-[18px] text-cream-faint" title={t('boards.master.noModulesHint')}>{t('boards.master.noModulesHint')}</span>
          )}
          {current && isEmptyMetaStarter(current.widgets) && (
            <button className="shrink-0 rounded-full border border-line px-3 py-1 text-[12px]" onClick={() => mutateBoard(current.id, board => {
              const scope: BoardMasterScope = { range: board.masterScope?.range ?? 'last7', metrics: ['spend'] }
              return { ...board, widgets: metaAdsPreset(key => t(key as I18nKey)).map(widget => applyMasterScope(widget, scope)), masterScope: scope }
            })}>{language === 'zh' ? '启用 Meta 读数' : 'Enable Meta reading'}</button>
          )}
          <div className="min-w-0 flex-1" />
          {showMasterRefresh && (
            <button
              type="button"
              onClick={() => void refreshReadingModules()}
              disabled={boardRefreshBusy}
              title={refreshLabel}
              className="focus-ring flex shrink-0 items-center gap-1 rounded-full border border-line px-2.5 py-1 text-[12px] leading-[18px] text-cream-dim transition hover:bg-ink-850 hover:text-cream disabled:opacity-40"
            >
              <RefreshCw aria-hidden="true" size={11} className={boardRefreshBusy ? 'animate-spin' : ''} />
              {refreshLabel}
            </button>
          )}
        </div>
      )}
      {surface === 'board' && inChatView && browserReadingCount > 0 && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-[#F8F2E7] px-4 py-2 text-[12px] leading-[18px] text-[#866021] dark:bg-[#383229] dark:text-[#DAC393]">
          <span>{t('boards.reading.inChatBanner')}</span>
          <button
            type="button"
            onClick={() => setWorkspacePanel({ kind: 'browser' })}
            className="focus-ring shrink-0 rounded-full border border-[#866021]/30 px-2.5 py-1 text-[12px] leading-[18px] text-[#866021] transition hover:bg-white/60 dark:border-[#DAC393]/30 dark:text-[#DAC393] dark:hover:bg-white/5"
          >
            {t('boards.reading.switchToWork')}
          </button>
        </div>
      )}

      <div
        ref={boardAreaRef}
        style={boardCanvasStyle(surface, design?.board, current?.style)}
        className="board-canvas relative flex-1 overflow-hidden"
      >
        <div key={surface === 'today' ? 'today' : `board:${currentId}`} ref={boardScrollRef} className="h-full overflow-y-auto">
          {surface === 'today' && !boardsLoadFailed ? (
            <TodayReading onSaved={(board, openAi, widgetId) => { setBoards(prev => (prev ?? []).some(item => item.id === board.id) ? (prev ?? []).map(item => item.id === board.id ? board : item) : [...(prev ?? []), board]); switchBoard(board.id); if (openAi) setAutoEditWidgetId(widgetId ?? board.widgets.find(item => item.type === 'reading-snapshot')?.id ?? null) }} />
          ) : boards === null ? (
            <div className="flex h-full items-center justify-center text-sm text-cream-faint">
              {t('app.loading')}
            </div>
          ) : boardsLoadFailed ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
              <BoardsIcon size={28} className="text-red-500" />
              <div className="text-sm text-cream-dim">{t('boards.loadFailed')}</div>
              <p className="max-w-lg text-xs text-cream-faint">{language === 'zh' ? '本地看板文件无法读取或升级。原文件未被更改；请先备份数据，再检查文件格式或恢复备份。' : 'Local boards could not be read or upgraded. The source file was preserved. Back up your data, then check the format or restore a backup.'}</p>
              <button
                onClick={retryBoardLoad}
                className="flex items-center gap-1.5 rounded-full border border-line px-4 py-2 text-[12px] text-cream-dim transition hover:border-ink-600 hover:text-cream"
              >
                <RefreshCw size={12} />
                {t('boards.retry')}
              </button>
            </div>
          ) : !current ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
              <BoardsIcon size={28} className="text-cream-faint" />
              <div className="text-sm text-cream-dim">{t('boards.empty')}</div>
              <div className="text-xs text-cream-faint">{t('boards.emptyHint')}</div>
              <button
                onClick={openCreate}
                className="mt-1 flex items-center gap-1.5 rounded-lg bg-cream px-4 py-2 text-[12px] font-medium text-ink-950 transition hover:opacity-90"
              >
                <Plus size={12} />
                {t('boards.newTab')}
              </button>
            </div>
          ) : (
            <div key={current?.id ?? 'none'} className="soft-swap px-4 pb-24 pt-4">
              <Grid
                className="layout"
                layout={gridLayout}
                cols={GRID_COLS}
                rowHeight={48}
                margin={[12, 12]}
                compactType="vertical"
                isDraggable
                isResizable
                resizeHandle={<span className="react-resizable-handle react-resizable-handle-se board-resize-handle" role="img" aria-label={language === 'zh' ? '拖动调整模块尺寸，也可在设置中输入尺寸' : 'Drag to resize; exact dimensions are available in settings'} title={language === 'zh' ? '拖动调整尺寸；也可在设置中输入' : 'Drag to resize; enter exact dimensions in settings'} />}
                draggableHandle=".widget-drag-handle"
                draggableCancel="input, textarea, select, a, button, .widget-config"
                onDragStop={handleLayoutStop}
                onResizeStart={() => { lastResize.current = null; document.documentElement.classList.add('board-grid-resizing') }}
                onResize={(_layout, _oldItem, item) => { if (item) lastResize.current = { id: item.i, width: item.w, height: item.h } }}
                onResizeStop={(layout) => {
                  document.documentElement.classList.remove('board-grid-resizing')
                  const base = boardsRef.current?.find(board => board.id === currentId)
                  handleLayoutStop(base ? resolveResizeStop(base.widgets, layout, lastResize.current) : layout)
                  lastResize.current = null
                }}
              >
                {current.widgets.map(renderWidget)}
              </Grid>
              {current.widgets.length === 0 && (
                <div className="flex h-[55vh] flex-col items-center justify-center gap-3 text-center">
                  <LayoutGrid size={26} className="text-cream-faint" />
                  <div className="text-sm text-cream-dim">{t('boards.noWidgets')}</div>
                  <button
                    onClick={() => setGalleryOpen(true)}
                    className="mt-1 flex items-center gap-1.5 rounded-lg bg-cream px-4 py-2 text-[12px] font-medium text-ink-950 transition hover:opacity-90"
                  >
                    <Plus size={12} />
                    {t('boards.addWidget')}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {current?.id === aiWidgetBoardId && surface === 'board' && (
          <div role="dialog" aria-modal="true" aria-label={t('boards.aiWidget.title')} className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget) dismissAiWidget() }}>
            <div className="w-full max-w-lg rounded-2xl border border-line bg-ink-900 p-5 shadow-pop" onMouseDown={(e) => e.stopPropagation()}>
              <div className="text-[13px] font-semibold text-cream">{t('boards.aiWidget.title')}</div>
              <p className="mt-1 text-[11.5px] leading-4 text-cream-faint">{t('boards.aiWidget.hint')}</p>
              <textarea
                value={aiWidgetInstruction}
                onChange={(e) => setAiWidgetInstruction(e.target.value)}
                maxLength={600}
                rows={3}
                disabled={aiWidgetBusy || !!aiWidgetProposal}
                placeholder={language === 'zh' ? '例如：加一张 TikTok 近 7 天消耗趋势图' : 'e.g. a 7-day TikTok spend trend chart'}
                className="mt-3 w-full resize-none rounded-lg border border-line bg-ink-850 px-3 py-2 text-[12.5px] text-cream placeholder:text-cream-faint/60 focus:outline-none focus:ring-1 focus:ring-accent/40"
              />
              {aiWidgetBusy && <div className="mt-2 flex items-center gap-2 text-[11.5px] text-cream-faint"><Loader2 size={12} className="animate-spin" />{t('boards.aiWidget.generating')}</div>}
              {aiWidgetError && <div className="mt-2 text-[11.5px] text-red-500">{(['timeout','invalid-output','no-dataset','unavailable'].includes(aiWidgetError) ? t(`boards.aiWidget.error.${aiWidgetError}` as 'boards.aiWidget.error.timeout') : t('boards.aiWidget.error.failed'))}</div>}
              {aiWidgetProposal && (
                <div className="mt-3 rounded-lg border border-line bg-ink-850 p-3">
                  <div className="flex items-center gap-2">
                    <Check size={12} className="text-green-500" />
                    <span className="text-[12.5px] font-medium text-cream">{aiWidgetProposal.title}</span>
                    <span className="rounded-full border border-line px-1.5 py-px text-[10px] text-cream-faint">{aiWidgetProposal.type}</span>
                  </div>
                  {aiWidgetProposal.reason && <p className="mt-1 text-[11px] leading-4 text-cream-faint">{aiWidgetProposal.reason}</p>}
                </div>
              )}
              <div className="mt-4 flex justify-end gap-2">
                {aiWidgetProposal ? (
                  <>
                    <button onClick={() => { setAiWidgetProposal(null) }} disabled={aiWidgetBusy} className="rounded-full border border-line px-3 py-1.5 text-[11.5px] text-cream-dim hover:text-cream">{t('boards.aiWidget.regenerate')}</button>
                    <button onClick={applyAiWidget} className="rounded-full bg-cream px-3 py-1.5 text-[11.5px] font-medium text-ink-950 hover:opacity-90">{t('boards.aiWidget.addCard')}</button>
                  </>
                ) : (
                  <>
                    <button onClick={dismissAiWidget} className="rounded-full border border-line px-3 py-1.5 text-[11.5px] text-cream-dim hover:text-cream">{t('boards.aiWidget.close')}</button>
                    <button onClick={() => void runAiWidget()} disabled={aiWidgetBusy || !aiWidgetInstruction.trim()} className="flex items-center gap-1.5 rounded-full bg-cream px-3 py-1.5 text-[11.5px] font-medium text-ink-950 hover:opacity-90 disabled:opacity-40"><Sparkles size={11} />{t('boards.aiWidget.generate')}</button>
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        {toast && (
          <div className="fade-in absolute left-1/2 top-3 z-40 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-line bg-ink-900 px-3 py-1.5 shadow-pop">
            {toast.ok ? (
              <Check size={12} className="shrink-0 text-green-500" />
            ) : (
              <X size={12} className="shrink-0 text-red-500" />
            )}
            <span className="text-[12px] text-cream">{toast.text}</span>
          </div>
        )}

        {fileDrag && (
          <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center bg-ink-950/40 backdrop-blur-sm">
            <div className="flex items-center gap-2.5 rounded-xl border-2 border-dashed border-accent bg-ink-850 px-8 py-5 text-sm font-medium text-accent">
              <FileSpreadsheet size={18} />
              {t('boards.datasets.dropHint')}
            </div>
          </div>
        )}

        {surface === 'board' && current && (
          <div className="absolute bottom-4 left-1/2 z-30 -translate-x-1/2">
            {galleryOpen && (
              <div className="fade-in absolute bottom-full left-1/2 mb-2 w-[300px] -translate-x-1/2 rounded-2xl border border-line bg-ink-900 p-2 shadow-pop">
                <div className="px-1.5 pb-1.5 pt-1 text-[10.5px] font-semibold uppercase tracking-wider text-cream-faint">
                  {t('boards.addWidget')}
                </div>
                <button
                  onClick={() => { setGalleryOpen(false); setAiWidgetBoardId(current.id) }}
                  className={`${menuItemClass} mb-1 text-accent hover:bg-overlay`}
                >
                  <Sparkles size={12} />
                  {t('boards.aiWidget.entry')}
                </button>
                <button
                  onClick={() => {
                    setGalleryOpen(false)
                    void handleImportPick()
                  }}
                  className={`${menuItemClass} mb-1 text-cream-dim hover:bg-overlay hover:text-cream`}
                >
                  <FileSpreadsheet size={12} />
                  {t('boards.importDataset')}
                </button>
                <button
                  onClick={() => void openReadingPicker()}
                  autoFocus
                  className={`${menuItemClass} text-cream hover:bg-overlay`}
                >
                  <Activity size={12} />
                  {t('boards.widget.fb-reading')}
                </button>
                <button
                  onClick={() => addWidget('tt-reading')}
                  className={`${menuItemClass} text-cream hover:bg-overlay`}
                >
                  <BarChart3 size={12} />
                  {t('boards.reading.ttModuleName')}
                </button>
                <button onClick={() => addWidget('meta-reading')} className={`${menuItemClass} text-cream hover:bg-overlay`}><BarChart3 size={12} />{t('boards.widget.meta-reading')}</button>
                <div className="mx-1.5 mb-1 border-t border-line" />
                <div className="grid grid-cols-2 gap-0.5">
                  {WIDGET_GALLERY.map(({ type, Icon }) => (
                    <button
                      key={type}
                      onClick={() => addWidget(type)}
                      className="flex items-center gap-2 rounded-xl px-2 py-1.5 text-left transition hover:bg-overlay"
                    >
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
                        <Icon size={13} />
                      </span>
                      <span className="truncate text-[12px] text-cream">{t(widgetNameKey(type))}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            {readingPickerOpen && (
              <div className="fade-in absolute bottom-full left-1/2 mb-2 w-[340px] -translate-x-1/2 rounded-2xl border border-line bg-ink-900 p-2 shadow-pop">
                <div className="px-1.5 pb-1.5 pt-1 text-[10.5px] font-semibold uppercase tracking-wider text-cream-faint">
                  {t('boards.reading.picker.title')}
                </div>
                <div className={`space-y-0.5 overflow-y-auto ${
                  readingManagerOpen ? 'max-h-[132px]' : 'max-h-[240px]'
                }`}>
                  {readingAccounts.length === 0 && (
                    <div className="px-1.5 py-2 text-[11px] text-cream-faint">{t('boards.reading.picker.none')}</div>
                  )}
                  {readingAccounts.length > 0 && (
                    <input
                      value={readingFilter}
                      onChange={(e) => setReadingFilter(e.target.value)}
                      placeholder={t('boards.reading.accounts.searchAccounts')}
                      className="mb-1 w-full rounded-lg border border-line bg-ink-850 px-2 py-1 text-[12px] text-cream outline-none transition placeholder:text-cream-faint focus:border-accent/50"
                    />
                  )}
                  {readingAccounts.length > 0 && (
                    <div className="mb-1 flex gap-1">
                      <button
                        type="button"
                        onClick={() =>
                          setReadingPicked((prev) => {
                            const next = new Set(prev)
                            for (const entry of visibleReadingAccounts) next.add(entry.act)
                            return next
                          })
                        }
                        disabled={visibleReadingAccounts.length === 0}
                        className="flex-1 rounded-lg border border-line px-2 py-1 text-[11px] text-cream-dim transition hover:border-accent/50 hover:text-cream disabled:opacity-40"
                      >
                        {t('boards.reading.picker.selectAll')}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setReadingPicked((prev) => {
                            const next = new Set(prev)
                            for (const entry of visibleReadingAccounts) next.delete(entry.act)
                            return next
                          })
                        }
                        disabled={readingPicked.size === 0}
                        className="flex-1 rounded-lg border border-line px-2 py-1 text-[11px] text-cream-dim transition hover:border-accent/50 hover:text-cream disabled:opacity-40"
                      >
                        {t('boards.reading.picker.selectNone')}
                      </button>
                    </div>
                  )}
                  {readingFilterQuery !== '' && visibleReadingAccounts.length === 0 && (
                    <div className="px-1.5 py-2 text-[11px] text-cream-faint">{t('boards.reading.accounts.searchNone')}</div>
                  )}
                  {visibleReadingAccounts.map((entry) => {
                    const checked = readingPicked.has(entry.act)
                    return (
                      <button
                        key={entry.id}
                        onClick={() =>
                          setReadingPicked((prev) => {
                            const next = new Set(prev)
                            if (checked) next.delete(entry.act)
                            else next.add(entry.act)
                            return next
                          })
                        }
                        className={`flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 text-left transition \${
                          checked ? 'bg-accent-soft text-accent' : 'text-cream-dim hover:bg-overlay hover:text-cream'
                        }`}
                      >
                        <span
                          className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border \${
                            checked ? 'border-accent bg-accent text-ink-950' : 'border-line'
                          }`}
                        >
                          {checked && <Check size={9} />}
                        </span>
                        <span className="truncate text-[12px]">{entry.alias}</span>
                        <span className="ml-auto shrink-0 text-[10px] text-cream-faint">{entry.act}</span>
                      </button>
                    )
                  })}
                </div>
                <button
                  type="button"
                  onClick={() => setReadingManagerOpen((open) => !open)}
                  className="mt-1.5 w-full rounded-lg border border-line px-2 py-1.5 text-[11.5px] text-cream-dim transition hover:border-accent/50 hover:text-cream"
                >
                  {t('boards.reading.picker.manageAccounts')}
                </button>
                <FbReadingAccountManager
                  open={readingManagerOpen}
                  accounts={readingAccounts}
                  onAccountsChange={handleReadingAccountsChange}
                  onAccountsAdded={handleReadingAccountsAdded}
                  onAccountsRemoved={handleReadingAccountsRemoved}
                  showAccounts={false}
                />
                <button
                  onClick={addFbReadingWidgets}
                  disabled={readingPicked.size === 0}
                  className="mt-1.5 w-full rounded-lg bg-cream px-2 py-1.5 text-[12px] font-medium text-ink-950 transition hover:opacity-90 disabled:opacity-40"
                >
                  {t('boards.reading.picker.create').replace('{n}', String(readingPicked.size))}
                </button>
                <button
                  onClick={addFbReadingSummaryWidget}
                  disabled={readingPicked.size === 0}
                  className="mt-1 w-full rounded-lg border border-line px-2 py-1.5 text-[11.5px] text-cream-dim transition hover:border-accent/50 hover:text-cream disabled:opacity-40"
                >
                  {t('boards.reading.picker.createSummary')}
                </button>
              </div>
            )}
            {toolsMenuOpen && (
              <div className="fade-in absolute bottom-full right-0 mb-2 w-44 rounded-xl border border-line bg-ink-900 p-1 shadow-pop">
                <button
                  onClick={() => void handleImportPick()}
                  className={`${menuItemClass} text-cream-dim hover:bg-overlay hover:text-cream`}
                >
                  <FileUp size={12} />
                  {t('boards.datasets.import')}
                </button>
                <button
                  onClick={openDatasetsPanel}
                  className={`${menuItemClass} text-cream-dim hover:bg-overlay hover:text-cream`}
                >
                  <Database size={12} />
                  {t('boards.datasets.manage')}
                </button>
                <button
                  onClick={handleResetLayout}
                  className={`${menuItemClass} text-cream-dim hover:bg-overlay hover:text-cream`}
                >
                  <LayoutGrid size={12} />
                  {t('boards.resetLayout')}
                </button>
                <button
                  onClick={() =>
                    current &&
                    setPendingConfirm({
                      title: t('boards.clearWidgetsDialog.title'),
                      body: t('boards.clearWidgetsDialog.body', { name: current.name }),
                      danger: true,
                      onConfirm: performClearWidgets
                    })
                  }
                  className={`${menuItemClass} text-red-500/80 hover:bg-red-500/10 hover:text-red-500`}
                >
                  <Trash2 size={12} />
                  {t('boards.clearWidgets')}
                </button>
              </div>
            )}
            <div className="flex items-center gap-0.5 rounded-full border border-line bg-ink-900/95 p-1 shadow-pop backdrop-blur">
              <ToolButton
                title={t('boards.compose.open')}
                onClick={() => {
                  closeMenus()
                  setComposeOpen(true)
                }}
              >
                <Sparkles size={14} />
              </ToolButton>
              <ToolButton title={t('boards.chat.ask')} onClick={askAgentAboutBoard}>
                <MessageSquareText size={14} />
              </ToolButton>
              {!current?.locked && <ToolButton title={t('boards.chat.edit')} onClick={editBoardInChat}>
                <MessageSquarePlus size={14} />
              </ToolButton>}
              <ToolButton
                title={t('boards.addWidget')}
                onClick={() => {
                  setToolsMenuOpen(false)
                  setGalleryOpen(!galleryOpen)
                }}
              >
                <Plus size={15} />
              </ToolButton>
              <ToolButton title={t('boards.tidy')} onClick={handleTidy}>
                <LayoutGrid size={14} />
              </ToolButton>
              <ToolButton title={t('boards.refresh')} onClick={handleRefresh}>
                <RefreshCw size={14} />
              </ToolButton>
              <ToolButton
                title={isFullscreen ? t('boards.exitFullscreen') : t('boards.fullscreen')}
                onClick={toggleFullscreen}
              >
                {isFullscreen ? <Minimize size={14} /> : <Maximize size={14} />}
              </ToolButton>
              <ToolButton
                title={t('boards.more')}
                onClick={() => {
                  setGalleryOpen(false)
                  setPendingConfirm(null)
                  setToolsMenuOpen(!toolsMenuOpen)
                }}
              >
                <MoreHorizontal size={14} />
              </ToolButton>
            </div>
          </div>
        )}
      </div>

      {(createMenuOpen ||
        boardMenuOpen ||
        toolsMenuOpen ||
        galleryOpen ||
        readingPickerOpen ||
        masterMetricsOpen) && <div className="fixed inset-0 z-20" onClick={closeMenus} />}

      {datasetsOpen && (
        <div
          className="dialog-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setDatasetsOpen(false)}
        >
          <div
            className="fade-in w-full max-w-[440px] rounded-2xl border border-line bg-ink-900 p-5 shadow-pop"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <span className="text-[14px] font-semibold text-cream">{t('boards.datasets.title')}</span>
              <button
                onClick={() => setDatasetsOpen(false)}
                title={t('boards.cancel')}
                className="rounded-md p-1 text-cream-faint transition hover:bg-overlay hover:text-cream"
              >
                <X size={14} />
              </button>
            </div>
            <div className="mt-4 max-h-[50vh] space-y-1 overflow-y-auto">
              {datasets.length === 0 && (
                <p className="px-1 py-3 text-[12px] leading-5 text-cream-faint">
                  {t('boards.datasets.empty')}
                </p>
              )}
              {datasets.map((d) => (
                <div
                  key={d.id}
                  className="group/ds flex items-center gap-2 rounded-xl px-2 py-2 transition hover:bg-overlay"
                >
                  <Database size={13} className="shrink-0 text-accent" />
                  {renamingId === d.id ? (
                    <input
                      autoFocus
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={() => void commitRenameDataset()}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void commitRenameDataset()
                        if (e.key === 'Escape') setRenamingId(null)
                      }}
                      maxLength={200}
                      className="min-w-0 flex-1 rounded-md border border-line bg-ink-850 px-1.5 py-0.5 text-[12px] text-cream outline-none focus:border-accent/50"
                    />
                  ) : (
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[12.5px] text-cream">{d.name}</div>
                      <div className="text-[10.5px] text-cream-faint">
                        {t('boards.datasets.rowsCols', {
                          rows: d.rows.length,
                          cols: d.columns.length
                        })}
                        {d.truncated && t('boards.datasets.truncatedNote')}
                      </div>
                    </div>
                  )}
                  {renamingId !== d.id && (
                    <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover/ds:opacity-100">
                      <button
                        onClick={() => {
                          setRenamingId(d.id)
                          setRenameDraft(d.name)
                        }}
                        title={t('boards.datasets.rename')}
                        className="rounded-md p-1 text-cream-faint transition hover:bg-overlay hover:text-cream"
                      >
                        <Pencil size={11} />
                      </button>
                      <button
                        onClick={() =>
                          setPendingConfirm({
                            title: t('boards.datasetDeleteDialog.title'),
                            body: t('boards.datasetDeleteDialog.body', { name: d.name }),
                            danger: true,
                            onConfirm: () => void deleteDataset(d.id)
                          })
                        }
                        title={t('boards.datasets.delete')}
                        className="rounded-md p-1 text-cream-faint transition hover:bg-red-500/15 hover:text-red-500"
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
            <div className="mt-4 flex justify-end">
              <button
                onClick={() => setDatasetsOpen(false)}
                className="rounded-full border border-line px-3 py-1.5 text-[12px] text-cream-dim transition hover:border-ink-600 hover:text-cream"
              >
                {t('boards.cancel')}
              </button>
            </div>
          </div>
        </div>
      )}

      {detailOpen && current && (
        <div
          className="dialog-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setDetailOpen(false)}
        >
          <div
            className="fade-in w-full max-w-[400px] rounded-2xl border border-line bg-ink-900 p-5 shadow-pop"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <span className="text-[14px] font-semibold text-cream">{t('boards.detail.title')}</span>
              <button
                onClick={() => setDetailOpen(false)}
                title={t('boards.cancel')}
                className="rounded-md p-1 text-cream-faint transition hover:bg-overlay hover:text-cream"
              >
                <X size={14} />
              </button>
            </div>
            <div className="mt-4 space-y-3">
              <label className="block">
                <span className="mb-1 block text-[11px] text-cream-faint">{t('boards.detail.name')}</span>
                <input
                  autoFocus
                  value={detailName}
                  onChange={(e) => setDetailName(e.target.value)}
                  maxLength={BOARD_LIMITS.maxNameLength}
                  className="w-full rounded-lg border border-line bg-ink-850 px-2.5 py-1.5 text-[12.5px] text-cream outline-none transition placeholder:text-cream-faint focus:border-accent/50"
                />
              </label>
              <div className="border-t border-line pt-3">
                <div className="mb-2 text-[11px] text-cream-faint">{t('boards.appearance.title')}</div>
                <div className="grid grid-cols-2 gap-3">
                  <label className="block">
                    <span className="mb-1 block text-[11px] text-cream-faint">{t('boards.appearance.background')}</span>
                    <div className="flex items-center gap-2 rounded-lg border border-line bg-ink-850 px-2 py-1.5">
                      <input
                        type="color"
                        value={detailStyle.background ?? design?.board?.background ?? (theme === 'dark' ? '#1d1d1d' : '#f4f3f1')}
                        onChange={(event) => setDetailStyle((style) => ({ ...style, background: event.target.value }))}
                        aria-label={t('boards.appearance.background')}
                        className="h-5 w-5 cursor-pointer rounded border-0 bg-transparent p-0"
                      />
                      <span className="font-mono text-[11px] text-cream-dim">{detailStyle.background ?? design?.board?.background ?? (theme === 'dark' ? '#1d1d1d' : '#f4f3f1')}</span>
                    </div>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11px] text-cream-faint">{t('boards.appearance.grid')}</span>
                    <select
                      value={detailStyle.grid ?? design?.board?.grid ?? 'none'}
                      onChange={(event) =>
                        setDetailStyle((style) => ({
                          ...style,
                          grid: event.target.value as BoardStyle['grid']
                        }))
                      }
                      className="w-full rounded-lg border border-line bg-ink-850 px-2.5 py-1.5 text-[12px] text-cream outline-none focus:border-accent/50"
                    >
                      <option value="none">{t('boards.appearance.grid.none')}</option>
                      <option value="dots">{t('boards.appearance.grid.dots')}</option>
                      <option value="lines">{t('boards.appearance.grid.lines')}</option>
                    </select>
                  </label>
                </div>
                <button
                  onClick={() => setDetailStyle({})}
                  className="mt-2 rounded px-1 py-0.5 text-[10.5px] text-cream-faint transition hover:bg-overlay hover:text-cream"
                >
                  {t('boards.appearance.reset')}
                </button>
              </div>
              <label className="block">
                <span className="mb-1 block text-[11px] text-cream-faint">
                  {t('boards.detail.description')}
                </span>
                <textarea
                  value={detailDesc}
                  onChange={(e) => setDetailDesc(e.target.value)}
                  rows={4}
                  maxLength={BOARD_LIMITS.maxDescriptionLength}
                  placeholder={t('boards.detail.descPlaceholder')}
                  className="w-full resize-none rounded-lg border border-line bg-ink-850 px-2.5 py-1.5 text-[12px] leading-5 text-cream outline-none transition placeholder:text-cream-faint focus:border-accent/50"
                />
              </label>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                onClick={() => setDetailOpen(false)}
                className="rounded-full border border-line px-3 py-1.5 text-[12px] text-cream-dim transition hover:border-ink-600 hover:text-cream"
              >
                {t('boards.cancel')}
              </button>
              <button
                onClick={saveDetail}
                disabled={!detailName.trim()}
                className="flex items-center gap-1 rounded-lg bg-cream px-3 py-1.5 text-[12px] font-medium text-ink-950 transition hover:opacity-90 disabled:opacity-40"
              >
                <Check size={11} />
                {t('boards.save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {designOpen && (
        <BoardDesignDialog
          onClose={() => setDesignOpen(false)}
          onSaved={() => flashToast(t('boards.design.saved'))}
        />
      )}

      {composeOpen && (
        <div
          className="dialog-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setComposeOpen(false)}
        >
          <div
            className="fade-in w-full max-w-[400px] rounded-2xl border border-line bg-ink-900 p-5 shadow-pop"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <span className="text-[14px] font-semibold text-cream">{t('boards.compose.title')}</span>
              <button
                onClick={() => setComposeOpen(false)}
                title={t('boards.cancel')}
                className="rounded-md p-1 text-cream-faint transition hover:bg-overlay hover:text-cream"
              >
                <X size={14} />
              </button>
            </div>
            <textarea
              autoFocus
              value={composeText}
              onChange={(e) => setComposeText(e.target.value)}
              rows={4}
              maxLength={BOARD_LIMITS.maxDescriptionLength}
              placeholder={t('boards.compose.placeholder')}
              className="mt-4 w-full resize-none rounded-lg border border-line bg-ink-850 px-2.5 py-1.5 text-[12px] leading-5 text-cream outline-none transition placeholder:text-cream-faint focus:border-accent/50"
            />
            <div className="mt-3 flex flex-wrap gap-1.5">
              {(
                [
                  { preset: 'fb-daily-v2', label: t('boards.preset.fbDaily2') },
                  { preset: 'tiktok', label: t('boards.preset.tiktok') },
                  { preset: 'meta', label: t('boards.preset.meta') },
                  { preset: 'ads', label: t('boards.preset.ads') },
                  { preset: 'daily', label: t('boards.preset.daily') },
                  { preset: 'blank', label: t('boards.compose.chipBlank') }
                ] as { preset: BoardPresetId; label: string }[]
              ).map((chip) => (
                <button
                  key={chip.preset}
                  onClick={() => void handleCompose(chip.preset)}
                  className="rounded-full border border-line px-3 py-1 text-[12px] text-cream-dim transition hover:border-accent/50 hover:text-cream"
                >
                  {chip.label}
                </button>
              ))}
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                onClick={() => setComposeOpen(false)}
                className="rounded-full border border-line px-3 py-1.5 text-[12px] text-cream-dim transition hover:border-ink-600 hover:text-cream"
              >
                {t('boards.cancel')}
              </button>
              <button
                onClick={() => void handleCompose()}
                className="flex items-center gap-1 rounded-lg bg-cream px-3 py-1.5 text-[12px] font-medium text-ink-950 transition hover:opacity-90"
              >
                <Sparkles size={11} />
                {t('boards.compose.generate')}
              </button>
            </div>
          </div>
        </div>
      )}

      {readingOpen && (
        <div
          className="dialog-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => {
            if (!readingSubmitting) setReadingOpen(false)
          }}
        >
          <div
            className="fade-in w-full max-w-[400px] rounded-2xl border border-line bg-ink-900 p-5 shadow-pop"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <span className="text-[14px] font-semibold text-cream">{t('boards.reading.title')}</span>
              <button
                onClick={() => {
                  if (!readingSubmitting) setReadingOpen(false)
                }}
                title={t('boards.cancel')}
                className="rounded-md p-1 text-cream-faint transition hover:bg-overlay hover:text-cream"
              >
                <X size={14} />
              </button>
            </div>
            <label className="mt-4 block">
              <span className="mb-1 block text-[11px] text-cream-faint">{t('boards.reading.account')}</span>
              <select
                value={readingAccount?.act ?? ''}
                onChange={(e) => setReadingAct(e.target.value)}
                className="w-full rounded-lg border border-line bg-ink-850 px-2.5 py-1.5 text-[12.5px] text-cream outline-none transition focus:border-accent/50"
              >
                <option value="">{t('boards.reading.action.pickAccount')}</option>
                {readingAccounts.map((account) => (
                  <option key={account.id} value={account.act}>
                    {account.alias}（{account.act}）
                  </option>
                ))}
              </select>
            </label>
            <div className="mt-3">
              <span className="mb-1 block text-[11px] text-cream-faint">{t('boards.reading.range')}</span>
              <div className="flex flex-wrap gap-1.5">
                {(Object.keys(BOARD_READING_RANGE_LABELS) as BoardReadingRange[]).map((range) => (
                  <button
                    key={range}
                    onClick={() => setReadingRange(range)}
                    className={
                      readingRange === range
                        ? 'rounded-full border border-accent/60 bg-accent-soft px-3 py-1 text-[12px] text-accent'
                        : 'rounded-full border border-line px-3 py-1 text-[12px] text-cream-dim transition hover:border-accent/50 hover:text-cream'
                    }
                  >
                    {BOARD_READING_RANGE_LABELS[range]}
                  </button>
                ))}
              </div>
            </div>
            <div className="mt-3">
              <span className="mb-1 block text-[11px] text-cream-faint">{t('boards.reading.metrics')}</span>
              <div className="flex flex-wrap gap-1.5">
                {(Object.keys(BOARD_READING_METRIC_LABELS) as BoardReadingMetric[]).map((metric) => (
                  <button
                    key={metric}
                    onClick={() => toggleReadingMetric(metric)}
                    className={
                      readingMetrics.includes(metric)
                        ? 'rounded-full border border-accent/60 bg-accent-soft px-3 py-1 text-[12px] text-accent'
                        : 'rounded-full border border-line px-3 py-1 text-[12px] text-cream-dim transition hover:border-accent/50 hover:text-cream'
                    }
                  >
                    {BOARD_READING_METRIC_LABELS[metric]}
                  </button>
                ))}
              </div>
            </div>
            {readingError && (
              <p className="mt-3 text-[11.5px] leading-5 text-red-500">{t(readingError)}</p>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <button
                onClick={() => {
                  if (!readingSubmitting) setReadingOpen(false)
                }}
                disabled={readingSubmitting}
                className="rounded-full border border-line px-3 py-1.5 text-[12px] text-cream-dim transition hover:border-ink-600 hover:text-cream disabled:opacity-40"
              >
                {t('boards.cancel')}
              </button>
              <button
                onClick={() => void submitBoardReading()}
                disabled={readingSubmitting || !readingAccount || readingMetrics.length === 0}
                className="flex items-center gap-1 rounded-lg bg-cream px-3 py-1.5 text-[12px] font-medium text-ink-950 transition hover:opacity-90 disabled:opacity-40"
              >
                <Activity size={11} className={readingSubmitting ? 'animate-pulse' : undefined} />
                {readingSubmitting ? t('boards.reading.submitting') : t('boards.reading.submit')}
              </button>
            </div>
          </div>
        </div>
      )}
      {pendingConfirm && <ConfirmDialog request={pendingConfirm} onClose={() => setPendingConfirm(null)} />}
    </div>
  )
}
