import { app, clipboard, ipcMain, Menu, safeStorage, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import { readChatWindow } from './services/assistantChatProbe'
import { AssistantMemory, localMemoryStore, type MemoryStore } from './services/assistantMemory'
import type { AssistantPoint, AssistantState, AssistantTab } from '../shared/assistant'
import type { ConfigService } from './services/config'
import type { AssistantChats, ChatProbe } from './services/assistantContextService'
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
}

export function registerAssistant({ config, chats, mainWindow, onboardingWindow, navigateMain, copy, probe, memoryStore }: AssistantOptions) {
  const refresh = () => {
    const win = mainWindow()
    if (win && !win.isDestroyed()) win.webContents.send('assistant:stateChange')
  }
  const floating = new FloatingWindow(config, hideFloating, refresh, () => replies.cancel())
  let collapse: ReturnType<typeof setTimeout> | undefined

  const memory = new AssistantMemory(memoryStore ?? localMemoryStore(join(app.getPath('userData'), 'assistant-memory'), safeStorage), refresh)
  const replies = new AssistantReplyService(config, chats, {
    copy: copy ?? (text => clipboard.writeText(text)),
    delta: text => floating.win?.webContents.send('assistant:stream', text),
    status: status => {
      clearTimeout(collapse)
      floating.resizeFor(status.state)
      floating.win?.webContents.send('assistant:status', status)
      if (status.state === 'done' || status.state === 'error') {
        refresh()
        collapse = setTimeout(() => replies.cancel(), status.state === 'done' ? 2000 : 6000)
      }
    }
  }, probe ?? readChatWindow, memory)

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
      memoryState: memory.state,
      thinkingFallback: !!model && usesThinkingFallback(model)
    }
  }

  const menu = Menu.buildFromTemplate([
    { label: '打开回复助手', click: () => open() },
    { type: 'separator' },
    { label: '查看人物画像', click: () => open('profile') },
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
  ipcMain.handle('assistant:generate', event => {
    if (isFloating(event) && floating.win?.isVisible()) void replies.generate()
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
  ipcMain.handle('assistant:clearMemory', event => {
    if (!isMain(event) || !replies.unlocked) return false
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
