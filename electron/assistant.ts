import { app, clipboard, ipcMain, Menu, safeStorage, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import { readChatWindow } from './services/assistantChatProbe'
import { AssistantMemory, customerProfile, localMemoryStore, type MemoryStore } from './services/assistantMemory'
import type { AssistantPoint, AssistantState, AssistantTab } from '../shared/assistant'
import type { ConfigService } from './services/config'
import { accountKey, fetchPeople, publicPerson, type AssistantChats, type ChatProbe } from './services/assistantContextService'
import { AssistantClinic } from './services/assistantClinic'
import type { ClinicChange, ProfileEdit } from '../shared/clinic'
import { AssistantReplyService } from './services/assistantReplyService'
import { readAssistantModel, usesThinkingFallback } from './services/assistantStreamService'
import { FloatingWindow } from './windows/floatingWindow'

interface AssistantOptions {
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

export function registerAssistant({ config, chats, mainWindow, onboardingWindow, navigateMain, copy, probe, memoryStore, clinicStore }: AssistantOptions) {
  const refresh = () => {
    const win = mainWindow()
    if (win && !win.isDestroyed()) win.webContents.send('assistant:stateChange')
  }
  const floating = new FloatingWindow(config, hideFloating, refresh, () => replies.cancel())
  let collapse: ReturnType<typeof setTimeout> | undefined

  const clinic = clinicStore ?? new AssistantClinic(join(app.getPath('userData'), 'assistant-clinic'))
  const memory = new AssistantMemory(memoryStore ?? localMemoryStore(join(app.getPath('userData'), 'assistant-memory'), safeStorage), refresh)
  const replies = new AssistantReplyService(config, chats, {
    copy: copy ?? (text => clipboard.writeText(text)),
    delta: text => floating.win?.webContents.send('assistant:stream', text),
    status: status => {
      clearTimeout(collapse)
      floating.resizeFor(status.state, 'target' in status && !!status.target?.price)
      floating.win?.webContents.send('assistant:status', status)
      if (status.state === 'done' || status.state === 'error') {
        refresh()
        if (status.state === 'done' || !status.target?.price) {
          collapse = setTimeout(() => replies.cancel(), status.state === 'done' ? 2000 : 8000)
        }
      }
    }
  }, probe ?? readChatWindow, memory, clinic)

  function showFloating() {
    config.set('assistantFloatingEnabled', true)
    floating.show()
  }

  function hideFloating() {
    replies.cancel()
    config.set('assistantFloatingEnabled', false)
    floating.win?.hide()
    refresh()
  }

  function open(tab: AssistantTab = 'overview') {
    navigateMain('/home?assistant=' + tab)
  }

  function getState(): AssistantState {
    const unlocked = replies.unlocked
    const model = unlocked ? readAssistantModel(config) : null
    return {
      version: app.getVersion(),
      model: model?.model ?? '',
      configured: !!(model?.apiBaseUrl && model.apiKey),
      unlocked,
      floating: !!floating.win?.isVisible(),
      chatAvailable: replies.chatAvailable,
      useChatHistory: replies.useChatHistory,
      recentCount: replies.recentCount,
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
    { label: '推荐话术', click: () => open('recommend') },
    { type: 'separator' },
    { label: '设置', click: () => open('settings') },
    { label: '隐藏小窗', click: hideFloating },
    { label: '退出', click: () => app.quit() }
  ])

  // 同一应用的其他页面和子帧也不能借助手调用模型、写剪贴板或移动小窗。
  const from = (event: IpcMainInvokeEvent, win?: BrowserWindow | null) =>
    !!win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame
  const isFloating = (event: IpcMainInvokeEvent) => from(event, floating.win)
  const isMain = (event: IpcMainInvokeEvent) => from(event, mainWindow())
  ipcMain.handle('assistant:showContacts', event => {
    if (isFloating(event) && floating.win?.isVisible()) void replies.openContacts()
  })
  ipcMain.handle('assistant:generate', (event, key: string) => {
    if (isFloating(event) && floating.win?.isVisible() && typeof key === 'string') void replies.generate(key)
  })
  const account = () => config.getMyWxidCleaned() || ''
  const allowed = (event: IpcMainInvokeEvent, scope: string) =>
    isMain(event) && replies.unlocked && accountKey(account()) === scope
  ipcMain.handle('assistant:getClinic', event => {
    if (!isMain(event) || !replies.unlocked) return null
    try { return clinic.snapshot(account()) } catch { return null }
  })
  ipcMain.handle('assistant:changeClinic', async (event, scope: string, revision: number, change: ClinicChange) => {
    if (!allowed(event, scope) || !change) return null
    const valid = () => allowed(event, scope) && (change.action !== 'learn' || replies.useChatHistory)
    if (!valid()) return null
    replies.reset()
    try {
      const updated = await clinic.change(account(), revision, change, chats, valid)
      refresh()
      return updated
    } catch { return null }
  })
  ipcMain.handle('assistant:getPeople', async (event, scope: string) => {
    if (!allowed(event, scope) || !replies.useChatHistory) return []
    try {
      const list = await fetchPeople(chats, account(), new AbortController().signal)
      return allowed(event, scope) && replies.useChatHistory ? list.map(publicPerson) : []
    } catch { return [] }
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
        if (saved && valid()) replies.invalidateProfile(key)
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
  ipcMain.handle('assistant:copyChoice', (event, requestId: number, index: number) => {
    if (isFloating(event) && floating.win?.isVisible()) replies.copyChoice(requestId, index)
  })
  ipcMain.handle('assistant:openSettings', event => {
    if (!isFloating(event)) return
    replies.cancel()
    open('settings')
  })
  ipcMain.on('assistant:setLocked', (event, locked: boolean) => {
    if (isMain(event) && typeof locked === 'boolean') {
      replies.setLocked(locked)
      refresh()
    }
  })
  ipcMain.handle('assistant:clearMemory', (event, scope: string) => {
    if (!allowed(event, scope)) return false
    const account = config.getMyWxidCleaned()
    if (!account) return false
    replies.cancel()
    return memory.clear(account)
  })
  ipcMain.handle('assistant:cancel', event => { if (isFloating(event)) replies.cancel() })
  ipcMain.handle('assistant:showMenu', event => {
    if (isFloating(event)) menu.popup({ window: floating.win })
  })
  ipcMain.handle('assistant:open', event => {
    if (from(event, onboardingWindow())) {
      // 在主窗口打开助手，保留配置向导和用户原有的聊天偏好。
      replies.setGeneralOnly(true)
      open(getState().configured ? 'overview' : 'settings')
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
      config.set('assistantUseChatHistory', enabled === true)
      refresh()
    }
    return getState()
  })

  return {
    open, showFloating,
    restore() {
      replies.setGeneralOnly(false)
      if (config.get('assistantFloatingEnabled')) floating.show()
      refresh()
    },
    configChanged(key: string) {
      if (/^(aiModelApi|aiInsightApi|myWxid|dbPath|onboardingDone|assistantUseChatHistory|clear)/.test(key)) {
        replies.reset()
        refresh()
      }
    },
    destroy() {
      replies.reset()
      floating.win?.destroy()
    }
  }
}
