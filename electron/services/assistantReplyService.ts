import { splitReplies } from '../../shared/clinic'
import { AssistantClinic } from './assistantClinic'
import { consultationWithRecord, checkChoices } from './assistantConsultation'
import type { AssistantStatus, AssistantTarget } from '../../shared/assistant'
import type { ConfigService } from './config'
import { type AssistantChats, type ChatProbe, type ChatPerson, fetchPicker, publicPerson, forModel, getReplyContext, lastIncoming } from './assistantContextService'
import type { IncomingDraft } from './assistantInbox'
import type { AssistantMemory } from './assistantMemory'
import { AssistantError, readAssistantModel, streamReply } from './assistantStreamService'

interface ReplyOutput {
  status: (status: AssistantStatus) => void
  delta: (text: string) => void
  copy: (text: string) => void
}

export function parseChoices(text: string) {
  const lines = splitReplies(text)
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
  private selectedKey?: string
  private picker?: { account: string; people: ChatPerson[] }
  private ready?: { requestId: number; choices: string[]; account: string; target: AssistantTarget; automatic?: IncomingDraft }

  constructor(
    private readonly config: ConfigService,
    private readonly chats: AssistantChats,
    private readonly output: ReplyOutput,
    private readonly probe?: ChatProbe,
    private readonly memory?: AssistantMemory,
    private readonly clinic = new AssistantClinic()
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
    this.selectedKey = undefined
    this.active = undefined
    this.ready = undefined
    this.picker = undefined
    this.output.status({ state: 'idle' })
  }

  reset() {
    this.cancel()
    this.memory?.cancel()
    this.clinic.stop()
  }

  invalidateProfile(key: string) {
    if (key === this.selectedKey) this.cancel()
  }

  private async stillIncoming(job: IncomingDraft) {
    if (!job.valid() || !this.unlocked || !this.useChatHistory) return false
    try {
      const page = await this.chats.getLatestMessages(job.person.sessionId, 5)
      return job.valid() && page.success && lastIncoming(page.messages || [], job.person.sessionId)?.token === job.token
    } catch { return false }
  }

  async copyChoice(requestId: number, index: number) {
    const pending = this.ready
    if (!pending || pending.requestId !== requestId || !Number.isInteger(index) || index < 0 || index >= 3) return
    if (pending.automatic) {
      const current = await this.stillIncoming(pending.automatic)
      if (this.ready !== pending) return
      if (!current) {
        this.ready = undefined
        this.output.status({ state: 'error', message: '消息已变化或暂时无法核对，请重新选择联系人。' })
        return
      }
    }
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

  get recentCount() {
    const limit = this.config.get('assistantRecentCount')
    return Number.isInteger(limit) && limit >= 1 && limit <= 50 ? limit : 10
  }

  async openContacts() {
    this.active?.abort()
    this.selectedKey = undefined
    this.ready = undefined
    this.picker = undefined
    const job = new AbortController()
    this.active = job
    this.output.status({ state: 'loading' })
    try {
      if (!this.unlocked) throw new AssistantError('请先在主窗口解锁。')
      const account = this.config.getMyWxidCleaned()
      const history = this.useChatHistory
      const { people, groupDetected } = history
        ? await fetchPicker(this.chats, account, job.signal, this.probe)
        : { people: [], groupDetected: false }
      if (this.active !== job) return
      if (!this.unlocked || history !== this.useChatHistory || account !== this.config.getMyWxidCleaned()) {
        throw new AssistantError('账号或设置已更改，请重新选择。')
      }
      this.picker = { account, people }
      this.output.status({ state: 'picker', people: people.map(publicPerson), limit: this.recentCount, history, groupDetected })
    } catch (error) {
      if (this.active === job) this.output.status({ state: 'error', message: error instanceof AssistantError ? error.message : '无法读取联系人。' })
    } finally {
      if (this.active === job) this.active = undefined
    }
  }

  async generate(key = '', automatic?: IncomingDraft) {
    if (automatic && (!automatic.valid() || !this.useChatHistory || automatic.person.key !== key)) {
      this.cancel()
      return
    }
    this.active?.abort()
    this.selectedKey = undefined
    this.ready = undefined
    const job = new AbortController()
    this.active = job
    this.output.status({ state: 'generating' })
    let target: AssistantTarget | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (!this.unlocked) throw new AssistantError('请先在主窗口解锁。')
      const model = readAssistantModel(this.config)
      if (!model.apiBaseUrl || !model.apiKey) throw new AssistantError('请先在「设置 → AI 设置 → 基础配置」中配置模型。')
      const account = this.config.getMyWxidCleaned()
      const useHistory = this.useChatHistory
      if (automatic) this.picker = { account, people: [automatic.person] }
      const selected = this.picker?.account === account ? this.picker.people.find(person => person.key === key) : undefined
      if ((useHistory && !selected) || (!useHistory && key)) throw new AssistantError('请重新选择咨询者。')
      this.selectedKey = selected?.key
      const valid = () => this.unlocked && this.config.getMyWxidCleaned() === account && this.useChatHistory === useHistory
      const current = () => this.active === job && valid() && (!automatic || automatic.valid())
      timer = setTimeout(() => {
        if (this.active !== job) return
        this.active = undefined
        job.abort()
        this.output.status({ state: 'error', message: '生成超时，请稍后重试。' })
      }, model.timeoutMs)

      const conversation = selected ? await getReplyContext(this.chats, account, job.signal, selected, current) : undefined
      if (!current()) throw new AssistantError('账号或设置已更改，请重试。')
      if (automatic && conversation?.incoming?.token !== automatic.token) { this.cancel(); return }
      const record = conversation ? await this.memory?.read(account, conversation.sessionId) : undefined
      if (!current()) throw new AssistantError('账号或设置已更改，请重试。')
      const messages = conversation?.messages || []
      const policy = consultationWithRecord(this.clinic.snapshot(account), messages, record)
      target = {
        source: conversation ? 'selected' : 'general', autoKey: automatic?.person.key,
        name: conversation ? [conversation.name, conversation.hint].filter(Boolean).join(' · ') : '通用回复', hasMemory: !!record,
        stage: conversation ? policy.stage : undefined, stageLocked: policy.stageLocked, price: policy.price, warning: policy.warning
      }
      const context = conversation ? JSON.stringify({
        ...policy.input, now: new Date().toLocaleString('zh-CN'), historySummary: record?.summary,
        profile: record?.fields && { ...record.fields, stage: policy.stage }, nextDone: record?.nextDone, locked: record?.locked, recent: forModel(conversation.recent)
      }) : ''
      this.output.status({ state: 'generating', target })
      const text = await streamReply(model, context, job.signal, delta => {
        if (current() && !policy.warning && !policy.price) this.output.delta(delta)
      })
      if (!current()) throw new AssistantError('账号或设置已更改，请重试。')
      const choices = parseChoices(text)
      checkChoices(choices, policy)
      if (automatic && !(await this.stillIncoming(automatic))) {
        if (this.active === job) this.cancel()
        return
      }
      if (!current()) return
      const requestId = ++this.sequence
      this.ready = { requestId, choices, account, target, automatic }
      this.output.status({ state: 'ready', requestId, choices, target })
      // 首次生成不等摘要。收起候选不会中断后台更新，账号、锁定或设置变化则会取消。
      if (conversation) {
        try { this.clinic.updateSample(account, conversation.key, conversation.messages) } catch { /* 统计写入失败不影响候选 */ }
      }
      if (!automatic && conversation && record !== null) {
        void this.memory?.schedule(this.chats, account, conversation.sessionId, model, valid)
      }
    } catch (error) {
      if (this.active !== job) return
      this.output.status({ state: 'error', target, message: error instanceof AssistantError ? error.message : '生成失败，请稍后重试。' })
    } finally {
      clearTimeout(timer)
      if (this.active === job) this.active = undefined
    }
  }
}
