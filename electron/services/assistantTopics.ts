import type { KnowledgeItem } from '../../shared/clinic'
import type { TopicStats } from '../../shared/assistantWork'
import type { Message } from './chatService'
import { conversationRows, lastIncoming, textMessages, type TextMessage } from './assistantContextService'
import { recallContext, selectKnowledge, compact } from './assistantRecall'
import { inferStage } from './assistantStage'
import { containsIdentifier } from '../../shared/assistantPrivacy'

export type Outcome = 'accepted' | 'other' | 'edited' | 'unknown'
export type Observation = { at: number; result: Outcome; copied?: boolean; requested?: boolean }
type Exposure = { choices: string[]; at: number }
export type TopicState = {
  observations: Record<string, Observation>
  aliases: Record<string, string>
  ignored: string[]
}
export const emptyTopics = (): TopicState => ({ observations: {}, aliases: {}, ignored: [] })

// 候选只用于短时比对。重启后未比对的样本保持未知。
export class CandidateTracker {
  private visible = new Map<string, Exposure[]>()

  clear() { this.visible.clear() }

  show(token: string, choices: string[], now: number) {
    for (const [id, group] of this.visible) if (now - group[group.length - 1].at > 86400000) this.visible.delete(id)
    const group = this.visible.get(token) || []
    if (!group.some(item => item.choices.every((c, i) => choices[i] === c))) {
      group.push({ at: now, choices: [...choices] })
      this.visible.set(token, group.slice(-10))
    }
  }

  compare(tokens: string[], replies: TextMessage[], now: number): Outcome {
    if (!replies.length) return 'unknown'
    const sent = replies[0].time * 1000
    const choices = tokens.flatMap(token => this.visible.get(token) || [])
      .filter(e => sent + 999 >= e.at && sent - e.at <= 86400000 && now - e.at <= 86400000)
      .flatMap(e => e.choices.map(c => c.normalize('NFKC').replace(/\s/g, '')))
    if (!choices.length) return 'unknown'
    let reply = ''
    let near = false
    for (const row of replies) {
      if (row.time - replies[0].time > 90) break
      reply += row.text.normalize('NFKC').replace(/\s/g, '')
      if (choices.includes(reply)) return 'accepted'
      if (choices.some(c => {
        const a = compact(c), b = compact(reply)
        if (a === b || a.includes(b) || b.includes(a)) return true
        let shared = 0
        for (let i = 1; i < b.length; i++) if (a.includes(b.slice(i - 1, i + 1))) shared++
        return shared >= 2 && shared >= .4 * Math.min(a.length, b.length)
      })) near = true
    }
    return near ? 'edited' : 'other'
  }
}

const groups: [RegExp, string][] = [
  [/军校|征兵|参军/, '征兵与军校咨询'], [/医生|大夫|主刀/, '医生团队'],
  [/金额|价格|多少钱|费用|价位|优惠|报价/, '费用咨询'], [/区别|对比|怎么选|做哪个/, '术式比较'],
  [/预约|挂号|约时间/, '预约安排'], [/复查|复诊/, '复查安排'], [/风险|安全|后遗症/, '风险顾虑'],
  [/手术条件|能不能做|能做吗/, '术前评估'], [/恢复|上班/, '恢复与工作安排']
]
export function subject(rows: TextMessage[], articles: KnowledgeItem[]) {
  const hit = selectKnowledge(articles, recallContext(rows))[0]
  if (hit && !containsIdentifier(hit.title)) return hit.title
  const text = rows.map(row => row.text).join('')
  const name = groups.find(([pattern]) => pattern.test(text))?.[1] || inferStage(rows)
  const procedure = text.match(/全飞秒|半飞秒|晶体|icl|smart/i)?.[0].toUpperCase()
  return procedure ? procedure + ' · ' + name : name
}

export type Round = { tokens: string[]; questions: TextMessage[]; replies: TextMessage[] }

// 图片、语音也可结束一轮，但不提供采纳证据。
export function turns(messages: Message[], session: string) {
  const rounds: Round[] = []
  let current: Round | undefined
  let answered = false
  for (const raw of conversationRows(messages, session).reverse()) {
    const row = textMessages([raw], session)[0]
    if (raw.isSend === 1) {
      if (current && row && (!answered || current.replies.length)) current.replies.push(row)
      if (current) answered = true
      continue
    }
    if (answered) current = undefined
    answered = false
    const incoming = lastIncoming([raw], session)
    if (!row || !incoming) continue
    if (!current) {
      current = { tokens: [], questions: [], replies: [] }
      rounds.push(current)
    }
    current.questions.push(row)
    current.tokens.push(incoming.token)
  }
  return rounds
}

export function classify(round: Round, state: TopicState, tracker: CandidateTracker, now: number) {
  const observations = round.tokens.map(k => state.observations[k]).filter(Boolean)
  if (!observations.length) return
  const prior = observations.find(o => o.result === 'accepted')
  const outcome = prior?.result || tracker.compare(round.tokens, round.replies, now)
  if (outcome !== 'unknown') for (const item of observations) item.result = outcome
  return prior?.result ?? observations[0].result
}

export function summarizeTopics(rows: { label: string; key: string; time: number; result?: Outcome }[], state: TopicState) {
  const totals = new Map<string, { stats: TopicStats; contacts: Set<string> }>()
  for (const row of rows) {
    const label = Object.hasOwn(state.aliases, row.label) ? state.aliases[row.label] : row.label
    let item = totals.get(label)
    if (!item) {
      item = { stats: { label, rounds: 0, people: 0, latest: 0, shown: 0, edited: 0, accepted: 0, other: 0,
        sources: [], ignored: state.ignored.includes(label) }, contacts: new Set() }
      totals.set(label, item)
    }
    const s = item.stats
    if (!s.sources.includes(row.label)) s.sources.push(row.label)
    item.contacts.add(row.key)
    s.people = item.contacts.size
    s.rounds++
    s.latest = Math.max(s.latest, row.time)
    if (row.result) s.shown++
    if (row.result && row.result !== 'unknown') s[row.result]++
  }
  return [...totals.values()].map(t => t.stats).sort((a, b) => b.people - a.people || b.rounds - a.rounds || b.latest - a.latest)
}
