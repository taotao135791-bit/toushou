import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const require_ = createRequire(import.meta.url)
describe('native board handoff in Electron', () => {
  it('shows only verified layouts, opens the selected saved board, and previews committed file and module documents', { timeout: 60000 }, () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'saved-board-delivery-'))
    try {
      const root = path.dirname(require_.resolve('electron/package.json'))
      const electron = process.platform === 'win32' ? path.join(root, 'dist/electron.exe') : process.platform === 'darwin' ? path.join(root, 'dist/Electron.app/Contents/MacOS/Electron') : path.join(root, 'dist/electron')
      let build: { buildSync: (opts: Record<string, unknown>) => unknown }
      try { build = require_('esbuild') } catch { build = require_(path.join(path.dirname(require_.resolve('vite/package.json')), '..', 'esbuild')) }
      build.buildSync({ entryPoints: [path.resolve(__dirname, 'savedBoardDelivery.fixture.tsx')], outfile: path.join(dir, 'fixture.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' }, alias: { '@shared': path.resolve(__dirname, '../../shared') } })
      const env: Record<string, string | undefined> = { ...process.env, TZ: 'UTC' }; delete env.ELECTRON_RUN_AS_NODE
      const run = spawnSync(electron, [path.resolve(__dirname, 'savedBoardDelivery.harness.cjs'), dir], { encoding: 'utf8', timeout: 45000, env })
      const line = run.stdout?.split('\n').find(text => text.startsWith('E2E_RESULT '))
      expect(line, run.stderr).toBeDefined()
      const result = JSON.parse(line!.slice('E2E_RESULT '.length))
      expect(result, run.stdout).not.toHaveProperty('fatal')
      expect(result.unavailable.count).toBe(1)
      expect(result.unavailable.listCalls).toBe(0)
      expect(result.unavailable.checks).toEqual([{ sessionId: 'unavailable-session', boardId: 'synthetic-board' }])
      expect(result.unavailable.layout).toEqual([])
      expect(result.ready.count).toBe(1)
      expect(result.ready.text).toContain('Verified business view')
      expect(result.ready.text).not.toContain('UNTRUSTED TOOL TITLE')
      expect(result.ready.text).toContain('Saved · 2 modules')
      expect(result.ready.text).toContain('Daily table')
      expect(result.ready.text).toContain('Account · Cost')
      expect(result.ready.text).toContain('732 events')
      expect(result.ready.layout).toEqual(['1 / span 8', '9 / span 4'])
      expect(result.ready.iframes).toBe(0)
      expect(result.ready.listCalls).toBe(0)
      expect(result.route).toBe('/boards?board=synthetic-board&widget=native-table')
      expect(result.multi).toHaveLength(4)
      expect(result.multi[0]).toContain('Verified business view')
      expect(result.multi[1]).toContain('Verified business view')
      expect(result.multi[2]).toContain('Verified rich board')
      expect(result.multi[2]).toContain('Review the saved campaign breakdown')
      expect(result.multi[3]).toContain('Verified clean workspace')
      expect(result.multi[3]).toContain('Saved · 0 modules')
      expect(result.rich).toEqual({ body: '<p>Verified Static presentation</p>', sandbox: '', count: 1 })
      expect(result.selected).toEqual({ body: '<p>Verified Saved spend</p>', sandbox: '', count: 1 })
      expect(result.queries.filter((query: { widgetId?: string }) => query.widgetId).map((query: { widgetId: string }) => query.widgetId)).toEqual(['html-view', 'module-view'])
      // Chrome 对布局做亚像素取整，两个测量值可能相差 1e-5 量级，按容差比较。
      expect(Math.abs(result.expandedPreview.height - (result.collapsedPreview.height + 280))).toBeLessThan(0.01)
      const expandedHeight = result.expandedPreview.height
      expect(result.loadingPreview).toMatchObject({ height: expandedHeight, expanded: 'true', status: 'Loading saved component…' })
      expect(result.loadingPreview.frame).toBeUndefined()
      expect(result.loadedPreview).toMatchObject({ height: expandedHeight, expanded: 'true', frame: '<p>Verified Static presentation</p>' })
      expect(result.failedPreview).toMatchObject({ height: expandedHeight, expanded: 'true', disabled: false, status: 'Preview unavailable. Open the board to view it.' })
      expect(result.failedPreview.frame).toBeUndefined()
      expect(result.collapsedFailure).toMatchObject({ height: result.collapsedPreview.height, expanded: 'false' })
      expect(result.draft.text).toContain('board ID cleared-board')
      expect(result.draft.text).toContain('Keep this draft')
      expect(result.draft.autosend).toBe(false)
      expect(result.emptyRoute).toBe('/boards?board=cleared-board')
      expect(result.picker).toEqual({ checked: 0, locked: true, focused: true, confirm: true })
      expect(result.checked).toMatchObject({ checked: 2, locked: true, confirm: false })
      expect(result.reopened).toEqual(result.picker)
      expect(result.answers).toEqual({ answers: [{ boardIds: ['daily', 'creative'] }, { cancelled: true }], open: false, focus: 'choose' })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
