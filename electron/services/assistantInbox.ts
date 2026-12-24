import { accountKey, lastIncoming, listPeople, type AssistantChats, type ChatPerson } from './assistantContextService'
import type { AssistantStatus } from '../../shared/assistant'

type Snapshot = { time: number; unread: number; stamp: string }
export type IncomingDraft = { person: ChatPerson; token: string; valid: () => boolean }

// 只在当前工作号主动启用期间监听。等小窗空闲后按联系人依次拟稿，不抢占手动选人。
export class AssistantInbox {
  private owner = ''
  private since = 0
  private generation = 0
  private baseline?: Map<string, Snapshot>
  private seen = new Map<string, string>()
  private waiting = new Map<string, IncomingDraft>()
  private reported = 0
  private activeKey?: string
  private busy = false
  private scanning = false
  private unsubscribe?: () => void
  private delay?: ReturnType<typeof setTimeout>
  private firstChange = 0
  private polling?: ReturnType<typeof setInterval>

  constructor(private chats: AssistantChats, private enabledAccount: () => string,
    private draft: (job: IncomingDraft) => Promise<void>, private cancel: () => void,
    private onWaiting?: (count: number) => void) {}

  private report() {
    if (this.reported === this.waiting.size) return
    this.reported = this.waiting.size
    this.onWaiting?.(this.reported)
  }

  async sync() {
    const owner = this.enabledAccount()
    if (this.owner === owner) return
    this.stop()
    if (!owner) return
    this.owner = owner
    this.since = Math.floor(Date.now() / 1000)
    this.unsubscribe = this.chats.addDbMonitorListener?.(() => this.changed())
    this.polling = setInterval(() => { if (!this.delay) void this.scan() }, 12000)
    this.polling.unref()
    await this.scan()
  }

  stop() {
    ++this.generation
    this.owner = ''
    clearTimeout(this.delay)
    clearInterval(this.polling)
    this.delay = undefined
    this.firstChange = 0
    this.unsubscribe?.()
    this.unsubscribe = undefined
    this.baseline = undefined
    this.scanning = false
    this.seen.clear()
    this.waiting.clear()
    this.report()
    if (this.activeKey) this.cancel()
    this.activeKey = undefined
  }

  private changed() {
    if (!this.owner) return
    // 连发时合并变化。其他会话持续写入也不会无限推迟检查。
    if (!this.firstChange) this.firstChange = Date.now()
    clearTimeout(this.delay)
    this.delay = setTimeout(() => {
      this.delay = undefined
      this.firstChange = 0
      void this.scan()
    }, Math.max(0, Math.min(900, this.firstChange + 2500 - Date.now())))
    this.delay.unref()
  }

  status(state: AssistantStatus['state']) {
    this.busy = state !== 'idle'
    if (state === 'loading' || state === 'picker' || state === 'done' || state === 'idle') this.activeKey = undefined
    if (!this.busy) queueMicrotask(() => this.next())
  }

  manual(key: string) {
    this.activeKey = undefined
    this.waiting.delete(key)
    this.report()
  }

  private next() {
    if (!this.owner || this.scanning || this.busy || this.delay || this.owner !== this.enabledAccount()) return
    const job = this.waiting.values().next().value
    if (!job) return
    this.waiting.delete(job.person.key)
    this.report()
    this.activeKey = job.person.key
    this.busy = true
    void this.draft(job).catch(() => {
      if (this.activeKey === job.person.key && job.valid()) this.cancel()
    })
  }

  async scan() {
    const account = this.owner
    const generation = this.generation
    const valid = () => !!account && this.generation === generation && account === this.enabledAccount()
    if (!valid()) { if (account) void this.sync(); return }
    if (this.scanning) { this.changed(); return }
    this.scanning = true
    try {
      const result = await this.chats.getSessions()
      if (!valid() || !result.success || !result.sessions) return
      // 旧会话不参与本轮检查，避免每次变更都遍历、计算全部历史联系人的摘要值。
      const seconds = (time: number) => time > 1e12 ? Math.floor(time / 1000) : time
      const sessions = result.sessions.filter(row => seconds(row.lastTimestamp) >= this.since)
      const people = listPeople(sessions, [], account)
      const byId = new Map(sessions.map(row => [row.username, row]))
      const next = new Map<string, Snapshot>()
      for (const person of people) {
        const row = byId.get(person.sessionId)!
        const time = seconds(row.lastTimestamp)
        const stamp = accountKey(JSON.stringify([row.lastMsgType, row.summary, row.lastMsgSender, row.messageCountHint]))
        const previous = this.baseline?.get(person.key)
        const unread = row.unreadCount || 0
        next.set(person.key, { time, stamp, unread })
        if (!this.baseline || (previous && (time < previous.time ||
          (time === previous.time && previous.stamp === stamp && unread <= previous.unread)))) continue
        if (!valid()) return
        const page = await this.chats.getLatestMessages(person.sessionId, 5)
        if (!valid()) return
        // 会话时间有时先于消息正文更新。保留旧位置，下轮重读，避免错过这条来信。
        if (!page.success || !page.messages?.some(m => seconds(m.createTime) >= time)) {
          if (previous) next.set(person.key, previous)
          else next.delete(person.key)
          continue
        }
        const incoming = lastIncoming(page.messages, person.sessionId)
        if (incoming && this.seen.get(person.key) === incoming.token) continue
        if (this.activeKey === person.key) this.cancel()
        this.waiting.delete(person.key)
        if (!incoming || incoming.time < this.since) continue
        this.seen.set(person.key, incoming.token)
        this.waiting.set(person.key, { person, token: incoming.token, valid })
      }
      if (!valid()) return
      this.baseline = next
      for (const key of this.waiting.keys()) if (!next.has(key)) this.waiting.delete(key)
      if (this.activeKey && !next.has(this.activeKey)) this.cancel()
    } catch { /* 会话暂不可用时保留基线，下轮重新核对。 */ }
    finally {
      if (this.generation === generation) {
        this.scanning = false
        this.next()
        this.report()
      }
    }
  }
}
