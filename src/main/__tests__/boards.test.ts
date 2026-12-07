import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// boards.ts resolves its default store through electron's app.getPath; the
// tests mostly inject an explicit file, and the one default-path case reads
// userDataDir which beforeEach points at a fresh temp dir.
let userDataDir: string
vi.mock('electron', () => ({
  app: { getPath: () => userDataDir }
}))

import { appendBoardNote, applyBoardCards, deleteBoard, listBoards, reorderBoards, saveBoard } from '../boards'
import { BOARD_LIMITS, createWidget } from '../../shared/boards'
import { KanbanBoard } from '../../shared/types'
import { saveReadingSnapshot } from '../readingSnapshots'
import { applyBoardHighlights, getBoardHighlightEvidence } from '../boardHighlights'

let dir: string
let file: string

function makeBoard(id: string, name = `Board ${id}`): KanbanBoard {
  return {
    id,
    name,
    widgets: [
      {
        id: `${id}-w1`,
        type: 'todo',
        title: 'Todo',
        layout: { x: 0, y: 0, w: 4, h: 6 },
        config: { items: [{ id: `${id}-i1`, text: 'Task', done: false }] }
      }
    ],
    createdAt: 1000,
    updatedAt: 2000
  }
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'omp-boards-'))
  userDataDir = dir
  file = path.join(dir, 'kanban-boards.json')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('listBoards', () => {
  it('returns an empty list when the file is missing', () => {
    expect(listBoards(file)).toEqual([])
  })

  it('surfaces corrupt JSON instead of silently treating it as an empty store', () => {
    writeFileSync(file, '{not json')
    expect(() => listBoards(file)).toThrow('The local boards file is not valid JSON.')
  })

  it('surfaces non-array JSON instead of silently treating it as an empty store', () => {
    writeFileSync(file, JSON.stringify({ boards: [] }))
    expect(() => listBoards(file)).toThrow('The local boards file has an invalid format.')
  })

  it('drops invalid entries but keeps the valid ones', () => {
    writeFileSync(
      file,
      JSON.stringify([makeBoard('good'), { id: 'bad' }, null, makeBoard('good-2')])
    )
    expect(listBoards(file).map((b) => b.id)).toEqual(['good', 'good-2'])
  })

  it('migrates v1 kanban files (columns/cards) into v2 widget boards on read', () => {
    const v1 = {
      id: 'legacy',
      name: 'Legacy board',
      template: 'task',
      columns: [
        {
          id: 'c1',
          title: 'boards.col.todo',
          cards: [{ id: 'k1', title: 'Write tests', note: 'unit first', createdAt: 1000 }]
        },
        { id: 'c2', title: 'boards.col.done', cards: [] }
      ],
      createdAt: 1000,
      updatedAt: 2000
    }
    writeFileSync(file, JSON.stringify([v1]))
    const boards = listBoards(file)
    expect(boards).toHaveLength(1)
    expect(boards[0].id).toBe('legacy')
    expect(boards[0].widgets).toEqual([
      {
        id: 'c1',
        type: 'todo',
        title: 'Todo',
        layout: { x: 0, y: 0, w: 4, h: 6 },
        config: { items: [{ id: 'k1', text: 'Write tests', done: false }] }
      },
      {
        id: 'c2',
        type: 'todo',
        title: 'Done',
        layout: { x: 4, y: 0, w: 4, h: 6 },
        config: { items: [] }
      }
    ])
    // Saving the migrated board writes the v2 shape back to disk.
    expect(saveBoard(boards[0], file)).toEqual({ ok: true })
    const raw = JSON.parse(readFileSync(file, 'utf-8'))
    expect(raw[0].widgets).toBeDefined()
    expect(raw[0].columns).toBeUndefined()
  })
})

describe('saveBoard', () => {
  it('refuses to overwrite a corrupt store', () => {
    writeFileSync(file, '{not json')
    const before = readFileSync(file, 'utf-8')
    expect(saveBoard(makeBoard('b1'), file)).toEqual({ ok: false, error: 'board-store-unreadable' })
    expect(readFileSync(file, 'utf-8')).toBe(before)
  })

  it('round-trips a board through listBoards', () => {
    const board = makeBoard('b1')
    expect(saveBoard(board, file)).toEqual({ ok: true })
    expect(listBoards(file)).toEqual([board])
  })

  it('round-trips a board with no widgets (cleared board)', () => {
    const board = { ...makeBoard('empty'), widgets: [] }
    expect(saveBoard(board, file)).toEqual({ ok: true })
    expect(listBoards(file)).toEqual([board])
  })

  it('upserts by id instead of appending', () => {
    expect(saveBoard(makeBoard('b1'), file)).toEqual({ ok: true })
    const updated = { ...makeBoard('b1', 'Renamed'), updatedAt: 3000 }
    expect(saveBoard(updated, file)).toEqual({ ok: true })
    const boards = listBoards(file)
    expect(boards).toHaveLength(1)
    expect(boards[0].name).toBe('Renamed')
    expect(boards[0].updatedAt).toBe(3000)
  })

  it('rejects structurally invalid boards without touching the file', () => {
    expect(saveBoard(makeBoard('b1'), file)).toEqual({ ok: true })
    const before = readFileSync(file, 'utf-8')
    const result = saveBoard({ id: 'x' }, file)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('invalid-board')
    expect(readFileSync(file, 'utf-8')).toBe(before)
  })

  it('rejects too many or malformed widgets instead of silently dropping them on save', () => {
    const valid = makeBoard('b1')
    expect(saveBoard(valid, file)).toEqual({ ok: true })
    const before = readFileSync(file, 'utf-8')
    const tooMany = {
      ...valid,
      widgets: Array.from({ length: BOARD_LIMITS.maxWidgets + 1 }, (_, index) => ({
        ...valid.widgets[0],
        id: `widget-${index}`
      }))
    }
    expect(saveBoard(tooMany, file)).toEqual({ ok: false, error: 'invalid-board' })
    expect(readFileSync(file, 'utf-8')).toBe(before)
  })

  it('enforces the board limit for new boards but still allows upserts', () => {
    for (let i = 0; i < BOARD_LIMITS.maxBoards; i++) {
      expect(saveBoard(makeBoard(`b-${i}`), file)).toEqual({ ok: true })
    }
    const extra = saveBoard(makeBoard('one-too-many'), file)
    expect(extra.ok).toBe(false)
    if (!extra.ok) expect(extra.error).toBe('board-limit')
    expect(saveBoard(makeBoard('b-0', 'Still fine'), file)).toEqual({ ok: true })
    expect(listBoards(file)).toHaveLength(BOARD_LIMITS.maxBoards)
  })

  it('writes a versioned isolated store by default', () => {
    expect(saveBoard(makeBoard('default-file'))).toEqual({ ok: true })
    const target = path.join(userDataDir, 'kanban-boards-v2.json')
    expect(existsSync(target)).toBe(true)
    expect(JSON.parse(readFileSync(target, 'utf-8'))).toMatchObject({ schemaVersion: 2, boards: [{ id: 'default-file' }] })
    expect(listBoards()).toHaveLength(1)
  })

  it('preserves alias-only FB cards and MCP cards when loading and saving the same board', () => {
    const oldBoard = makeBoard('mixed')
    const widgets = [
      createWidget('fb-reading', 'Legacy FB', { x: 0, y: 0 }, {
        account: '示例旧账户', range: 'last7', metrics: ['spend']
      }),
      createWidget('fb-reading', 'Bound FB', { x: 6, y: 0 }, {
        account: '示例另一个账户', act: '73000001', businessId: null, range: 'last7', metrics: ['spend']
      }),
      createWidget('tt-reading', 'TikTok', { x: 0, y: 5 }, {
        advertiserIds: '73000002', range: '7'
      }),
      createWidget('meta-reading', 'Meta', { x: 0, y: 10 }, {
        accountId: 'act_73000003', range: 'last7'
      })
    ]
    oldBoard.widgets = widgets
    const otherBoard = makeBoard('other')
    writeFileSync(file, JSON.stringify([oldBoard, otherBoard]))

    const [loadedBoard] = listBoards()
    expect(loadedBoard.widgets).toEqual(widgets)
    expect(saveBoard({ ...loadedBoard, name: 'Renamed' })).toEqual({ ok: true })
    expect(listBoards()).toEqual([
      { ...oldBoard, name: 'Renamed', updatedAt: expect.any(Number) },
      otherBoard
    ])
  })

  it('copies valid legacy bytes privately and never syncs new changes back', () => {
    const original = `  ${JSON.stringify([makeBoard('old')])}\n`
    writeFileSync(file, original)
    expect(listBoards()).toEqual([makeBoard('old')])
    const isolated = path.join(dir, 'kanban-boards-v2.json')
    const backup = path.join(dir, 'kanban-boards-pre-v2-backup.json')
    expect(readFileSync(isolated, 'utf-8')).toBe(original)
    expect(readFileSync(backup, 'utf-8')).toBe(original)
    if (process.platform !== 'win32') expect(statSync(backup).mode & 0o777).toBe(0o600)
    expect(saveBoard(makeBoard('new'))).toEqual({ ok: true })
    expect(readFileSync(file, 'utf-8')).toBe(original)
    writeFileSync(file, JSON.stringify([makeBoard('downgraded')]))
    expect(listBoards().map(board => board.id)).toEqual(['old', 'new'])
    expect(readFileSync(backup, 'utf-8')).toBe(original)
  })

  it('migrates old columns with deterministic IDs and preserves notes as separate widgets', () => {
    const legacy = [{ id: 'v1', name: 'Old', template: 'task', description: 'desc', createdAt: 1, updatedAt: 2,
      columns: [{ title: 'Todo', cards: [{ title: 'Do the work', note: 'Do not lose this', createdAt: 1 }] }] }]
    const original = JSON.stringify(legacy)
    writeFileSync(file, original)
    const first = listBoards()[0]
    expect(first.description).toBe('desc')
    expect(first.widgets).toHaveLength(2)
    expect(first.widgets[0].config.items).toMatchObject([{ text: 'Do the work' }])
    expect(first.widgets[1]).toMatchObject({ type: 'note', config: { text: 'Do not lose this' } })
    expect(listBoards()[0]).toEqual(first)
    expect(saveBoard(first)).toEqual({ ok: true })
    expect(readFileSync(file, 'utf-8')).toBe(original)
    expect(listBoards()[0]).toEqual({ ...first, updatedAt: first.updatedAt + 1 })
  })

  it.each([
    '{broken',
    JSON.stringify([makeBoard('good'), { id: 'invalid' }]),
    JSON.stringify([{ ...makeBoard('unknown-board-field'), future: true }]),
    JSON.stringify([{ ...makeBoard('unknown-widget-field'), widgets: [{ ...makeBoard('x').widgets[0], future: true }] }]),
    JSON.stringify([{ ...makeBoard('unknown-config-field'), widgets: [{ ...makeBoard('x').widgets[0], config: { items: [], future: true } }] }]),
    JSON.stringify([makeBoard('duplicate'), makeBoard('duplicate')]),
    JSON.stringify([{ id: 'v1', name: 'Old', createdAt: 1, updatedAt: 2, columns: [{ title: 'Todo', cards: [{ title: 'Task', future: true }] }] }])
  ])('does not copy or overwrite legacy data with malformed or unknown fields', (original) => {
    writeFileSync(file, original)
    expect(() => listBoards()).toThrow()
    expect(saveBoard(makeBoard('new'))).toEqual({ ok: false, error: 'board-store-unreadable' })
    expect(readFileSync(file, 'utf-8')).toBe(original)
    expect(existsSync(path.join(dir, 'kanban-boards-v2.json'))).toBe(false)
  })

  it('refuses to read or overwrite future store versions', () => {
    const isolated = path.join(dir, 'kanban-boards-v2.json')
    const future = JSON.stringify({ schemaVersion: 3, boards: [makeBoard('future')] })
    writeFileSync(isolated, future)
    expect(() => listBoards()).toThrow('Unsupported or invalid boards file version')
    expect(saveBoard(makeBoard('new'))).toEqual({ ok: false, error: 'board-store-unreadable' })
    expect(readFileSync(isolated, 'utf-8')).toBe(future)
  })

  it('rejects new unknown board data instead of reporting a lossy save', () => {
    const board = { ...makeBoard('new'), future: { important: true } }
    expect(saveBoard(board)).toEqual({ ok: false, error: 'invalid-board' })
    expect(existsSync(path.join(dir, 'kanban-boards-v2.json'))).toBe(false)
  })

  it('allows clearing optional fields represented by undefined', () => {
    const board = { ...makeBoard('clear'), description: 'old description' }
    expect(saveBoard(board)).toEqual({ ok: true })
    const next = { ...board, description: undefined, updatedAt: board.updatedAt + 1 }
    expect(saveBoard(next, undefined, board.updatedAt)).toEqual({ ok: true })
    expect(listBoards()[0].description).toBeUndefined()
  })

  it('rejects stale renderer saves after applying a real evidence-linked highlight', () => {
    const snapshot = { kind: 'reading-snapshot', version: 1, rangeLabel: 'test', window: { start: '2026-01-01', end: '2026-01-02' }, capturedAt: 100,
      accounts: [{ platform: 'tiktok', accountId: '12345', name: 'Fixture', status: 'ok', statusDetail: null, window: { start: '2026-01-01', end: '2026-01-02' }, previousWindow: null, sourceAt: 90, timezone: null, currency: 'USD', spend: 42, previousSpend: null, impressions: 10, clicks: 2, conversions: 1 }] }
    const saved = saveReadingSnapshot({ presentation: 'report', name: 'Example', snapshot, includeChart: false }, file)
    if (!saved.ok) throw new Error(saved.error)
    const old = saved.board
    const widgetId = old.widgets[0].id
    const deps = { list: () => listBoards(file), save: (board: KanbanBoard) => saveBoard(board, file) }
    const result = getBoardHighlightEvidence({ boardId: old.id, widgetId }, deps)
    if (!result.ok) throw new Error(result.error)
    const proposal = { version: 1, boardId: old.id, widgetId, revision: result.evidence.revision,
      highlights: [{ text: 'Inspect spending', evidence: [{ accountIndex: 1, metric: 'spend', value: 42 }] }] }
    expect(applyBoardHighlights({ raw: JSON.stringify(proposal) }, deps).ok).toBe(true)
    const after = listBoards(file)[0]
    expect(after.updatedAt).toBeGreaterThan(old.updatedAt)
    expect(after.widgets).toHaveLength(2)
    const stale = { ...old, name: 'Stale edit', updatedAt: old.updatedAt + 1 }
    expect(saveBoard(stale, file, old.updatedAt)).toEqual({ ok: false, error: 'conflict' })
    expect(listBoards(file)[0]).toEqual(after)
    const fresh = { ...after, name: 'Fresh edit', updatedAt: after.updatedAt + 1 }
    expect(saveBoard(fresh, file, after.updatedAt)).toEqual({ ok: true })
    expect(listBoards(file)[0]).toEqual(fresh)
  })

  it('checks create-only, exact prior time, and monotonic renderer timestamps', () => {
    const board = makeBoard('cas')
    expect(saveBoard(board, file, null)).toEqual({ ok: true })
    expect(saveBoard(board, file, null)).toEqual({ ok: false, error: 'conflict' })
    expect(saveBoard(board, file, board.updatedAt)).toEqual({ ok: false, error: 'conflict' })
    expect(saveBoard({ ...board, updatedAt: board.updatedAt + 1 }, file, board.updatedAt)).toEqual({ ok: true })
    expect(saveBoard({ ...board, updatedAt: board.updatedAt + 2 }, file, board.updatedAt)).toEqual({ ok: false, error: 'conflict' })
    expect(saveBoard(makeBoard('missing'), file, board.updatedAt)).toEqual({ ok: false, error: 'conflict' })
    expect(saveBoard({ ...board, updatedAt: Number.MAX_VALUE }, file)).toEqual({ ok: false, error: 'invalid-board' })
  })

  it('advances timestamp for internal updates even when the clock does not advance', () => {
    const board = makeBoard('internal')
    expect(saveBoard(board, file)).toEqual({ ok: true })
    expect(saveBoard({ ...board, name: 'Changed' }, file)).toEqual({ ok: true })
    expect(listBoards(file)[0].updatedAt).toBe(board.updatedAt + 1)
  })

  it('advances timestamps for both Main-owned append paths when the clock goes backward', () => {
    const board = makeBoard('internal-append')
    expect(saveBoard(board, file)).toEqual({ ok: true })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      const note = appendBoardNote({ boardId: board.id, title: 'Summary', text: 'A note' }, file)
      expect(note.ok).toBe(true)
      expect(listBoards(file)[0].updatedAt).toBe(2001)
      const proposal = JSON.stringify({ version: 1, cards: [{ type: 'note', title: 'Card', text: 'Result' }] })
      expect(applyBoardCards({ boardId: board.id, raw: proposal }, { file }).ok).toBe(true)
      expect(listBoards(file)[0].updatedAt).toBe(2002)
    } finally { clock.mockRestore() }
  })

  it('does not replace a conflicting existing migration backup', () => {
    const original = JSON.stringify([makeBoard('old')])
    const backup = path.join(dir, 'kanban-boards-pre-v2-backup.json')
    writeFileSync(file, original)
    writeFileSync(backup, 'older-backup')
    expect(() => listBoards()).toThrow('backup differs')
    expect(readFileSync(backup, 'utf-8')).toBe('older-backup')
    expect(readFileSync(file, 'utf-8')).toBe(original)
    expect(existsSync(path.join(dir, 'kanban-boards-v2.json'))).toBe(false)
  })
})

describe('saveBoard lock round-trip on the strict default path', () => {
  it('accepts every self-contained gallery default on the strict default path', () => {
    const types = ['clock', 'note', 'counter', 'gauge', 'chart-line', 'chart-bar', 'table', 'funnel', 'analysis', 'todo', 'link', 'file', 'fb-reading', 'fb-reading-summary', 'tt-reading', 'meta-reading', 'google-report-reading', 'fb-report-reading'] as const
    const widgets = types.map((type, index) => createWidget(type, type, { x: 0, y: index * 4 }))
    const board = { ...makeBoard('gallery'), widgets }
    expect(saveBoard(board)).toEqual({ ok: true })
    expect(listBoards()[0].widgets.map(widget => widget.type)).toEqual(types)
  })

  it('saves and reloads default and cleared optional fields through the real default store', () => {
    const counter = createWidget('counter', 'Counter', { x: 0, y: 0 })
    const gauge = createWidget('gauge', 'Gauge', { x: 0, y: 4 })
    const fileWidget = createWidget('file', 'File', { x: 0, y: 8 })
    const board = { ...makeBoard('defaults'), widgets: [counter, gauge, fileWidget] }
    expect(saveBoard(board)).toEqual({ ok: true })
    expect(listBoards()[0].widgets.map(w => w.config)).toEqual([{ value: 0, label: '' }, { value: 50, label: '' }, { filePath: '' }])

    const cleared = {
      ...board, updatedAt: 3000, widgets: [
        { ...counter, config: { value: 0, label: '', source: 'manual', datasetId: '', metric: '', dimension: '', filterColumn: '', filterValue: '', requireVerifiedTtScope: false } },
        { ...gauge, config: { value: 50, label: '' } },
        { ...fileWidget, config: { filePath: '' } },
        createWidget('table', 'Table', { x: 0, y: 12 }, { source: 'dataset', datasetId: '', pageSize: 20, sortColumn: '', filterColumn: '', filterValue: '', requireVerifiedTtScope: false }),
        createWidget('analysis', 'Analysis', { x: 0, y: 16 }, { source: 'dataset', datasetId: '', metric: '', dimension: '', op: 'sum' })
      ]
    }
    expect(saveBoard(cleared, undefined, 2000)).toEqual({ ok: true })
    expect(listBoards()[0].widgets.map(w => w.config)).toEqual(cleared.widgets.map(w => w.config))
    const unsafe = { ...cleared, updatedAt: 4000, widgets: cleared.widgets.map(w => w.id === fileWidget.id ? { ...w, config: { filePath: '../private' } } : w) }
    expect(saveBoard(unsafe, undefined, 3000)).toEqual({ ok: false, error: 'invalid-board' })
    expect(listBoards()[0].updatedAt).toBe(3000)
  })

  it('lets a locked board be unlocked again', () => {
    const board = makeBoard('lock-1')
    expect(saveBoard(board)).toEqual({ ok: true })
    const locked = { ...board, locked: true, updatedAt: 3000 }
    // The default file path applies preservesInput(), which is exactly where
    // an explicit `locked: false` used to be dropped and rejected.
    expect(saveBoard(locked, undefined, 2000)).toEqual({ ok: true })
    expect(listBoards()[0].locked).toBe(true)
    const unlocked = { ...locked, locked: false, updatedAt: 4000 }
    expect(saveBoard(unlocked, undefined, 3000)).toEqual({ ok: true })
    expect(listBoards()[0].locked).toBe(false)
  })
})

describe('reorderBoards', () => {
  it('persists a new tab order without touching board content', () => {
    const a = makeBoard('A')
    const b = makeBoard('B')
    const c = makeBoard('C')
    saveBoard(a, file)
    saveBoard(b, file)
    saveBoard(c, file)
    const result = reorderBoards([c.id, a.id, b.id], file)
    expect(result.ok).toBe(true)
    expect(listBoards(file).map((board) => board.id)).toEqual([c.id, a.id, b.id])
    expect(listBoards(file).find((board) => board.id === a.id)?.name).toBe(a.name)
  })

  it('rejects stale or malformed orders — a drag can never add or drop boards', () => {
    const a = makeBoard('A')
    const b = makeBoard('B')
    saveBoard(a, file)
    saveBoard(b, file)
    expect(reorderBoards([a.id], file).ok).toBe(false)
    expect(reorderBoards([a.id, b.id, 'ghost'], file).ok).toBe(false)
    expect(reorderBoards('not-an-array', file).ok).toBe(false)
    expect(listBoards(file)).toHaveLength(2)
  })
})

describe('deleteBoard', () => {
  it('refuses to overwrite a corrupt store', () => {
    writeFileSync(file, '{not json')
    const before = readFileSync(file, 'utf-8')
    expect(deleteBoard('a', file)).toEqual({ ok: false, error: 'board-store-unreadable' })
    expect(readFileSync(file, 'utf-8')).toBe(before)
  })

  it('removes the board and keeps the rest', () => {
    saveBoard(makeBoard('a'), file)
    saveBoard(makeBoard('b'), file)
    expect(deleteBoard('a', file)).toEqual({ ok: true })
    expect(listBoards(file).map((b) => b.id)).toEqual(['b'])
  })

  it('treats deleting an absent board as an idempotent no-op', () => {
    saveBoard(makeBoard('a'), file)
    const before = readFileSync(file, 'utf-8')
    expect(deleteBoard('absent', file)).toEqual({ ok: true })
    expect(readFileSync(file, 'utf-8')).toBe(before)
  })

  it('rejects non-string ids', () => {
    const result = deleteBoard(42, file)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('invalid-board')
  })
})

describe('appendBoardNote', () => {
  it('appends to the latest persisted board without replacing concurrent widgets', () => {
    const board = makeBoard('a')
    expect(saveBoard(board, file)).toEqual({ ok: true })
    const externallyUpdated = {
      ...board,
      widgets: [...board.widgets, { ...board.widgets[0], id: 'a-w2', title: 'Already here' }]
    }
    expect(saveBoard(externallyUpdated, file)).toEqual({ ok: true })
    const result = appendBoardNote({ boardId: 'a', title: 'Assistant summary', text: 'Latest reply' }, file)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.board.widgets.map((widget) => widget.title)).toEqual(['Todo', 'Already here', 'Assistant summary'])
    expect(listBoards(file)[0].widgets).toHaveLength(3)
  })

  it('rejects append when the current board is full without changing the file', () => {
    const board = makeBoard('a')
    board.widgets = Array.from({ length: BOARD_LIMITS.maxWidgets }, (_, index) => ({
      ...board.widgets[0],
      id: `widget-${index}`
    }))
    expect(saveBoard(board, file)).toEqual({ ok: true })
    const before = readFileSync(file, 'utf-8')
    expect(appendBoardNote({ boardId: 'a', title: 'Title', text: 'Reply' }, file)).toEqual({
      ok: false,
      error: 'board-full'
    })
    expect(readFileSync(file, 'utf-8')).toBe(before)
  })
})

describe('applyBoardCards', () => {
  const PROPOSAL = JSON.stringify({
    version: 1,
    cards: [
      { type: 'metric', title: '本周花费', value: 1234, unit: 'USD', delta: -12.5, deltaLabel: '环比' },
      { type: 'list', title: '待办', items: ['暂停广告组'] },
      { type: 'note', title: '结论', text: 'ROI 上升。' }
    ]
  })

  it('rejects malformed requests before touching anything', () => {
    for (const request of [null, 'x', 42, { raw: PROPOSAL }, { boardId: 'a' }, { boardId: 'a', raw: 5 }]) {
      const result = applyBoardCards(request, { file })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error).toBe('invalid-request')
    }
  })

  it('re-parses the raw fence text and refuses an invalid proposal', () => {
    saveBoard(makeBoard('a'), file)
    const before = readFileSync(file, 'utf-8')
    const result = applyBoardCards({ boardId: 'a', raw: '{not json' }, { file })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toBe('invalid-proposal')
      expect(result.issues.length).toBeGreaterThan(0)
    }
    expect(readFileSync(file, 'utf-8')).toBe(before)
  })

  it('appends validated cards as widgets through the normal save path', () => {
    saveBoard(makeBoard('a'), file)
    const result = applyBoardCards({ boardId: 'a', raw: PROPOSAL }, { file })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.widgetIds).toHaveLength(3)
    expect(result.board.widgets.map((widget) => widget.type)).toEqual(['todo', 'counter', 'todo', 'note'])
    const counter = result.board.widgets[1]
    expect(counter.title).toBe('本周花费')
    expect(counter.config).toMatchObject({ value: 1234 })
    // Layouts of the new widgets do not overlap the existing todo widget.
    const [existing] = result.board.widgets
    for (const widget of result.board.widgets.slice(1)) {
      const overlaps =
        widget.layout.x < existing.layout.x + existing.layout.w &&
        existing.layout.x < widget.layout.x + widget.layout.w &&
        widget.layout.y < existing.layout.y + existing.layout.h &&
        existing.layout.y < widget.layout.y + widget.layout.h
      expect(overlaps).toBe(false)
    }
    // Persisted to disk and re-reads as a valid board.
    expect(listBoards(file)[0].widgets).toHaveLength(4)
  })

  it('skips unknown fields from the renderer payload — cards are rebuilt in Main', () => {
    saveBoard(makeBoard('a'), file)
    const hostile = JSON.stringify({
      version: 1,
      cards: [{ type: 'note', title: 't', text: 'x', id: 'attacker-id', layout: { x: 0, y: 0, w: 12, h: 20 }, style: 'popup' }]
    })
    const result = applyBoardCards({ boardId: 'a', raw: hostile }, { file })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const added = result.board.widgets[1]
    expect(added.id).not.toBe('attacker-id')
    expect(added.layout.w).not.toBe(12)
    expect(added.style).toBeUndefined()
  })

  it('returns not-found for an absent board', () => {
    const result = applyBoardCards({ boardId: 'ghost', raw: PROPOSAL }, { file })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('not-found')
  })

  it('refuses to read a corrupt store', () => {
    writeFileSync(file, '{not json')
    const result = applyBoardCards({ boardId: 'a', raw: PROPOSAL }, { file })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('board-store-unreadable')
  })

  it('rejects the apply when the board would overflow', () => {
    const board = makeBoard('a')
    board.widgets = Array.from({ length: BOARD_LIMITS.maxWidgets - 1 }, (_, index) => ({
      ...board.widgets[0],
      id: `widget-${index}`
    }))
    expect(saveBoard(board, file)).toEqual({ ok: true })
    const before = readFileSync(file, 'utf-8')
    const result = applyBoardCards({ boardId: 'a', raw: PROPOSAL }, { file })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('board-full')
    expect(readFileSync(file, 'utf-8')).toBe(before)
  })

  it('requires a workspace resolver when the proposal contains file cards', () => {
    saveBoard(makeBoard('a'), file)
    const raw = JSON.stringify({
      version: 1,
      cards: [{ type: 'file', title: 'chart', filePath: 'reports/a.html' }]
    })
    const result = applyBoardCards({ boardId: 'a', raw }, { file })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('no-workspace')
  })

  it('stores the resolver-canonical relative form on the file widget', () => {
    saveBoard(makeBoard('a'), file)
    const raw = JSON.stringify({
      version: 1,
      cards: [{ type: 'file', title: 'chart', filePath: 'reports\\sub\\a.html' }]
    })
    const result = applyBoardCards(
      { boardId: 'a', raw },
      { file, resolveWorkspaceFile: () => 'reports/sub/a.html' }
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const [widget] = result.board.widgets.slice(1)
    expect(widget.type).toBe('file')
    expect(widget.config).toEqual({ filePath: 'reports/sub/a.html' })
  })

  it('skips file cards that cannot be resolved inside the workspace and keeps the rest', () => {
    saveBoard(makeBoard('a'), file)
    const raw = JSON.stringify({
      version: 1,
      cards: [
        { type: 'file', title: 'outside', filePath: 'outside/secret.png' },
        { type: 'note', title: 'inside', text: 'fine' }
      ]
    })
    const result = applyBoardCards({ boardId: 'a', raw }, { file, resolveWorkspaceFile: () => null })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.board.widgets.map((widget) => widget.type)).toEqual(['todo', 'note'])
    expect(
      result.issues.some((issue) => issue.level === 'warning' && issue.message.includes('outside the authorized workspace'))
    ).toBe(true)
  })

  it('fails when every card was an out-of-workspace file card', () => {
    saveBoard(makeBoard('a'), file)
    const raw = JSON.stringify({
      version: 1,
      cards: [{ type: 'file', title: 'outside', filePath: '/etc/passwd' }]
    })
    const result = applyBoardCards({ boardId: 'a', raw }, { file, resolveWorkspaceFile: () => null })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('invalid-proposal')
  })
})

describe('reorderBoards duplicate guard', () => {
  it('rejects an order that repeats an id', () => {
    const a = makeBoard('A')
    const b = makeBoard('B')
    saveBoard(a, file)
    saveBoard(b, file)
    expect(reorderBoards([a.id, a.id, b.id], file).ok).toBe(false)
    expect(listBoards(file)).toHaveLength(2)
  })
})
