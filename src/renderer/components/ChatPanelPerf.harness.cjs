const { app, BrowserWindow, Menu, screen } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const dir = process.argv[2]
app.setPath('userData', path.join(dir, 'profile'))
app.setPath('sessionData', path.join(dir, 'session'))
app.whenReady().then(async () => {
  let win
  let phase = 'initial'
  const dimensions = async () => {
    if (!win || win.isDestroyed()) return { unavailable: true }
    const native = { content: win.getContentBounds(), outer: win.getBounds(), workArea: screen.getDisplayMatching(win.getBounds()).workArea, visible: win.isVisible(), focused: win.isFocused(), webContentsFocused: win.webContents.isFocused() }
    let renderer
    try { renderer = await win.webContents.executeJavaScript(`({innerWidth,innerHeight,outerWidth,outerHeight,visibility:document.visibilityState,focused:document.hasFocus()})`) }
    catch { renderer = { unavailable: true } }
    return { native, renderer }
  }
  const deadline = setTimeout(() => { console.log('E2E_RESULT ' + JSON.stringify({ fatal: 'Harness deadline before completion', phase })); process.exitCode = 1; win?.destroy(); app.quit() }, 40000)
  try {
    Menu.setApplicationMenu(null)
    const html = path.join(dir, 'index.html')
    fs.writeFileSync(html, '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="fixture.css"></head><body style="margin:0;height:700px"><div id="root" style="height:100%"></div><script src="fixture.js"></script></body></html>')
    win = new BrowserWindow({ show: false, enableLargerThanScreen: true, width: 1024, height: 700, useContentSize: true, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } })
    const wc = win.webContents
    wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }))
    const readyToShow = new Promise(resolve => win.once('ready-to-show', resolve))
    await win.loadFile(html)
    win.show()
    // CI displays can have a smaller work area; preserve the viewport under test.
    win.setContentSize(1024, 700)
    if (process.platform === 'darwin') app.focus({ steal: true })
    win.focus()
    wc.focus()
    await Promise.race([readyToShow, new Promise((_, reject) => setTimeout(() => reject(new Error('ready-to-show timeout')), 5000))])
    const js = source => wc.executeJavaScript(source)
    const waitFor = async expression => {
      const until = Date.now() + 5000
      let result
      while (!(result = await js(expression))) {
        if (Date.now() > until) {
          const state = await js(`(() => {
            const describe = el => {
              if (!el) return null
              const css = getComputedStyle(el), r = el.getBoundingClientRect()
              const hit = document.elementFromPoint(r.left + r.width / 2,r.top + r.height / 2)
              return {html: el.outerHTML.split('>')[0].slice(0,260), text: el.tagName==='BUTTON' ? el.textContent.trim() : undefined,
                visibility:css.visibility,display:css.display,position:css.position,disabled:el.matches(':disabled'),inert:!!el.closest('[inert]'),
                offsetParent:el.offsetParent?.tagName, rect:[r.left,r.top,r.width,r.height],hit:hit?.tagName,
                hitButton:hit?.closest('button')?.textContent.trim(),expanded:el.getAttribute('aria-expanded')}
            }
            const tray=document.querySelector('.home-hero .composer-tray button[aria-haspopup=listbox]')
            return {active:describe(document.activeElement),tray:describe(tray),
              pluginButtons:[...document.querySelectorAll('button')].filter(button=>button.textContent.trim()==='Plugins').map(describe),
              input:describe(document.querySelector('input[aria-label="Search skills, connections and plugins"]')),
              portals:[...document.querySelectorAll('body > .shadow-pop')].map(describe),
              topLayer:[...document.querySelectorAll('dialog:modal, :popover-open')].map(describe),
              theme:{classes:document.documentElement.className,bodyClasses:document.body.className, heading:document.querySelector('.effort-heading') && getComputedStyle(document.querySelector('.effort-heading')).color,
                sampledLight:window.testLightEffort, forcedColors:matchMedia('(forced-colors: active)').matches},
              openButtons:[...document.querySelectorAll('button[aria-expanded=true]')].map(describe),
              focusCalls:window.menuFocusCalls?.slice(-10), events:window.composerInputEvents?.slice(-15)}
          })()`)
          throw new Error(`${phase}: timed out: ${expression}; renderer: ${JSON.stringify(state)}`)
        }
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      return result
    }
    const frame = () => js(`new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('animation-frame timeout; visible='+document.visibilityState+' focused='+document.hasFocus())),3000);requestAnimationFrame(()=>requestAnimationFrame(()=>{clearTimeout(timer);resolve(true)}))})`)
    await waitFor(`document.visibilityState==='visible' && document.hasFocus() && !!window.chatPerfFixture && innerWidth===1024 && innerHeight===700`)
    await frame()
    phase = 'open a picked image before and after an image-only send'
    const imageButton = `document.querySelector('button[aria-label^="View image"]')`
    const lightboxImage = `document.querySelector('dialog[open] img')`
    const sendTrigger = `document.querySelector('.composer-send')`
    const sendColor = `getComputedStyle(${sendTrigger}).backgroundColor`
    const mutedSend = `${sendTrigger}?.getAttribute('aria-disabled') === 'true' && ${sendColor} === 'rgb(84, 126, 158)'`
    const disabledSend = await js(`${mutedSend} && getComputedStyle(${sendTrigger}).color === 'rgb(255, 255, 255)'`)
    const viewImage = async () => {
      await waitFor(imageButton)
      await js(imageButton + '.click()')
      await waitFor(lightboxImage + '?.naturalWidth === 1')
      const src = await js(lightboxImage + '.src')
      await js(`document.querySelector('dialog[open] button[aria-label^="Close"]').click()`)
      await waitFor('!document.querySelector("dialog[open]")')
      return src
    }
    await js(`document.querySelector('button[aria-label="Add content"]').click()`)
    await js("[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Attach file').click()")
    await waitFor(`${sendColor} === 'rgb(0, 118, 204)'`)
    const enabledSend = await js(`getComputedStyle(${sendTrigger}).color === 'rgb(255, 255, 255)'`)
    const stagedImage = await viewImage()
    await js(`document.querySelector('button[aria-label="Send"]').click()`)
    await waitFor('window.chatPerfFixture.sentImages.length === 1')
    const deliveredImage = await viewImage()
    if (stagedImage !== deliveredImage || !await js('window.chatPerfFixture.sentImages[0].data === ' + JSON.stringify(stagedImage.split(',')[1]))) {
      throw new Error('The preview and dispatched image bytes differ')
    }
    phase = 'chat footer and context compaction'
    await js('window.chatPerfFixture.finishTurn()')
    await waitFor(mutedSend)
    const usageButton = `document.querySelector('button[aria-label="Context usage and compaction"]')`
    const usageDialog = `document.querySelector('[role="dialog"][aria-label="Context usage and compaction"]')`
    await waitFor(`${usageButton}?.textContent.trim() === '358.5k tokens'`)
    const bottomGap = await js(`innerHeight - ${usageButton}.getBoundingClientRect().bottom`)
    if (bottomGap < 0 || bottomGap > 10) throw new Error('Chat footer did not use bottom space: ' + bottomGap)
    await js(`${usageButton}.click()`)
    await waitFor(`${usageDialog}?.textContent.includes('60% · 120k / 200k tokens')`)
    const progress = `document.querySelector('[data-chat-turn] [role=status][data-compaction-status="running"]')`
    async function checkCompactionInTranscript(finish) {
      await waitFor(`${progress}?.textContent.includes('Compacting') && ${progress}.getBoundingClientRect().height > 0`)
      await js(`window.testCompactionRow = ${progress}; window.chatPerfFixture.${finish}()`)
      await waitFor(`window.testCompactionRow.isConnected && window.testCompactionRow.dataset.compactionStatus === 'compacted' && window.testCompactionRow.textContent.includes('context compacted') && !${progress}`)
    }
    await js(`${usageDialog}.querySelector('button').click()`)
    await checkCompactionInTranscript('finishManualCompact')
    await waitFor(`window.chatPerfFixture.compactCalls === 1 && ${usageDialog}?.textContent.includes('<1%')`)
    await js(`${usageButton}.click()`)
    await js("document.querySelector('textarea').focus()")
    await wc.insertText('/compact')
    await waitFor("[...document.querySelectorAll('button')].some(b => b.textContent.includes('/compact') && b.textContent.includes('<1%'))")
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
    await checkCompactionInTranscript('finishManualCompact')
    await waitFor("window.chatPerfFixture.compactCalls === 2 && document.querySelector('textarea').value === ''")
    await js('window.chatPerfFixture.startAutoCompact()')
    await checkCompactionInTranscript('finishAutoCompact')
    await js('window.chatPerfFixture.finishImageTest()')
    await frame()
    phase = 'send attachment-only messages and keep the draft on failure'
    const composerField = `document.querySelector('.chat-composer textarea')`
    const removeAttachment = `document.querySelector('.chat-composer [aria-label="Remove attachment"]')`
    const sendAttachment = `document.querySelector('.chat-composer [aria-label="Send"]')`
    const sendDisabled = `${sendAttachment}?.getAttribute('aria-disabled') === 'true'`
    const dropAttachment = async name => {
      await js(`(() => {
        const transfer = new DataTransfer()
        transfer.items.add(new File(['synthetic'], ${JSON.stringify(name)}))
        ${composerField}.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
      })()`)
      await waitFor(`!!${removeAttachment} && ${composerField}.value === ''`)
    }
    await dropAttachment('report final.pdf')
    if (await js(sendDisabled)) throw new Error('A staged file should enable Send with an empty input')
    await js(`${removeAttachment}.click()`)
    await waitFor(sendDisabled)
    await dropAttachment('report final.pdf')
    await js(`window.chatPerfFixture.failNextSend = true; ${sendAttachment}.click()`)
    await waitFor(`window.chatPerfFixture.sentText === '@/synthetic/current/report final.pdf' && !!${removeAttachment} && !(${sendDisabled})`)
    await js(`window.chatPerfFixture.sentText = ''; ${composerField}.focus()`)
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
    await waitFor(`window.chatPerfFixture.sentText === '@/synthetic/current/report final.pdf' && !${removeAttachment}`)
    phase = 'steer and queue attachment-only messages during a reply'
    await dropAttachment('supplement.xlsx')
    await js(`document.querySelector('.chat-composer [aria-label="Steer now"]').click()`)
    await waitFor(`window.chatPerfFixture.steeredText === '@/synthetic/current/supplement.xlsx' && !${removeAttachment}`)
    await dropAttachment('next.csv')
    await js(`document.querySelector('.chat-composer [aria-label^="Queue ·"]').click()`)
    await waitFor(`!!document.querySelector('.chat-composer [title="@/synthetic/current/next.csv"]') && !${removeAttachment}`)
    await js('window.chatPerfFixture.finishTurnAndDrainQueue()')
    await waitFor(`window.chatPerfFixture.sentText === '@/synthetic/current/next.csv' && !document.querySelector('.chat-composer [title="@/synthetic/current/next.csv"]')`)
    await js('window.chatPerfFixture.finishImageTest()')
    await frame()
    phase = 'DeepSeek session thinking selector'
    const modelTrigger = `document.querySelector('[data-model-thinking-toggle]')`
    const thinkingTrigger = modelTrigger
    const thinkingMenu = `document.querySelector('[data-thinking-menu]')`
    await waitFor(`${modelTrigger}?.dataset.modelLabel === 'DeepSeek-V4.1-Flash' && ${thinkingTrigger}?.dataset.effortLabel === 'Auto' && document.querySelectorAll('[data-model-thinking-toggle]').length === 1`)
    const showThinkingMenu = async () => {
      // 合并调整器：选完模型后弹窗保持打开（继续调强度）——仅在未打开时点击。
      await js(`(() => { const b = ${thinkingTrigger}; if (b.getAttribute('aria-expanded') !== 'true') b.click() })()`)
      await waitFor(`!!(${thinkingMenu})`)
    }
    const thinkingLabels = () => js(`[...(${thinkingMenu}).querySelectorAll('[data-thinking-choice]')].map(button => button.textContent.trim())`)
    const chooseThinking = async label => {
      await js(`[...(${thinkingMenu}).querySelectorAll('[data-thinking-choice]')].find(button => button.textContent.trim() === ${JSON.stringify(label)})?.click()`)
      await waitFor(`${thinkingTrigger}.dataset.effortLabel === ${JSON.stringify(label)}`)
    }
    phase = 'composer toolbar colors and interaction shadows'
    const permissionTrigger = `document.querySelector('button[aria-label="Permissions"]')`
    const shadow = trigger => `getComputedStyle(${trigger}).boxShadow`
    const clearBackground = trigger => `getComputedStyle(${trigger}).backgroundColor === 'rgba(0, 0, 0, 0)'`
    wc.sendInputEvent({ type: 'mouseMove', x: 20, y: 100 })
    const flatAtRest = await js(`${shadow(permissionTrigger)} === 'none' && ${shadow(modelTrigger)} === 'none' &&
      ${clearBackground(permissionTrigger)} && ${clearBackground(modelTrigger)} && ${clearBackground(modelTrigger + '.parentElement')}`)
    const fullAccessRed = await js(`${permissionTrigger}.textContent.trim() === 'Full access' &&
      getComputedStyle(${permissionTrigger}.querySelector('span')).color === 'rgb(156, 56, 24)'`)
    const solidBolt = await js(`${modelTrigger}.querySelector('svg').getAttribute('fill') === 'currentColor'`)
    const blackModelName = await js(`getComputedStyle(${modelTrigger}.querySelector('.truncate')).color === 'rgb(27, 31, 34)'`)
    for (const trigger of [permissionTrigger, modelTrigger]) {
      const point = await js(`(() => { const { left, width, top, height } = ${trigger}.getBoundingClientRect()
        return { x: Math.round(left + width / 2), y: Math.round(top + height / 2) } })()`)
      wc.sendInputEvent({ type: 'mouseMove', ...point })
      await waitFor(`${trigger}.matches(':hover') && ${shadow(trigger)} !== 'none'`)
      wc.sendInputEvent({ type: 'mouseMove', x: 20, y: 100 })
      await waitFor(`${shadow(trigger)} === 'none'`)
      await js(`${trigger}.click()`)
      await waitFor(`${trigger}.getAttribute('aria-expanded') === 'true' && ${shadow(trigger)} !== 'none'`)
      await js(`${trigger}.click()`)
      await waitFor(`${trigger}.getAttribute('aria-expanded') === 'false'`)
    }
    const effortColor = `getComputedStyle(${modelTrigger}.querySelector('[data-model-thinking-effort]')).color`
    const checkGrayEffort = async () => {
      const colors = await js(`(() => {
        const trigger = ${modelTrigger}
        const probe = document.createElement('span')
        probe.style.cssText = 'color: rgb(var(--text-faint) / 1); display: none'
        trigger.append(probe)
        const expected = getComputedStyle(probe).color
        probe.remove()
        return { level: trigger.dataset.effortLabel, actual: ${effortColor}, expected }
      })()`)
      if (colors.actual !== colors.expected) console.log('TOOLBAR_EFFORT_COLORS ' + JSON.stringify(colors))
      return colors.actual === colors.expected
    }
    const toolbarAppearance = { flatAtRest, fullAccessRed, solidBolt, blackModelName, disabledSend, enabledSend }
    phase = 'DeepSeek session thinking selector'
    await showThinkingMenu()
    const deepSeekThinking = await thinkingLabels()
    // 合并调整器：弹窗含模型列表+强度区，更高；矮窗口下允许覆盖触发行，
    // 只要求完整落在视口内（MenuPortal 的 maxHeight 会裁剪并内部滚动）。
    const menuPlacement = await js(`(() => {
      const m = (${thinkingMenu}).closest('body > div').getBoundingClientRect()
      return { within: m.top >= 0 && m.bottom <= innerHeight && m.left >= 0 && m.right <= innerWidth, height: Math.round(m.height) }
    })()`)
    const chatMenuWithinViewport = menuPlacement.within
    const slider = `(${thinkingMenu}).querySelector('input[type="range"]')`
    const checkMenu = () => waitFor(`!!(${thinkingMenu}) && ${thinkingTrigger}.getAttribute('aria-expanded') === 'true'`)
    const dismissWithKey = async () => {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await waitFor(`!(${thinkingMenu})`)
    }
    const narrowWidth = 540
    win.setContentSize(narrowWidth, 700)
    await waitFor(`innerWidth === ${narrowWidth}`)
    await frame()
    // 合并调整器：弹窗锚定模型药丸（左对齐），窄窗下不得溢出视口。
    const narrowMenuPosition = `(() => {
      const rect = (${thinkingMenu}).parentElement.getBoundingClientRect()
      const trigger = document.querySelector('[data-model-thinking-toggle]').getBoundingClientRect()
      return rect.left >= 8 && rect.right <= innerWidth - 8 && rect.left <= trigger.left + 1
    })()`
    await waitFor(narrowMenuPosition)
    const insetMenu = await js(narrowMenuPosition)
    win.setContentSize(1024, 700)
    await waitFor('innerWidth === 1024')
    await frame()
    const themeColor = `getComputedStyle((${thinkingMenu}).querySelector('.effort-heading')).color`
    await js("document.documentElement.classList.remove('dark')")
    await frame()
    const lightEffort = await js(`window.testLightEffort = ${themeColor}`)
    await js("document.documentElement.classList.add('dark')")
    await waitFor(`${themeColor} !== ${JSON.stringify(lightEffort)}`)
    const darkEffort = await js(themeColor)
    await js("document.documentElement.classList.remove('dark')")
    const fill = `(${thinkingMenu}).querySelector('.effort-fill')`
    const palette = () => js(`[getComputedStyle(${fill}).backgroundImage, ${themeColor}]`)
    // The purple overlay inside the fill fades in with the effort position.
    const morphAt = () => js(`Number(getComputedStyle((${fill}).querySelector('.effort-peak-fill')).opacity)`)
    if (process.platform === 'darwin') app.focus({ steal: true })
    win.focus()
    wc.focus()
    wc.debugger.attach('1.3')
    const setMotionPreference = value => wc.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value }]
    })
    await setMotionPreference('no-preference')
    // Sample two points in the same cycle. A fixed wall-clock delay can
    // cross a tile boundary or span a throttled compositor frame on CI.
    const particlesMoveLeft = async () => {
      await waitFor(`getComputedStyle(${fill}, '::before').animationName === 'effort-drift'`)
      return js(`(async () => {
        const railFill = ${fill}
        const read = () => getComputedStyle(railFill, '::before')
        const animation = railFill.getAnimations({ subtree: true }).find(candidate =>
          candidate.animationName === 'effort-drift' && candidate.effect?.pseudoElement === '::before')
        if (!animation || !read().backgroundImage.includes('radial-gradient')) return false
        await animation.ready
        if (animation.playState !== 'running') return false
        const savedTime = animation.currentTime
        const duration = animation.effect.getComputedTiming().duration
        const atTime = async time => {
          animation.currentTime = time
          await new Promise(requestAnimationFrame)
          return new DOMMatrix(read().transform).m41
        }
        try {
          animation.pause()
          await animation.ready
          const start = await atTime(duration / 4)
          return await atTime(duration / 2) < start
        } finally {
          animation.currentTime = savedTime
          animation.play()
        }
      })()`)
    }
    const dragSamples = []
    const drag = async (start, end, label) => {
      const rect = await js(`(${slider}).getBoundingClientRect().toJSON()`)
      const x = fraction => Math.round(rect.left + 13 + (rect.width - 26) * fraction)
      const y = Math.round(rect.top + rect.height / 2)
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: x(start), y, button: 'left', buttons: 1, clickCount: 1 })
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x(end), y, button: 'left', buttons: 1 })
      await waitFor(`document.querySelector('[data-thinking-level-label]').textContent === ${JSON.stringify(label)}`)
      dragSamples.push(await js(`(() => {
        const thumb = document.querySelector('.effort-thumb-live')
        const rect = thumb.getBoundingClientRect()
        const input = ${slider}
        const heading = document.querySelector('[data-thinking-level-label]')
        return {
          round: Math.abs(rect.width - rect.height) < 0.1,
          levelOnly: heading.textContent === input.getAttribute('aria-valuetext'),
          railClips: getComputedStyle(document.querySelector('.effort-rail')).overflow === 'hidden',
          particlesOnRailOnly: !!document.querySelector('.effort-rail .effort-fill') &&
            !document.querySelector('.effort-burst')
        }
      })()`))
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x(end), y, button: 'left', buttons: 0, clickCount: 1 })
      await waitFor(`${thinkingTrigger}.dataset.effortLabel === ${JSON.stringify(label)}`)
      await checkMenu()
    }
    await drag(0, 1 / 3, 'Low')
    toolbarAppearance.lowEffortGray = await checkGrayEffort()
    const lowPalette = await palette()
    const lowMorph = await morphAt()
    const blueDrifts = await particlesMoveLeft()
    await drag(1 / 3, 2 / 3, 'High')
    toolbarAppearance.highEffortGray = await checkGrayEffort()
    const highPalette = await palette()
    const highMorph = await morphAt()
    await js(`(${slider}).focus()`)
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'End' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'End' })
    await waitFor(`${thinkingTrigger}.dataset.effortLabel === 'Max'`)
    await checkMenu()
    toolbarAppearance.maxEffortPurple = await js(`${effortColor} === 'rgb(136, 65, 233)'`)
    const peakPalette = await palette()
    const peakDrifts = await particlesMoveLeft()
    await setMotionPreference('reduce')
    await waitFor(`getComputedStyle(${fill}, '::before').animationName === 'none' && getComputedStyle((${fill}).querySelector('.effort-glow')).animationName === 'none'`)
    await setMotionPreference('no-preference')
    await chooseThinking('Off')
    await checkMenu()
    const idleDrifts = await particlesMoveLeft()
    wc.debugger.detach()
    await dismissWithKey()
    const hiddenAuto = await js(`!document.querySelector('button[aria-label="Set thinking level automatically"]')`)
    const effortInteraction = {
      insetMenu, themed: lightEffort !== darkEffort, hiddenAuto, blueDrifts, peakDrifts, idleDrifts,
      sharedBluePalette: lowPalette[0] === highPalette[0],
      ordinaryInkStaysBlue: lowPalette[1] === highPalette[1],
      violetOnlyAtPeak: lowMorph === 0 && highMorph === 0,
      alwaysRound: dragSamples.every(sample => sample.round),
      levelOnly: dragSamples.every(sample => sample.levelOnly),
      particlesOnRailOnly: dragSamples.every(sample => sample.railClips && sample.particlesOnRailOnly),
      distinctPeakPalette: lowPalette.every((value, index) => value !== peakPalette[index])
    }
    phase = 'switch model thinking capabilities'
    const chooseModel = async name => {
      await showThinkingMenu()
      await js(`document.querySelector('[data-open-model-list]').click()`)
      await waitFor(`document.querySelector('[data-model-list]') && !(${thinkingMenu})`)
      const option = `[...document.querySelectorAll('[data-model-option]')].find(button => button.firstElementChild?.firstElementChild?.textContent === ${JSON.stringify(name)})`
      await waitFor(`!!(${option})`)
      await js(`(${option}).click()`)
      await waitFor(`${modelTrigger}.dataset.modelLabel === ${JSON.stringify(name)} && !!(${thinkingMenu})`)
      await frame()
    }
    await chooseModel('Synthetic budget model')
    await showThinkingMenu()
    const mediumOnlyThinking = await thinkingLabels()
    await chooseThinking('Medium')
    await js(`document.querySelector('button[aria-label="Set thinking level automatically"]').click()`)
    await waitFor(`${thinkingTrigger}.dataset.effortLabel === 'Auto'`)
    await checkMenu()
    // A visible point in the editor is a real outside click. (4, 4) falls
    // in native window chrome on Windows and never reaches the DOM there.
    const closeFromEditor = async () => {
      const editor = `document.querySelector('textarea')`
      const point = await js(`(() => {
        const field = ${editor}, rect = field.getBoundingClientRect()
        for (const fraction of [0.1, 0.5, 0.9]) {
          const x = Math.round(rect.left + rect.width * fraction), y = Math.round(rect.top + rect.height / 2)
          if (document.elementFromPoint(x, y) === field) return { x, y }
        }
        throw new Error('No visible editor point outside the thinking menu')
      })()`)
      wc.sendInputEvent({ type: 'mouseMove', ...point })
      wc.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 })
      wc.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 })
      await waitFor(`!(${thinkingMenu}) && document.activeElement === ${editor}`)
    }
    await closeFromEditor()
    win.setContentSize(narrowWidth, 700)
    await waitFor(`innerWidth === ${narrowWidth}`)
    await showThinkingMenu()
    await waitFor(narrowMenuPosition)
    await closeFromEditor()
    win.setContentSize(1024, 700)
    await waitFor('innerWidth === 1024')
    await chooseModel('Synthetic plain model')
    await showThinkingMenu()
    const plainThinking = await thinkingLabels()
    await js(`${thinkingTrigger}.click()`)
    await frame()
    const thinkingSelections = await js('window.chatPerfFixture.thinkingSelections')
    phase = 'background metadata frames'
    await js('window.chatPerfFixture.reset()')
    await js(`Promise.race([window.chatPerfFixture.updateBackground(),new Promise((_,reject)=>setTimeout(()=>reject(new Error('background frame sequence timeout; visible='+document.visibilityState+' focused='+document.hasFocus())),15000))])`)
    await frame()
    const background = await js(`({commits:window.chatPerfFixture.commits,renderMs:window.chatPerfFixture.renderMs,updates:window.chatPerfFixture.backgroundUpdates,visible:document.visibilityState,header:document.querySelector('header').textContent})`)
    phase = 'current conversation updates'
    await js('window.chatPerfFixture.renameCurrent()'); await frame()
    const renamed = await js(`({commits:window.chatPerfFixture.commits,title:document.querySelector('header').textContent.includes('Renamed current conversation')})`)
    await js('window.chatPerfFixture.updateCurrentStatus()'); await frame()
    const status = await js('window.chatPerfFixture.commits')
    await js('window.chatPerfFixture.updatePermission()'); await frame()
    const permission = await js(`document.querySelector('[aria-label="Permissions"]').disabled`)
    await js('window.chatPerfFixture.addMessage();window.chatPerfFixture.showError()'); await frame()
    const content = await js(`({message:document.body.textContent.includes('Synthetic current message'),error:document.querySelector('header [role=alert]')?.textContent})`)
    await js('window.chatPerfFixture.showStopError()'); await frame()
    const busyError = await js(`document.querySelector('header [role=alert]')?.textContent`)
    phase = 'restored and active reasoning'
    await js('window.chatPerfFixture.showRestoredThinking()'); await frame()
    const restoredThinking = await js(`({timers:window.chatPerfFixture.thinkingTimerCount(),message:document.body.textContent.includes('Restored response 39')})`)
    await js('window.chatPerfFixture.streamThinking()'); await frame()
    const activeThinking = await js('window.chatPerfFixture.thinkingTimerCount()')
    await js('window.chatPerfFixture.interruptThinking()'); await frame()
    const interruptedThinking = await js('window.chatPerfFixture.thinkingTimerCount()')
    phase = 'live board reasoning holds its height while streaming'
    const streamTurn = 'document.querySelector(\'[data-chat-turn="board-stream-question"]\')'
    const streamProcess = `${streamTurn}?.querySelector('section[aria-label="Turn activity"]')`
    const layout = () => js(`(() => {
      const turn = ${streamTurn};
      const reasoning = turn.querySelector('pre');
      const composer = document.querySelector('.chat-composer').getBoundingClientRect();
      let viewport = turn.parentElement;
      while (getComputedStyle(viewport).overflowY !== 'auto') viewport = viewport.parentElement;
      return {reasoningHeight:reasoning?.offsetHeight ?? 0, scrollHeight:viewport.scrollHeight,
        bottom:viewport.scrollHeight-viewport.clientHeight-viewport.scrollTop, composerTop:composer.top, composerHeight:composer.height};
    })()`)
    await js('window.chatPerfFixture.startBoardStream()')
    await waitFor(`${streamTurn}?.querySelector('pre')?.textContent.includes('Synthetic board reasoning begins')`)
    await frame()
    // The earlier history-replacement scenario may leave the viewport at a saved offset.
    // Start the stream-growth check in bottom-follow mode using the actual chat control.
    await js(`document.querySelector('button[aria-label="Jump to latest"]')?.click()`)
    await frame()
    const shortReasoning = await layout()
    await js('window.chatPerfFixture.growBoardThinking()')
    await waitFor(`${streamTurn}?.querySelector('pre')?.textContent.includes('Synthetic board reasoning line 24')`)
    await frame()
    const longReasoning = await layout()
    phase = 'interleaved board tool and manual reasoning'
    await js('window.chatPerfFixture.startBoardTool()')
    await waitFor(`!!(${streamProcess})`)
    await js(`(${streamProcess}).querySelector('button').click()`)
    await waitFor(`(${streamProcess}).querySelector('button').getAttribute('aria-expanded')==='true'`)
    await js('window.chatPerfFixture.continueBoardThinking()')
    const followUpButton = `[...(${streamProcess}).querySelectorAll('button')].filter(button=>button.textContent.trim().startsWith('Thinking')).at(-1)`
    await waitFor(`(${streamProcess}).querySelectorAll('[data-message-id]').length===3`)
    await js('new Promise(resolve=>setTimeout(resolve,1150))')
    await frame()
    const processAutoOpened = await js(`[...(${streamProcess}).querySelectorAll('pre')].some(pre=>pre.textContent.includes('Synthetic follow-up reasoning'))`)
    const collapsedReasoning = await layout()
    await js(`(${followUpButton}).click()`)
    await waitFor(`[...(${streamProcess}).querySelectorAll('pre')].some(pre=>pre.textContent.includes('Synthetic follow-up reasoning'))`)
    const processManuallyOpened = await js(`(${followUpButton}).getAttribute('aria-expanded')==='true'`)
    phase = 'intermediate punctuation remains in board activity'
    await js('window.chatPerfFixture.showBoardPunctuation()')
    await frame()
    const punctuation = await js(`(() => {
      const turn = ${streamTurn};
      const process = ${streamProcess};
      return {inProcess:[...process.querySelectorAll('p')].some(item=>item.textContent.trim()==='.'),
        separate:[...turn.querySelectorAll(':scope > [data-message-id] p')].some(item=>item.textContent.trim()==='.'),
        boardAction: [...turn.querySelectorAll('button')].some(button=>button.title==='Add to board')};
    })()`)
    const afterPunctuation = await layout()
    await js('window.chatPerfFixture.endBoardStream()')
    await frame()
    phase = 'inline turn activity order and keyboard disclosure'
    const activityTurn = 'document.querySelector(\'[data-chat-turn="activity-summary-question"]\')'
    const activityRows = `[...(${activityTurn}?.querySelectorAll('[data-turn-activity-row]') ?? [])]`
    const activityButton = `${activityRows}[0]`
    const activitySnapshot = () => js(`(() => {
      const turn = ${activityTurn}, rows = ${activityRows};
      const paragraphs = [...turn.querySelectorAll('.assistant-reply p')];
      const intro = paragraphs.find(p => p.textContent.includes('I will inspect the synthetic board first.'));
      const middle = paragraphs.find(p => p.textContent.includes('The sample data is ready.'));
      const final = paragraphs.find(p => p.textContent.includes('The synthetic board is refreshed.'));
      const before = (first, second) => Boolean(first && second && (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING));
      const hasActions = paragraph => Boolean(paragraph?.closest('.assistant-reply').querySelector('button[aria-label="Copy"]'));
      return {
        order: before(intro, rows[0]) && before(rows[0], middle) && before(middle, rows[1]) && (!final || before(rows[1], final)),
        showsFailure: rows[0]?.textContent.includes('Read file') && /failed/i.test(rows[0].textContent),
        showsRunning: rows[1]?.textContent.includes('Refresh board data') && /in progress/i.test(rows[1].textContent),
        showsCompletion: rows[1]?.textContent.includes('Refresh board data') && /completed/i.test(rows[1].textContent),
        expanded: rows.map(row => row.getAttribute('aria-expanded') === 'true'),
        details: rows.map(row => document.getElementById(row.getAttribute('aria-controls'))?.querySelectorAll('button[aria-expanded]').length ?? 0),
        hidesPrivateData: !/hidden-argument|diagnostic details/.test(turn.textContent),
        noStackedSummary: !turn.querySelector('[data-turn-activity-summary]'),
        intermediateActions: hasActions(intro) || hasActions(middle),
        finalActions: hasActions(final)
      };
    })()`)
    await js('window.chatPerfFixture.startActivitySummaryTurn()')
    await waitFor(`${activityRows}.length === 2 && /in progress/i.test(${activityRows}[1].textContent)`)
    const runningActivity = await activitySnapshot()
    await js('window.chatPerfFixture.finishActivitySummaryTurn()')
    await waitFor(`${activityTurn}.textContent.includes('The synthetic board is refreshed.') && /completed/i.test(${activityRows}[1].textContent)`)
    const finishedActivity = await activitySnapshot()
    if (process.platform === 'darwin') app.focus({ steal: true })
    win.focus()
    wc.focus()
    await js(`${activityButton}.focus({preventScroll:true})`)
    const pressEnter = () => {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
      wc.sendInputEvent({ type: 'char', keyCode: '\r' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
    }
    pressEnter()
    await waitFor(`${activityButton}.getAttribute('aria-expanded') === 'true'`)
    const openedActivity = await activitySnapshot()
    const keyboardFocus = await js(`document.activeElement === ${activityButton}`)
    pressEnter()
    await waitFor(`${activityButton}.getAttribute('aria-expanded') === 'false'`)
    const closedActivity = await activitySnapshot()
    const inlineActivity = { runningActivity, finishedActivity, openedActivity, keyboardFocus, closedActivity }
    phase = 'execution updates with no worker or closed activity'
    const probeActivity = "document.querySelector('#projection-probe-activity')"
    const probeCounters = () => js(`({
      activity: window.chatPerfFixture.activityCommits, messages: window.chatPerfFixture.messageListCommits
    })`)
    const projectionFrames = 10
    await js('window.chatPerfFixture.startProjectionProbe()')
    await frame()
    await js('window.chatPerfFixture.resetProjectionCounters()')
    await js(`window.chatPerfFixture.streamProbeMessages('Main only', ${projectionFrames})`)
    await frame()
    const noAgent = { ...(await probeCounters()), empty: await js(`!${probeActivity}.querySelector('section')`) }
    await js('window.chatPerfFixture.startProbeAgent()')
    await waitFor(`${probeActivity}.querySelector('button')?.getAttribute('aria-expanded')==='false'`)
    await js('window.chatPerfFixture.resetProjectionCounters()')
    await js(`window.chatPerfFixture.streamProbeMessages('Closed pane', ${projectionFrames})`)
    await frame()
    const closedAgent = { ...(await probeCounters()), countVisible: await js(`${probeActivity}.textContent.includes('1 agents')`) }
    phase = 'open execution activity and elapsed turn remain live'
    await js(`${probeActivity}.querySelector('button').click()`)
    await waitFor(`${probeActivity}.textContent.includes('Closed pane ${projectionFrames - 1}')`)
    await js('window.chatPerfFixture.resetProjectionCounters()')
    await js("window.chatPerfFixture.streamProbeMessages('Open pane', 1)")
    await waitFor(`${probeActivity}.textContent.includes('Open pane 0')`)
    const openAgent = { ...(await probeCounters()), workerVisible: await js(`${probeActivity}.textContent.includes('Probe worker')`) }
    await js('window.chatPerfFixture.endProjectionProbe()')
    await waitFor("document.querySelector('#projection-probe-messages').textContent.includes('2.5s')")
    const completedElapsed = true
    phase = 'default save folder recovery on home'
    await js('window.chatPerfFixture.showUnavailableDefault()')
    await waitFor(`!!document.querySelector('.home-hero [data-project-recovery="default"] button')`)
    const defaultRecovery = await js(`(() => {const hero=document.querySelector('.home-hero');return {message:hero.textContent.includes('Confirm the default save folder before starting a conversation without a project.'),path:hero.textContent.includes('/synthetic/default-save-folder'),button:hero.querySelector('[data-project-recovery="default"] button').textContent.trim(),destination:hero.querySelector('.composer-tray > button').textContent.trim()}})()`)
    await js(`(() => {const field=document.querySelector('.home-hero textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'Unsent default folder brief');field.dispatchEvent(new Event('input',{bubbles:true}))})()`)
    await frame()
    await js(`(() => {const button=document.querySelector('.home-hero [data-project-recovery="default"] button');button.click();button.click()})()`)
    await waitFor(`window.chatPerfFixture.recoverySnapshot().workspace==='/synthetic/default-save-folder' && !document.querySelector('.home-hero [data-project-recovery="default"]')`)
    await frame()
    const defaultRecovered = await js(`({ ...window.chatPerfFixture.recoverySnapshot(),promptGone:!document.querySelector('.home-hero').textContent.includes('Confirm the default save folder'),draft:document.querySelector('.home-hero textarea').value })`)
    phase = 'native undo after typing in the composer'
    if (process.platform === 'darwin') app.focus({ steal: true })
    win.focus()
    wc.focus()
    await waitFor('document.hasFocus()')
    const field = `document.querySelector('.chat-composer textarea')`
    const addTrigger = `document.querySelector('button[aria-label="Add content"]')`
    const invokeAction = `[...document.querySelectorAll('button')].find(button => button.textContent.trim()==='Use skill / plugin…')`
    const search = `document.querySelector('input[role="combobox"][aria-label="Filter connections, skills, commands and plugins"]')`
    const skillOption = `[...document.querySelectorAll('button[role="option"]')].find(button => button.textContent.trim()==='Synthetic team skill')`
    await js(`window.composerInputEvents=[];window.menuFocusCalls=[];
    const nativeFocus=HTMLElement.prototype.focus;
    HTMLElement.prototype.focus=function(...args){
      const before=document.activeElement;
      nativeFocus.apply(this,args);
      window.menuFocusCalls.push({target:this.getAttribute('aria-label')||this.tagName,
        before:before?.getAttribute('aria-label')||before?.tagName,ok:this===document.activeElement,
        visible:getComputedStyle(this).visibility,connected:this.isConnected})
    };
    for(const type of ['focusin','pointerdown','click','keyup'])document.addEventListener(type,event=>{
      const el=event.target;const button=el.closest?.('button');
      const label=el.getAttribute?.('aria-label')||button?.textContent.trim()||el.tagName;
      window.composerInputEvents.push({type,label,key:event.key,trusted:event.isTrusted,trigger:button?.getAttribute('aria-haspopup')});
    },true)`)
    const key = (keyCode, modifiers = []) => {
      wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
      wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    }
    const undo = async () => {
      const before = await js('window.composerInputEvents.length')
      key('Z', [process.platform === 'darwin' ? 'meta' : 'control'])
      await waitFor(`window.composerInputEvents.slice(${before}).some(({type,key,trusted})=>type==='keyup'&&key?.toLowerCase()==='z'&&trusted)`)
      await frame()
    }
    const click = async (expression) => {
      // Async results resize and reposition the portal after its rows mount.
      // Send native input only when the same button is hit at a stable point.
      const point = await waitFor(`(async () => {
        const button = ${expression}
        if (!button || button.disabled) return false
        const center = () => {
          const r = button.getBoundingClientRect()
          return {x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2)}
        }
        const first = center()
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const last = center()
        return button.isConnected && first.x === last.x && first.y === last.y &&
          button.contains(document.elementFromPoint(last.x, last.y)) && last
      })()`)
      wc.sendInputEvent({ type: 'mouseMove', ...point })
      wc.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 })
      wc.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 })
    }
    const pickerAutoFocus = []
    const openPicker = async () => {
      await click(addTrigger)
      await waitFor(`${addTrigger}.getAttribute('aria-expanded')==='true'`)
      await click(invokeAction)
      await waitFor(`!!${search}`)
      await waitFor(`getComputedStyle(${search}).visibility==='visible'`)
      await frame()
      await waitFor(`${search}===document.activeElement`)
      pickerAutoFocus.push(true)
      await waitFor(`!!(${skillOption})`)
    }
    phase = 'home menus open below the composer'
    const homeMenusBelow = []
    for (const selector of ['button[aria-label="Add content"]', 'button[aria-label="Permissions"]', '[data-model-thinking-toggle]', '.composer-tray button[aria-haspopup="menu"]']) {
      const trigger = `document.querySelector(${JSON.stringify('.home-hero ' + selector)})`
      await click(trigger)
      const portal = `document.querySelector('body > div.shadow-pop')`
      await waitFor(`!!${portal} && getComputedStyle(${portal}).visibility==='visible'`)
      const below = `${portal}.getBoundingClientRect().top + 1 >= ${trigger}.getBoundingClientRect().bottom`
      await waitFor(below)
      homeMenusBelow.push(await js(below))
      key('Escape')
      await waitFor(`!${portal}`)
    }
    phase = 'home plugin tray'
    const trayTrigger = `document.querySelector('.home-hero .composer-tray button[aria-haspopup="listbox"]')`
    const traySearch = `document.querySelector('input[aria-label="Search skills, connections and plugins"]')`
    const trayOption = label => `[...document.querySelectorAll('[role="option"]')].find(el => el.textContent.trim() === ${JSON.stringify(label)})`
    const firstPickerGroup = `document.querySelector('[role="listbox"] [role="group"]')`
    const groupName = `${firstPickerGroup}?.getAttribute('aria-label')`
    await click(trayTrigger)
    await waitFor(`${trayTrigger}.getAttribute('aria-expanded')==='true' && !!${traySearch} && document.activeElement===${traySearch}`)
    await waitFor(`!!(${trayOption('DingTalk')}) && !(${trayOption('Report extension')})`)
    await js('window.chatPerfFixture.releasePluginCatalog()')
    await waitFor(`!!(${trayOption('DingTalk')}) && !!(${trayOption('Adjust')}) && !!(${trayOption('Jianying')}) && !!(${trayOption('Socialpeta(广大大)')}) && !!(${trayOption('synthetic-ads')}) && !!(${trayOption('Synthetic team skill')}) && !!(${trayOption('Report extension')})`)
    const trayLogos = `[...${firstPickerGroup}.querySelectorAll('[role="option"] img')]`
    await waitFor(`${trayLogos}.length === 5 && ${trayLogos}.every(img => img.complete && img.naturalWidth > 0)`)
    const trayConnections = await js(`({
      firstGroup: ${groupName},
      labels: [...${firstPickerGroup}.querySelectorAll('[role="option"]')].map(el => el.textContent.trim()),
      distinctLogos: new Set(${trayLogos}.map(img => img.src)).size,
      hidden: !(${trayOption('Adjust extension')}) && !(${trayOption('disabled-synthetic')}) && !(${trayOption('Feishu')})
    })`)
    const trayBelow = `${traySearch}.closest('body > div').getBoundingClientRect().top + 1 >= ${trayTrigger}.getBoundingClientRect().bottom`
    await waitFor(trayBelow)
    const opensBelow = await js(trayBelow)
    await waitFor(`document.activeElement===${traySearch}`)
    await wc.insertText('adjust')
    await waitFor(`!!(${trayOption('Adjust')}) && !(${trayOption('synthetic-ads')})`)
    key('Return')
    await waitFor(`document.querySelector('.home-hero textarea').value.includes('Use the Adjust connection to')`)
    const homeTray = await js(`({opensBelow:${opensBelow},draft:document.querySelector('.home-hero textarea').value})`)
    phase = 'expired Adjust routes to connection settings without editing the draft'
    await js('window.chatPerfFixture.expireAdjustConnection()')
    await click(trayTrigger)
    await waitFor(`${traySearch} && document.activeElement===${traySearch}`)
    await wc.insertText('adjust')
    await waitFor(`!![...document.querySelectorAll('[role="option"]')].find(el => el.textContent.startsWith('Adjust') && el.textContent.includes('Expired'))`)
    key('Return')
    await waitFor(`document.querySelector('#chat-perf-route').textContent==='/connections?connection=adjust'`)
    const expiredAdjust = await js(`({route:document.querySelector('#chat-perf-route').textContent,draft:document.querySelector('.home-hero textarea').value})`)
    phase = 'native undo after typing in the composer'
    await js('window.chatPerfFixture.prepareComposer()')
    await waitFor(`${field}?.value==='Review'`)
    await frame()
    await js(`${field}.focus(); ${field}.setSelectionRange(6,6)`)
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'X' })
    wc.sendInputEvent({ type: 'char', keyCode: 'x' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'X' })
    await waitFor(`${field}.value==='Reviewx'`)
    await undo()
    await waitFor(`${field}.value==='Review'`)
    phase = 'native undo after keyboard selection in the invocation picker'
    await openPicker()
    await waitFor(`[...document.querySelectorAll('button[role="option"]')].some(button => button.textContent.trim()==='synthetic-ads')`)
    const plusGroup = await js(groupName)
    await wc.insertText('figma')
    await waitFor(`document.getElementById(${search}.getAttribute('aria-activedescendant'))?.textContent.trim()==='Figma'`)
    key('Return')
    await waitFor(`${field}.value==='Review @mcp:figma '`)
    await undo()
    await waitFor(`${field}.value==='Review'`)
    const pickerUndo = await js('window.chatPerfFixture.composerDrafts().first')
    phase = 'native undo after keyboard selection in the mention menu'
    await wc.insertText(' @')
    await waitFor(`[...document.querySelectorAll('[role="option"]')].some(item => item.textContent.includes('Jianying'))`)
    const mentionLabels = await js(`[...document.querySelectorAll('[role="option"]')].map(el => el.textContent.trim())`)
    key('Return')
    await waitFor(`${field}.value==='Review @mcp:jianying '`)
    await undo()
    await waitFor(`${field}.value==='Review @'`)
    const mentionUndo = await js('window.chatPerfFixture.composerDrafts().first')
    phase = 'switch conversation during the asynchronous skill read'
    await openPicker()
    await wc.insertText('Synthetic team skill')
    await click(skillOption)
    await waitFor('window.chatPerfFixture.skillRequested()')
    await js('window.chatPerfFixture.switchComposerSession()')
    await waitFor(`${field}?.value==='Second draft' && !${search}`)
    await js('window.chatPerfFixture.finishReadingSkill()')
    await frame()
    const composerSwitch = await js(`({drafts:window.chatPerfFixture.composerDrafts(),text:${field}.value})`)
    phase = 'recover an existing conversation after returning to the window'
    await js('window.chatPerfFixture.openIdleConversation()')
    await waitFor("document.body.textContent.includes('The conversation could not be loaded.')")
    const keptConversationView = await js("!document.querySelector('.home-hero') && document.querySelector('header').textContent.includes('Idle conversation') && Boolean(document.querySelector('textarea'))")
    await js('window.chatPerfFixture.returnToConversation()')
    await waitFor("document.body.textContent.includes('Recovered the existing conversation')")
    const idleRecovery = { keptConversationView, errorCleared: await js("!document.body.textContent.includes('The conversation could not be loaded.')") }
    phase = 'advance a one-way task progress bar with an ETA'
    await js("window.chatPerfFixture.updateEstimatedTurn('working')")
    const runningProgress = `document.querySelector('[data-running-progress] [role="progressbar"]')`
    const remainingTime = `document.querySelector('[data-progress-eta]')`
    const progressValue = `Number(${runningProgress}?.getAttribute('aria-valuenow'))`
    await waitFor(`${remainingTime}?.textContent.startsWith('Estimated time left: ')`)
    const initialProgress = await js(progressValue)
    await waitFor(`${progressValue} > ${initialProgress}`)
    const headerClean = await js("!document.querySelector('header').textContent.includes('Running…') && !document.querySelector('header .bg-amber-400')")
    const anchored = await js(`${runningProgress}.firstElementChild.getBoundingClientRect().left === ${runningProgress}.getBoundingClientRect().left && getComputedStyle(${runningProgress}.firstElementChild).animationName === 'none'`)
    await js('window.chatPerfFixture.reviseMeasuredProgress(75)')
    await waitFor(`${progressValue} === 75`)
    await js('window.chatPerfFixture.reviseMeasuredProgress(35)')
    await frame()
    const neverReversed = await js(`${progressValue} === 75`)
    await js("window.chatPerfFixture.updateEstimatedTurn('waiting_for_user')")
    await waitFor(`!${remainingTime} && ${runningProgress}?.getAttribute('aria-label') === 'Awaiting your input'`)
    const paused = await js(`${progressValue} === 75`)
    await js("window.chatPerfFixture.updateEstimatedTurn('idle')")
    await waitFor(`!${runningProgress}`)
    const taskProgress = { headerClean, anchored, neverReversed, paused }
    phase = 'keep computer handoff controls attached to the current run'
    const handoff = `[...document.querySelectorAll('[role=status]')].find(row => row.textContent.includes('Needs your action'))`
    const handoffButton = label => `[...((${handoff})?.querySelectorAll('button') ?? [])].find(button => button.textContent.trim() === ${JSON.stringify(label)})`
    const continueButton = handoffButton('Continue')
    const stopButton = handoffButton('Stop')
    const backgroundStayedClosed = await js('window.chatPerfFixture.startComputerUseHandoff(40, true) === null')
    await js("window.chatPerfFixture.startComputerUseHandoff(41); window.chatPerfFixture.updateEstimatedTurn('working')")
    await waitFor(`(${continueButton})?.disabled`)
    const instructionsShown = await js(`(${handoff}).textContent.includes('Complete the synthetic sign-in') &&
      (${handoff}).textContent.includes('Use the test window and then continue.')`)
    await js("window.chatPerfFixture.updateEstimatedTurn('idle')")
    await waitFor(`(${continueButton})?.disabled === false`)
    await js(`(${continueButton}).click()`)
    await waitFor(`window.chatPerfFixture.computerUseContinues.length === 1 && !(${handoff})`)
    await js('window.chatPerfFixture.startComputerUseHandoff(43)')
    await waitFor(`Boolean(${stopButton})`)
    await js(`(${stopButton}).click()`)
    await waitFor(`window.chatPerfFixture.computerUseStops.length === 1 && !(${handoff})`)
    await js('window.chatPerfFixture.startComputerUseHandoff(44)')
    await waitFor(`Boolean(${continueButton})`)
    await js('window.chatPerfFixture.closeComputerUseSession()')
    await waitFor(`!(${handoff})`)
    const computerUse = {
      backgroundStayedClosed, instructionsShown,
      resumes: await js('window.chatPerfFixture.computerUseContinues'),
      stops: await js('window.chatPerfFixture.computerUseStops')
    }
    console.log('E2E_RESULT ' + JSON.stringify({ idleRecovery, taskProgress, computerUse, toolbarAppearance, chatMenuWithinViewport, menuHeight: menuPlacement.height, effortInteraction, homeMenusBelow, deepSeekThinking, mediumOnlyThinking, plainThinking, thinkingSelections, background, renamed, status, permission, content, busyError, restoredThinking, activeThinking, interruptedThinking, boardStream: { shortReasoning, longReasoning, collapsedReasoning, processAutoOpened, processManuallyOpened, punctuation, afterPunctuation }, inlineActivity, projectionWork: { noAgent, closedAgent, openAgent, completedElapsed }, defaultRecovery, defaultRecovered, homeTray, trayConnections, plusGroup, expiredAdjust, mentionLabels, pickerAutoFocus, pickerUndo, mentionUndo, composerSwitch }))
  } catch (error) { console.log('E2E_RESULT ' + JSON.stringify({ fatal: String(error), phase, dimensions: await dimensions() })); process.exitCode = 1 }
  finally { clearTimeout(deadline); win?.destroy(); app.quit() }
})
