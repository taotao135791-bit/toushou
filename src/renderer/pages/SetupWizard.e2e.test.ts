import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'

const require_ = createRequire(import.meta.url)

it('installs the fixed runtime on both platforms and keeps its About update independent', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'setup-wizard-'))
  try {
    const electron = require_('electron') as string
    const esbuild = require_(path.join(path.dirname(require_.resolve('vite/package.json')), '..', 'esbuild'))
    const postcss = require_('postcss')
    const tailwind = require_('tailwindcss')
    esbuild.buildSync({
      stdin: { contents: fixture, resolveDir: __dirname, sourcefile: 'setup-fixture.tsx', loader: 'tsx' },
      outfile: path.join(dir, 'fixture.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic',
      alias: { '@shared': path.resolve(__dirname, '../../shared') }, loader: { '.png': 'dataurl', '.svg': 'dataurl' }
    })
    const cssSource = path.resolve(__dirname, '../index.css')
    const styles = await postcss([tailwind()]).process(readFileSync(cssSource, 'utf8'), { from: cssSource })
    writeFileSync(path.join(dir, 'app.css'), styles.css)
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="app.css"><div id="root"></div><script src="fixture.js"></script>')
    const harnessFile = path.join(dir, 'harness.cjs')
    writeFileSync(harnessFile, harness)
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const result = spawnSync(electron, [harnessFile, dir], { encoding: 'utf8', timeout: 45_000, env })
    expect(result.stdout, `${result.stdout}\n${result.stderr}`).toContain('SETUP_CHECKS_PASSED')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const fixture = `
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { OMP_TARGET_VERSION } from '@shared/ompRuntime'
import SetupWizard from './SetupWizard'
import SettingsPage from './SettingsPage'
import { useAppStore } from '../store'

const root = createRoot(document.getElementById('root')!)
const clipboard = {
  command: '',
  resolve: () => {},
  reject: () => {},
  writeText(command: string) {
    clipboard.command = command
    return new Promise<void>((resolve, reject) => {
      clipboard.resolve = resolve
      clipboard.reject = () => reject(new Error('synthetic clipboard failure'))
    })
  }
}
Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard })
const install = {
  available: false,
  command: 'omp',
  version: null as string | null,
  versionOnRetry: null as string | null,
  calls: 0,
  detectArgs: [] as Array<boolean | undefined>,
  versionRetries: 0,
  probes: [] as string[],
  status: (_status: unknown) => {},
  resolve: (_ok: boolean) => {}
}
const updater = {
  checkCalls: 0,
  statusCalls: 0,
  listener: (_status: unknown) => {}
}
Object.assign(window, {
  electronAPI: {
    detectCli: async (force?: boolean) => {
      install.detectArgs.push(force)
      return { available: install.available, command: install.command }
    },
    getCapabilities: async (retryVersion?: boolean) => {
      if (retryVersion) {
        install.versionRetries++
        install.version = install.versionOnRetry ?? install.version
      }
      return { cliVersion: install.version, protocol: 1 }
    },
    getAppVersion: async () => '3.0.4',
    getStore: async () => undefined,
    memoryList: async () => ({ global: [], project: [] }),
    memoryStorageGet: async () => null,
    onUpdaterStatus: (listener: (status: unknown) => void) => {
      updater.listener = listener
      return () => { updater.listener = () => {} }
    },
    updaterGetStatus: async () => {
      updater.statusCalls++
      return { status: 'idle' }
    },
    updaterCheck: async () => {
      updater.checkCalls++
      return { status: 'none' }
    },
    onInstallStatus: (listener: (status: unknown) => void) => {
      install.status = listener
      return () => { install.status = () => {} }
    },
    installOmp: () => {
      install.calls++
      return new Promise<boolean>((resolve) => { install.resolve = resolve })
    },
    runtimeOverview: async (force: boolean) => {
      install.probes.push('overview:' + force)
      return { providers: [] }
    },
    runtimeListModels: async () => {
      install.probes.push('models')
      return []
    },
    runtimeListModelCatalog: async () => {
      install.probes.push('catalog')
      return []
    }
  },
  setupFixture: {
    clipboard,
    install,
    updater,
    buildVersion: OMP_TARGET_VERSION,
    mount(platform: string, electronPlatform?: string, language: 'en' | 'zh' = 'en') {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: platform })
      Object.assign(window.electronAPI, { platform: electronPlatform })
      document.getElementById('root')!.style.paddingLeft = ''
      useAppStore.setState({ cliAvailable: false, language, installStatus: { type: 'idle' } })
      root.render(<MemoryRouter><SetupWizard key={platform} /></MemoryRouter>)
    },
    mountAbout(available: boolean, command: string, version: string | null, language: 'en' | 'zh' = 'en', versionOnRetry: string | null = null) {
      Object.assign(install, { available, command, version, versionOnRetry, versionRetries: 0, detectArgs: [], probes: [] })
      useAppStore.setState({ language, installStatus: { type: 'idle' } })
      this.returnToAbout()
    },
    leaveAbout() {
      root.render(<div>Temporary route</div>)
    },
    returnToAbout() {
      document.getElementById('root')!.style.paddingLeft = '270px'
      root.render(<MemoryRouter><SettingsPage key={JSON.stringify([install.available, install.command, install.version])} /></MemoryRouter>)
    }
  }
})
`

const harness = `
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const path = require('node:path')
const dir = process.argv[2]
app.setPath('userData', path.join(dir, 'profile'))
app.whenReady().then(async () => {
  let win
  try {
    win = new BrowserWindow({show:false, useContentSize:true, width:900,height:600,webPreferences:{sandbox:true,contextIsolation:true,backgroundThrottling:false}})
    const wc = win.webContents
    wc.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']}, (_details, callback) => callback({cancel:true}))
    await win.loadFile(path.join(dir, 'index.html'))
    const js = source => wc.executeJavaScript(source)
    const wait = async expression => {
      const deadline = Date.now() + 5000
      while (!await js(expression)) {
        if (Date.now() > deadline) throw new Error('Timed out: ' + expression)
        await new Promise(resolve => setTimeout(resolve, 20))
      }
    }
    const hasButton = label => '[...document.querySelectorAll("button")].some(b => b.textContent.trim() === ' + JSON.stringify(label) + ')'
    const click = label => js('[...document.querySelectorAll("button")].find(b => b.textContent.trim() === ' + JSON.stringify(label) + ').click()')
    const targetVersion = await js('setupFixture.buildVersion')
    const autoInstallLabel = 'Install agent runtime ' + targetVersion

    await js('setupFixture.mount("MacIntel", "win32")')
    await wait('document.querySelector("label")?.textContent === "Run in PowerShell"')
    await click(autoInstallLabel)
    await wait('setupFixture.install.calls === 1')
    await js('setupFixture.install.status({type:"downloading",progress:48,message:"Downloading sample"})')
    await wait('document.querySelector("progress")?.value === 48')
    await js('setupFixture.install.status({type:"error",message:"Synthetic install failure"}); setupFixture.install.resolve(false)')
    await wait('document.querySelector("[role=alert]")?.textContent.includes("Could not install")')
    await js('document.querySelector("summary").click()')
    await wait('document.querySelector("details[open]")?.textContent.includes("Synthetic install failure")')
    const windowsCommand = '& ([scriptblock]::Create((irm https://omp.sh/install.ps1))) -Binary -Ref v' + targetVersion
    assert.equal(await js('document.querySelector("input").value'), windowsCommand)
    await click('Copy')
    assert.equal(await js('setupFixture.clipboard.command'), windowsCommand)
    assert.equal(await js(hasButton('Copied')), false)
    await js('setupFixture.clipboard.reject()')
    await wait('[...document.querySelectorAll("[role=alert]")].some(el => el.textContent.includes("Copy failed"))')
    assert.equal(await js(hasButton('Copied')), false)
    await click('Copy')
    await js('setupFixture.clipboard.resolve()')
    await wait(hasButton('Copied'))

    await js('setupFixture.mount("Win32", "darwin")')
    await wait('document.querySelector("label")?.textContent === "Terminal command"')
    await click('Copy')
    assert.equal(await js('setupFixture.clipboard.command'), 'curl -fsSL https://omp.sh/install | sh -s -- --binary --ref v' + targetVersion)
    await js('setupFixture.clipboard.resolve()')
    await wait(hasButton('Copied'))
    await click("I've installed it")
    await wait('setupFixture.install.detectArgs.at(-1) === true')
    await click(autoInstallLabel)
    await wait('setupFixture.install.calls === 2')
    await js('setupFixture.install.available = true; setupFixture.install.resolve(true)')
    await wait('setupFixture.install.probes.length === 3')
    assert.deepEqual((await js('setupFixture.install.probes')).sort(), ['catalog', 'models', 'overview:true'])

    const updateLabel = 'Switch to ' + targetVersion
    const about = '#settings-nav-about'
    const aboutText = text => 'document.querySelector(' + JSON.stringify(about) + ')?.textContent.includes(' + JSON.stringify(text) + ')'
    await js('setupFixture.mountAbout(false, "omp", null)')
    await wait('setupFixture.updater.statusCalls === 1')
    await wait(aboutText('Not detected'))
    await wait(hasButton('Install ' + targetVersion))
    assert.equal(await js(hasButton(updateLabel)), false)

    await js('setupFixture.mountAbout(true, "omp", null)')
    await wait('setupFixture.updater.statusCalls === 2')
    await wait(aboutText('Version unknown'))
    await wait(hasButton(updateLabel))
    assert.equal(await js('setupFixture.install.versionRetries'), 1)
    assert.equal(await js('setupFixture.install.detectArgs.includes(true)'), false)

    await js('setupFixture.leaveAbout()')
    await wait('document.body.textContent === "Temporary route"')
    await js('setupFixture.mountAbout(true, "omp", null, "en", setupFixture.buildVersion)')
    await wait(aboutText('v' + targetVersion))
    assert.equal(await js(hasButton(updateLabel)), false)
    assert.equal(await js('setupFixture.install.calls'), 2)

    await js('setupFixture.mountAbout(true, "omp", setupFixture.buildVersion)')
    await wait(aboutText('v' + targetVersion))
    assert.equal(await js(hasButton(updateLabel)), false)

    await js('setupFixture.mountAbout(true, "pi", setupFixture.buildVersion)')
    await wait(hasButton(updateLabel))
    await js('setupFixture.mountAbout(true, "omp", "18.0.0")')
    await wait(aboutText('v18.0.0'))
    await wait(hasButton(updateLabel))
    await click(updateLabel)
    await wait('setupFixture.install.calls === 3')
    await js('setupFixture.install.status({type:"installing",stage:"verifying",message:"Installing sample"})')
    await wait(aboutText('Verifying OMP ' + targetVersion))
    await js('setupFixture.install.status({type:"error",message:"Synthetic update failure"}); setupFixture.install.resolve(false)')
    await wait(aboutText('Synthetic update failure'))

    await click(updateLabel)
    await wait('setupFixture.install.calls === 4')
    await js('setupFixture.install.probes = []; setupFixture.install.version = setupFixture.buildVersion; setupFixture.install.resolve(true)')
    await wait(aboutText('v' + targetVersion))
    await wait('!(' + hasButton(updateLabel) + ')')
    assert.deepEqual((await js('setupFixture.install.probes')).sort(), ['catalog', 'models', 'overview:true'])
    assert.equal(await js('setupFixture.updater.checkCalls'), 0)
    await click('Check for updates')
    await wait('setupFixture.updater.checkCalls === 1')

    await js('setupFixture.install.available = false; setupFixture.mount("MacIntel", "win32", "zh")')
    const zhInstallLabel = '安装 Agent 运行时 ' + targetVersion
    await wait(hasButton(zhInstallLabel))
    await click(zhInstallLabel)
    await wait('setupFixture.install.calls === 5')
    await js('setupFixture.install.status({type:"downloading",progress:60,message:"Downloading OMP"})')
    await wait('document.querySelector("[role=status]")?.textContent.includes("正在下载 OMP " + setupFixture.buildVersion + " · 60%")')
    await js('setupFixture.install.status({type:"error",message:"https://example.invalid/" + "x".repeat(600)}); setupFixture.install.resolve(false)')
    await wait('document.querySelector("[role=alert]")?.textContent.includes("安装失败")')
    await js('document.querySelector("summary").click()')
    await wait('document.querySelector("details[open] summary")?.textContent === "技术详情"')
    assert.equal(await js('document.querySelector("details[open]>p").scrollWidth <= document.querySelector("details[open]>p").clientWidth + 1'), true)
    assert.equal(await js(hasButton(zhInstallLabel)), true)

    await js('setupFixture.mountAbout(true, "omp", "20.0.0", "zh")')
    const zhUpdateLabel = '切换到 ' + targetVersion
    await wait(hasButton(zhUpdateLabel))
    await click('关于')
    await wait('document.querySelector("nav button[aria-current=true]")?.textContent === "关于"')
    await click(zhUpdateLabel)
    await wait('setupFixture.install.calls === 6')
    await js('setupFixture.install.status({type:"installing",stage:"preparing",message:"Preparing OMP"})')
    await wait(aboutText('正在配置 OMP ' + targetVersion))
    assert.equal(await js('document.querySelector("#settings-nav-about [role=status]").getBoundingClientRect().right <= window.innerWidth'), true)
    await js('setupFixture.leaveAbout()')
    await wait('document.body.textContent === "Temporary route"')
    await js('setupFixture.returnToAbout()')
    await wait(aboutText('正在配置 OMP ' + targetVersion))
    await js('setupFixture.install.version = setupFixture.buildVersion; setupFixture.install.resolve(true)')
    await wait(aboutText('v' + targetVersion))
    await wait('!(' + hasButton(zhUpdateLabel) + ')')
    assert.equal(await js(aboutText('正在配置 OMP ' + targetVersion)), false)
    console.log('SETUP_CHECKS_PASSED')
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  } finally {
    win?.destroy()
    app.quit()
  }
})
`
