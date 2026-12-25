import { fetchPicker, type AssistantChats } from './assistantContextService'

type Directory = Awaited<ReturnType<typeof fetchPicker>>
type Entry = {
  account: string
  controller: AbortController
  value?: Directory
  updated: number
  pending?: Promise<Directory>
  timer?: ReturnType<typeof setTimeout>
  unsubscribe?: () => void
}

export function assistantTiming(stage: '名单' | '刷新' | '窗口识别' | '准备请求', start: number, count = 0, hit = false) {
  if (process.env.OCUAI_ASSISTANT_TIMING === '1') {
    console.debug('[Assistant]', stage, { ms: Math.round(performance.now() - start), count, hit })
  }
}

// 每次只保留一个工作号的名单。关闭选人面板不影响预热，锁定、切号和隐藏浮窗则释放。
export class AssistantPickerCache {
  private entry?: Entry

  constructor(private readonly chats: AssistantChats) {}

  clear() {
    const entry = this.entry
    this.entry = undefined
    entry?.controller.abort()
    clearTimeout(entry?.timer)
    entry?.unsubscribe?.()
  }

  private refresh(entry: Entry): Promise<Directory> {
    if (entry.pending) return entry.pending
    const start = performance.now()
    entry.pending = fetchPicker(this.chats, entry.account, entry.controller.signal).then(value => {
      entry.controller.signal.throwIfAborted()
      entry.value = value
      entry.updated = Date.now()
      assistantTiming('刷新', start, value.people.length)
      return value
    }).catch(error => {
      if (this.entry === entry) this.clear()
      throw error
    }).finally(() => { entry.pending = undefined })
    return entry.pending
  }

  private changed(entry: Entry) {
    if (this.entry !== entry || entry.timer) return
    // 合并连发通知，更新下一次展开的顺序，避免把客服正在点击的行移走。
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      if (this.entry !== entry) return
      if (this.chats.isAssistantConnected?.() === false) return this.clear()
      if (entry.pending) return this.changed(entry)
      void this.refresh(entry).catch(() => {})
    }, Math.max(700, entry.updated + 3000 - Date.now()))
    entry.timer.unref()
  }

  peek(account: string) {
    const entry = this.entry
    if (!entry) return
    if (entry.account !== account || (entry.value && this.chats.isAssistantConnected?.() === false)) {
      this.clear()
      return
    }
    // 未收到变化通知时，长时间闲置后再点开也能重新同步。
    if (entry.value && Date.now() - entry.updated > 15000) this.changed(entry)
    return entry.value
  }

  load(account: string) {
    if (this.entry?.account !== account) {
      this.clear()
      const entry: Entry = { account, controller: new AbortController(), updated: 0 }
      this.entry = entry
      entry.unsubscribe = this.chats.addDbMonitorListener?.(() => this.changed(entry))
    }
    return this.refresh(this.entry)
  }
}
