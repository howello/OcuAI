import { AssistantInbox, type InboxPort } from './assistantInbox'
import type { AssistantChats } from './assistantContextService'
import type { AssistantClinic } from './assistantClinic'
import type { AssistantReplyService } from './assistantReplyService'
import type { ConfigService } from './config'
import { readAssistantModel } from './assistantStreamService'
import { queueOptions } from '../../shared/assistantQueue'

type Observer = { changed: InboxPort['changed']; incoming?: () => void }

// 接待只跟随连接、账号、解锁和历史授权。没有界面订阅时仍监听消息、预生成并持久化。
export class AssistantReception {
  readonly inbox: AssistantInbox
  private connected = false
  private listeners = new Set<Observer>()

  constructor(chats: AssistantChats, config:ConfigService, clinic:AssistantClinic,
    replies:Pick<AssistantReplyService,'draft'|'knownPeople'|'unlocked'|'useChatHistory'>,
    delivery:Pick<InboxPort,'copy'|'paste'|'store'>) {
    const owner = () => config.getMyWxidCleaned() || ''
    this.inbox = new AssistantInbox(chats, {
      ...delivery,
      account: () => this.connected && replies.unlocked && replies.useChatHistory ? owner() : '',
      options: () => queueOptions(config.get('assistantQueueOptions')),
      phrases: () => clinic.phrases(),
      autoExpand: () => clinic.autoExpandEnabled(owner()),
      automatic: () => {
        if (!clinic.autoDraftEnabled(owner())) return false
        const model = readAssistantModel(config)
        return !!(model.apiBaseUrl && model.apiKey)
      },
      generate: (...args) => replies.draft(...args),
      knownPeople: id => replies.knownPeople(id),
      changed: streaming => this.emit(listener => listener.changed(streaming)),
      incoming: () => this.emit(listener => listener.incoming?.())
    })
  }

  private emit(notify: (listener:Observer)=>void) {
    for (const listener of this.listeners) {
      try { notify(listener) } catch { /* 窗口可能正在销毁，不中断其他订阅或接待。 */ }
    }
  }

  subscribe(observer:Observer) {
    this.listeners.add(observer)
    return () => { this.listeners.delete(observer) }
  }

  get active() { return this.connected }

  start() {
    this.connected = true
    return this.sync()
  }

  sync() { return this.inbox.sync() }

  stop() {
    this.connected = false
    this.inbox.stop()
  }
}
