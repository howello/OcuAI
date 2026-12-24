import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow, ipcMain, Menu, safeStorage } from 'electron'
import { registerAssistant } from '../electron/assistant'
import { localMemoryStore } from '../electron/services/assistantMemory'
import type { ConfigService } from '../electron/services/config'
import type { AssistantChats } from '../electron/services/assistantContextService'

const cache = resolve('node_modules/.cache/assistant-desktop')
mkdirSync(cache, { recursive: true })
app.setPath('userData', cache)
delete process.env.VITE_DEV_SERVER_URL
app.on('browser-window-created', (_, win) => {
  win.setOpacity(0)
  win.show = () => win.showInactive()
  win.focus = () => {}
  win.webContents.on('preload-error', (_, _path, error) => console.error(error))
  win.webContents.setBackgroundThrottling(false)
  win.webContents.on('console-message', details => {
    if (details.level === 'error') console.error(details.message)
  })
})
ipcMain.handle('window:isMaximized', () => false)
ipcMain.on('window:close', event => BrowserWindow.fromWebContents(event.sender)?.close())

const run = (win: BrowserWindow, script: string) => win.webContents.executeJavaScript(script)
async function wait(label: string, predicate: () => unknown) {
  for (let i = 0; i < 150; i++) {
    if (await predicate()) return
    await delay(40)
  }
  throw new Error('Timed out: ' + label)
}
async function capture(win: BrowserWindow, name: string) {
  await delay(220)
  await run(win, 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
  const image = await win.webContents.capturePage()
  assert.ok(!image.isEmpty())
  writeFileSync(resolve(cache, name + '.png'), image.toPNG())
}
const match = (win: BrowserWindow, selector: string) => run(win, '!!document.querySelector(' + JSON.stringify(selector) + ')')
const click = (win: BrowserWindow, selector: string) => run(win, 'document.querySelector(' + JSON.stringify(selector) + ').click()')
const chunk = (content: string) => 'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n'

async function smoke() {
  const requests: any[] = []
  const copied: string[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const bytes of req) body += bytes
    requests.push(JSON.parse(body))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (body.includes('previousSummary')) {
      await delay(280)
      res.end(chunk('合成摘要') + 'data: [DONE]\n\n')
      return
    }
    res.write(chunk('收到，'))
    await delay(400)
    res.end(chunk('谢谢你。\n你想先聊哪一部分？\n那我先看看，晚点再聊。') + 'data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No port')
  const values: Record<string, unknown> = {
    agreementAccepted: true, analyticsConsent: false, theme: 'dark', onboardingDone: true, assistantFloatingEnabled: true, assistantUseChatHistory: false, aiModelApiKey: 'synthetic',
    aiModelApiBaseUrl: 'http://127.0.0.1:' + address.port, aiModelApiModel: '演示模型'
  }
  const config = {
    get: (key: string) => values[key],
    set: (key: string, value: unknown) => { values[key] = value },
    getMyWxidCleaned: () => 'me', isUnlocked: () => true
  } as unknown as ConfigService
  let titles = ['示例联系人']
  const timestamp = Math.floor(Date.now() / 1000) - 20
  const memoryDir = resolve(cache, 'synthetic-memory')
  const memoryStore = localMemoryStore(memoryDir, safeStorage)
  memoryStore.clear('me')
  const chats = {
    getSessions: async () => ({ success: true, sessions: [
      { username: 'test', displayName: '示例联系人', lastTimestamp: 20 },
      { username: 'recent', displayName: '最近联系人', lastTimestamp: 99 },
      { username: 'synthetic@chatroom', displayName: '模拟群', lastTimestamp: 200 }
    ] }),
    getLatestMessages: async (id: string) => ({ success: true, messages: [{
      localType: 1, isSend: 0, parsedContent: id === 'test' ? '模拟消息' : '最近消息',
      createTime: timestamp, localId: 1
    }] })
  } as unknown as AssistantChats
  ipcMain.handle('config:get', (_, key: string) => values[key])
  ipcMain.handle('config:set', (_, key: string, value: unknown) => { values[key] = value })
  ipcMain.handle('auth:verifyEnabled', () => false)
  ipcMain.handle('auth:isLockMode', () => false)
  ipcMain.handle('http:status', () => ({ running: false }))
  ipcMain.handle('chat:getContacts', () => ({ success: true, contacts: [] }))
  ipcMain.handle('chat:getSessions', () => ({ success: true, sessions: [] }))
  ipcMain.handle('app:getVersion', () => '5.0.0')
  ipcMain.handle('app:getLaunchAtStartupStatus', () => ({ enabled: false, supported: false }))
  ipcMain.handle('whisper:getModelStatus', () => ({ installed: false }))

  const main = new BrowserWindow({
    show: false, frame: false, width: 1220, height: 900,
    webPreferences: { preload: resolve(__dirname, 'preload.js'), contextIsolation: true, sandbox: true }
  })
  let popup: Menu | undefined
  // 记录原生菜单和回调，不在用户桌面弹出菜单。
  Menu.prototype.popup = function () { popup = this }
  let onboarding: BrowserWindow | null = null
  const assistant = registerAssistant({
    config, chats, mainWindow: () => main, onboardingWindow: () => onboarding,
    navigateMain: route => {
      main.show()
      main.webContents.send('navigate-to-route', route)
    },
    probe: async () => titles,
    memoryStore,
    copy: text => copied.push(text)
  })
  await main.loadFile(resolve(__dirname, '../dist/index.html'), { hash: '/home' })
  await wait('sidebar', () => match(main, 'a[href="#/backup"] + .assistant-nav'))
  assert.equal(await run(main, 'document.querySelectorAll(".assistant-nav a").length'), 7)
  assert.equal(await run(main, 'window.electronAPI.assistantFloating === undefined'), true)
  assistant.restore()
  const float = BrowserWindow.getAllWindows().find(win => win !== main)!
  await wait('idle', () => float.isVisible() && match(float, '.reply-float.idle'))
  assert.equal(float.isAlwaysOnTop(), true)
  assert.deepEqual(float.getSize(), [72, 72])
  assert.equal(await run(float, 'window.electronAPI.config === undefined'), true)
  await capture(float, 'idle')

  const gesture = (type: 'mouseDown' | 'mouseMove' | 'mouseUp', x: number, y: number) =>
    float.webContents.sendInputEvent({ type, button: 'left', x, y, clickCount: 1,
      modifiers: type === 'mouseUp' ? [] : ['leftbuttondown'] })
  const [x, y] = float.getPosition()
  // sendInputEvent 在 Windows 上只填 clientX/Y，补上真实鼠标事件拥有的桌面坐标。
  await run(float, `
    for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
      document.addEventListener(type, e => {
        if (e.screenX === 0 && e.screenY === 0) {
          Object.defineProperties(e, {
            screenX: { value: window.screenX + e.clientX },
            screenY: { value: window.screenY + e.clientY }
          })
        }
      }, true)
    }
  `)
  gesture('mouseDown', 35, 35)
  gesture('mouseMove', 21, 23)
  gesture('mouseUp', 21, 23)
  await wait('drag', () => values.assistantFloatingX === x - 14)
  assert.equal(requests.length, 0)
  await run(float, 'window.electronAPI.assistantFloating.setFloatingBounds({ x: ' + (x - 36) + ', y: ' + (y - 20) + ' })')
  await wait('save position', () => values.assistantFloatingX === x - 36)
  assert.equal(values.assistantFloatingY, y - 20)
  assert.deepEqual(float.getSize(), [72, 72])
  gesture('mouseDown', 35, 35)
  gesture('mouseMove', 37, 35)
  gesture('mouseUp', 37, 35)
  await wait('stream', () => run(float, 'document.querySelector(".reply-content")?.textContent === "收到，"'))
  assert.deepEqual(float.getSize(), [360, 372])
  assert.equal(await run(float, 'document.querySelectorAll(".reply-choice:disabled").length'), 3)
  assert.equal(copied.length, 0)
  await wait('ready', () => match(float, '.ready'))
  assert.equal(copied.length, 0)
  await click(float, '.reply-choice')
  await wait('done', () => match(float, '.done'))
  assert.deepEqual(float.getSize(), [320, 176])
  assert.deepEqual(copied, ['收到，谢谢你。'])
  assert.equal(requests[0].messages[1].content, '请写三条通用回复。')
  await capture(float, 'copied')
  await wait('collapse', () => match(float, '.idle'))
  assert.deepEqual(float.getPosition(), [x - 36, y - 20])
  assert.deepEqual(float.getSize(), [72, 72])
  console.log('PASS float, bounds, stream, three options, click-to-copy, collapse')

  await run(float, 'document.querySelector(".reply-surface").dispatchEvent(new MouseEvent("contextmenu", {bubbles:true}))')
  await wait('menu', () => !!popup)
  const item = (label: string) => {
    const entry = popup!.items.find(entry => entry.label === label)
    assert.ok(entry)
    entry.click()
  }
  const title = () => run(main, 'document.querySelector(".assistant-panel h1")?.textContent')
  item('查看人物画像')
  await wait('profile', () => main.isVisible() && match(main, '.reply-placeholder'))
  assert.equal(await title(), '人物画像')
  for (const [label, heading] of [['标记当前会话', '会话标记'], ['话术列表', '话术列表'], ['推荐话术', '推荐话术'], ['打开回复助手', '助手概览']]) {
    item(label)
    await wait(heading, async () => await title() === heading)
    assert.equal(await run(main, 'document.querySelector(".assistant-nav .active")?.textContent'), heading)
    assert.equal(await run(main, 'document.querySelectorAll(".nav-menu .active").length'), 1)
  }
  assert.equal(BrowserWindow.getAllWindows().length, 2)
  await capture(main, 'overview')
  await click(main, '.assistant-banner button')
  await wait('hide via overview', () => !float.isVisible())
  await wait('toggle label', () => run(main, 'document.querySelector(".assistant-banner button")?.textContent === "显示小窗"'))
  await click(main, '.assistant-banner button')
  await wait('show via overview', () => float.isVisible())
  await run(main, 'document.documentElement.dataset.mode = "light"')
  main.setSize(1000, 700)
  await click(main, '.assistant-nav a:last-child')
  await wait('about', async () => await title() === '关于助手')
  await click(main, '.title-sidebar-toggle')
  await wait('collapsed', () => match(main, '.sidebar.collapsed'))
  await click(main, '.assistant-nav a[aria-label="助手概览"]')
  await wait('compact panel', () => match(main, '.assistant-banner'))
  await capture(main, 'compact')
  assert.equal(await run(main, 'document.querySelector("main").scrollWidth <= document.querySelector("main").clientWidth'), true)
  await click(main, '.title-sidebar-toggle')
  main.setSize(1220, 900)
  item('设置')
  await wait('settings', () => match(main, '.assistant-panel [role=switch]'))
  await click(main, '.assistant-panel [role=switch]')
  await wait('context enabled', () => values.assistantUseChatHistory)
  await capture(main, 'settings')
  await click(main, '.assistant-panel .assistant-primary')
  await wait('model settings', () => run(main, 'document.querySelector(".settings-body")?.innerText.includes("通用 API 地址")'))
  await click(main, '.settings-close-btn')
  await wait('return to assistant', async () => await title() === '助手设置' && !await match(main, '.settings-page'))
  await click(main, 'a[href="#/home"]')
  await wait('regular home', () => match(main, '.home-page'))
  main.hide()
  assistant.open()
  await wait('restore main', async () => main.isVisible() && await title() === '助手概览')
  assert.equal(BrowserWindow.getAllWindows().length, 2)
  assert.equal(requests.length, 1)
  console.log('PASS existing sidebar, seven items, model settings, main window reuse, isolated preload')

  await click(float, '.reply-surface')
  await wait('current', () => match(float, '.ready .reply-source.current'))
  assert.equal(await run(float, 'document.body.innerText.includes("当前私聊 · 示例联系人")'), true)
  assert.equal(copied.length, 1)
  assert.ok(requests[1].messages[1].content.includes('模拟消息'))
  assert.ok(!requests[1].messages[1].content.includes('最近消息'))
  await capture(float, 'choices')
  await click(float, '.reply-choice:nth-child(2)')
  await wait('second copied', () => copied.length === 2)
  assert.equal(copied[1], '你想先聊哪一部分？')
  await wait('memory updated', async () => (await memoryStore.read('me', 'test'))?.summary === '合成摘要')
  const accountDir = resolve(memoryDir, readdirSync(memoryDir)[0])
  const sealed = readFileSync(resolve(accountDir, readdirSync(accountDir)[0]))
  assert.ok(!sealed.includes('合成摘要') && !sealed.includes('模拟消息'))
  assert.equal(await memoryStore.read('other', 'test'), undefined)
  await click(float, '.reply-dismiss')
  await wait('closed', () => match(float, '.idle'))
  await click(float, '.reply-surface')
  await wait('memory applied', () => match(float, '.ready'))
  await capture(float, 'choices-history')
  assert.ok(requests[3].messages[1].content.includes('合成摘要'))
  titles = ['模拟群']
  await click(float, '.reply-retry')
  await wait('group blocked', () => match(float, '.error'))
  assert.ok(await run(float, 'document.body.innerText.includes("群聊")'))
  assert.equal(requests.length, 4)
  titles = []
  await click(float, '.reply-retry')
  await wait('recent', () => match(float, '.reply-source.recent'))
  assert.ok(await run(float, 'document.body.innerText.includes("最近私聊 · 最近联系人")'))
  await wait('request started', () => requests.length === 5)
  assert.ok(requests[4].messages[1].content.includes('最近消息'))
  assert.ok(!requests[4].messages[1].content.includes('合成摘要'))
  item('隐藏小窗')
  await delay(550)
  assert.equal(float.isVisible(), false)
  assert.equal(copied.length, 2)
  assert.equal(await run(main, 'window.electronAPI.assistant.clearMemory()'), true)
  assert.equal(await memoryStore.read('me', 'test'), undefined)
  console.log('PASS current, memory, fallback, isolated contacts, group stop, clear')
  assistant.showFloating()
  await wait('restore', () => float.isVisible() && match(float, '.idle'))
  float.destroy()
  assistant.restore()
  const recreated = BrowserWindow.getAllWindows().find(win => win !== main)!
  await wait('recreate', () => recreated.isVisible() && match(recreated, '.idle'))
  assert.deepEqual(recreated.getPosition(), [x - 36, y - 20])
  values.aiModelApiKey = ''
  await click(recreated, '.reply-surface')
  await wait('unconfigured', () => match(recreated, '.error'))
  assert.equal(requests.length, 5)
  assert.equal(copied.length, 2)
  values.onboardingDone = false
  onboarding = new BrowserWindow({
    show: false,
    webPreferences: { preload: resolve(__dirname, 'preload.js'), contextIsolation: true, sandbox: true }
  })
  await onboarding.loadURL('about:blank')
  await run(onboarding, 'window.electronAPI.assistant.open()')
  await wait('general only', () => match(main, '[role=switch]:disabled'))
  assert.equal(await run(main, 'document.body.innerText.includes("数据库配置尚未完成")'), true)
  const state = await run(main, 'window.electronAPI.assistant.setUseChatHistory(true)')
  assert.equal(state.useChatHistory, false)
  assert.equal(values.onboardingDone, false)
  assert.equal(values.assistantUseChatHistory, true)
  assert.equal(onboarding.isDestroyed(), false)
  onboarding.destroy()
  assistant.destroy()
  assert.deepEqual(BrowserWindow.getAllWindows().map(win => win.id), [main.id])
  main.destroy()
  server.closeAllConnections()
  server.close()
  console.log('PASS opt-in context, hide cancels copy, restore, recreate, no model, setup fallback, shutdown')
}

setTimeout(() => { console.error('Desktop test timed out'); app.exit(1) }, 60_000)
app.whenReady().then(smoke).then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1) })
