import { accountKey, assistantSessions, conversationRows, fetchPicker, lastIncoming, listPeople,
  type AssistantChats, type ChatPerson } from './assistantContextService'
import type { AssistantStatus } from '../../shared/assistant'
import { following, type QueueAction, type QueueOptions, type QueuePerson, type QueueView } from '../../shared/assistantQueue'
import type { QueueMark, QueueStore } from './assistantQueueStore'
import type { PasteResult } from './assistantChatPaste'
import type { Message } from './chatService'

export type IncomingDraft = { person: ChatPerson; token: string; valid: () => boolean; manual?: boolean }
type Ready = Extract<AssistantStatus, { state: 'ready' }>
type Entry = QueueMark & {
  person: ChatPerson
  preview: string
  status?: AssistantStatus
  job?: AbortController
  partial?: string
  replacement?: Ready
  changed?: boolean
  reminded?: boolean
  backgroundFailed?: boolean
}
type Port = {
  account: () => string
  automatic: () => boolean
  options: () => QueueOptions
  store: QueueStore
  generate: (job: IncomingDraft, signal: AbortSignal, status: (s: AssistantStatus) => void, delta: (s: string) => void) => Promise<void>
  changed: (streaming?: boolean) => void
  copy: (text: string) => void
  paste?: (signal: AbortSignal, valid: () => boolean, choice: string, name: string, options: QueueOptions) => Promise<PasteResult>
}

const seconds = (value: number) => value > 1e12 ? Math.floor(value / 1000) : value
function inspect(messages: Message[], id: string) {
  const rows = conversationRows(messages, id)
  const latest = rows[0]
  if (!latest) return
  const incoming = lastIncoming(rows, id)
  const token = incoming?.token ?? accountKey(JSON.stringify([id, latest.createTime, latest.sortSeq, latest.localId, latest.isSend, latest.localType]))
  let first = seconds(latest.createTime)
  for (const m of rows) {
    if (m.isSend === 1) break
    if (m.localType === 1) first = seconds(m.createTime)
  }
  return { token, first, incoming, preview: latest.localType === 1 ? latest.parsedContent?.trim().slice(0, 120) || '' : '' }
}

// 监听、生成与展示分别推进。收起侧卡或切换正在查看的人不会取消其他人的任务。
export class AssistantInbox {
  private owner = ''
  private auto = false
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
  private toast?: ReturnType<typeof setTimeout>
  private options: QueueOptions

  constructor(private chats: AssistantChats, private port: Port) { this.options = port.options() }

  private valid(epoch = this.epoch) {
    return !!this.owner && epoch === this.epoch && this.owner === this.port.account() && this.auto === this.port.automatic()
  }

  async sync() {
    const account = this.port.account()
    const auto = !!account && this.port.automatic()
    if (this.owner === account && this.auto === auto) return
    this.stop()
    if (!account) return
    this.owner = account
    this.auto = auto
    this.options = this.port.options()
    this.since = Math.floor(Date.now() / 1000)
    if (!auto) return
    if (this.options.restore) {
      for (const row of this.port.store.load(account)) this.restored.set(row.key, row)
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
    this.auto = false
    this.delivery?.abort()
    this.delivery = undefined
    clearTimeout(this.delay)
    clearTimeout(this.reminder)
    clearTimeout(this.toast)
    clearInterval(this.polling)
    this.delay = this.polling = undefined
    this.firstChange = 0
    this.unsubscribe?.()
    this.unsubscribe = undefined
    for (const entry of this.entries.values()) this.abort(entry)
    this.entries.clear()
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
    if (!this.owner || !this.auto) return
    try {
      this.port.store.write(this.owner, this.options.restore ? [...this.restored.values(), ...this.entries.values()] : [])
    } catch { this.notice = '队列保存失败，重启后可能无法恢复。' }
  }

  configure() {
    const old = this.options
    this.options = this.port.options()
    if (!this.options.restore) this.restored.clear()
    if (!this.options.allowPin) for (const item of this.entries.values()) item.pinned = false
    if (this.delivery) this.delivery.abort()
    if (old.reminderMinutes !== this.options.reminderMinutes) {
      for (const item of this.entries.values()) item.reminded = false
    }
    if (old.update !== this.options.update) {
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

  view(): QueueView {
    if (!this.valid()) return { rows: [], options: this.port.options() }
    const selected = this.selected && this.entries.get(this.selected)
    const rows = this.ordered().map<QueuePerson>(item => ({
      key: item.key, name: item.person.name, hint: item.person.hint,
      since: item.since, pendingAt: item.pendingAt, overdue: item.reminded, pinned: item.pinned, preview: item.preview,
      state: item.pendingAt ? '待发送' : item.changed ? '有补充' : item.status?.state === 'ready' ? '已生成'
        : item.job ? '生成中' : item.status?.state === 'error' ? '生成失败' : '排队中'
    }))
    let detail = selected ? selected.status : undefined
    if (selected && (this.delivery || selected.pendingAt)) {
      const target = (detail && 'target' in detail && detail.target)
        || { source: 'selected' as const, name: selected.person.name, hasMemory: false }
      detail = this.delivery ? { state: 'pasting', target } : { state: 'done', target, choice: '', delivery: 'requested' }
    }
    return { rows, selected: this.selected, detail, partial: selected ? selected.partial : undefined,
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
    const capacity = this.options.prefetch
    const ordered = this.ordered().filter(item => !item.pendingAt && item.status?.state !== 'error')
    const priority = ordered.find(row => row.key === this.selected)
    const head = ordered.slice(0, capacity)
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
      else if (item.changed && this.options.update === 'background' && !item.replacement && !item.backgroundFailed) this.start(item, true)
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
      if (this.selected === item.key) this.port.changed(true)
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
    this.commit()
  }

  action(action: QueueAction, key?: string) {
    if (this.delivery) return
    if (action === 'close') {
      this.selected = undefined
      ++this.interaction
    } else {
      if (!key || !this.valid()) return
      const item = this.entries.get(key)
      if (!item) return
      if (action === 'select') {
        ++this.interaction
        this.selected = key
      } else if (action === 'pin' && this.options.allowPin && !item.pendingAt) item.pinned = !item.pinned
      else if (key !== this.selected) return
      else if (action === 'next') this.selected = this.next(key)
      else if (action === 'refresh' && !item.pendingAt) this.start(item)
      else if (action === 'adopt' && item.replacement) {
        item.status = item.replacement
        item.changed = false
        item.replacement = undefined
      } else return
    }
    this.commit()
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
      this.entries.set(key, { key, person, token: turn.token, manual: true, pinned: false,
        preview: turn.preview, since: turn.incoming ? turn.first : Math.floor(Date.now() / 1000) })
    }
    this.listen()
    this.action('select', key)
  }

  async copyChoice(requestId: number, index: number, paste: boolean) {
    if (!this.valid() || this.delivery || Date.now() < this.blockedUntil) return
    const item = this.selected && this.entries.get(this.selected)
    if (!item || item.pendingAt || item.status?.state !== 'ready' || item.status.requestId !== requestId
      || !Number.isInteger(index) || index < 0 || index >= item.status.choices.length) return
    const ready = item.status
    const epoch = this.epoch
    const delivery = this.delivery = new AbortController()
    const options = this.options
    const current = () => this.valid(epoch) && this.delivery === delivery && !delivery.signal.aborted &&
      this.selected === item.key && this.entries.get(item.key) === item && item.status === ready
    try {
      // 同人继续提问允许沿用旧候选。已自行发送、会话失效或无法复核则不触碰剪贴板。
      const page = await this.chats.getLatestMessages(item.person.sessionId, 20)
      if (!current()) return
      const turn = page.success && inspect(page.messages || [], item.person.sessionId)
      if (!turn || (turn.token !== item.token && !turn.incoming)) {
        this.message('会话已变化或暂时无法核对，请刷新。')
        if (turn && !turn.incoming) this.remove(item.key)
        return
      }
      if (turn.token !== item.token) {
        this.abort(item)
        item.token = turn.token
        item.changed = true
        item.preview = turn.preview
        item.replacement = undefined
      }
      const choice = ready.choices[index]
      this.port.copy(choice)
      if (!paste || !options.autoPaste || options.draft === 'copy' || !this.port.paste) {
        this.message('已复制，请在微信中核对后发送。')
        return
      }
      this.port.changed(true)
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
        result = await this.port.paste(delivery.signal, current, choice, target.name, options)
      } catch { /* 仅复制，保留当前客户。 */ }
      if (!current()) return
      if (result !== 'requested') {
        this.message(result === 'changed' ? '剪贴板已改变，已停止。'
          : typeof result === 'string' ? '已复制，请手动粘贴。' : result.reason + '，请手动粘贴。')
        return
      }
      this.abort(item)
      const next = this.next(item.key)
      item.pendingAt = Date.now()
      item.pinned = false
      item.changed = false
      item.reminded = false
      item.replacement = undefined
      if (options.autoNext) this.selected = next
      this.blockedUntil = Date.now() + 450
      this.message(item.person.name + ' · 已请求粘贴，请核对并发送。')
    } catch {
      if (current()) this.message('无法核对会话或写入剪贴板，请重试。')
    } finally {
      if (this.delivery === delivery) {
        this.delivery = undefined
        this.commit()
      }
    }
  }

  private receive(person: ChatPerson, turn: NonNullable<ReturnType<typeof inspect>>) {
    const key = person.key
    const cached = this.restored.get(key)
    this.restored.delete(key)
    const existing = this.entries.get(key)
    const previous = existing ?? cached
    if (previous?.token === turn.token && existing) return false
    if (!turn.incoming && (!previous?.manual || previous.token !== turn.token)) {
      this.remove(key)
      return !!previous
    }
    if (!previous && !this.auto) return false
    if (existing && this.selected === key) this.delivery?.abort()
    const same = previous?.token === turn.token
    const row: Entry = existing ?? { key, person, since: previous?.since ?? turn.first, token: turn.token,
      preview: turn.preview, pinned: !!previous?.pinned && this.options.allowPin,
      pendingAt: same ? previous?.pendingAt : undefined, manual: same && previous?.manual }
    this.abort(row)
    if (!same) {
      row.manual = false
      row.pendingAt = undefined
      row.reminded = false
      row.replacement = undefined
      row.backgroundFailed = false
      row.changed = row.status?.state === 'ready' && this.options.update !== 'auto'
      if (!row.changed) row.status = undefined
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
    if (!valid()) { if (this.owner) void this.sync(); return }
    if (this.scanning) { this.changed(); return }
    if (!this.auto && !this.entries.size) return
    this.scanning = true
    let dirty = false
    try {
      const result = await assistantSessions(this.chats)
      if (!valid() || !result.success || !result.sessions) return
      const tracking = new Set([...this.entries.values()].map(row => row.person.sessionId))
      const sessions = result.sessions.filter(s => tracking.has(s.username) || this.auto &&
        (this.restored.size > 0 || seconds(s.lastTimestamp) >= this.since || (this.options.restore && s.unreadCount > 0)))
      const byId = new Map(sessions.map(s => [s.username, s]))
      const people = listPeople(sessions, [], this.owner).sort((a, b) => a.last - b.last)
      const live = new Set(people.map(person => person.key))
      for (const key of [...this.entries.keys(), ...this.restored.keys()]) {
        if (!live.has(key)) { this.remove(key); dirty = true }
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
        const unread = this.auto && this.options.restore && s.unreadCount > 0
        if (!original && !saved && !unread && (!this.auto || time < this.since)) continue
        if (!saved && (this.stamps.get(key) === stamp || (!original && !unread && time <= this.since && !this.stamps.size && !this.initialized))) {
          stamps.set(key, stamp)
          continue
        }
        if (!valid()) return
        const page = await this.chats.getLatestMessages(sessionId, Math.max(20, Math.min(s.unreadCount || 0, 100))).catch(() => null)
        if (!valid()) return
        if (original !== this.entries.get(key) || token !== original?.token) continue
        if (!page?.success || !page.messages?.some(m => seconds(m.createTime) >= time)) continue
        const turn = inspect(page.messages, sessionId)
        stamps.set(key, stamp)
        if (turn && this.receive(person, turn)) dirty = true
        // 积压未读较多时，先启动队首任务，避免首屏等待全部核对完毕。
        if (dirty && this.entries.size <= this.options.prefetch) { this.pump(); this.port.changed() }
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
      }
    }
  }
}
