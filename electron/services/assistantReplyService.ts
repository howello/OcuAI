import { splitReplies } from '../../shared/clinic'
import { AssistantClinic } from './assistantClinic'
import { consultationWithRecord, checkChoices } from './assistantConsultation'
import type { AssistantStatus, AssistantTarget } from '../../shared/assistant'
import type { ConfigService } from './config'
import { type AssistantChats, type ChatProbe, type ChatPerson, publicPerson, forModel, getReplyContext, lastIncoming } from './assistantContextService'
import { AssistantPickerCache, assistantTiming } from './assistantPicker'
import type { PasteResult } from './assistantChatPaste'
import type { IncomingDraft } from './assistantInbox'
import type { AssistantMemory } from './assistantMemory'
import { AssistantError, readAssistantModel, streamReply } from './assistantStreamService'

interface ReplyOutput {
  status: (status: AssistantStatus) => void
  delta: (text: string) => void
  copy: (text: string) => void
  paste?: (signal: AbortSignal, current: () => boolean, copied: string) => Promise<PasteResult>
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
  private readonly directory: AssistantPickerCache
  private picker?: { account: string; people: ChatPerson[]; query?: string; activeId?: string; groupDetected?: boolean }
  private ready?: { requestId: number; choices: string[]; account: string; target: AssistantTarget; automatic?: IncomingDraft }

  constructor(
    private readonly config: ConfigService,
    private readonly chats: AssistantChats,
    private readonly output: ReplyOutput,
    private readonly probe?: ChatProbe,
    private readonly memory?: AssistantMemory,
    private readonly clinic = new AssistantClinic()
  ) { this.directory = new AssistantPickerCache(chats) }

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
    this.directory.clear()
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

  async copyChoice(requestId: number, index: number, paste = false) {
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
    const valid = () => this.unlocked && this.config.getMyWxidCleaned() === pending.account &&
      (pending.target.source === 'general' || this.useChatHistory) && (!pending.automatic || pending.automatic.valid())
    if (!valid()) {
      this.output.status({ state: 'error', message: '账号或设置已更改，请重新生成。' })
      return
    }
    const choice = pending.choices[index]
    try {
      this.output.copy(choice)
    } catch {
      this.output.status({ state: 'error', message: '无法写入剪贴板，请重试。' })
      return
    }
    if (!paste) {
      this.output.status({ state: 'done', target: pending.target, choice })
      return
    }
    const job = new AbortController()
    this.active = job
    const current = () => this.active === job && valid()
    this.output.status({ state: 'pasting', target: pending.target })
    let delivery: PasteResult = 'manual'
    try {
      if (this.output.paste) delivery = await this.output.paste(job.signal, current, choice)
    } catch { /* 已复制，窗口不可用时由客服手动粘贴。 */ }
    if (this.active !== job) return
    if (!current()) return this.cancel()
    this.active = undefined
    this.output.status({
      state: 'done', target: pending.target, choice,
      delivery: typeof delivery === 'string' ? delivery : 'manual',
      pasteHint: typeof delivery === 'string' ? undefined : delivery.reason
    })
  }

  get recentCount() {
    const limit = this.config.get('assistantRecentCount')
    return Number.isInteger(limit) && limit >= 1 && limit <= 50 ? limit : 10
  }

  syncContacts(visible: boolean) {
    const account = visible && this.unlocked && this.useChatHistory && this.config.getMyWxidCleaned()
    if (!account) return this.directory.clear()
    if (!this.directory.peek(account)) void this.directory.load(account).catch(() => {})
  }

  filterContacts(query: string) {
    const picker = this.picker
    if (picker?.query === undefined || typeof query !== 'string' || query.length > 80) return
    if (!this.unlocked || !this.useChatHistory || picker.account !== this.config.getMyWxidCleaned()
      || this.chats.isAssistantConnected?.() === false) {
      this.directory.clear()
      this.cancel()
      return
    }
    picker.query = query
    const match = query.trim().toLowerCase()
    const limit = this.recentCount
    const people = []
    for (const person of picker.people) {
      if (match && !(person.name + ' ' + (person.hint || '')).toLowerCase().includes(match)) continue
      people.push({ ...publicPerson(person), active: picker.activeId === person.sessionId })
      if (people.length >= (match ? 100 : limit)) break
    }
    this.output.status({ state: 'picker', people, limit, history: true, query, groupDetected: !!picker.groupDetected })
  }

  async openContacts(force = false, passive = false) {
    const start = performance.now()
    this.active?.abort()
    this.selectedKey = undefined
    this.ready = undefined
    this.picker = undefined
    const job = new AbortController()
    this.active = job
    try {
      if (!this.unlocked) throw new AssistantError('请先在主窗口解锁。')
      const account = this.config.getMyWxidCleaned()
      if (!this.useChatHistory) {
        this.directory.clear()
        this.output.status({ state: 'picker', people: [], limit: this.recentCount, history: false, query: '', groupDetected: false })
        return
      }
      const cached = force ? undefined : this.directory.peek(account)
      if (!cached) this.output.status({ state: 'loading' })
      // 缓存命中时先把名单交给窗口，再启动识别进程，避免创建子进程拖慢首屏。
      const probe = Promise.resolve().then(() => {
        if (passive || job.signal.aborted || !this.probe) return []
        const started = performance.now()
        return this.probe(job.signal).finally(() => assistantTiming('窗口识别', started))
      }).catch(() => [])
      const data = cached ?? await this.directory.load(account)
      if (this.active !== job) return
      if (!this.unlocked || !this.useChatHistory || account !== this.config.getMyWxidCleaned()) {
        this.directory.clear()
        throw new AssistantError('账号或设置已更改，请重新选择。')
      }
      this.picker = { account, people: data.people, query: '' }
      this.filterContacts('')
      assistantTiming('名单', start, data.people.length, !!cached)
      // 不阻塞首屏。只补本次选人面板的标记，保留当前搜索和排序。
      void probe.then(titles => {
        if (!titles.length || this.active !== job || this.picker?.query === undefined) return
        Object.assign(this.picker, data.match(titles))
        this.filterContacts(this.picker.query)
      })
    } catch (error) {
      if (this.active !== job) return
      job.abort()
      this.active = undefined
      this.output.status({ state: 'error', message: error instanceof AssistantError ? error.message : '无法读取联系人。' })
    }
  }

  knownPeople(account: string) {
    return this.directory.peek(account)?.byKey
  }

  person(key: string) {
    if (this.picker?.account !== this.config.getMyWxidCleaned() || !this.useChatHistory || !this.unlocked) return
    return this.picker?.people.find(person => person.key === key)
  }

  // 每个生成请求有自己的取消句柄及流式缓冲区，名单缓存、院内配置和本机档案共享。
  async draft(job: IncomingDraft, signal: AbortSignal, status: ReplyOutput['status'], delta: ReplyOutput['delta']) {
    if (signal.aborted || !job.valid()) return
    const worker = new AssistantReplyService(this.config, this.chats, { status, delta, copy: () => {} },
      undefined, this.memory, this.clinic)
    const cancel = () => worker.cancel()
    signal.addEventListener('abort', cancel, { once: true })
    try {
      if (job.manual) worker.picker = { account: this.config.getMyWxidCleaned(), people: [job.person] }
      await worker.generate(job.person.key, job.manual ? undefined : job)
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  async generate(key = '', automatic?: IncomingDraft) {
    const start = performance.now()
    if (automatic && (!automatic.valid() || !this.useChatHistory || automatic.person.key !== key)) {
      this.cancel()
      return
    }
    this.active?.abort()
    if (this.picker) this.picker.query = undefined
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
        latest: conversation?.recent.at(-1)?.text,
        name: conversation ? [conversation.name, conversation.hint].filter(Boolean).join(' · ') : '通用回复', hasMemory: !!record,
        stage: conversation ? policy.stage : undefined, stageLocked: policy.stageLocked, price: policy.price, warning: policy.warning
      }
      const context = conversation ? JSON.stringify({
        ...policy.input, now: new Date().toLocaleString('zh-CN'), historySummary: record?.summary,
        profile: record?.fields && { ...record.fields, stage: policy.stage }, nextDone: record?.nextDone, locked: record?.locked, recent: forModel(conversation.recent)
      }) : ''
      this.output.status({ state: 'generating', target })
      assistantTiming('准备请求', start)
      const text = await streamReply(model, context, job.signal, delta => {
        if (current() && !policy.warning && !policy.price && !policy.input.allowedPrice) this.output.delta(delta)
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
