import { app, clipboard, ipcMain, Menu, powerMonitor, safeStorage, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import { pasteCurrentChat, readChatWindow } from './services/assistantChatProbe'
import { AssistantMemory, customerProfile, localMemoryStore, type MemoryStore } from './services/assistantMemory'
import type { AssistantPoint, AssistantState, AssistantStatus, AssistantTab } from '../shared/assistant'
import { queueOptions, type QueueAction, type QueueOptions } from '../shared/assistantQueue'
import { queueStore } from './services/assistantQueueStore'
import type { ConfigService } from './services/config'
import { accountKey, fetchPeople, publicPerson, type AssistantChats, type ChatProbe } from './services/assistantContextService'
import { AssistantClinic } from './services/assistantClinic'
import type { ClinicChange, ImportMode, PhraseCopy, ProfileEdit } from '../shared/clinic'
import { AssistantImport } from './services/assistantImport'
import { AssistantInbox } from './services/assistantInbox'
import { AssistantPhrases } from './services/assistantPhrases'
import { AssistantReplyService } from './services/assistantReplyService'
import { AssistantWork } from './services/assistantWork'
import { nextBatchAt, type WorkAction } from '../shared/assistantWork'
import { readAssistantModel, streamReply, AssistantError, usesThinkingFallback } from './services/assistantStreamService'
import { FloatingWindow } from './windows/floatingWindow'

interface AssistantOptions {
  icon?: string
  config: ConfigService
  chats: AssistantChats
  mainWindow: () => BrowserWindow | null
  onboardingWindow: () => BrowserWindow | null
  navigateMain: (route: string) => void
  copy?: (text: string) => void
  probe?: ChatProbe
  memoryStore?: MemoryStore
  clinicStore?: AssistantClinic
}

export function registerAssistant({ icon, config, chats, mainWindow, onboardingWindow, navigateMain, copy, probe, memoryStore, clinicStore }: AssistantOptions) {
  const refresh = () => {
    replies.syncContacts(!!floating.win?.isVisible())
    void inbox.sync()
    notifyMain()
  }
  const floating = new FloatingWindow(config, hideFloating, refresh, () => { inbox.stop(); replies.syncContacts(false); replies.cancel() }, icon, () => { replies.cancel() })
  let floatingState: AssistantStatus['state'] = 'idle'
  const notifyMain = () => {
    const win = mainWindow()
    if (win && !win.isDestroyed()) win.webContents.send('assistant:stateChange')
  }

  const clinic = clinicStore ?? new AssistantClinic(join(app.getPath('userData'), 'assistant-clinic'))
  const importer = new AssistantImport()
  const memory = new AssistantMemory(memoryStore ?? localMemoryStore(join(app.getPath('userData'), 'assistant-memory'), safeStorage), refresh)
  const writeText = copy ?? ((text: string) => clipboard.writeText(text))
  const phrases = new AssistantPhrases(clinic, writeText)
  const replies = new AssistantReplyService(config, chats, {
    copy: writeText,
    delta: text => floating.win?.webContents.send('assistant:stream', text),
    status: status => {
      floatingState = status.state
      if (status.state === 'idle') inbox.action('close')
      publish(true)
      floating.win?.webContents.send('assistant:status', status)
    }
  }, probe ?? readChatWindow, memory, clinic)
  const account = () => config.getMyWxidCleaned() || ''
  function publish(streaming = false) {
    if (floating.win && !floating.win.isDestroyed()) {
      const view = inbox.view()
      const generic = !['idle', 'picker', 'loading'].includes(floatingState)
      floating.resizeFor(floatingState, floatingState !== 'idle' && (!!view.selected || generic))
      floating.win.webContents.send('assistant:queue', { ...view, side: floating.side })
    }
    if (!streaming) notifyMain()
  }
  const work = new AssistantWork(clinic, chats, (purpose, payload, signal) => {
    const model = readAssistantModel(config)
    if (!model.apiBaseUrl || !model.apiKey) throw new AssistantError('请先配置模型。')
    return streamReply(model, JSON.stringify(payload), signal, () => {}, purpose)
  }, () => floatingState === 'generating' || inbox.view().rows.some(row => row.state === '生成中'))
  const options = () => queueOptions(config.get('assistantQueueOptions'))
  const store = queueStore(join(app.getPath('userData'), 'assistant-queue'))
  const inbox: AssistantInbox = new AssistantInbox(chats, {
    account: () => replies.unlocked && replies.useChatHistory && floating.win && !floating.win.isDestroyed()
      && floating.win.isVisible() ? account() : '',
    observed: (...args) => {
      try { work.observe(account(), ...args) } catch { /* 统计不可用时不影响接待 */ }
    },
    sent: (...args) => {
      try { work.observeSent(account(), ...args) } catch { /* 统计不可用时不影响接待 */ }
    },
    autoExpand: () => clinic.autoExpandEnabled(account()),
    incoming: () => {
      // 已显示的球原地展开，不调用 show/focus，也不改变当前接待对象。
      if (floatingState === 'idle' && floating.win?.isVisible() && replies.unlocked && replies.useChatHistory) {
        void replies.openContacts(false, true)
      }
    },
    automatic: () => {
      if (!clinic.autoDraftEnabled(account())) return false
      const model = readAssistantModel(config)
      return !!(model.apiBaseUrl && model.apiKey)
    },
    generate: (job, signal, status, delta) => replies.draft(job, signal, status, delta),
    options, store, changed: publish, copy: writeText,
    knownPeople: owner => replies.knownPeople(owner),
    // 隔离测试使用内存剪贴板。实际操作期间让出浮窗遮挡的微信区域，恢复时不抢焦点。
    paste: copy ? undefined : async (...args) => {
      const win = floating.win
      if (!win || win.isDestroyed() || process.platform !== 'win32') return 'manual'
      try {
        win.setIgnoreMouseEvents(true)
        win.setOpacity(0)
        return await pasteCurrentChat(...args)
      } finally {
        if (!win.isDestroyed()) {
          win.setOpacity(1)
          win.setIgnoreMouseEvents(false)
        }
      }
    }
  })

  function showFloating() {
    config.set('assistantFloatingEnabled', true)
    floating.show()
  }

  function hideFloating() {
    work.clearExposure()
    inbox.stop()
    replies.cancel()
    config.set('assistantFloatingEnabled', false)
    floating.win?.hide()
    refresh()
  }

  function open(tab?: AssistantTab) {
    navigateMain(tab ? '/home?assistant=' + tab : '/home')
  }

  function openSettings() {
    navigateMain('/settings?tab=replyAssistant')
  }

  function getState(): AssistantState {
    const unlocked = replies.unlocked
    const model = unlocked ? readAssistantModel(config) : null
    return {
      model: model?.model ?? '',
      configured: !!(model?.apiBaseUrl && model.apiKey),
      unlocked,
      floating: !!floating.win?.isVisible(),
      chatAvailable: replies.chatAvailable,
      useChatHistory: replies.useChatHistory,
      autoExpand: unlocked && clinic.autoExpandEnabled(account()),
      autoDraft: unlocked && clinic.autoDraftEnabled(account()),
      learning: unlocked && replies.chatAvailable && account() ? clinic.learningStatus(account()) : undefined,
      clinicAccess: unlocked && replies.chatAvailable && account() ? clinic.access(account()) : undefined,
      recentCount: replies.recentCount,
      queueOptions: options(),
      queue: unlocked ? inbox.view().rows : [],
      accountScope: unlocked ? accountKey(config.getMyWxidCleaned() || '') : '',
      memoryState: memory.state,
      thinkingFallback: !!model && usesThinkingFallback(model)
    }
  }

  const menu = Menu.buildFromTemplate([
    { label: '打开回复助手', click: () => open() },
    { type: 'separator' },
    { label: '咨询者画像', click: () => open('profile') },
    { label: '我的客服画像', click: () => open('style') },
    { label: '医院知识库', click: () => open('knowledge') },
    { label: '标记当前会话', click: () => open('tags') },
    { label: '话术列表', click: () => open('phrases') },
    { type: 'separator' },
    { label: '设置', click: openSettings },
    { label: '隐藏小窗', click: hideFloating },
    { label: '退出', click: () => app.quit() }
  ])

  // 同一应用的其他页面和子帧也不能借助手调用模型、写剪贴板或移动小窗。
  const from = (event: IpcMainInvokeEvent, win?: BrowserWindow | null) =>
    !!win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame
  const isFloating = (event: IpcMainInvokeEvent) => from(event, floating.win)
  const isMain = (event: IpcMainInvokeEvent) => from(event, mainWindow())
  ipcMain.handle('assistant:showContacts', (event, force) => {
    if (isFloating(event) && floating.win?.isVisible()) void replies.openContacts(force === true)
  })
  ipcMain.on('assistant:filterContacts', (event, query) => {
    if (isFloating(event) && floating.win?.isVisible()) replies.filterContacts(query)
  })
  ipcMain.handle('assistant:generate', (event, key: string) => {
    if (isFloating(event) && floating.win?.isVisible() && typeof key === 'string') {
      const person = replies.person(key)
      if (person) void inbox.manual(person)
      else if (!key && !replies.useChatHistory) void replies.generate('')
    }
  })
  ipcMain.on('assistant:displayed', (event, key: string, requestId: number) => {
    if (isFloating(event) && floating.win?.isVisible() && floatingState !== 'idle') inbox.displayed(key, requestId)
  })
  ipcMain.handle('assistant:getQueue', event => {
    if (isFloating(event)) return { ...inbox.view(), side: floating.side }
  })
  ipcMain.handle('assistant:queueAction', (event, action: QueueAction, key?: string) => {
    if (isFloating(event) && floating.win?.isVisible() && floatingState !== 'idle') inbox.action(action, key)
  })
  ipcMain.handle('assistant:attend', async (event, scope: string, key: string) => {
    if (!allowed(event, scope) || !inbox.view().rows.some(row => row.key === key)) return
    if (floatingState !== 'picker') await replies.openContacts()
    if (allowed(event, scope) && floating.win?.isVisible()) inbox.action('select', key)
  })
  ipcMain.handle('assistant:setQueueOptions', (event, scope: string, value: QueueOptions) => {
    if (!allowed(event, scope) || !value || typeof value !== 'object') return false
    const checked = queueOptions(value)
    if (Object.entries(checked).some(([key, v]) => value[key as keyof QueueOptions] !== v)) return false
    config.set('assistantQueueOptions', checked)
    if (!checked.restore && account()) {
      try { store.write(account(), []) } catch { return false }
    }
    inbox.configure()
    return true
  })
  let learningTimer: ReturnType<typeof setInterval> | undefined
  let dueTimer: ReturnType<typeof setTimeout> | undefined
  function scheduleLearning() {
    clearTimeout(dueTimer)
    dueTimer = undefined
    if (!learningTimer || !replies.unlocked || !replies.useChatHistory) return
    const owner = account()
    if (!owner) return
    let next = Infinity
    try {
      next = nextBatchAt(clinic.work(owner).work, clinic.learningStatus(owner), Date.now())
    } catch { return }
    if (!Number.isFinite(next)) return
    // setTimeout 上限约 24.8 天；更远的任务先登记上限，到期时再重算。
    const delay = Math.min(Math.max(0, next - Date.now()), 2147483000)
    dueTimer = setTimeout(() => { dueTimer = undefined; checkLearning() }, delay)
    dueTimer.unref()
  }
  async function checkLearning() {
    scheduleLearning()
    if (!replies.unlocked || !replies.useChatHistory) return
    const owner = account()
    const valid = () => !!learningTimer && replies.unlocked && replies.useChatHistory && owner === account()
    try {
      if (owner) await work.due(owner, valid)
      const changed = await clinic.runDue(owner, chats, valid)
      if (changed && valid()) refresh()
    } catch { /* 锁定、数据暂不可用或任务中断，保留原有统计，下一轮重试。 */ }
    finally { if (valid()) scheduleLearning() }
  }
  const allowed = (event: IpcMainInvokeEvent, scope: string) =>
    isMain(event) && replies.unlocked && accountKey(account()) === scope
  ipcMain.handle('assistant:work', async (event, scope: string, action: WorkAction) => {
    if (!allowed(event, scope) || !account() || !action || !replies.chatAvailable) return null
    const owner = account()
    const valid = () => allowed(event, scope) && owner === account() &&
      (!['run', 'topics', 'draft'].includes(action.type) || replies.useChatHistory)
    try {
      const view = await work.action(owner, action, valid)
      if (action.type !== 'read') {
        notifyMain()
        scheduleLearning()
      }
      return view
    } catch { return null }
  })
  ipcMain.handle('assistant:getClinic', event => {
    if (!isMain(event) || !replies.unlocked) return null
    try { return clinic.managementSnapshot(account()) } catch { return null }
  })
  ipcMain.handle('assistant:parseImport', async (event, scope: string, mode: ImportMode, text: string) => {
    const valid = () => allowed(event, scope) && clinic.access(account()).canManage
    if (!valid()) return { error: '请先解锁并核对资料管理权限。' }
    try {
      return await importer.parse(readAssistantModel(config), mode, text, clinic.snapshot(account()).knowledge,
        valid, (part, total) => {
          if (valid()) event.sender.send('assistant:importProgress', { part, total })
        })
    } catch { return { error: '无法读取本机资料或模型设置。' } }
  })
  ipcMain.on('assistant:cancelImport', event => { if (isMain(event)) importer.cancel() })
  ipcMain.handle('assistant:changeClinic', async (event, scope: string, revision: number, change: ClinicChange) => {
    if (!allowed(event, scope) || !change) return null
    if ((change.action === 'access' || change.action === 'autoDraft' || change.action === 'autoExpand') && !replies.chatAvailable) return null
    const needsHistory = change.action === 'learn' || change.action === 'feedback' || change.action === 'clearFeedback'
      || (change.action === 'schedule' && change.schedule?.enabled)
      || (change.action === 'autoDraft' && change.enabled)
    const valid = () => allowed(event, scope) && (!needsHistory || replies.useChatHistory)
    if (!valid()) return null
    if (change.action !== 'autoExpand') {
      work.stop()
      importer.cancel()
      inbox.stop()
      replies.reset()
    }
    try {
      const updated = await clinic.change(account(), revision, change, chats, valid)
      if (updated && change.action === 'autoDraft') {
        if (!change.enabled) store.write(account(), [])
        else void inbox.sync(false) // 首次授权从现在开始。重启恢复时才补入旧未读。
      }
      if (updated && change.action === 'schedule') scheduleLearning()
      return updated && valid() ? clinic.managementSnapshot(account()) : null
    } catch { return null } finally { refresh() }
  })
  ipcMain.handle('assistant:getPeople', async (event, scope: string) => {
    if (!allowed(event, scope) || !replies.useChatHistory) return []
    try {
      const list = await fetchPeople(chats, account(), new AbortController().signal)
      return allowed(event, scope) && replies.useChatHistory ? list.map(publicPerson) : []
    } catch { return [] }
  })
  ipcMain.handle('assistant:getLearningSamples', async (event, scope: string, key: string) => {
    const valid = () => allowed(event, scope) && replies.useChatHistory
    if (!valid()) return null
    try {
      const samples = await clinic.learningSamples(account(), key, chats, valid)
      return valid() ? samples : null
    } catch { return null }
  })
  ipcMain.handle('assistant:copyPhrase', async (event, scope: string, request: PhraseCopy) => {
    const valid = () => allowed(event, scope)
    if (!valid()) return false
    try { return await phrases.copy(account(), request, valid) } catch { return false }
  })
  const accessProfile = async (event: IpcMainInvokeEvent, scope: string, key: string,
    action: { type: 'read' } | { type: 'edit'; profile: ProfileEdit } | { type: 'source'; revision: string; index: number }) => {
    const valid = () => allowed(event, scope) && replies.useChatHistory
    if (!valid()) return null
    try {
      const list = await fetchPeople(chats, account(), new AbortController().signal)
      const person = list.find(row => row.key === key)
      if (!person || !valid()) return null
      if (action.type === 'source') {
        return await memory.source(chats, account(), person.sessionId, action.revision, action.index, valid)
      }
      if (action.type === 'edit') {
        const saved = await memory.edit(account(), person.sessionId, action.profile, valid)
        if (saved && valid()) { replies.invalidateProfile(key); inbox.invalidate(key) }
        return valid() ? saved : null
      }
      const record = await memory.read(account(), person.sessionId)
      if (record === null || !valid()) return null
      return customerProfile(account(), person.sessionId, record)
    } catch { return null }
  }
  ipcMain.handle('assistant:getProfile', (event, scope: string, key: string) => accessProfile(event, scope, key, { type: 'read' }))
  ipcMain.handle('assistant:saveProfile', (event, scope: string, key: string, profile: ProfileEdit) =>
    profile ? accessProfile(event, scope, key, { type: 'edit', profile }) : null)
  ipcMain.handle('assistant:profileSource', (event, scope: string, key: string, revision: string, index: number) =>
    accessProfile(event, scope, key, { type: 'source', revision, index }))
  ipcMain.handle('assistant:setRecentCount', (event, count: number) => {
    if (!isMain(event)) return
    if (replies.unlocked && Number.isInteger(count) && count >= 1 && count <= 50) {
      config.set('assistantRecentCount', count)
      refresh()
    }
    return getState()
  })
  ipcMain.handle('assistant:copyChoice', (event, requestId: number, index: number, paste) => {
    if (!isFloating(event) || !floating.win?.isVisible() || floatingState === 'idle') return
    if (replies.useChatHistory) return inbox.copyChoice(requestId, index, paste === true)
    return replies.copyChoice(requestId, index, false)
  })
  ipcMain.handle('assistant:openSettings', event => {
    if (!isFloating(event)) return
    replies.cancel()
    openSettings()
  })
  ipcMain.on('assistant:setLocked', (event, locked: boolean) => {
    if (isMain(event) && typeof locked === 'boolean') {
      if (locked) { work.stop(); importer.cancel() }
      replies.setLocked(locked)
      refresh()
    }
  })
  ipcMain.handle('assistant:clearMemory', (event, scope: string) => {
    if (!allowed(event, scope)) return false
    const account = config.getMyWxidCleaned()
    if (!account) return false
    inbox.stop()
    replies.cancel()
    const cleared = memory.clear(account)
    refresh()
    return cleared
  })
  ipcMain.handle('assistant:cancel', event => { if (isFloating(event)) replies.cancel() })
  ipcMain.handle('assistant:showMenu', event => {
    if (isFloating(event)) return new Promise<void>(resolve => menu.popup({ window: floating.win, callback: resolve }))
  })
  ipcMain.handle('assistant:open', event => {
    if (from(event, onboardingWindow())) {
      // 在主窗口打开助手，保留配置向导和用户原有的聊天偏好。
      replies.setGeneralOnly(true)
      if (getState().configured) open()
      else openSettings()
      refresh()
      return
    }
    if (isMain(event)) open()
  })
  ipcMain.handle('assistant:showFloating', event => { if (isMain(event)) showFloating() })
  ipcMain.handle('assistant:hideFloating', event => { if (isMain(event)) hideFloating() })
  ipcMain.handle('assistant:getFloatingBounds', event => {
    if (isFloating(event)) return floating.win?.getBounds()
  })
  ipcMain.on('assistant:setFloatingBounds', (event, point: AssistantPoint) => {
    if (point && isFloating(event)) floating.move(point)
  })
  ipcMain.handle('assistant:getState', event => { if (isMain(event)) return getState() })
  ipcMain.handle('assistant:setUseChatHistory', (event, enabled: boolean) => {
    if (!isMain(event)) return
    if (replies.unlocked && replies.chatAvailable) {
      replies.reset()
      if (!enabled) work.stop()
      config.set('assistantUseChatHistory', enabled === true)
      refresh()
    }
    return getState()
  })

  return {
    open, showFloating,
    connected() {
      replies.syncContacts(!!floating.win?.isVisible())
      void inbox.sync()
    },
    disconnect() {
      work.stop()
      inbox.stop()
      replies.reset()
    },
    restore() {
      replies.setGeneralOnly(false)
      if (!learningTimer) {
        learningTimer = setInterval(checkLearning, 60 * 1000)
        learningTimer.unref()
        // 睡眠恢复、解锁或跨日时立即重算并补最近一次欠执行任务；同一代次只执行一次。
        powerMonitor.on('resume', checkLearning)
        powerMonitor.on('unlock-screen', checkLearning)
      }
      void checkLearning()
      if (config.get('assistantFloatingEnabled')) floating.show()
      refresh()
    },
    configChanged(key: string) {
      if (/^(aiModelApi|aiInsightApi|myWxid|dbPath|onboardingDone|assistantUseChatHistory|clear)/.test(key)) {
        work.stop()
        inbox.stop()
        importer.cancel()
        replies.reset()
        scheduleLearning()
        refresh()
      }
    },
    destroy() {
      work.stop()
      inbox.stop()
      importer.cancel()
      clearInterval(learningTimer)
      learningTimer = undefined
      clearTimeout(dueTimer)
      dueTimer = undefined
      powerMonitor.off('resume', checkLearning)
      powerMonitor.off('unlock-screen', checkLearning)
      replies.reset()
      floating.win?.destroy()
    }
  }
}
