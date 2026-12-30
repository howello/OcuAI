import { defaultWork, type LearnedStyle, type WorkKind, type WorkPreferences } from '../../shared/assistantWork'
import type { ConsultationStage } from '../../shared/clinic'
import type { Message } from './chatService'
import { comparePosition, textMessages, type AssistantChats } from './assistantContextService'

export type PhraseBucket = { tokens: string[]; people: string[]; stage?: ConsultationStage }
export type WorkData = {
  preferences: WorkPreferences
  last: Partial<Record<WorkKind, number>>
  errors: Partial<Record<WorkKind, string>>
  styleFrom?: number
  lastTokens?:string[]
  boundary?: Partial<Record<WorkKind,string[]>>
  aiDefaults?:string
  customHabits?:boolean
  rebuild?: boolean
  ignored?: string[]
  processed?: string[]
  style?: LearnedStyle
  phraseBuckets?: Record<string, PhraseBucket>
}
export function emptyWork(): WorkData {
  return { preferences: structuredClone(defaultWork), last:{}, errors:{}, phraseBuckets:{} }
}

export function checkedPreferences(value: WorkPreferences): WorkPreferences {
  const { days, minimum } = value
  if (![0, 30, 60, 90, 180].includes(days) || !Number.isInteger(minimum) || minimum < 2 || minimum > 50) throw new Error()
  const check = ({ enabled, time, interval }: WorkPreferences['style']) => {
    if (typeof enabled !== 'boolean' || typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)
      || !Number.isInteger(interval) || interval < 1 || interval > 365) throw new Error()
    return { enabled, time, interval }
  }
  return { knowledge: check(value.knowledge), topics: check(value.topics), style: check(value.style), phrases: check(value.phrases), days, minimum }
}

// 只取本次时间窗。以位置去除稳定分页重复返回的边界行。
export async function workHistory(chats: AssistantChats, session: string, from: number, to: number, valid: () => boolean) {
  const rows = new Map<string, Message>()
  let offset = 0
  let complete = false
  while (valid()) {
    const page = chats.getMessagesByOffsetStable
      ? await chats.getMessagesByOffsetStable(session, offset, 200)
      : await chats.getLatestMessages(session, 500)
    if (!valid() || !page.success || !page.messages) throw new Error('history')
    let reached = false
    const before = rows.size
    for (const m of page.messages) {
      const time = m.createTime > 1e12 ? Math.floor(m.createTime / 1000) : m.createTime
      if (time < from) { reached = true; continue }
      if (!Number.isFinite(time) || time > to) continue
      rows.set([time, m.sortSeq, m.localId].join('/'), m)
    }
    complete = !reached && !page.hasMore && !!chats.getMessagesByOffsetStable
    if (reached || !page.hasMore || !chats.getMessagesByOffsetStable) break
    const next = page.nextOffset ?? offset + page.messages.length
    if (next <= offset || (offset > 0 && before === rows.size)) throw new Error('cursor')
    offset = next
  }
  if (!valid()) throw new Error('cancelled')
  const messages = [...rows.values()]
  return { complete, messages, rows: textMessages(messages, session, Infinity).sort(comparePosition) }
}
