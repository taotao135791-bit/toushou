import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const require_ = createRequire(import.meta.url)

describe('MCP connections in Electron', () => {
  it('separates Socialpeta from custom servers and recovers from a failed list read', { timeout: 60000 }, () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mcp-list-ui-'))
    try {
      const electronRoot = path.dirname(require_.resolve('electron/package.json'))
      const electron = process.platform === 'win32' ? path.join(electronRoot, 'dist/electron.exe') : process.platform === 'darwin' ? path.join(electronRoot, 'dist/Electron.app/Contents/MacOS/Electron') : path.join(electronRoot, 'dist/electron')
      if (!existsSync(electron)) throw new Error('Electron unavailable')
      let esbuild: { buildSync: (options: Record<string, unknown>) => unknown }
      try { esbuild = require_('esbuild') } catch { esbuild = require_(path.join(path.dirname(require_.resolve('vite/package.json')), '..', 'esbuild')) }
      esbuild.buildSync({
        stdin: { contents: fixture, resolveDir: __dirname, sourcefile: 'mcp-list-fixture.tsx', loader: 'tsx' },
        outfile: path.join(dir, 'fixture.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic',
        alias: { '@shared': path.resolve(__dirname, '../../shared') }, loader: { '.svg': 'dataurl', '.png': 'dataurl' }
      })
      const harness = path.join(dir, 'harness.cjs')
      writeFileSync(harness, harnessSource)
      const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
      const result = spawnSync(electron, [harness, dir], { encoding: 'utf8', timeout: 45000, env })
      const line = result.stdout?.split('\n').find(value => value.startsWith('E2E_RESULT '))
      expect(line, result.stderr).toBeDefined()
      const data = JSON.parse(line!.slice('E2E_RESULT '.length))
      expect(data, `${result.stdout}\n${result.stderr}`).toEqual({
        error: true, retainedWhileRetrying: true, recovered: true, ownedJianyingHidden: true,
        laterFailure: true, recoveredAgain: true, customJianyingVisible: true,
        splitViews: true, providerStatus: true, providerTest: true, providerRemove: true,
        providerAdd: true, customAdd: true, nameConflictSafe: true, providerFailedTest: true, customFailedTest: true
      })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

const fixture = `
import { createRoot } from 'react-dom/client'
import McpConnectionsSection, { SocialpetaConnectionSection } from './McpConnectionsSection'
import { useAppStore } from '../store'
const fixture: any = { calls: [], added: [], tested: [], removed: [] }
;(window as any).listFixture = fixture
;(window as any).electronAPI = {
  mcpList: () => new Promise((resolve, reject) => fixture.calls.push({resolve,reject})),
  mcpAdd: async (input: any) => {
    fixture.added.push(input)
    return {ok:true,name: input.name || 'synthetic-added'}
  },
  mcpTest: async (name: string) => {
    fixture.tested.push(name)
    const result = fixture.nextTestResult ?? {ok:true,detail:'MCP handshake passed'}
    fixture.nextTestResult = undefined
    return result
  },
  mcpRemove: async (name: string) => { fixture.removed.push(name); return {ok:true} },
  openExternalUrl: async () => true
}
useAppStore.setState({ language: 'en' })
createRoot(document.getElementById('root')!).render(<>
  {location.search && <SocialpetaConnectionSection onStatus={status => { fixture.providerStatus = status }} />}
  <McpConnectionsSection onStatus={status => { fixture.customStatus = status }} />
</>)
`

const harnessSource = `
const { app, BrowserWindow } = require('electron')
const path = require('node:path'), fs = require('node:fs')
const dir = process.argv[2]
app.setPath('userData', path.join(dir, 'profile'))
app.whenReady().then(async () => {
 let win
 try {
  fs.writeFileSync(path.join(dir,'index.html'), '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="fixture.js"></script>')
  win = new BrowserWindow({show:false,width:1024,height:700,webPreferences:{sandbox:true,contextIsolation:true,backgroundThrottling:false}})
  const wc = win.webContents
  wc.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']}, (_details, cb) => cb({cancel:true}))
  await win.loadFile(path.join(dir,'index.html'))
  const js = source => wc.executeJavaScript(source).catch(error => { throw new Error(error.message + ' while evaluating ' + source) })
  const wait = async expression => { const deadline=Date.now()+5000; while (!await js(expression)) { if (Date.now()>deadline) throw new Error('Timed out: '+expression); await new Promise(r=>setTimeout(r,20)) } }
  const click = text => js('[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==='+JSON.stringify(text)+').click()')
  await wait('window.listFixture?.calls.length===1')
  await js("window.listFixture.calls[0].reject(new Error('private-internal-detail'))")
  await wait('!!document.querySelector("[role=alert]")')
  const error = await js('document.querySelector("[role=alert]").textContent.includes("existing configuration has not been changed") && !document.body.textContent.includes("private-internal-detail")')
  await click('Retry')
  await wait('window.listFixture.calls.length===2')
  const retainedWhileRetrying = await js('!!document.querySelector("[role=alert]") && [...document.querySelectorAll("button")].some(b=>b.textContent.trim()==="Retrying…"&&b.disabled)')
  await js("window.listFixture.calls[1].resolve([{name:'synthetic-server',transport:'http',endpointMasked:'https://example.test/mcp',managed:true,enabled:true},{name:'jianying',transport:'stdio',endpointMasked:'owned-connector',managed:true,enabled:true,preset:'jianying'}])")
  await wait('document.body.textContent.includes("synthetic-server") && !document.querySelector("[role=alert]")')
  const recovered = true
  const ownedJianyingHidden = await js('!document.body.textContent.includes("jianying")')
  await click('Add server')
  await wait('window.listFixture.calls.length===3')
  await js("window.listFixture.calls[2].reject(new Error('synthetic'))")
  await wait('!!document.querySelector("[role=alert]")')
  const laterFailure = await js('!document.body.textContent.includes("synthetic-server") && document.querySelector("[role=alert]").textContent.includes("existing configuration has not been changed")')
  await click('Retry')
  await wait('window.listFixture.calls.length===4')
  await js("window.listFixture.calls[3].resolve([{name:'synthetic-server',transport:'http',endpointMasked:'https://example.test/mcp',managed:true,enabled:true},{name:'jianying',transport:'stdio',endpointMasked:'custom-connector',managed:true,enabled:true}])")
  await wait('document.body.textContent.includes("synthetic-server") && !document.querySelector("[role=alert]")')
  const customJianyingVisible = await js('document.body.textContent.includes("jianying")')

  await win.loadFile(path.join(dir,'index.html'), {query:{split:'1'}})
  await wait('window.listFixture?.calls.length===2')
  const provider = 'document.querySelector("section[aria-labelledby=socialpeta-connection-heading]")'
  const custom = 'document.querySelector("section[aria-labelledby=custom-mcp-heading]")'
  const providerServer = {name:'socialpeta_mcp',transport:'http',endpointMasked:'https://mcp.socialpeta.com/mcp/',managed:true,enabled:true}
  const otherServer = {name:'synthetic-server',transport:'http',endpointMasked:'https://example.test/mcp',managed:true,enabled:true}
  const resolveList = (index, entries) => js('window.listFixture.calls['+index+'].resolve('+JSON.stringify(entries)+')')
  const buttons = (panel, text) => '[...'+panel+'.querySelectorAll("button")].find(b=>b.textContent.trim()==='+JSON.stringify(text)+')'
  const fill = (locator, value, element) => js(
    '(() => { const field='+locator+'; Object.getOwnPropertyDescriptor('+element+'.prototype,"value").set.call(field,'+JSON.stringify(value)+');field.dispatchEvent(new Event("input",{bubbles:true})) })()'
  )

  await resolveList(0,[providerServer,otherServer])
  await resolveList(1,[providerServer,otherServer])
  await wait(provider+'.querySelector("[data-mcp-server=socialpeta_mcp]") && '+custom+'.querySelector("[data-mcp-server=synthetic-server]")')
  const splitViews = await js(
    provider+'.querySelector("h2").textContent==="Socialpeta(广大大)" && '+custom+'.querySelector("h2").textContent==="Custom MCP" && '+
    '!'+provider+'.querySelector("[data-mcp-server=synthetic-server]") && !'+custom+'.querySelector("[data-mcp-server=socialpeta_mcp]") && '+
    '!'+buttons(provider,'Paste JSON')+' && !!'+buttons(custom,'Paste JSON')+' && !!'+buttons(provider,'Get your AI token')+' && !'+buttons(custom,'Get your AI token')
  )
  const providerStatus = await js('window.listFixture.providerStatus==="connected" && window.listFixture.customStatus==="connected"')
  const providerTestButton = provider+'.querySelector('+JSON.stringify('button[title="Test connection"]')+')'
  await wait('!'+providerTestButton+'.disabled')
  await js('window.listFixture.nextTestResult={ok:false,detail:"MCP test failed: HTTP 401"}')
  await js(providerTestButton+'.click()')
  await wait('window.listFixture.providerStatus==="failed"')
  const providerFailedTest = await js(provider+'.querySelector("[role=alert]").textContent.includes("HTTP 401") && window.listFixture.customStatus==="connected"')
  await js(providerTestButton+'.click()')
  await wait('window.listFixture.providerStatus==="connected" && '+provider+'.textContent.includes("MCP handshake passed")')
  const providerTest = await js('window.listFixture.tested[0]==="socialpeta_mcp" && !'+custom+'.textContent.includes("MCP handshake passed")')
  await js(provider+'.querySelector("button[title=Remove]").click()')
  await wait('window.listFixture.calls.length===3')
  await resolveList(2,[otherServer])
  await wait('window.listFixture.providerStatus==="disconnected"')
  const providerRemove = await js('window.listFixture.removed[0]==="socialpeta_mcp" && !'+provider+'.querySelector("[data-mcp-server]")')
  await fill(provider+'.querySelector("input[type=password]")','synthetic-ai-token','HTMLInputElement')
  await wait('!'+buttons(provider,'Save token')+'.disabled')
  await js(buttons(provider,'Save token')+'.click()')
  await wait('window.listFixture.calls.length===4')
  await resolveList(3,[providerServer,otherServer])
  await wait('window.listFixture.providerStatus==="connected"')
  const providerAdd = await js('window.listFixture.added[0].name==="socialpeta_mcp" && window.listFixture.added[0].url==="https://mcp.socialpeta.com/mcp/" && window.listFixture.added[0].token==="synthetic-ai-token" && !'+provider+'.querySelector("input[type=password]").value')

  await js(buttons(custom,'Paste JSON')+'.click()')
  await wait('!!'+custom+'.querySelector("textarea")')
  await fill(custom+'.querySelector("textarea")','{"mcpServers":{"new-custom":{"type":"http","url":"https://custom.test/mcp"}}}','HTMLTextAreaElement')
  await js(buttons(custom,'Add server')+'.click()')
  await wait('window.listFixture.calls.length===5')
  const customAdd = await js('JSON.parse(window.listFixture.added[1].rawJson).mcpServers["new-custom"].url==="https://custom.test/mcp"')
  await resolveList(4,[providerServer,otherServer])
  const customTestButton = custom+'.querySelector('+JSON.stringify('button[title="Test connection"]')+')'
  await wait('!'+customTestButton+'.disabled')
  await js('window.listFixture.nextTestResult={ok:false,detail:"MCP test failed: network timeout"}')
  await js(customTestButton+'.click()')
  await wait('window.listFixture.customStatus==="failed"')
  const customFailedTest = await js(custom+'.querySelector("[role=alert]").textContent.includes("network timeout") && window.listFixture.providerStatus==="connected"')

  await win.loadFile(path.join(dir,'index.html'), {query:{split:'1'}})
  await wait('window.listFixture?.calls.length===2')
  const conflicting = {...providerServer,endpointMasked:'https://other.test/custom'}
  await resolveList(0,[conflicting])
  await resolveList(1,[conflicting])
  await wait('window.listFixture.providerStatus==="failed" && '+custom+'.querySelector("[data-mcp-server=socialpeta_mcp]")')
  const nameConflictSafe = await js(provider+'.querySelector("[role=alert]").textContent.includes("Custom MCP") && !'+provider+'.querySelector("[data-mcp-server]") && !'+buttons(provider,'Save token'))
  console.log('E2E_RESULT '+JSON.stringify({error,retainedWhileRetrying,recovered,ownedJianyingHidden,laterFailure,recoveredAgain:true,customJianyingVisible,splitViews,providerStatus,providerTest,providerRemove,providerAdd,customAdd,nameConflictSafe,providerFailedTest,customFailedTest}))
 } catch (error) { console.log('E2E_RESULT '+JSON.stringify({fatal:String(error)})); process.exitCode=1 }
 finally { win?.destroy(); app.quit() }
})
`
