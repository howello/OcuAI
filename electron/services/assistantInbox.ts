import { accountKey, assistantSessions, conversationRows, fetchPicker, lastIncoming, listPeople,
  type AssistantChats, type ChatPerson } from './assistantContextService'
import type { AssistantStatus } from '../../shared/assistant'
import { following, type QueueAction, type QueueOptions, type QueuePerson, type QueueView } from '../../shared/assistantQueue'
import type { QueueMark, QueueStore } from './assistantQueueStore'
import type { PasteResult } from './assistantChatPaste'
import type { PhraseHit } from '../../shared/assistantQueue'
import type { KnowledgeItem } from '../../shared/clinic'
import { workHistory } from './assistantWorkData'
import type { Message } from './chatService'

export type IncomingDraft = { person: ChatPerson; token: string; valid: () => boolean; manual?: boolean }
type Ready = Extract<AssistantStatus, { state: 'ready' }>
type Entry = QueueMark & {
  person: ChatPerson
  preview: string
  status?: AssistantStatus
  job?: AbortController
  matches?: PhraseHit[]
  partial?: string
  replacement?: Ready
  changed?: boolean
  reminded?: boolean
  backgroundFailed?: boolean
}
export type InboxPort = {
  account: () => string
  phrases?: () => KnowledgeItem[]
  knownPeople?: (owner: string) => Map<string, ChatPerson> | undefined
  automatic: () => boolean
  autoExpand?: () => boolean
  incoming?: () => void
  options: () => QueueOptions
  store: QueueStore
  generate: (job: IncomingDraft, signal: AbortSignal, status: (s: AssistantStatus) => void, delta: (s: string) => void) => Promise<void>
  changed: (streaming?: boolean) => void
  copy: (text: string) => void
  paste?: (signal: AbortSignal, valid: () => boolean, choice: string, name: string, options: QueueOptions) => Promise<PasteResult>
}

const midnight = () => new Date().setHours(0, 0, 0, 0) / 1000
export function matchPhrases(texts: string[], items: KnowledgeItem[]): PhraseHit[] {
  return items.flatMap(({id, version, title, body, keywords, kind}) => {
    if (kind !== '常用话术') return []
    const hits = [...new Set(keywords.split(/[\s、,，;；|]+/).filter(k => k && texts.some(text => text.includes(k))))]
    return hits.length ? [{id, version, title, body, hits}] : []
  }).sort((a,b) => b.hits.length - a.hits.length)
}

const seconds = (value: number) => value > 1e12 ? Math.floor(value / 1000) : value
function inspect(messages: Message[], id: string) {
  const rows = conversationRows(messages, id)
  const latest = rows[0]
  if (!latest) return
  const incoming = lastIncoming(rows, id)
  const fallbackToken = (m: Message) => accountKey(JSON.stringify([id, m.createTime, m.sortSeq, m.localId, m.isSend, m.localType]))
  const token = incoming?.token ?? fallbackToken(latest)
  const media = latest.isSend === 0 && latest.localType !== 1
  // 一个监听周期里可能同时出现客服发送与客户追问。此时按新一轮咨询排队。
  const answeredSince = (previous: string) => {
    for (const m of rows) {
      if ((lastIncoming([m], id)?.token ?? fallbackToken(m)) === previous) return false
      if (m.isSend === 1) return true
    }
    return false
  }
  let first = seconds(latest.createTime)
  for (const m of rows) {
    if (m.isSend === 1) break
    if (m.localType === 1) first = seconds(m.createTime)
  }
  return { token, first, incoming, media, answeredSince,
    preview: latest.localType === 1 ? latest.parsedContent?.trim().slice(0, 120) || '' : '收到非文字消息，请在微信核对' }
}

// 监听、生成与展示分别推进。收起侧卡或切换正在查看的人不会取消其他人的任务。
export class AssistantInbox {
  private owner = ''
  private auto = false
  private expand = false
  private day = midnight()
  private sent = new Map<string, QueuePerson>()
  private sentSessions = new Map<string,string>()
  private ended = new Map<string, QueueMark>()
  private epoch = 0
  private since = 0
  private stamps = new Map<string, string>()
  private entries = new Map<string, Entry>()
  private restored = new Map<string, QueueMark>()
  private skipped = new Set<string>()
  private selected?: string
  private notice?: string
  private sequence = 0
  private interaction = 0
  private delivery?: AbortController
  private blockedUntil = 0
  private initialized = false
  private scanning = false
  private unsubscribe?: () => void
  private delay?: ReturnType<typeof setTimeout>
  private firstChange = 0
  private polling?: ReturnType<typeof setInterval>
  private reminder?: ReturnType<typeof setTimeout>
  private streamTimer?: ReturnType<typeof setTimeout>
  private toast?: ReturnType<typeof setTimeout>
  private options: QueueOptions

  constructor(private chats: AssistantChats, private port: InboxPort) { this.options = port.options() }

  private valid(epoch = this.epoch) {
    // 配置/自动拟稿变化由 sync 或 stop 切换 epoch，避免每个流式片段都重新读取模型凭据。
    return !!this.owner && epoch === this.epoch && this.owner === this.port.account()
  }

  async sync() {
    const account = this.port.account()
    const auto = !!account && this.port.automatic()
    const expand = !!account && !!this.port.autoExpand?.()
    if (this.owner === account && this.auto === auto) {
      this.expand = expand
      return
    }
    this.stop()
    if (!account) return
    this.owner = account
    this.auto = auto
    this.expand = expand
    this.day = midnight()
    this.options = this.port.options()
    this.since = Math.floor(Date.now() / 1000)
    for (const row of this.port.store.load(account)) {
      if (!this.options.restore) row.pinned = false
      if (row.ended) this.ended.set(row.key, row)
      else this.restored.set(row.key, row)
    }
    this.listen()
    await this.scan()
  }

  private listen() {
    if (this.polling) return
    this.unsubscribe = this.chats.addDbMonitorListener?.(() => this.changed())
    this.polling = setInterval(() => { if (!this.delay) void this.scan() }, 12000)
    this.polling.unref()
  }

  stop() {
    ++this.epoch
    ++this.interaction
    this.owner = ''
    this.auto = this.expand = false
    this.delivery?.abort()
    this.delivery = undefined
    clearTimeout(this.delay)
    clearTimeout(this.reminder)
    clearTimeout(this.streamTimer)
    this.streamTimer = undefined
    clearTimeout(this.toast)
    clearInterval(this.polling)
    this.delay = this.polling = undefined
    this.firstChange = 0
    this.unsubscribe?.()
    this.unsubscribe = undefined
    for (const entry of this.entries.values()) this.abort(entry)
    this.entries.clear()
    this.sent.clear()
    this.sentSessions.clear()
    this.ended.clear()
    this.stamps.clear()
    this.restored.clear()
    this.skipped.clear()
    this.notice = this.selected = undefined
    this.scanning = this.initialized = false
    this.port.changed()
  }

  private changed() {
    if (!this.owner) return
    if (!this.firstChange) this.firstChange = Date.now()
    clearTimeout(this.delay)
    this.delay = setTimeout(() => {
      this.delay = undefined
      this.firstChange = 0
      void this.scan()
    }, Math.max(0, Math.min(900, this.firstChange + 2500 - Date.now())))
    this.delay.unref()
  }

  private ordered() {
    return [...this.entries.values()].sort((a, b) =>
      Number(!!a.pendingAt) - Number(!!b.pendingAt) || Number(b.pinned) - Number(a.pinned) || a.since - b.since)
  }

  private next(key: string) {
    return following(this.ordered().filter(item => !item.pendingAt).map(item => item.key), key, this.skipped)
  }

  private abort(item: Entry) {
    const job = item.job
    item.job = undefined
    job?.abort()
  }

  private remove(key: string) {
    this.restored.delete(key)
    const entry = this.entries.get(key)
    if (!entry) return
    if (key === this.selected) {
      this.delivery?.abort()
      this.selected = this.options.autoNext ? this.next(key) : undefined
    }
    this.skipped.delete(key)
    this.abort(entry)
    this.entries.delete(key)

  }

  private persist() {
    if (!this.owner) return
    try {
      this.port.store.write(this.owner, [...this.ended.values(), ...this.restored.values(), ...this.entries.values()])
    } catch { this.notice = '队列保存失败，重启后可能无法恢复。' }
  }

  configure() {
    const old = this.options
    this.options = this.port.options()
    if (!this.options.allowPin) for (const item of this.entries.values()) item.pinned = false
    if (this.delivery) this.delivery.abort()
    if (old.reminderMinutes !== this.options.reminderMinutes) {
      for (const item of this.entries.values()) item.reminded = false
    }
    if (this.auto && old.update !== this.options.update) {
      for (const item of this.entries.values()) {
        if (!item.changed || item.pendingAt) continue
        this.abort(item)
        item.replacement = undefined
        if (this.options.update === 'auto') this.start(item)
      }
    }
    this.commit()
  }

  private remind() {
    clearTimeout(this.reminder)
    const delay = this.options.reminderMinutes * 60000
    let next = Infinity
    for (const row of this.entries.values()) {
      if (row.pendingAt && !row.reminded) next = Math.min(next, row.pendingAt + delay)
    }
    if (!Number.isFinite(next)) return
    this.reminder = setTimeout(() => {
      if (!this.valid()) return
      for (const item of this.entries.values()) {
        if (item.pendingAt && Date.now() >= item.pendingAt + delay) item.reminded = true
      }
      this.remind()
      this.port.changed()
    }, Math.max(0, next - Date.now()))
    this.reminder.unref()
  }

  private message(text: string) {
    clearTimeout(this.toast)
    this.notice = text
    this.toast = setTimeout(() => { this.notice = undefined; this.port.changed(true) }, 4800)
    this.toast.unref()
  }

  sentToday() {
    return this.valid() && this.day === midnight() ? [...this.sent.values()].filter(row => !this.entries.has(row.key)).sort((a,b)=>b.since-a.since) : []
  }

  async today(key:string) {
    const session = this.sentSessions.get(key)
    const epoch = this.epoch
    const valid = ()=> this.valid(epoch) && this.day===midnight() && session===this.sentSessions.get(key)
    if (!session || !valid()) return []
    const {messages} = await workHistory(this.chats,session,this.day,Math.floor(Date.now()/1000),valid)
    return valid() ? conversationRows(messages,session).reverse().map(m=>({
      time:seconds(m.createTime),speaker:m.isSend===1?'我':'对方',text:m.localType===1 ? m.parsedContent : '[非文字消息]'
    })) : []
  }

  finish(key: string, token: string) {
    const row = this.entries.get(key)
    if (!this.valid() || this.delivery || !row || token !== row.token) return
    this.ended.set(key, { key, token, since: row.since, pinned: false, ended: true })
    this.remove(key)
    this.commit()
  }

  refreshMatches() {
    for (const item of this.entries.values()) item.matches = undefined
    this.loadMatches()
  }

  private loadMatches() {
    const row = this.selected && this.entries.get(this.selected)
    if (!row || row.pendingAt || row.matches || !this.port.phrases) return
    const matches: PhraseHit[] = row.matches = []
    const current = () => this.valid() && this.entries.get(row.key) === row && row.matches === matches
    void this.readIncoming(row.person.sessionId, current).then(texts => {
      if (!current()) return
      row.matches = matchPhrases(texts, this.port.phrases!())
      if (this.selected === row.key) this.port.changed(true)
    }).catch(() => {
      if (current()) { row.matches = undefined; this.message('匹配话术失败，请重新选择咨询者。'); this.port.changed(true) }
    })
  }

  private async readIncoming(session: string, current: () => boolean) {
    const texts: string[] = []
    let answered = false
    for (let offset = 0; current();) {
      const page = this.chats.getMessagesByOffsetStable ? await this.chats.getMessagesByOffsetStable(session,offset,200)
        : await this.chats.getLatestMessages(session,200)
      if (!page.success || !page.messages) throw new Error('读取失败')
      for (const m of conversationRows(page.messages,session)) {
        if (m.isSend === 1) answered = true
        if (answered && seconds(m.createTime) < this.day) return texts
        if (m.isSend === 0 && m.localType === 1 && m.parsedContent) texts.push(m.parsedContent)
      }
      if (!this.chats.getMessagesByOffsetStable || !('hasMore' in page && page.hasMore) || !page.messages.length) break
      const next = page.nextOffset ?? offset+page.messages.length
      if (next<=offset) throw new Error('历史记录分页停滞')
      offset = next
    }
    return texts
  }

  view(): QueueView {
    if (!this.valid()) return { rows: [], options: this.port.options() }
    const selected = this.selected && this.entries.get(this.selected)
    const directory = this.entries.size ? this.port.knownPeople?.(this.owner) : undefined
    const rows = this.ordered().map<QueuePerson>(item => ({
      key: item.key, token: item.token, delivery: item.delivery, name: directory?.get(item.key)?.name || item.person.name, hint: directory?.get(item.key)?.hint ?? item.person.hint,
      since: item.since, pendingAt: item.pendingAt, overdue: item.reminded, pinned: item.pinned, preview: item.preview,
      state: item.pendingAt ? '待发送' : item.changed ? '有补充' : item.status?.state === 'ready' ? '已生成'
        : item.job ? '生成中' : item.status?.state === 'error' ? '生成失败' : this.auto ? '排队中' : '待选择'
    }))
    let detail = selected ? selected.status : undefined
    if (selected && (this.delivery || selected.pendingAt)) {
      const target = (detail && 'target' in detail && detail.target)
        || { source: 'selected' as const, name: selected.person.name, hasMemory: false }
      detail = this.delivery ? { state: 'pasting', target } : { state: 'done', target, choice: '', delivery: 'requested' }
    }
    return { rows, matches: selected && !selected.pendingAt ? selected.matches : undefined, selected: this.selected, detail, partial: selected ? selected.partial : undefined,
      replacement: !!(selected && selected.replacement), notice: this.notice, options: this.options }
  }

  private commit() {
    this.persist()
    this.remind()
    this.pump()
    this.port.changed()
  }

  private pump() {
    if (!this.valid()) return
    this.loadMatches()
    const capacity = this.options.prefetch
    const ordered = this.ordered().filter(item => !item.pendingAt)
    const priority = ordered.find(row => row.key === this.selected && (this.auto || row.manual))
    const head = this.auto ? ordered.slice(0, capacity) : ordered.filter(row => row.manual && row.job)
    const desired = [...new Set(priority ? [priority, ...head] : head)]
    // 手动选择排队中的客户优先。限制并发，快速切换不能把全部排队客户同时提交模型。
    for (const item of ordered) {
      if (!item.job || desired.includes(item)) continue
      this.abort(item)
      if (item.status?.state === 'generating') item.status = undefined
    }
    for (const item of desired) {
      if (item.job) continue
      if (!item.status) this.start(item)
      else if (this.auto && item.changed && this.options.update === 'background' && !item.replacement && !item.backgroundFailed) this.start(item, true)
    }
  }

  private start(item: Entry, background = false) {
    this.abort(item)
    if (!this.valid() || item.pendingAt) return
    const epoch = this.epoch
    const job = item.job = new AbortController()
    const valid = () => item.job === job && this.valid(epoch) && this.entries.get(item.key) === item
    item.partial = ''
    item.replacement = undefined
    item.backgroundFailed = false
    if (!background) {
      item.changed = false
      item.status = { state: 'generating' }
    }
    const fail = () => {
      if (background) {
        item.backgroundFailed = true
        if (this.selected === item.key) this.message('后台更新失败，可手动重试。')
      } else item.status = { state: 'error', message: '消息已变化或暂时无法核对，请重试。' }
    }
    void this.port.generate({ person: item.person, token: item.token, valid, manual: item.manual }, job.signal, status => {
      if (!valid()) return
      if (status.state === 'ready') {
        const ready = { ...status, requestId: ++this.sequence }
        if (background) item.replacement = ready
        else item.status = ready
      } else if (status.state === 'generating' || status.state === 'error') {
        if (!background) item.status = status
        if (this.selected === item.key) this.port.changed(true)
      }
    }, text => {
      if (!valid() || background) return
      item.partial = (item.partial || '') + text
      // 合并模型的碎片，避免每个字符都向窗口推送完整队列。
      if (this.selected === item.key && !this.streamTimer) {
        this.streamTimer = setTimeout(() => {
          this.streamTimer = undefined
          if (this.selected) this.port.changed(true)
        }, 65)
        this.streamTimer.unref()
      }
    }).catch(() => { if (valid()) fail() }).finally(() => {
      if (!valid()) return
      if (background ? !item.replacement : item.status?.state === 'generating') fail()
      item.job = undefined
      this.pump()
      this.port.changed()
    })
  }

  invalidate(key: string) {
    const row = this.entries.get(key)
    if (!row) return
    if (key === this.selected) this.delivery?.abort()
    this.abort(row)
    row.status = row.replacement = undefined
    row.changed = false
    row.manual = false
    this.commit()
  }

  // 收起或重建窗口只结束当前交互。不要重新排序、撤销或启动后台生成。
  detach() {
    this.delivery?.abort()
    this.selected = undefined
    ++this.interaction
  }

  action(action: QueueAction, key?: string) {
    if (action === 'close') {
      if (key && (key !== this.selected || this.delivery)) return
      this.detach()
    } else {
      if (!key || this.delivery || !this.valid()) return
      const item = this.entries.get(key)
      if (!item) return
      if (action === 'select') {
        ++this.interaction
        this.selected = key
        if (!this.auto && !item.status && !item.pendingAt) item.manual = true
      } else if (action === 'pin' && this.options.allowPin && !item.pendingAt) item.pinned = !item.pinned
      else if (key !== this.selected) return
      else if (action === 'next') {
        this.selected = this.next(key)
        const target = this.selected && this.entries.get(this.selected)
        if (target && !this.auto && !target.status) target.manual = true
      }
      else if (action === 'refresh' && !item.pendingAt) this.start(item)
      else if (action === 'adopt' && item.replacement) {
        item.status = item.replacement
        item.changed = false
        item.replacement = undefined
      } else return
    }
    if (action === 'pin') this.persist()
    this.pump()
    this.port.changed()
  }

  async manual(person: ChatPerson) {
    if (!this.valid() || this.delivery) return
    const key = person.key
    if (this.entries.has(key)) return this.action('select', key)
    const epoch = this.epoch
    const request = ++this.interaction
    const result = await this.chats.getLatestMessages(person.sessionId, 20).catch(() => null)
    if (!this.valid(epoch) || this.interaction !== request || this.delivery) return
    const turn = result?.success && inspect(result.messages || [], person.sessionId)
    if (!turn) {
      this.message('无法读取这位咨询者的近期消息。')
      this.port.changed(true)
      return
    }
    if (!this.entries.has(key)) {
      this.ended.delete(key)
      this.entries.set(key, { key, person, token: turn.token, manual: true, pinned: false,
        preview: turn.preview, since: turn.incoming ? turn.first : Math.floor(Date.now() / 1000) })
    }
    this.listen()
    this.persist()
    this.action('select', key)
  }

  async copyChoice(requestId: number, index: number, paste: boolean, phrase?: {key: string; token: string; id: string; version: number}) {
    if (!this.valid() || this.auto !== this.port.automatic() || this.delivery || Date.now() < this.blockedUntil) return
    const item = this.selected && this.entries.get(this.selected)
    if (!item || item.pendingAt) return
    const ready = item.status
    const match = phrase && phrase.key === item.key && phrase.token === item.token &&
      item.matches?.find(m => m.id === phrase.id && m.version === phrase.version)
    const choice = phrase ? match && match.body : ready?.state === 'ready' && ready.requestId === requestId &&
      Number.isInteger(index) && ready.choices[index]
    if (!choice) return
    const epoch = this.epoch
    const delivery = this.delivery = new AbortController()
    const options = this.options
    const order = options.autoNext ? this.ordered().filter(r=>!r.pendingAt).map(r=>r.key) : undefined
    let next: string | undefined
    const current = () => this.valid(epoch) && this.delivery === delivery && !delivery.signal.aborted &&
      this.selected === item.key && this.entries.get(item.key) === item && (phrase ? item.token === phrase.token : item.status === ready)
    try {
      // 同人继续提问允许沿用旧候选。已自行发送、会话失效或无法复核则不触碰剪贴板。
      const page = await this.chats.getLatestMessages(item.person.sessionId, 20)
      if (!current()) return
      const turn = page.success && inspect(page.messages || [], item.person.sessionId)
      if (!turn || (turn.token !== item.token && (phrase || (!turn.incoming && !turn.media) || turn.answeredSince(item.token)))) {
        this.message('会话已变化或暂时无法核对，请刷新。')
        if (turn) this.receive(item.person, turn)
        return
      }
      if (turn.token !== item.token) {
        this.abort(item)
        item.token = turn.token
        item.changed = true
        item.preview = turn.preview
        item.replacement = undefined
      }
      if (phrase && !this.port.phrases?.().some(p=>p.id === phrase.id && p.version === phrase.version && p.body === choice)) {
        this.refreshMatches()
        this.message('话术已变化，请重新选择。')
        return
      }
      this.port.copy(choice)
      this.abort(item)
      item.pendingAt = Date.now()
      item.delivery = 'copy'
      item.pinned = item.changed = item.reminded = false
      item.replacement = undefined
      this.persist()
      if (!paste || !options.autoPaste || options.draft === 'copy' || !this.port.paste) {
        this.message('已复制，请在微信中核对后发送。')
        return
      }
      item.delivery = 'failed'
      this.port.changed()
      let result: PasteResult = 'manual'
      try {
        const directory = await fetchPicker(this.chats, this.owner, delivery.signal)
        const target = directory.people.find(person => person.key === item.key)
        if (!current()) return
        if (!target || target.hint || target.sessionId !== item.person.sessionId ||
          directory.match([target.name]).activeId !== target.sessionId) {
          this.message('无法唯一确认联系人，已复制，请手动粘贴。')
          return
        }
        item.person = target
        result = await this.port.paste(delivery.signal, current, choice, target.name, options)
      } catch { /* 仅复制，保留当前客户。 */ }
      if (!current()) return
      if (result !== 'requested') {
        this.message(result === 'changed' ? '剪贴板已改变，已停止。'
          : typeof result === 'string' ? '已复制，请手动粘贴。' : result.reason + '，请手动粘贴。')
        return
      }
      item.delivery = 'requested'
      if (options.autoNext && order) next = following(order,item.key,this.skipped)
      this.message(item.person.name + ' · 已请求粘贴，请核对并发送。')
    } catch {
      if (current()) this.message('无法核对会话或写入剪贴板，请重试。')
    } finally {
      if (this.delivery === delivery) {
        if (item.pendingAt && this.entries.get(item.key) === item) {
          if (item.delivery === 'requested' && options.autoNext) this.selected = this.auto || (next && this.entries.get(next)?.status) ? next : undefined
          this.blockedUntil = Date.now() + 450
        }
        this.delivery = undefined
        this.commit()
      }
    }
  }

  private receive(person: ChatPerson, turn: NonNullable<ReturnType<typeof inspect>>) {
    const key = person.key
    if (this.ended.get(key)?.token === turn.token) return false
    this.ended.delete(key)
    const cached = this.restored.get(key)
    this.restored.delete(key)
    let existing = this.entries.get(key)
    let previous = existing ?? cached
    if (previous?.token === turn.token && existing) return false
    if (previous && previous.token !== turn.token && turn.answeredSince(previous.token)) {
      this.remove(key)
      if (!turn.incoming && !turn.media) return true
      existing = previous = undefined
    }
    if (!turn.incoming && !turn.media && (!previous?.manual || previous.token !== turn.token || !previous.pendingAt)) {
      this.remove(key)
      return !!previous
    }
    if (existing && this.selected === key) this.delivery?.abort()
    const same = previous?.token === turn.token
    const row: Entry = existing ?? { key, person, since: previous?.since ?? turn.first, token: turn.token,
      preview: turn.preview, pinned: !!previous?.pinned && this.options.allowPin,
      delivery: same ? previous?.delivery : undefined, pendingAt: same ? previous?.pendingAt : undefined, manual: false }
    this.abort(row)
    if (!same) {
      row.manual = false
      row.matches = row.delivery = undefined
      row.pendingAt = undefined
      row.reminded = false
      row.replacement = undefined
      row.backgroundFailed = false
      row.changed = row.status?.state === 'ready' && (turn.media || !this.auto || this.options.update !== 'auto')
      if (turn.media) row.backgroundFailed = true
      if (!row.changed) row.status = turn.media ? { state: 'error', message: turn.preview } : undefined
    }
    row.person = person
    row.token = turn.token
    row.preview = turn.preview
    this.entries.set(key, row)
    return true
  }

  async scan() {
    const epoch = this.epoch
    const valid = () => this.valid(epoch)
    if (!valid() || this.auto !== this.port.automatic()) { if (this.owner) void this.sync(); return }
    if (this.scanning) { this.changed(); return }
    this.scanning = true
    let dirty = false, notify = false
    try {
      const result = await assistantSessions(this.chats)
      if (!valid() || !result.success || !result.sessions) return
      const cutoff = Math.floor(Date.now() / 1000) - 7 * 86400
      if (this.day !== midnight()) {
        this.day = midnight()
        this.sent.clear()
        this.sentSessions.clear()
        this.stamps.clear()
        this.refreshMatches()
        dirty = true
      }
      const sessions = result.sessions.filter(s => seconds(s.lastTimestamp) >= cutoff ||
        this.entries.get(accountKey(this.owner + '\0' + s.username))?.manual)
      const byId = new Map(sessions.map(s => [s.username, s]))
      // 会话表按最后一条消息排序。同秒首次来信按本批原始顺序打破平局。
      const index = new Map(sessions.map((row, i) => [row.username, i]))
      const people = listPeople(sessions, [], this.owner).sort((a, b) => index.get(a.sessionId)! - index.get(b.sessionId)!)
      const live = new Set(people.map(person => person.key))
      for (const key of [...this.entries.keys(), ...this.restored.keys()]) {
        if (!live.has(key)) { this.remove(key); dirty = true }
      }
      for (const map of [this.ended, this.sent, this.sentSessions]) for (const key of map.keys()) {
        if (!live.has(key)) { map.delete(key); dirty = true }
      }
      const stamps = new Map<string, string>()
      for (const person of people) {
        const { key, sessionId } = person
        const s = byId.get(sessionId)!
        const time = seconds(s.lastTimestamp)
        const stamp = accountKey(JSON.stringify([time, s.lastMsgType, s.summary, s.lastMsgSender, s.messageCountHint, s.unreadCount]))
        const original = this.entries.get(key)
        const token = original?.token
        const saved = this.restored.has(key)
        if (!saved && this.stamps.get(key) === stamp) {
          stamps.set(key, stamp)
          continue
        }
        if (!valid()) return
        const limit = Math.max(20, Math.min(s.unreadCount || 0, 100))
        const page = await this.chats.getLatestMessages(sessionId,limit).catch(() => null)
        if (!valid()) return
        if (original !== this.entries.get(key) || token !== original?.token) continue
        if (!page?.success || !page.messages?.some(m => seconds(m.createTime) >= time)) continue
        const rows = conversationRows(page.messages,sessionId)
        let latest = rows.find(m=>m.isSend===1 && seconds(m.createTime)>=this.day)
        // 后续连续来信可能把当天的实发记录挤出最近一页。
        if (!latest && page.messages.length>=limit && rows.length && seconds(rows.at(-1)!.createTime)>=this.day) {
          try {
            const more = await workHistory(this.chats,sessionId,this.day,Math.floor(Date.now()/1000),valid)
            latest = conversationRows(more.messages,sessionId).find(m=>m.isSend===1)
          } catch { continue }
          if (!valid()) return
          if (original !== this.entries.get(key) || token !== original?.token) continue
        }
        if (latest) {
          this.sentSessions.set(key,sessionId)
          this.sent.set(key,{key,name:person.name,hint:person.hint,since:seconds(latest.createTime),
            pinned:false,state:'已发送',preview:latest.localType===1 ? latest.parsedContent?.slice(0,120) || '' : '非文字消息'})
          dirty = true
        }
        else if (this.sent.delete(key)) { this.sentSessions.delete(key); dirty = true }
        const turn = inspect(page.messages, sessionId)
        stamps.set(key, stamp)
        if (turn && this.receive(person, turn)) {
          if (this.expand && this.initialized && time >= this.since && turn.incoming && turn.token !== token && !saved) notify = true
          dirty = true
          // 同批来信按对话开头排序后再派发，避免把最后一次连发当成最晚入队。
          if (this.entries.size % 25 === 0) this.port.changed()
        }
      }
      if (valid()) {
        this.stamps = stamps
        this.initialized = true
      }
    } catch { /* 连接暂不可用，下轮重读。 */ }
    finally {
      if (this.epoch === epoch) {
        this.scanning = false
        if (dirty && valid()) this.commit()
        if (notify && valid()) this.port.incoming?.()
      }
    }
  }
}
