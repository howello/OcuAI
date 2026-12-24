import type { AssistantStatus, AssistantTarget } from '../../shared/assistant'
import type { ConfigService } from './config'
import { type AssistantChats, type ChatProbe, forModel, getReplyContext } from './assistantContextService'
import type { AssistantMemory } from './assistantMemory'
import { AssistantError, readAssistantModel, streamReply } from './assistantStreamService'

interface ReplyOutput {
  status: (status: AssistantStatus) => void
  delta: (text: string) => void
  copy: (text: string) => void
}

export function parseChoices(text: string) {
  const lines = text.split(/\r?\n/).map(line => line.trim()
    .replace(/^(?:[-*•]\s+|[（(]?[123一二三][）).、:：](?!\d)\s*)/, '').trim()).filter(Boolean)
  const distinct = new Set(lines.map(line => line.replace(/[。！？!?，,.\s]+$/u, '')))
  if (lines.length !== 3 || distinct.size !== 3 || distinct.has('') || lines.some(line => line.length > 300)) {
    throw new AssistantError('模型未给出三条不同的回复，请重试。')
  }
  return lines
}

export class AssistantReplyService {
  private active?: AbortController
  private generalOnly = false
  private locked = false
  private sequence = 0
  private ready?: { requestId: number; choices: string[]; account: string; target: AssistantTarget }

  constructor(
    private readonly config: ConfigService,
    private readonly chats: AssistantChats,
    private readonly output: ReplyOutput,
    private readonly probe?: ChatProbe,
    private readonly memory?: AssistantMemory
  ) {}

  get unlocked() { return !this.locked && this.config.isUnlocked() }

  get chatAvailable() {
    return !this.generalOnly && this.config.get('onboardingDone') === true
  }

  get useChatHistory() {
    return this.chatAvailable && this.config.get('assistantUseChatHistory') === true
  }

  setLocked(locked: boolean) {
    if (this.locked === locked) return
    this.locked = locked
    if (locked) this.reset()
  }

  setGeneralOnly(enabled: boolean) {
    if (this.generalOnly === enabled) return
    this.reset()
    this.generalOnly = enabled
  }

  cancel() {
    this.active?.abort()
    this.active = undefined
    this.ready = undefined
    this.output.status({ state: 'idle' })
  }

  reset() {
    this.cancel()
    this.memory?.cancel()
  }

  copyChoice(requestId: number, index: number) {
    const pending = this.ready
    if (!pending || pending.requestId !== requestId || !Number.isInteger(index) || index < 0 || index >= 3) return
    this.ready = undefined
    if (!this.unlocked || this.config.getMyWxidCleaned() !== pending.account ||
      (pending.target.source !== 'general' && !this.useChatHistory)) {
      this.output.status({ state: 'error', message: '账号或设置已更改，请重新生成。' })
      return
    }
    const choice = pending.choices[index]
    try {
      this.output.copy(choice)
      this.output.status({ state: 'done', target: pending.target, choice })
    } catch {
      this.output.status({ state: 'error', message: '无法写入剪贴板，请重试。' })
    }
  }

  async generate() {
    this.active?.abort()
    this.ready = undefined
    const job = new AbortController()
    this.active = job
    this.output.status({ state: 'generating' })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (!this.unlocked) throw new AssistantError('请先在主窗口解锁。')
      const model = readAssistantModel(this.config)
      if (!model.apiBaseUrl || !model.apiKey) throw new AssistantError('请先在助手设置中配置模型。')
      const account = this.config.getMyWxidCleaned()
      const useHistory = this.useChatHistory
      const valid = () => this.unlocked && this.config.getMyWxidCleaned() === account && this.useChatHistory === useHistory
      const current = () => this.active === job && valid()
      timer = setTimeout(() => {
        if (this.active !== job) return
        this.active = undefined
        job.abort()
        this.output.status({ state: 'error', message: '生成超时，请稍后重试。' })
      }, model.timeoutMs)

      const conversation = useHistory ? await getReplyContext(this.chats, account, job.signal, this.probe) : undefined
      if (!current()) throw new AssistantError('账号或设置已更改，请重试。')
      const record = conversation ? await this.memory?.read(account, conversation.sessionId) : undefined
      if (!current()) throw new AssistantError('账号或设置已更改，请重试。')
      const target: AssistantTarget = {
        source: conversation?.source || 'general', name: conversation?.name || '通用回复', hasMemory: !!record
      }
      const context = conversation ? JSON.stringify({
        now: new Date().toLocaleString('zh-CN'), historySummary: record?.summary, recent: forModel(conversation.recent)
      }) : ''
      this.output.status({ state: 'generating', target })
      const text = await streamReply(model, context, job.signal, delta => {
        if (current()) this.output.delta(delta)
      })
      if (!current()) throw new AssistantError('账号或设置已更改，请重试。')
      const choices = parseChoices(text)
      const requestId = ++this.sequence
      this.ready = { requestId, choices, account, target }
      this.output.status({ state: 'ready', requestId, choices, target })
      // 首次生成不等摘要。收起候选不会中断后台更新，账号、锁定或设置变化则会取消。
      if (conversation && record !== null) {
        void this.memory?.schedule(this.chats, account, conversation.sessionId, model, valid)
      }
    } catch (error) {
      if (this.active !== job) return
      this.output.status({ state: 'error', message: error instanceof AssistantError ? error.message : '生成失败，请稍后重试。' })
    } finally {
      clearTimeout(timer)
      if (this.active === job) this.active = undefined
    }
  }
}
