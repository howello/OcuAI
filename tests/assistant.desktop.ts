import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow, ipcMain, Menu, safeStorage } from 'electron'
import { registerAssistant } from '../electron/assistant'
import { AssistantClinic } from '../electron/services/assistantClinic'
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
      res.end(chunk(JSON.stringify({
        summary: '合成摘要 · 正在了解检查流程，周末到院更方便。希望先确认时间再做安排。',
        stage: '了解需求', needs: '了解术前检查流程及可预约时间', concerns: '周末的检查安排',
        stated: '自述有近视，尚未提供检查报告', preference: '倾向简短文字回复',
        answered: '已介绍预约流程', next: '确认方便到院的时间'
      })) + 'data: [DONE]\n\n')
      return
    }
    if (body.includes('全飞秒多少钱')) {
      res.end(chunk('我帮您核对一下现在的费用，确认后再发给您。\n---\n您想了解的是双眼的费用吗？\n我一起帮您确认包含哪些项目。\n---\n我把费用明细核实好再发给您，您看完再决定就好。') + 'data: [DONE]\n\n')
      return
    }
    res.write(chunk('收到，'))
    await delay(400)
    res.end(chunk('谢谢你。\n---\n你想先聊哪一部分？\n我可以分开说明。\n---\n那我先看看，晚点再聊。') + 'data: [DONE]\n\n')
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
  let reads = 0
  const timestamp = Math.floor(Date.now() / 1000) - 20
  const memoryDir = resolve(cache, 'synthetic-memory')
  const memoryStore = localMemoryStore(memoryDir, safeStorage)
  memoryStore.clear('me')
  const chats = {
    getSessions: async () => ({ success: true, sessions: [
      { username: 'test', displayName: '示例联系人', lastTimestamp: timestamp - 60 },
      { username: 'recent', displayName: '最近联系人', lastTimestamp: timestamp },
      ...['林女士', '吴先生', '许同学', '程女士', '谢同学', '路先生', '王同学', '李先生', '夏女士', '陈同学'].map((name, i) =>
        ({ username: 'extra' + i, displayName: name, lastTimestamp: timestamp - 3600 * (i + 1) })),
      { username: 'synthetic@chatroom', displayName: '模拟群', lastTimestamp: 200 }
    ] }),
    getLatestMessages: async (id: string) => { reads++; return { success: true, messages: [{
      localType: 1, isSend: 1, parsedContent: id === 'extra0' ? '上次报价 9800元' : '您好，想了解哪一项呢？', createTime: timestamp - 30, localId: 2
    }, {
      localType: 1, isSend: 0, parsedContent: id === 'test' ? '模拟消息，想周末预约检查' : id === 'extra0' ? '全飞秒多少钱' : '最近消息',
      createTime: timestamp, localId: 1
    }] } }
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
    clinicStore: new AssistantClinic(),
    copy: text => copied.push(text)
  })
  await main.loadFile(resolve(__dirname, '../dist/index.html'), { hash: '/home' })
  await wait('sidebar', () => match(main, 'a[href="#/backup"] + .assistant-nav'))
  assert.equal(await run(main, 'document.querySelectorAll(".assistant-nav a").length'), 6)
  assert.equal(await run(main, '/助手设置|关于助手|助手概览/.test(document.querySelector(".assistant-nav").innerText)'), false)
  assert.equal(await run(main, 'document.querySelector(".assistant-nav").innerText.includes("AI 调试")'), false)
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
  await wait('no history picker', () => match(float, '.reply-generic'))
  assert.equal(requests.length, 0)
  await click(float, '.reply-generic')
  await wait('stream', () => run(float, 'document.querySelector(".reply-content")?.textContent === "收到，"'))
  assert.ok(float.getSize()[0] >= 308 && float.getSize()[1] === 528)
  assert.equal(await run(float, 'document.querySelectorAll(".reply-choice:disabled").length'), 3)
  assert.equal(copied.length, 0)
  await wait('ready', () => match(float, '.ready'))
  assert.equal(copied.length, 0)
  await click(float, process.platform === 'win32' ? '.reply-copy' : '.reply-choice')
  await wait('done', () => match(float, '.done'))
  assert.ok(await match(float, '.reply-rail'))
  assert.deepEqual(copied, ['收到，谢谢你。'])
  assert.equal(requests[0].messages[1].content, '请写三条通用回复。')
  await capture(float, 'copied')
  await click(float, '.reply-dismiss')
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
  item('咨询者画像')
  await wait('profile', async () => main.isVisible() && await title() === '咨询者画像')
  item('医院知识库')
  await wait('knowledge', () => match(main, '.clinic-filter'))
  await click(main, '.clinic-row .assistant-primary')
  await wait('edit knowledge', () => match(main, 'form.clinic-form'))
  const input = (win: BrowserWindow, selector: string, value: string) => run(win, `(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, ${JSON.stringify(value)})
    node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', {bubbles: true}))
  })()`)
  await input(main, '[aria-label="资料标题"]', '模拟消息')
  await input(main, '[aria-label="资料正文"]', '已审核的示例接待流程')
  await click(main, '.clinic-check input')
  await click(main, '.clinic-actions .assistant-primary')
  await wait('saved', () => match(main, '.clinic-entry .enabled'))
  await click(main, '.clinic-row .assistant-primary')
  await wait('price form', () => match(main, 'form.clinic-form'))
  await input(main, '.clinic-pair select', '价格')
  await wait('price amount', () => match(main, 'form.clinic-form input[type=number]'))
  await input(main, '[aria-label="资料标题"]', '全飞秒')
  await input(main, 'form.clinic-form input[type=number]', '12000')
  await input(main, '[aria-label="资料正文"]', '模拟报价，仅用于验证价格冲突')
  await click(main, '.clinic-check input')
  await click(main, '.clinic-actions .assistant-primary')
  await wait('price saved', () => run(main, 'document.querySelectorAll(".clinic-entry .enabled").length === 2'))
  await capture(main, 'knowledge')
  await click(main, '.clinic-entry')
  await wait('approved initially', () => match(main, '.clinic-check input:checked'))
  await input(main, '[aria-label="资料正文"]', '修改后的示例范围')
  await wait('approval cleared on change', () => match(main, '.clinic-check input:not(:checked)'))
  await click(main, '.clinic-actions button:not(.clinic-delete):not(.assistant-primary)')
  for (const [label, heading] of [['标记当前会话', '会话标记'], ['话术列表', '话术列表'], ['推荐话术', '推荐话术'], ['打开回复助手', '首页']]) {
    item(label)
    await wait(heading, async () => await title() === heading)
    assert.equal(await run(main, 'document.querySelector(".nav-menu .active")?.textContent?.trim()'), heading)
    assert.equal(await run(main, 'document.querySelectorAll(".nav-menu .active").length'), 1)
  }
  assert.equal(BrowserWindow.getAllWindows().length, 2)
  await capture(main, 'home')
  await click(main, '.assistant-banner button')
  await wait('hide via home', () => !float.isVisible())
  await wait('toggle label', () => run(main, 'document.querySelector(".assistant-banner button")?.textContent === "显示小窗"'))
  await click(main, '.assistant-banner button')
  await wait('show via home', () => float.isVisible())
  await run(main, 'document.documentElement.dataset.mode = "light"')
  main.setSize(1000, 700)
  await click(main, '.assistant-model-row')
  await wait('settings from home', () => match(main, '.settings-page .assistant-settings'))
  assert.equal(await run(main, 'document.querySelector(".tab-sub-btn.active").innerText'), '回复助手')
  assert.equal(await run(main, 'document.querySelector(".tab-group-trigger").getAttribute("aria-expanded")'), 'true')
  assert.equal(await run(main, 'Array.from(document.querySelectorAll(".settings-tabs .tab-btn")).some(b => b.innerText.trim() === "关于")'), true)
  await click(main, '.settings-close-btn')
  await wait('return from settings', async () => await title() === '首页' && !await match(main, '.settings-page'))
  await click(main, '.title-sidebar-toggle')
  await wait('collapsed', () => match(main, '.sidebar.collapsed'))
  await click(main, 'a[href="#/home"]')
  await wait('compact panel', () => match(main, '.assistant-banner'))
  await capture(main, 'compact')
  assert.equal(await run(main, 'document.querySelector("main").scrollWidth <= document.querySelector("main").clientWidth'), true)
  await click(main, '.title-sidebar-toggle')
  main.setSize(1220, 900)
  item('设置')
  await wait('settings from floating menu', () => match(main, '.settings-body .assistant-settings [role=switch]'))
  await click(main, '#assistant-history')
  await wait('context enabled', () => values.assistantUseChatHistory)
  await input(main, '.clinic-count input', '4')
  await click(main, '.clinic-count button')
  await wait('configured limit', () => values.assistantRecentCount === 4)
  await capture(main, 'settings')
  await click(main, '.assistant-settings .assistant-setting-line button')
  await wait('model settings', () => run(main, 'document.querySelector(".settings-body")?.innerText.includes("通用 API 地址")'))
  await run(main, 'Array.from(document.querySelectorAll(".tab-sub-btn")).find(b => b.innerText.trim() === "基础设置").click()')
  await wait('assistant tab restored', () => run(main, 'document.querySelector("#assistant-recent-count")?.value === "4"'))
  assert.ok(await run(main, 'document.querySelector("#assistant-history").checked'))
  await click(main, '.settings-close-btn')
  await wait('return to assistant', async () => await title() === '首页' && !await match(main, '.settings-page'))
  await click(main, 'a[href="#/home"]')
  await wait('regular home', () => match(main, '.home-page'))
  main.hide()
  assistant.open()
  await wait('restore main', async () => main.isVisible() && await title() === '首页')
  assert.equal(BrowserWindow.getAllWindows().length, 2)
  assert.equal(requests.length, 1)
  console.log('PASS six sidebar items, app settings, model settings, main window reuse, isolated preload')

  await click(float, '.reply-surface')
  await wait('chooser', () => match(float, '.reply-person'))
  assert.equal(await run(float, 'document.querySelectorAll(".reply-person").length'), 4)
  assert.equal(await run(float, 'document.body.innerText.includes("模拟群")'), false)
  assert.equal(reads, 0)
  assert.equal(requests.length, 1)
  await run(main, 'window.electronAPI.assistant.setRecentCount(10)')
  await click(float, 'footer button')
  await wait('refreshed limit', () => run(float, 'document.querySelectorAll(".reply-person").length === 10'))
  await capture(float, 'people')
  await input(float, '.reply-search input', '陈同学')
  await wait('search outside recent', () => run(float, 'document.querySelector(".reply-person")?.innerText.includes("陈同学")'))
  await input(float, '.reply-search input', '示例')
  await wait('found', () => run(float, 'document.querySelector(".reply-person")?.innerText.includes("示例联系人")'))
  await click(float, '.reply-person')
  await wait('selected', () => match(float, '.ready .reply-source.selected'))
  assert.equal(await run(float, 'document.body.innerText.includes("示例联系人")'), true)
  assert.ok(requests[1].messages[1].content.includes('已审核的示例接待流程'))
  assert.equal(copied.length, 1)
  assert.ok(requests[1].messages[1].content.includes('模拟消息'))
  assert.ok(!requests[1].messages[1].content.includes('最近消息'))
  await capture(float, 'choices')
  await click(float, '.reply-choice-row:nth-child(2) .reply-choice')
  await wait('second copied', () => copied.length === 2)
  assert.equal(copied[1], '你想先聊哪一部分？\n我可以分开说明。')
  await wait('memory updated', async () => (await memoryStore.read('me', 'test'))?.summary.startsWith('合成摘要'))
  const accountDir = resolve(memoryDir, readdirSync(memoryDir)[0])
  const sealed = readFileSync(resolve(accountDir, readdirSync(accountDir)[0]))
  assert.ok(!sealed.includes('合成摘要') && !sealed.includes('模拟消息'))
  assert.equal(await memoryStore.read('other', 'test'), undefined)
  await click(float, '.reply-dismiss')
  await wait('closed', () => match(float, '.idle'))
  item('咨询者画像')
  await wait('profile list', () => match(main, '.clinic-persons button'))
  await click(main, '.clinic-persons button:nth-child(2)')
  await wait('detected stage', () => run(main, 'document.querySelector(".profile-info")?.innerText.includes("预约咨询")'))
  await click(main, '.profile-tabs button:last-child')
  await wait('timeline', () => match(main, '.profile-event .profile-link'))
  await click(main, '.profile-event .profile-link')
  await wait('scoped source', () => run(main, 'document.querySelector(".profile-source")?.innerText.includes("想周末预约检查")'))
  await capture(main, 'customer-timeline')
  await click(main, '.profile-edit')
  await wait('profile editor', () => match(main, '#profile-stage'))
  await input(main, '#profile-stage', '已预约')
  await input(main, '#profile-needs', '希望先核对周末的预约安排')
  await wait('manual lock', () => match(main, '[aria-label="锁定咨询阶段"][aria-pressed=true]'))
  await capture(main, 'customer-edit')
  await click(main, '.profile-actions .assistant-primary')
  await wait('updated projection', () => run(main, 'document.querySelector(".profile-info")?.innerText.includes("已预约")'))
  await click(main, '.profile-complete')
  await wait('handled', () => run(main, 'document.querySelector(".profile-complete")?.innerText.includes("重开")'))
  assert.equal(requests.length, 3)
  assert.equal(copied.length, 2)
  assert.ok(!readFileSync(resolve(accountDir, readdirSync(accountDir)[0])).includes('核对周末的预约安排'))
  await click(main, '.clinic-persons button:first-child')
  await wait('empty contact', () => run(main, 'document.querySelector(".profile-edit")?.innerText.includes("手动建档")'))
  assert.ok(!await run(main, 'document.querySelector(".profile-view").innerText.includes("希望先核对")'))
  await click(main, '.profile-edit')
  await wait('empty form', () => match(main, '#profile-summary'))
  await input(main, '#profile-summary', '独立的模拟建档')
  await click(main, '.profile-actions .assistant-primary')
  await wait('manual creation', () => run(main, 'document.querySelector(".clinic-summary")?.innerText.includes("独立的模拟建档")'))
  console.log('PASS profile source, manual creation, corrections, locks, follow-up, contact isolation')
  await click(float, '.reply-surface')
  await wait('picker with history', () => match(float, '.reply-person'))
  await click(float, '.reply-person:nth-child(2)')
  await wait('memory applied', () => match(float, '.ready'))
  await capture(float, 'choices-history')
  assert.ok(requests[3].messages[1].content.includes('合成摘要'))
  const updated = JSON.parse(requests[3].messages[1].content)
  assert.equal(updated.stage, '已预约')
  assert.ok(updated.stageGuidance.includes('不重复邀约'))
  assert.equal(updated.profile.needs, '希望先核对周末的预约安排')
  assert.equal(updated.nextDone, true)
  assert.ok(await run(float, 'document.querySelector(".reply-source").innerText.includes("客服锁定")'))
  await capture(float, 'customer-stage')
  titles = ['模拟群']
  await click(float, '.reply-back')
  await click(float, '.reply-tabs button:last-child')
  await click(float, '.reply-rail footer button')
  await wait('group not in choices', () => match(float, '.reply-person'))
  assert.ok(!await run(float, 'document.body.innerText.includes("模拟群")'))
  await wait('group label', () => run(float, 'document.body.innerText.includes("检测到群聊")'))
  assert.equal(await match(float, '.reply-person em'), false)
  assert.equal(requests.length, 4)
  await click(float, '.reply-person')
  await wait('other selected', () => match(float, '.reply-source.selected'))
  assert.ok(await run(float, 'document.body.innerText.includes("最近联系人")'))
  await wait('request started', () => requests.length === 5)
  assert.ok(requests[4].messages[1].content.includes('最近消息'))
  assert.ok(requests[4].messages[1].content.includes('独立的模拟建档'))
  assert.ok(!requests[4].messages[1].content.includes('合成摘要'))
  item('隐藏小窗')
  await delay(550)
  assert.equal(float.isVisible(), false)
  assert.equal(copied.length, 2)
  item('咨询者画像')
  await wait('profiles loaded', () => match(main, '.clinic-persons button'))
  await click(main, '.clinic-persons button:nth-child(2)')
  await wait('customer summary', () => match(main, '.clinic-summary'))
  assert.ok(await run(main, 'document.querySelector(".clinic-customer").innerText.includes("确认方便到院的时间")'))
  await capture(main, 'customer')
  item('我的客服画像')
  await wait('style enabled', () => match(main, '.clinic-row .assistant-primary:not(:disabled)'))
  await click(main, '.clinic-row .assistant-primary')
  await wait('style learned', () => run(main, 'document.querySelector(".clinic-row").innerText.includes("重新学习")'))
  await capture(main, 'style')
  assert.equal(requests.length, 5)
  assert.equal(await run(main, 'window.electronAPI.assistant.clearMemory("other-account")'), false)
  assert.equal(await run(main, 'window.electronAPI.assistant.getState().then(s => window.electronAPI.assistant.clearMemory(s.accountScope))'), true)
  assert.equal(await memoryStore.read('me', 'test'), undefined)
  console.log('PASS picker, memory, search, isolated contacts, group excluded, knowledge, learning, clear')
  assistant.showFloating()
  await wait('restore', () => float.isVisible() && match(float, '.idle'))
  await click(float, '.reply-surface')
  await wait('price picker', () => match(float, '.reply-person'))
  await click(float, '.reply-person:nth-child(3)')
  await wait('conflict', () => match(float, '.ready .price-notice'))
  const notice = await run(float, 'document.querySelector(".price-notice").innerText')
  assert.ok(notice.includes('9800') && notice.includes('12000') && notice.includes('不报价'))
  const context = JSON.parse(requests[5].messages[1].content)
  assert.equal(context.allowedPrice, null)
  assert.ok(context.style.observed)
  assert.ok(!requests[5].messages[1].content.includes('12000'))
  assert.ok(await match(float, '.reply-rail') && await match(float, '.reply-card'))
  await capture(float, 'price')
  await click(float, '.reply-choice-row:nth-child(2) .reply-choice')
  await wait('copy without price or labels', () => copied.length === 3)
  assert.equal(copied[2], '您想了解的是双眼的费用吗？\n我一起帮您确认包含哪些项目。')
  await wait('price customer summary', async () => !!(await memoryStore.read('me', 'extra0')))
  assert.equal((await memoryStore.read('me', 'extra0'))?.quotes?.[0].amount, '9800元')
  assert.equal((await memoryStore.read('me', 'test')), undefined)
  console.log('PASS approved price entry, history comparison, local style, copy without internal notice')
  float.destroy()
  assistant.restore()
  const recreated = BrowserWindow.getAllWindows().find(win => win !== main)!
  await wait('recreate', () => recreated.isVisible() && match(recreated, '.idle'))
  assert.deepEqual(recreated.getPosition(), [x - 36, y - 20])
  values.aiModelApiKey = ''
  await click(recreated, '.reply-surface')
  await wait('picker without model', () => match(recreated, '.reply-person'))
  await click(recreated, '.reply-person')
  await wait('unconfigured', () => match(recreated, '.error'))
  assert.equal(requests.length, 7)
  assert.equal(copied.length, 3)
  values.onboardingDone = false
  onboarding = new BrowserWindow({
    show: false,
    webPreferences: { preload: resolve(__dirname, 'preload.js'), contextIsolation: true, sandbox: true }
  })
  await onboarding.loadURL('about:blank')
  await run(onboarding, 'window.electronAPI.assistant.open()')
  await wait('general only', () => match(main, '.settings-body #assistant-history:disabled'))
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
