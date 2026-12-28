import { defaultWork, habits, type Habit, type LearnedStyle, type WorkKind, type WorkPreferences } from '../../shared/assistantWork'
import type { ConsultationStage, KnowledgeItem } from '../../shared/clinic'
import type { Message } from './chatService'
import { comparePosition, textMessages, type AssistantChats } from './assistantContextService'
import { emptyTopics, type TopicState } from './assistantTopics'

export type Contribution = {
  tokens: string[]; people: string[]; time: number; stage?: ConsultationStage; tags: Habit[]
}
export type PhraseBucket = { tokens: string[]; people: string[]; stage?: ConsultationStage }
export type WorkData = {
  preferences: WorkPreferences
  last: Partial<Record<WorkKind, number>>
  errors: Partial<Record<WorkKind, string>>
  style?: LearnedStyle
  previous?: LearnedStyle
  parts: Contribution[]
  checked?: Record<string, number>
  pending: KnowledgeItem[]
  groups: Record<string, string>
  // 只保存增量位置和按桶去重后的散列计数，不保存聊天原文。
  phraseSince?: number
  phraseChecked?: Record<string, number>
  phraseBuckets?: Record<string, PhraseBucket>
  rejected?: string[]
  near?: string[]
  topics: TopicState
}
export function emptyWork(): WorkData {
  return { preferences: structuredClone(defaultWork), last: {}, errors: {}, parts: [], pending: [], groups: {},
    phraseBuckets: {}, rejected: [], near: [], topics: emptyTopics() }
}

export function checkedPreferences(value: WorkPreferences): WorkPreferences {
  const { days, minimum, observe } = value
  if (![30, 90].includes(days) || typeof observe !== 'boolean' || !Number.isInteger(minimum) || minimum < 2 || minimum > 50) throw new Error()
  const check = ({ enabled, time, interval }: WorkPreferences['style']) => {
    if (typeof enabled !== 'boolean' || typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)
      || !Number.isInteger(interval) || interval < 1 || interval > 365) throw new Error()
    return { enabled, time, interval }
  }
  return { style: check(value.style), phrases: check(value.phrases), days, minimum, observe }
}

// 只取本次时间窗。稳定分页可重复返回边界行，不能用摘要的 300 条上限代替学习范围。
export async function workHistory(chats: AssistantChats, session: string, from: number, to: number, valid: () => boolean) {
  const rows = new Map<string, Message>()
  let offset = 0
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
    if (reached || !page.hasMore || !chats.getMessagesByOffsetStable) break
    const next = page.nextOffset ?? offset + page.messages.length
    if (next <= offset || (offset > 0 && before === rows.size)) throw new Error('cursor')
    offset = next
  }
  if (!valid()) throw new Error('cancelled')
  const messages = [...rows.values()]
  return { messages, rows: textMessages(messages, session).sort(comparePosition) }
}

export function summarizeStyle(parts: Contribution[], time: number, days: number, skipped: number): LearnedStyle {
  const people = new Set(parts.flatMap(part => part.people))
  const total = (rows: Contribution[]) => rows.reduce((n, row) => n + row.tokens.length, 0)
  const choose = (rows: Contribution[]) => {
    // 以样本量和覆盖人数共同加权，限制单个高频私聊的影响。
    const byContact = new Map<string, number>()
    const scores = new Map<Habit, number>()
    for (const row of rows) {
      const weight = row.people.reduce((sum, id) => {
        const n = byContact.get(id) || 0
        const add = Math.min(1, 20 - n)
        byContact.set(id, n + add)
        return sum + add
      }, 0)
      for (const tag of row.tags) if (habits.includes(tag)) scores.set(tag, (scores.get(tag) || 0) + weight)
    }
    return [...scores].filter(([, n]) => n > 0).sort((a,b) => b[1] - a[1]).slice(0, 6).map(([tag]) => tag)
  }
  const stages: LearnedStyle['stages'] = {}
  for (const stage of new Set(parts.map(p => p.stage))) {
    if (!stage) continue
    const subset = parts.filter(p => p.stage === stage)
    if (total(subset) >= 3) stages[stage] = choose(subset)
  }
  return { time, days, people: people.size, count: total(parts), skipped, habits: choose(parts), stages }
}
