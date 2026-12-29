import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SafeStorage } from 'electron'
import { fieldLabels, isStage, type CustomerProfile, type ProfileEdit, type ProfileEvent, type ProfileField, type SummaryFields } from '../../shared/clinic'
import type { AssistantState } from '../../shared/assistant'
import { comparePosition, forModel, textMessages, type AssistantChats, type TextMessage } from './assistantContextService'
import { streamReply, type readAssistantModel } from './assistantStreamService'
import { collectQuotes, type PreviousQuote } from './assistantConsultation'
import { assessStage } from './assistantStage'
import { maskIdentifiers } from '../../shared/assistantPrivacy'

type Position = Pick<TextMessage, 'time' | 'seq' | 'id'>
type TimelineEvent = Omit<ProfileEvent, 'hasSource'> & { position?: Position; fingerprint?: string }
export type MemoryRecord = {
  fullHistory?: boolean
  summary: string; through: Position; fields?: SummaryFields; quotes?: PreviousQuote[]
  locked?: ProfileField[]; editedAt?: number
  events?: TimelineEvent[]; nextDone?: boolean; optOut?: boolean
}
const fieldsList = Object.keys(fieldLabels) as (keyof SummaryFields)[]
const editable: ProfileField[] = ['summary', ...fieldsList]
const emptyRecord = (): MemoryRecord => ({ summary: '', through: { time: 0, seq: 0, id: 0 } })

function timeline(events: TimelineEvent[]) {
  return events.sort((a, b) => b.time - a.time).slice(0, 40)
}

export function customerProfile(account: string, session: string, record = emptyRecord()): CustomerProfile {
  const fields = {} as SummaryFields
  for (const field of fieldsList) fields[field] = record.fields?.[field] || ''
  const events = (record.events || []).map(({ time, label, source, position }) => ({ time, label, source, hasSource: !!position }))
  return {
    summary: record.summary, time: record.through.time, fields, locked: record.locked || [], editedAt: record.editedAt, events,
    nextDone: !!record.nextDone, optOut: !!record.optOut,
    revision: digest(JSON.stringify([account, session, record.through, record.summary, fields, record.locked,
      record.editedAt, record.nextDone, record.optOut, record.events]))
  }
}

export function parseSummary(value: string): Pick<MemoryRecord, 'summary' | 'fields'> {
  const raw = value.replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, '').trim()
  if (!raw.startsWith('{')) return { summary: maskIdentifiers(raw) }
  const parsed = JSON.parse(raw)
  if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) throw new Error('Missing summary')
  const fields = {} as SummaryFields
  for (const key of fieldsList) {
    fields[key] = typeof parsed[key] === 'string' ? maskIdentifiers(parsed[key]).slice(0, 350) : ''
  }
  return { summary: maskIdentifiers(parsed.summary.trim()).slice(0, 1000), fields }
}
export interface MemoryStore {
  read(account: string, session: string): Promise<MemoryRecord | undefined>
  write(account: string, session: string, record: MemoryRecord, current: () => boolean): Promise<void>
  clear(account: string): void
}

const digest = (id: string) => createHash('sha256').update(id).digest('hex')

// 每个账号一个目录，每位联系人一份密文。不保留原始对话或模型请求。
export function localMemoryStore(root: string, storage: Pick<SafeStorage,
  'isAsyncEncryptionAvailable' | 'getSelectedStorageBackend' | 'encryptStringAsync' | 'decryptStringAsync'>): MemoryStore {
  const path = (account: string, session: string) => join(root, digest(account), digest(session) + '.bin')
  return {
    async read(account, session) {
      if (!await storage.isAsyncEncryptionAvailable() ||
        (process.platform === 'linux' && storage.getSelectedStorageBackend() === 'basic_text')) {
        throw new Error('Secure storage unavailable')
      }
      const file = path(account, session)
      if (!existsSync(file)) return
      const { result } = await storage.decryptStringAsync(await readFile(file))
      const value = JSON.parse(result)
      if (value.scope !== digest(account + '\0' + session) || typeof value.summary !== 'string'
        || !value.summary || value.summary.length > 1600
        || ![value.through?.time, value.through?.seq, value.through?.id].every(Number.isFinite)) {
        throw new Error('Invalid memory record')
      }
      return { fullHistory: value.fullHistory === true, through: value.through, summary: value.summary, fields: value.fields, quotes: value.quotes,
        locked: value.locked, editedAt: value.editedAt, events: value.events, nextDone: value.nextDone, optOut: value.optOut }
    },
    async write(account, session, record, current) {
      const encrypted = await storage.encryptStringAsync(JSON.stringify({
        ...record, scope: digest(account + '\0' + session)
      }))
      if (!current()) return
      mkdirSync(join(root, digest(account)), { recursive: true, mode: 0o700 })
      const file = path(account, session)
      const temp = file + '.' + randomUUID() + '.tmp'
      try {
        writeFileSync(temp, encrypted, { flag: 'wx', mode: 0o600 })
        renameSync(temp, file)
      } finally {
        if (existsSync(temp)) unlinkSync(temp)
      }
    },
    clear(account) {
      const dir = join(root, digest(account))
      if (!existsSync(dir)) return
      for (const file of readdirSync(dir)) {
        if (/^[0-9a-f]{64}\.bin(\.[0-9a-f-]+\.tmp)?$/.test(file)) unlinkSync(join(dir, file))
      }
    }
  }
}

export async function collectHistory(chats: AssistantChats, session: string, through: Position | undefined,
  current: () => boolean, now = Math.floor(Date.now() / 1000)) {
  const found = new Map<string, TextMessage>()
  let offset = 0
  while (current()) {
    const page = chats.getMessagesByOffsetStable
      ? await chats.getMessagesByOffsetStable(session, offset, 160)
      : await chats.getLatestMessages(session, 500)
    if (!current()) return []
    if (!page.success || !page.messages) throw new Error('Cannot load conversation history')
    let reachedStart = false
    for (const item of textMessages(page.messages, session, Infinity)) {
      if (through && comparePosition(item, through) <= 0) {
        reachedStart = true
        continue
      }
      if (!Number.isFinite(item.time) || item.time > now) continue
      found.set([item.time, item.seq, item.id].join('/'), item)
    }
    if (reachedStart || !page.hasMore || !chats.getMessagesByOffsetStable) break
    const next = page.nextOffset ?? offset + page.messages.length
    if (next <= offset) throw new Error('无法继续读取历史')
    offset = next
  }
  return [...found.values()].sort(comparePosition)
}

export class AssistantMemory {
  state: AssistantState['memoryState'] = 'idle'
  progress?: {done:number;total:number}
  private controller = new AbortController()
  private tail = Promise.resolve()

  constructor(private store: MemoryStore, private changed: () => void) {}

  private report(state: AssistantState['memoryState']) {
    this.state = state
    if (state !== 'updating') this.progress = undefined
    this.changed()
  }

  async read(account: string, session: string) {
    const { signal } = this.controller
    try {
      return await this.store.read(account, session)
    } catch {
      if (!signal.aborted) this.report('failed')
      return null
    }
  }

  cancel() {
    this.controller.abort()
    this.controller = new AbortController()
    this.tail = Promise.resolve()
    this.state = 'idle'
    this.progress = undefined
  }

  clear(account: string) {
    this.cancel()
    try {
      this.store.clear(account)
      this.report('idle')
      return true
    } catch {
      this.report('failed')
      return false
    }
  }

  // 只从本人的会话重新定位一条来源，核对消息位置与内容指纹，原文不进入持久化档案。
  async source(chats: AssistantChats, account: string, session: string, revision: string, index: number, valid: () => boolean) {
    const { signal } = this.controller
    const current = () => !signal.aborted && valid()
    if (!Number.isInteger(index) || !current()) return null
    const record = await this.read(account, session)
    const source = record?.events?.[index]
    if (!record || !source?.position || !current() || customerProfile(account, session, record).revision !== revision) return null
    const rows = await collectHistory(chats, session, undefined, current)
    const row = rows.find(item => item.speaker === '对方' && !comparePosition(item, source.position!) &&
      digest(item.text) === source.fingerprint)
    return current() && row ? row.text : null
  }

  // 和后台摘要共用写入队列。打开编辑器后若档案已变化，保留新档案并提示用户刷新。
  async edit(account: string, session: string, profile: ProfileEdit, valid: () => boolean) {
    const { signal } = this.controller
    const current = () => !signal.aborted && valid()
    const operation = this.tail.then(async () => {
      if (!current()) return null
      const record = await this.store.read(account, session) ?? emptyRecord()
      const before = customerProfile(account, session, record)
      if (!current() || profile.revision !== before.revision) return null
      if (typeof profile.summary !== 'string' || !profile.summary.trim() || profile.summary.length > 1600 ||
        !Array.isArray(profile.locked) || typeof profile.nextDone !== 'boolean') return null
      const fields = {} as SummaryFields
      for (const key of fieldsList) {
        const text = profile.fields?.[key]
        if (typeof text !== 'string' || text.length > 350) return null
        fields[key] = text.trim()
      }
      if (fields.stage && !isStage(fields.stage) && fields.stage !== before.fields.stage) return null
      const locked = editable.filter(k => profile.locked.includes(k) && (k !== 'stage' || isStage(fields.stage)))
      const editedAt = Date.now()
      const nextDone = !!fields.next && profile.nextDone
      const changed = fieldsList.filter(k => fields[k] !== before.fields[k]).map(k => fieldLabels[k])
      if (profile.summary.trim() !== before.summary) changed.unshift('摘要')
      if (nextDone !== before.nextDone) changed.unshift(nextDone ? '完成待办' : '重开待办')
      const label = !record.summary ? '客服建档' : changed.length ? changed.join('、') : '调整字段锁定'
      const events = timeline([{ time: Math.floor(editedAt / 1000), source: '客服更正', label }, ...(record.events || [])])
      const next = { ...record, summary: profile.summary.trim(), fields, locked, editedAt, events, nextDone }
      await this.store.write(account, session, next, current)
      if (!current()) return null
      this.report('saved')
      return customerProfile(account, session, next)
    })
    this.tail = operation.then(() => {}, () => {})
    return operation
  }

  // 后台串行合并。同一联系人被连续点击时，执行到这里再读最新游标，避免重复计费。
  schedule(chats: AssistantChats, account: string, session: string, model: ReturnType<typeof readAssistantModel>,
    valid: () => boolean, manualSignal?: AbortSignal) {
    const signal = manualSignal ? AbortSignal.any([manualSignal,this.controller.signal]) : this.controller.signal
    const current = () => !signal.aborted && valid()
    let completed = false
    this.tail = this.tail.then(async () => {
      if (!current()) return
      this.report('updating')
      const previous = await this.store.read(account, session)
      const messages = await collectHistory(chats, session, previous?.fullHistory ? previous.through : undefined, current)
      let summary = previous?.summary || ''
      let fields = previous?.fields
      let quotes = previous?.quotes
      const locked = previous?.locked
      let events = previous?.events || []
      let nextDone = previous?.nextDone || false
      let optOut = previous?.optOut || false
      for (let start = 0; start < messages.length && current();) {
        // 控制单次输入的大小。只将未合并的新消息和上一次摘要交给模型。
        let end = start, size = 0
        while (end < messages.length && size < 12000) size += messages[end++].text.length + 55
        this.progress = { done:start, total:messages.length }
        this.changed()
        const batch = messages.slice(start, end)
        const input = JSON.stringify({ previousSummary: summary, previousFields: fields, locked, nextDone, newMessages: forModel(batch) })
        const parsed = parseSummary(await streamReply(model, input, signal, () => {}, 'summary'))
        if (!locked?.includes('summary')) summary = parsed.summary
        if (parsed.fields) {
          for (const key of fieldsList) if (locked?.includes(key)) parsed.fields[key] = fields?.[key] || ''
        }
        const decision = assessStage(batch, { previous: fields?.stage, locked: locked?.includes('stage'),
          suggested: parsed.fields?.stage, optOut })
        optOut = decision.optOut
        const merged = { ...(parsed.fields || fields || customerProfile(account, session).fields) }
        merged.stage = decision.stored
        if (merged.next !== fields?.next) nextDone = false
        const followChanged = !!merged.next && merged.next !== fields?.next
        fields = merged
        if (!current()) return
        if (summary.length > 1600) throw new Error('Summary too long')
        const { time, seq, id } = batch[batch.length - 1]
        const changes: TimelineEvent[] = decision.changes.map(({ stage, row }) => ({
          time: row.time, label: stage, source: '对话识别', position: { time: row.time, seq: row.seq, id: row.id },
          fingerprint: digest(row.text)
        }))
        if (followChanged) changes.push({ time, source: 'AI 整理', label: '更新跟进待办' })
        if (!previous?.summary && start === 0) changes.push({ time, source: 'AI 整理', label: '首次整理档案' })
        events = timeline([...changes.reverse(), ...events])
        quotes = collectQuotes(batch, quotes)
        if (end === messages.length && current()) await this.store.write(account, session, { fullHistory: true, summary, fields, quotes, locked, editedAt: previous?.editedAt, events, nextDone, optOut,
          through: { time, seq, id } }, current)
        start = end
      }
      completed = !!summary && current()
      if (current()) this.report(summary ? 'saved' : 'idle')
      else if (!signal.aborted) this.report('idle')
    }).catch(() => {
      if (!signal.aborted) this.report('failed')
    })
    return this.tail.then(()=>completed)
  }
}
