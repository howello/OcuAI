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
import { promptList, savePrompt } from './prompts/catalog'
import type { PromptEdit } from '../shared/assistantPrompts'
import { AssistantReception } from './services/assistantReception'
import { AssistantPhrases } from './services/assistantPhrases'
import { AssistantReplyService } from './services/assistantReplyService'
import { parseResult } from './services/assistantWorkTasks'
import { AssistantWork } from './services/assistantWork'
import { nextBatchAt, type WorkAction } from '../shared/assistantWork'
import { readAssistantModel, streamReply, AssistantError, usesThinkingFallback } from './services/assistantStreamService'
import { FloatingWindow } from './windows/floatingWindow'

import { analyticsService } from './services/analyticsService'
import { matchesMenuCode } from '../shared/advancedMenus'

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
    notifyMain()
  }
  const floating = new FloatingWindow(config, hideFloating, refresh, () => { replies.syncContacts(false); replies.cancel() }, icon, () => { replies.cancel() })
  let floatingState: AssistantStatus['state'] = 'idle'
  const notifyMain = () => {
    const win = mainWindow()
    if (win && !win.isDestroyed()) win.webContents.send('assistant:stateChange')
  }

  const clinic = clinicStore ?? new AssistantClinic(join(app.getPath('userData'), 'assistant-clinic'))
  const importer = new AssistantImport()
  const memory = new AssistantMemory(memoryStore ?? localMemoryStore(join(app.getPath('userData'), 'assistant-memory'), safeStorage), refresh)
  const writeText = copy ?? ((text: string) => {
    clipboard.writeText(text)
    if (clipboard.readText().replace(/\r\n/g,'\n') !== text.replace(/\r\n/g,'\n')) {
      throw new Error('剪贴板写入失败')
    }
  })
  const phrases = new AssistantPhrases(clinic, writeText)
  const replies = new AssistantReplyService(config, chats, {
    copy: writeText,
    delta: text => floating.win?.webContents.send('assistant:stream', text),
    status: status => {
      floatingState = status.state
      if (status.state === 'idle') inbox.detach()
      publish(true)
      floating.win?.webContents.send('assistant:status', status)
    }
  }, probe ?? readChatWindow, memory, clinic)
  const account = () => config.getMyWxidCleaned() || ''
  function publish(streaming = false) {
    if (floating.win && !floating.win.isDestroyed()) {
      const view = inbox.view()
      const generic = !['idle', 'picker', 'loading'].includes(floatingState)
      floating.resizeFor(floatingState, floatingState !== 'idle' && (!!view.selected || generic), !!view.matches?.length)
      floating.win.webContents.send('assistant:queue', { ...view, side: floating.side })
    }
    if (!streaming) notifyMain()
  }
  clinic.merge = signal => {
    const model = readAssistantModel(config)
    if (!model.apiBaseUrl || !model.apiKey) return undefined
    return async (item,candidates)=>{
      const fields = ({title,body,kind}:typeof item)=>({title,body,kind})
      const payload = JSON.stringify({item:fields(item),candidates:candidates.map(fields)})
      const out = parseResult(await streamReply(model,payload,signal,()=>{},'merge'))
      if (!Number.isInteger(out.index) || out.index < -1 || out.index >= candidates.length) throw new Error('无效的合并结果')
      return out
    }
  }
  const work = new AssistantWork(clinic, chats, (purpose, payload, signal) => {
    const model = readAssistantModel(config)
    if (!model.apiBaseUrl || !model.apiKey) throw new AssistantError('请先配置模型。')
    return streamReply(model, JSON.stringify(payload), signal, () => {}, purpose)
  }, () => floatingState === 'generating' || inbox.view().rows.some(row => row.state === '生成中'))
  const options = () => queueOptions(config.get('assistantQueueOptions'))
  const store = queueStore(join(app.getPath('userData'), 'assistant-queue'))
  const reception = new AssistantReception(chats, config, clinic, replies, {
    store, copy: writeText,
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

  const inbox = reception.inbox
  const unsubscribeReception = reception.subscribe({
    changed: publish,
    incoming: () => {
      if (floatingState === 'idle' && floating.win?.isVisible() && replies.unlocked && replies.useChatHistory) {
        void replies.openContacts(false, true)
      }
    }
  })

  function showFloating() {
    config.set('assistantFloatingEnabled', true)
    floating.show()
  }

  function hideFloating() {
    requested = undefined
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
      recentCount: replies.recentCount,
      queueOptions: options(),
      sent: unlocked ? inbox.sentToday() : [],
      queue: unlocked ? inbox.view().rows : [],
      accountScope: unlocked ? accountKey(config.getMyWxidCleaned() || '') : '',
      memoryState: memory.state,
      memoryProgress: unlocked ? memory.progress : undefined,
      thinkingFallback: !!model && usesThinkingFallback(model)
    }
  }

  const menu = Menu.buildFromTemplate([
    { label: '打开回复助手', click: () => open() },
    { type: 'separator' },
    { label: '咨询者画像', click: () => open('profile') },
    { label: '我的客服画像', click: () => open('style') },
    { label: '医院知识库', click: () => open('knowledge') },
    { label: '话术列表', click: () => open('phrases') },
    { label: '会话标记', click: () => open('tags') },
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
  let advancedFor: string | undefined
  const setAdvanced = (visible: boolean) => {
    advancedFor = visible ? account() : undefined
    const win = mainWindow()
    if (win && !win.isDestroyed()) win.webContents.send('assistant:menus', visible)
  }
  ipcMain.handle('assistant:prompts', event => {
    if (!isMain(event) || !replies.unlocked) return []
    return promptList(config)
  })
  ipcMain.handle('assistant:savePrompt', (event, edit:PromptEdit) => {
    if (!isMain(event) || !replies.unlocked) return null
    return savePrompt(config,edit)
  })
  ipcMain.handle('assistant:advancedMenus', (event, code) => {
    if (!isMain(event) || !replies.unlocked) return false
    if (code === undefined) return advancedFor === account()
    if (!matchesMenuCode(code)) return false
    setAdvanced(true)
    return true
  })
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
  ipcMain.handle('assistant:today',async (event,scope:string,key:string)=>{
    if (!allowed(event,scope) || !replies.useChatHistory) return []
    const rows = await inbox.today(key)
    return allowed(event,scope) ? rows : []
  })
  let requested: {scope: string; key: string} | undefined
  let mounted: Electron.WebContents | undefined
  async function attend() {
    const row = requested
    if (!row || mounted !== floating.win?.webContents || row.scope !== getState().accountScope) return
    if (floatingState !== 'picker') await replies.openContacts(false, true)
    if (requested !== row || row.scope !== getState().accountScope) return
    requested = undefined
    inbox.action('select', row.key)
  }
  ipcMain.handle('assistant:getQueue', event => {
    if (isFloating(event)) {
      mounted = event.sender
      void attend()
      return { ...inbox.view(), side: floating.side }
    }
  })
  ipcMain.handle('assistant:queueAction', (event, action: QueueAction, key?: string, token?: string) => {
    if (!isFloating(event) || !floating.win?.isVisible() || floatingState === 'idle') return
    if (action === 'finish' && key && token) inbox.finish(key,token)
    else inbox.action(action,key)
  })
  ipcMain.handle('assistant:finishRound', (event, scope: string, key: string, token: string) => {
    if (allowed(event,scope)) inbox.finish(key,token)
  })
  ipcMain.handle('assistant:copyMatched', (event,key: string,token: string,id: string,version: number,paste: boolean) => {
    if (isFloating(event) && floating.win?.isVisible() && floatingState !== 'idle' && replies.useChatHistory)
      return inbox.copyChoice(0,0,paste === true,{key,token,id,version})
  })
  ipcMain.handle('assistant:attend', (event, scope: string, key: string) => {
    if (!allowed(event, scope) || !inbox.view().rows.some(row => row.key === key)) return
    requested = {scope,key}
    if (!floating.win?.isVisible()) showFloating()
    return attend()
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
    if (!learningTimer || !reception.active || !replies.unlocked || !replies.useChatHistory) return
    const owner = account()
    if (!owner) return
    let next = Infinity
    try {
      next = nextBatchAt(clinic.work(owner).work, clinic.ruleCount(), Date.now())
    } catch { return }
    if (!Number.isFinite(next)) return
    // setTimeout 上限约 24.8 天；更远的任务先登记上限，到期时再重算。
    const delay = Math.min(Math.max(10000, next - Date.now()), 2147483000)
    dueTimer = setTimeout(() => { dueTimer = undefined; checkLearning() }, delay)
    dueTimer.unref()
  }
  async function checkLearning() {
    if (!reception.active || chats.isAssistantConnected?.()===false || !replies.unlocked || !replies.useChatHistory) return
    const owner = account()
    const valid = () => !!learningTimer && reception.active && replies.unlocked && replies.useChatHistory && owner === account()
    try {
      if (owner && await work.due(owner, valid) && valid()) {
        inbox.refreshMatches()
        refresh()
      }
    } catch { /* 锁定、数据暂不可用或任务中断，保留原有统计，下一轮重试。 */ }
    finally { if (valid()) scheduleLearning() }
  }
  const allowed = (event: IpcMainInvokeEvent, scope: string) =>
    isMain(event) && replies.unlocked && accountKey(account()) === scope
  ipcMain.handle('assistant:receptionStats', async (event, scope, from, to, force) => {
    const valid = () => allowed(event, scope) && replies.chatAvailable
    if (!valid() || typeof from !== 'string' || typeof to !== 'string') return null
    try {
      const result = await analyticsService.receptionStats(from, to, force === true, valid)
      return valid() ? result : null
    } catch { return null }
  })
  ipcMain.handle('assistant:work', async (event, scope: string, action: WorkAction) => {
    if (!allowed(event, scope) || !account() || !action || !replies.chatAvailable) return null
    const owner = account()
    const valid = () => allowed(event, scope) && owner === account() &&
      (['read','stop','settings'].includes(action.type) || replies.useChatHistory)
    try {
      const view = await work.action(owner, action, valid)
      if (!['read','conversation','topics'].includes(action.type)) {
        inbox.refreshMatches()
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
    const valid = () => allowed(event, scope) && !!account()
    if (!valid()) return { error: '请先解锁并选择工作号。' }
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
    if ((change.action === 'autoDraft' || change.action === 'autoExpand') && !replies.chatAvailable) return null
    const needsHistory = change.action === 'autoDraft' && change.enabled
    const valid = () => allowed(event, scope) && (!needsHistory || replies.useChatHistory)
    if (!valid()) return null
    try {
      const updated = await clinic.change(account(), revision, change, valid)
      if (updated) {
        if (change.action === 'autoDraft' || change.action === 'autoExpand') void reception.sync()
        inbox.refreshMatches()
      }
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
  ipcMain.handle('assistant:copyPhrase', async (event, scope: string, request: PhraseCopy) => {
    const valid = () => allowed(event, scope)
    if (!valid()) return false
    try { return await phrases.copy(account(), request, valid) } catch { return false }
  })
  let profileJob: AbortController | undefined
  const accessProfile = async (event: IpcMainInvokeEvent, scope: string, key: string,
    action: { type: 'read' } | { type: 'generate'; job: AbortController } | { type: 'edit'; profile: ProfileEdit } | { type: 'source'; revision: string; index: number }) => {
    const valid = () => allowed(event, scope) && replies.useChatHistory
    if (!valid()) return null
    try {
      const list = await fetchPeople(chats, account(), new AbortController().signal)
      const person = list.find(row => row.key === key)
      if (!person || !valid()) return null
      if (action.type === 'generate') {
        const model = readAssistantModel(config)
        if (!model.apiBaseUrl || !model.apiKey || action.job.signal.aborted) return null
        const ok = await memory.schedule(chats, account(), person.sessionId, model, valid, action.job.signal)
        if (!ok || !valid() || action.job.signal.aborted) return null
        replies.invalidateProfile(key)
        inbox.invalidate(key)
      }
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
  ipcMain.handle('assistant:generateProfile', async (event,scope: string,key: string) => {
    if (!allowed(event,scope) || profileJob) return null
    const job = profileJob = new AbortController()
    try { return await accessProfile(event,scope,key,{type:'generate',job}) }
    finally { if (profileJob === job) profileJob = undefined }
  })
  ipcMain.handle('assistant:cancelProfile',(event,scope: string)=>{
    if (allowed(event,scope) && profileJob) {
      profileJob.abort()
      memory.state = 'idle'
      memory.progress = undefined
      refresh()
    }
  })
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
      if (locked) { setAdvanced(false); work.stop(); importer.cancel() }
      replies.setLocked(locked)
      void reception.sync()
      if (!locked) void checkLearning()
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
    void reception.sync()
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
      void reception.sync()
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
      void reception.sync()
      scheduleLearning()
      refresh()
    }
    return getState()
  })

  return {
    open, showFloating,
    connected() {
      replies.syncContacts(!!floating.win?.isVisible())
      void reception.start()
      void checkLearning()
    },
    disconnect() {
      setAdvanced(false)
      work.stop()
      reception.stop()
      replies.reset()
    },
    restore() {
      replies.setGeneralOnly(false)
      void reception.start()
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
      if (key === 'clear' || advancedFor !== undefined && advancedFor !== account()) setAdvanced(false)
      if (/^(aiModelApi|aiInsightApi|myWxid|dbPath|onboardingDone|assistantUseChatHistory|clear)/.test(key)) {
        work.stop()
        inbox.stop()
        importer.cancel()
        replies.reset()
        void reception.sync()
        scheduleLearning()
        refresh()
      }
    },
    destroy() {
      work.stop()
      unsubscribeReception()
      reception.stop()
      importer.cancel()
      clearInterval(learningTimer)
      learningTimer = undefined
      clearTimeout(dueTimer)
      dueTimer = undefined
      powerMonitor.off('resume', checkLearning)
      powerMonitor.off('unlock-screen', checkLearning)
      replies.reset()
      clinic.close()
      floating.win?.destroy()
    }
  }
}
