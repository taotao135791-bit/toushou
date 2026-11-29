import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'

const require_ = createRequire(import.meta.url)

it('starts Jianying only on opt-in, preserves a saved config on failed discovery, and guards existing entries', { timeout: 30_000 }, () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'toushou-jianying-card-'))
  try {
    const esbuild = createRequire(require_.resolve('vite/package.json'))('esbuild')
    esbuild.buildSync({
      stdin: { contents: fixture, resolveDir: __dirname, sourcefile: 'jianying-fixture.tsx', loader: 'tsx' },
      outfile: path.join(directory, 'fixture.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic',
      alias: { '@shared': path.resolve(__dirname, '../../shared') }, loader: { '.svg': 'dataurl', '.png': 'dataurl' }
    })
    writeFileSync(path.join(directory, 'index.html'), '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="fixture.js"></script>')
    writeFileSync(path.join(directory, 'main.cjs'), harness)
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const result = spawnSync(require_('electron'), [path.join(directory, 'main.cjs')], { env, encoding: 'utf8', timeout: 24_000 })
    expect(result.error, result.stderr).toBeUndefined()
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toContain('JIANYING_CARD_OK')
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

const harness = `
const { app, BrowserWindow } = require('electron')
const path = require('node:path')
if (process.platform === 'darwin') app.setActivationPolicy('accessory')
app.setPath('userData', path.join(__dirname, 'profile'))
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 760, height: 580, webPreferences: { backgroundThrottling: false, sandbox: true } })
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, respond) => respond({ cancel: true }))
  try {
    await win.loadFile(path.join(__dirname, 'index.html'))
    await win.webContents.executeJavaScript('window.checkJianyingCard()')
    console.log('JIANYING_CARD_OK')
    app.exit(0)
  } catch (error) { console.error(error); app.exit(1) }
}).catch(error => { console.error(error); app.exit(1) })
`

const fixture = `
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import JianyingConnectionCard, { useJianyingConnection } from './JianyingConnectionCard'
import { useAppStore } from '../store'

const preset = { name: 'jianying', transport: 'stdio', endpointMasked: 'Jianying', managed: true, enabled: true, preset: 'jianying' }
const calls = { add: [], test: [], remove: [] }
const pending = []
let entries = []
window.electronAPI = {
  platform: 'darwin',
  mcpList: async () => entries,
  mcpAdd: async (input) => { calls.add.push(input); entries = [preset]; return { ok: true, name: 'jianying' } },
  mcpTest: (name) => { calls.test.push(name); return new Promise(resolve => pending.push(resolve)) },
  mcpRemove: async (name) => { calls.remove.push(name); entries = []; return { ok: true, name } }
}
useAppStore.setState({ language: 'en' })
function Fixture() { return <JianyingConnectionCard connection={useJianyingConnection()} /> }
const root = createRoot(document.getElementById('root'))
const button = label => Array.from(document.querySelectorAll('button')).find(item => item.textContent.trim() === label)
const badge = () => document.querySelector('[role="status"]').textContent.trim()
const has = text => document.body.textContent.includes(text)
function check(condition, detail) { if (!condition) throw new Error(detail) }
async function waitFor(condition, detail) {
  for (let attempt = 0; attempt < 70; attempt++) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error(detail)
}
window.checkJianyingCard = async () => {
  flushSync(() => root.render(<Fixture key="initial" />))
  await waitFor(() => button('Add and test'), 'missing opt-in button')
  check(calls.add.length === 0 && calls.test.length === 0, 'opening the card must not start or install the connector')
  button('Add and test').click()
  button('Add and test').click()
  await waitFor(() => badge() === 'Testing tools…' && pending.length === 1, 'one probe should start after Add')
  check(JSON.stringify(calls.add) === '[{"preset":"jianying"}]' && calls.test[0] === 'jianying', 'only the fixed preset may be added and tested')
  pending.shift()({ ok: false, detail: 'Synthetic tool discovery failed.' })
  await waitFor(() => badge() === 'Error' && has('Synthetic tool discovery failed.'), 'probe failure should show the error badge and reason')
  check(has('The configuration is saved.') && !has('Start a new chat to use these tools.'), 'a saved configuration does not imply tool readiness')
  check(button('Disconnect') && calls.remove.length === 0, 'test failure must not remove the connection')
  button('Test connection').click()
  await waitFor(() => pending.length === 1, 'retry should use the saved connector')
  check(has('Synthetic tool discovery failed.'), 'the last failure remains visible while checking the retry')
  pending.shift()({ ok: true, detail: 'Synthetic tools discovered.' })
  await waitFor(() => badge() === 'Connected' && has('Synthetic tools discovered.'), 'discovery should retain the connected badge and show the test result')
  check(!has('Synthetic tool discovery failed.'), 'a successful retry must clear the previous reason')
  check(has('Start a new chat to use these tools.') && has('Jianying manages sign-in and permissions.'), 'desktop authorization remains distinct')
  button('Disconnect').click()
  await waitFor(() => badge() === 'Not connected', 'owned removal should be reflected')
  check(calls.remove.length === 1 && calls.remove[0] === 'jianying', 'unexpected removal command')
  entries = [preset]
  flushSync(() => root.render(<Fixture key="configured" />))
  await waitFor(() => badge() === 'Connected', 'an enabled saved connection uses the connected badge')
  check(calls.test.length === 2 && has('The configuration is saved.') && !has('Synthetic tools discovered.'), 'saved status must not claim tool readiness or trigger a test')
  entries = [{ ...preset, enabled: false }]
  flushSync(() => root.render(<Fixture key="disabled" />))
  await waitFor(() => badge() === 'Not connected', 'a disabled connection uses the not connected badge')
  check(!button('Test connection'), 'a disabled Jianying entry must not be started')
  entries = [{ ...preset, preset: undefined }]
  flushSync(() => root.render(<Fixture key="existing" />))
  await waitFor(() => badge() === 'Error' && document.querySelector('[role="alert"]')?.textContent.includes('A Jianying entry already exists'), 'existing same-name MCP must show its specific conflict')
  check(!button('Add and test') && !button('Test connection') && !button('Disconnect'), 'dedicated card must not act on unrelated configuration')
}
`
