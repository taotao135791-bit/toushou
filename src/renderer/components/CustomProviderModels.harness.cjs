const { app, BrowserWindow, ipcMain } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const yaml = require('yaml')
const path = require('node:path')
const dir = process.argv[2]
app.setPath('userData', path.join(dir, 'profile'))

app.whenReady().then(async () => {
  let win
  try {
    const backend = require(path.join(dir, 'backend.cjs'))
    const makeModel = (id, provider = 'vendor') => ({
      id, selector: provider + '/' + id, provider, name: id, input: ['text', 'image'], api: 'openai-completions',
      baseUrl: 'https://' + provider + '.example.test/v1', contextWindow: 262144, maxTokens: 8192, reasoning: false, thinking: []
    })
    const catalog = [
      makeModel('team/photo'), makeModel('old'), makeModel('override'), makeModel('team/photo', 'other'),
      { ...makeModel('gemini-example', 'google'), api: 'google-generative-ai' },
      { ...makeModel('org/model', 'openrouter'), api: 'openrouter' },
      { ...makeModel('required-thinking', 'kimi-fixture'), reasoning: true, thinkingRequired: true, thinking: ['low', 'high'] },
      { ...makeModel('fixed-thinking', 'kimi-fixture'), reasoning: true, thinkingRequired: true, thinking: [] }
    ]
    const deps = { modelsFile: path.join(dir, 'models.yml'), modelCatalog: catalog, runner: null }
    for (const [provider, models] of [
      ['vendor', [{ id: 'old', name: 'Old', input: ['text'], contextWindow: 4096 }]],
      ['relay', [{ id: 'team/photo', name: 'Relay model', input: ['text'], contextWindow: 131072, maxTokens: 512 }, { id: 'blank', name: 'Legacy blank' }]]
    ]) {
      const spec = { id: provider, models, api: 'openai-completions', baseUrl: 'https://' + provider + '.example.test/v1',
        apiKey: 'synthetic-test-value', authNone: false, discovery: false }
      assert((await backend.saveCustomProvider(spec, { ...deps, modelCatalog: [] })).ok)
    }
    const initial = yaml.parse(fs.readFileSync(deps.modelsFile, 'utf8'))
    initial.providers.vendor.models.push({ id: 'override', name: 'Alternate endpoint', api: 'openai-completions',
      baseUrl: 'https://another.example.test/v1', input: ['text'], contextWindow: 17001 })
    fs.writeFileSync(deps.modelsFile, yaml.stringify(initial))
    ipcMain.handle('list', () => backend.listCustomProviders(deps))
    const submitted = []
    ipcMain.handle('save', (_, spec) => {
      submitted.push(spec)
      return backend.saveCustomProvider(backend.sanitizeCustomProviderSpec(spec), deps)
    })
    ipcMain.handle('set-default-model', () => ({ ok: false, error: 'catalog-model-key-required' }))
    const thinkingWrites = []
    ipcMain.handle('set-default-thinking', (_, level) => {
      thinkingWrites.push(level)
      return { ok: true }
    })
    let switched = false
    let releaseThinkingWrite
    let releaseModelRead
    const pickerBModelReady = new Promise(resolve => { releaseModelRead = resolve })
    const pickerWrites = []
    ipcMain.handle('get-picker-state', async (_, id) => {
      if (id === 'picker-b') await pickerBModelReady
      const requiredModel = catalog.find(model => model.id === id && model.thinkingRequired)
      if (requiredModel) {
        return {
          model: requiredModel, thinkingLevel: 'off',
          modelThinking: { reasoning: true, thinking: requiredModel.thinking, effortsReported: true }
        }
      }
      const reasoning = id === 'picker-a' && !switched
      const model = makeModel(reasoning ? 'reasoning' : 'plain')
      return {
        model, thinkingLevel: 'off', modelThinking: { reasoning, thinking: reasoning ? ['low', 'high'] : [], effortsReported: true }
      }
    })
    ipcMain.handle('set-picker-thinking', (_, id, level) => {
      pickerWrites.push([id, level])
      return new Promise(resolve => { releaseThinkingWrite = resolve })
    })
    fs.writeFileSync(path.join(dir, 'preload.cjs'), `
      const {contextBridge, ipcRenderer} = require('electron');
      contextBridge.exposeInMainWorld('modelSettingsCatalog', ${JSON.stringify(catalog)});
      contextBridge.exposeInMainWorld('electronAPI', {
        listMachineSkills: async () => [],
        customProvidersList: () => ipcRenderer.invoke('list'),
        customProvidersSave: spec => ipcRenderer.invoke('save', spec),
        runtimeSetDefaultModel: selector => ipcRenderer.invoke('set-default-model', selector),
        runtimeSetDefaultThinking: level => ipcRenderer.invoke('set-default-thinking', level),
        getSessionState: id => ipcRenderer.invoke('get-picker-state', id),
        setThinkingLevel: (id, level) => ipcRenderer.invoke('set-picker-thinking', id, level)
      });
    `)
    fs.writeFileSync(path.join(dir, 'index.html'), '<meta charset="utf-8"><div id="root"></div><script src="fixture.js"></script>')
    win = new BrowserWindow({ show: false, webPreferences: {
      preload: path.join(dir, 'preload.cjs'), contextIsolation: true, sandbox: true, backgroundThrottling: false
    } })
    await win.loadFile(path.join(dir, 'index.html'))
    const js = async script => {
      const result = await win.webContents.executeJavaScript(`(() => {
        try { return { ok: true, value: (${script}) }; }
        catch (error) { return { ok: false, message: String(error) }; }
      })()`)
      if (!result.ok) throw new Error(`Renderer failed to evaluate ${script}: ${result.message}`)
      return result.value
    }
    const wait = async s => {
      const deadline = Date.now() + 5000
      while (!await js('Boolean(' + s + ')')) {
        if (Date.now() >= deadline) throw Error('No match for ' + s + '\n' + await js('document.body.innerText'))
        await new Promise(r => setTimeout(r, 25))
      }
    }
    const query = css => 'document.querySelector(' + JSON.stringify(css) + ')'
    const select = label => query('select[aria-label="' + label + '"]')
    const button = label => `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})`
    const choose = (select, value) => js(`(() => {const el=${select}; el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('change',{bubbles:true}))})()`)
    const edit = (element, value) => js(`(() => {
      const el = ${element};
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', {bubbles:true}))
    })()`)
    const values = element => js(`[...${element}.options].map(o => o.value)`)
    const form = query('form[aria-label="API model configuration"]')
    const modelName = query('input[placeholder="vendor/model-name"]')
    const defaultModel = select('Default model')
    const preset = select('Add a catalog model')
    const save = button('Save configuration')
    const chooseCustom = async (showModelName = false) => {
      await choose(defaultModel, '__custom__')
      await wait(form)
      assert.equal(await js('Boolean(' + modelName + ')'), showModelName)
      assert.equal(await js('Boolean(' + query('input[list="custom-provider-ids"]') + ')'), false)
    }
    const saveAndClose = async () => {
      assert.equal(await js(save + '.disabled'), false)
      await js(save + '.click()')
      await wait('!' + form)
    }
    await wait(defaultModel + '?.value==="vendor/team/photo"')
    await wait(query('button[title=Edit]'))
    assert.deepEqual(await values(defaultModel), ['', 'vendor/team/photo', 'vendor/old', 'vendor/override', '__custom__'])
    await js(button('Save model settings') + '.click()')
    await wait(`${query('[role=alert]')}?.textContent.includes('Save an API key for this provider before using this model.')`)
    assert.deepEqual(thinkingWrites, [])
    await chooseCustom()
    await choose(preset, 'team/photo')
    await wait(query('button[aria-label="Remove team/photo"]'))
    assert.equal(await js('Boolean(' + select('Context window for team/photo') + ')'), false)
    assert.equal(await js('Boolean(' + select('Input types for team/photo') + ')'), false)
    assert.equal(await js('Boolean(' + query('button[aria-label="team/photo supports thinking"]') + ')'), false)
    assert.equal(await js(select('Input types for override') + '.value'), 'text')
    assert.equal(await js(select('Context window for override') + '.value'), '17001')
    await saveAndClose()
    const stored = id => backend.listCustomProviders(deps).providers.find(p => p.id === id)
    assert.equal(stored('vendor').models.find(m => m.id === 'override').hasCustomTransport, true)
    for (const model of stored('vendor').models.filter(m => m.id !== 'override')) {
      assert.deepEqual(model.input, ['text', 'image'])
      assert.equal(model.contextWindow, 262144)
      assert.equal(model.maxTokens, 8192)
    }
    assert.equal(stored('vendor').hasKey, true)
    const provider = 'document.querySelector("input[aria-label=Provider]").closest("div.flex.items-center").querySelector("select")'
    await choose(provider, 'relay')
    await wait(defaultModel + '.options.length===4')
    assert.deepEqual(await values(defaultModel), ['', 'relay/team/photo', 'relay/blank', '__custom__'])
    await chooseCustom()
    const legacy = select('Context window for team/photo')
    const oldBlank = select('Context window for blank')
    assert.equal(await js(legacy + '.value'), '131072')
    assert.equal(await js(oldBlank + '.value'), '')
    assert.equal(await js(save + '.disabled'), false)
    assert.equal(await js('Boolean(' + preset + ')'), false)
    assert.equal(await js(select('Input types for team/photo') + '.value'), 'text')
    const text = query('textarea')
    await js(`(() => {const el=${text};Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,el.value+'\\ncustom/new');el.dispatchEvent(new Event('input',{bubbles:true}))})()`)
    const newContext = select('Context window for custom/new')
    await wait(newContext)
    assert.equal(await js(save + '.disabled'), false)
    assert.deepEqual(await values(newContext), ['', '200000', '256000', '300000', '500000', '1000000'])
    for (const value of ['200000', '256000', '300000', '500000', '1000000']) {
      await choose(newContext, value)
      await wait(newContext + '.value===' + JSON.stringify(value))
      assert.equal(await js(save + '.disabled'), false)
    }
    await choose(select('Input types for custom/new'), 'image')
    await saveAndClose()
    // Saving closes the form before the provider list refreshes over IPC.
    await wait(`[...document.querySelectorAll('button[title="Edit"]')].some(button => {
      const summary = button.parentElement.previousElementSibling;
      return summary?.lastElementChild?.textContent === 'https://relay.example.test/v1 · 3 models';
    })`)
    await chooseCustom()
    assert.equal(await js(newContext + '.value'), '1000000')
    assert.equal(await js(legacy + '.value'), '131072')
    assert.equal(await js(oldBlank + '.value'), '')
    assert.equal(await js(select('Input types for custom/new') + '.value'), 'image')
    await choose(legacy, '')
    await saveAndClose()
    const row = stored('relay').models.find(m => m.id === 'team/photo')
    assert.equal(row.contextWindow, undefined)
    assert.equal(row.maxTokens, 512)
    await choose(provider, 'google')
    await wait(defaultModel + '.options[1]?.value==="google/gemini-example"')
    await chooseCustom()
    const api = select('API protocol')
    const address = query('input[placeholder="https://api.example.com/v1"]')
    assert.equal(await js(api + '.value'), 'google-generative-ai')
    assert.equal(await js(address + '.value'), 'https://google.example.test/v1')
    assert.equal(await js(`[...document.querySelectorAll('label input[type=checkbox]')].every(el => el.disabled)`), true)
    await edit(text, 'future-gemini')
    await wait(select('Context window for future-gemini'))
    await choose(select('Context window for future-gemini'), '500000')
    const secret = query('form[aria-label="API model configuration"] input[type=password]')
    await edit(secret, 'synthetic-gemini-key')
    await edit(address, 'https://google-relay.example.test/v1')
    await wait(save + '.disabled')
    await edit(address, 'https://google.example.test/v1')
    await wait('!' + save + '.disabled')
    await saveAndClose()
    assert.equal(stored('google').api, 'google-generative-ai')
    assert.equal(stored('google').models[0].contextWindow, 500000)

    await choose(provider, 'openrouter')
    await wait(defaultModel + '.options[1]?.value==="openrouter/org/model"')
    await choose(defaultModel, 'openrouter/org/model')
    await chooseCustom(true)
    assert.equal(await js(provider + '.value'), 'openrouter')
    assert.equal(await js(defaultModel + '.value'), 'openrouter/org/model')
    assert.equal(await js(address + '.value'), '')
    const protocolIds = await values(api)
    assert.deepEqual(protocolIds.slice(0, 3), ['openai-completions', 'openai-responses', 'anthropic-messages'])
    assert.equal(await js(api + '.selectedOptions[0]?.textContent'), 'OpenAI Chat Completions')
    const advanced = query('form[aria-label="API model configuration"] details')
    assert.equal(await js(advanced + '.open'), false)
    assert.equal(await js(save + '.disabled'), true)
    await edit(modelName, 'team/third-party/chat-model')
    await edit(address, 'https://my-gateway.example.test/api/v1')
    await choose(api, 'openai-responses')
    await edit(secret, 'synthetic-gateway-key')
    await wait('!' + save + '.disabled')
    await js(form + '.requestSubmit()')
    await wait('!' + form)
    const created = backend.listCustomProviders(deps).providers.find(p => p.baseUrl === 'https://my-gateway.example.test/api/v1')
    assert(created?.id.startsWith('relay-'))
    assert.equal(created.api, 'openai-responses')
    assert.deepEqual(created.models.map(m => m.id), ['team/third-party/chat-model'])
    assert.equal(Object.hasOwn(submitted.at(-1), 'id'), false)
    assert.equal(Object.hasOwn(submitted.at(-1).models[0], 'contextWindow'), false)
    assert.equal(Object.hasOwn(submitted.at(-1).models[0], 'input'), false)
    assert.equal(Object.hasOwn(submitted.at(-1).models[0], 'reasoning'), false)
    await wait(provider + '.querySelector(' + JSON.stringify('option[value="' + created.id + '"]') + ')')
    const relayOption = provider + '.querySelector(' + JSON.stringify('option[value="' + created.id + '"]') + ')'
    assert.match(await js(relayOption + '.textContent'), /^my-gateway\.example\.test\/api\/v1/)
    await choose(provider, created.id)
    await wait(defaultModel + '.options[1]?.value===' + JSON.stringify(created.id + '/team/third-party/chat-model'))
    const editRelayKey = `[...${defaultModel}.closest('section').querySelectorAll('button')].find(b => b.textContent.trim() === 'Edit')`
    await js(editRelayKey + '.click()')
    await wait(form)
    assert.equal(await js(secret + '.value'), '')
    assert.equal(await js(api + '.value'), 'openai-responses')
    assert.equal(await js(save + '.disabled'), false)
    await saveAndClose()
    assert.equal(stored(created.id).hasKey, true)

    await js(button('Add API model') + '.click()')
    await wait(modelName)
    await edit(modelName, 'team/vision')
    await edit(address, 'https://second-gateway.example.test/v1')
    await edit(secret, 'synthetic-second-key')
    await js(advanced + '.querySelector("summary").click()')
    await wait(advanced + '.open')
    await choose(select('Context window for team/vision'), '256000')
    await choose(select('Input types for team/vision'), 'image')
    const think = query('button[role="switch"][aria-label="team/vision supports thinking"]')
    await wait(think + '?.getAttribute("aria-checked") === "false"')
    await js(think + '.click()')
    await wait(think + '?.getAttribute("aria-checked") === "true"')
    await saveAndClose()
    const vision = backend.listCustomProviders(deps).providers.find(p => p.baseUrl === 'https://second-gateway.example.test/v1')
    assert.equal(vision.models[0].contextWindow, 256000)
    assert.deepEqual(vision.models[0].input, ['text', 'image'])
    assert.equal(vision.models[0].reasoning, true)
    const visionProvider = provider + '.querySelector(' + JSON.stringify('option[value="' + vision.id + '"]') + ')'
    await wait(visionProvider)
    await choose(provider, vision.id)
    await wait(defaultModel + '.options[1]?.value===' + JSON.stringify(vision.id + '/team/vision'))
    await js(editRelayKey + '.click()')
    await wait(think + '?.getAttribute("aria-checked") === "true"')
    await js(think + '.click()')
    await wait(think + '?.getAttribute("aria-checked") === "false"')
    await saveAndClose()
    assert.equal(stored(vision.id).models[0].reasoning, false)
    assert.equal(stored(vision.id).hasKey, true)

    const trigger = query('[data-model-thinking-toggle]')
    const choice = level => query('[data-thinking-choice="' + level + '"]')
    const effortLabel = query('[data-thinking-level-label]')
    await js('window.showThinkingPicker("picker-a")')
    await wait(trigger + '?.dataset.modelLabel === "reasoning"')
    await js(trigger + '.click()')
    await wait(choice('low'))
    await js(choice('low') + '.click()')
    await wait(effortLabel + '?.textContent === "Low"')
    await js(choice('high') + '.click()')
    await wait(effortLabel + '?.textContent === "High"')
    switched = true
    await js('window.updateThinkingPickerModel("picker-a")')
    await wait(trigger + '?.dataset.modelLabel === "plain" && !' + choice('high'))
    await wait(effortLabel + '?.textContent === "Off"')
    assert.deepEqual(pickerWrites, [['picker-a', 'low']])

    await js('window.showThinkingPicker("picker-b")')
    await wait(trigger + '?.getAttribute("aria-expanded") === "false"')
    await js(trigger + '.click()')
    await wait(choice('off') + '?.disabled === true')
    assert.equal(await js('Boolean(' + choice('high') + ')'), false)
    releaseThinkingWrite(true)
    releaseModelRead()
    await wait(trigger + '?.dataset.modelLabel === "plain" && ' + choice('off') + '?.disabled === false')
    assert.deepEqual(pickerWrites, [['picker-a', 'low']])

    await js('window.showThinkingPicker("required-thinking")')
    await wait(trigger + '?.dataset.modelLabel === "required-thinking"')
    await js(trigger + '.click()')
    await wait(choice('low') + '?.getAttribute("aria-pressed") === "true"')
    assert.equal(await js('Boolean(' + choice('off') + ')'), false)
    assert.equal(await js(effortLabel + '.textContent'), 'Low')

    await js('window.showThinkingPicker("fixed-thinking")')
    await wait(trigger + '?.dataset.modelLabel === "fixed-thinking"')
    await js(trigger + '.click()')
    await wait(choice('auto') + '?.getAttribute("aria-pressed") === "true"')
    assert.equal(await js('Boolean(' + query('input[type=range]') + ')'), false)
    assert.equal(await js('Boolean(' + choice('off') + ')'), false)
    fs.writeFileSync(path.join(dir, 'result.txt'), 'MODEL_SETTINGS_OK')
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  } finally {
    win?.destroy()
    app.exit(process.exitCode ?? 0)
  }
})
