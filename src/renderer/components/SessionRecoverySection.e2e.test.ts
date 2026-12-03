import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'

const require_ = createRequire(import.meta.url)

it('recovers the full filtered selection with the chosen model and opens the resulting history', { timeout: 60000 }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'toushou-recovery-ui-'))
  try {
    const esbuild = require_(require_.resolve('esbuild', { paths: [require_.resolve('vite')] }))
    esbuild.buildSync({
      entryPoints: [path.join(__dirname, 'SessionRecoverySection.fixture.tsx')],
      outfile: path.join(dir, 'fixture.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic',
      loader: { '.png': 'dataurl', '.svg': 'dataurl' }, alias: { '@shared': path.resolve(__dirname, '../../shared') }
    })
    writeFileSync(path.join(dir, 'index.html'), '<meta charset="utf-8"><main id="root"></main><script src="./fixture.js"></script>')
    writeFileSync(path.join(dir, 'harness.cjs'), `
      const { app, BrowserWindow } = require('electron')
      const path = require('node:path')
      app.setPath('userData', path.join(__dirname, 'profile'))
      app.whenReady().then(async () => {
        try {
          const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } })
          await win.loadFile(path.join(__dirname, 'index.html'))
          const result = await win.webContents.executeJavaScript('window.testRecovery()')
          process.stdout.write(JSON.stringify(result) + '\\n')
          app.exit(0)
        } catch(error) { console.error(error); app.exit(1) }
      })
    `)
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const result = spawnSync(require_('electron'), [path.join(dir, 'harness.cjs')], { encoding: 'utf8', timeout: 30000, env })
    expect(result.error).toBeUndefined()
    expect(result.status, result.stdout + result.stderr).toBe(0)
    const report = JSON.parse(result.stdout.trim().split('\n').find(line => line.startsWith('{'))!)
    expect(report).toMatchObject({
      sourceCount: 43, selectedCount: 41, skippedCopy: true, manuallyIncludedCopy: true, model: 'relay/team/chat', previewWithoutModel: true, previewTruncated: true, failedRetryEnabled: true,
      target: { uuid: 'copy-file-1', cwd: '/synthetic/default' }, globalRefresh: 1, scopedRefresh: 1
    })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
