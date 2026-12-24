import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { knowledgeKinds, type ClinicChange, type ClinicSettings, type KnowledgeItem, type AgentPreferences, type StyleStats, type StageStats } from '../../shared/clinic'
import { accountKey, fetchPeople, textMessages, type AssistantChats, type TextMessage } from './assistantContextService'
import { inferStage } from './assistantStage'

const emptyStats = (): StyleStats => ({
  count: 0, chars: 0, question: 0, formal: 0, emoji: 0, friendly: 0, paragraph: 0, invite: 0, reassure: 0, follow: 0
})
const stageStats = (): StageStats => ({ count: 0, question: 0, invite: 0, reassure: 0, follow: 0 })
type Sample = StyleStats & { byStage?: Record<string, StageStats> }
type Agent = { preferences: AgentPreferences; samples: Record<string, Sample>; learnedAt: number }
type Data = { revision: number; knowledge: KnowledgeItem[]; agents: Record<string, Agent> }

export function countStyle(rows: TextMessage[]): Sample {
  const stats = emptyStats()
  const byStage: Record<string, StageStats> = {}
  const seen = new Set<string>()
  let pending: TextMessage[] = []
  for (const row of rows) {
    if (row.speaker === '对方') {
      pending.push(row)
      continue
    }
    // 只将客服的第一句与前一轮咨询配对，避免把连续分段当作多次邀约。
    const stage = pending.length ? inferStage(pending) : undefined
    pending = []
    const text = row.text.trim()
    if (!text || seen.has(text)
      || /https?:|群发|系统通知|自动回复|撤回了一条|转账给|百分之百|保证恢复|绝对安全|零风险|^我通过了你的朋友验证/.test(text)) continue
    seen.add(text)
    stats.count++
    stats.chars += Array.from(text).length
    if (/您/.test(text)) stats.formal++
    if (/\p{Extended_Pictographic}|\[[^\]]{1,5}\]/u.test(text)) stats.emoji++
    if (/[呢呀哈哦啦]/.test(text)) stats.friendly++
    if (text.includes('\n')) stats.paragraph++
    const firstReply = stage ? byStage[stage] ??= stageStats() : undefined
    if (firstReply) firstReply.count++
    const actions = {
      question: /[？?]|吗$|呢$/.test(text),
      invite: /方便.{0,6}(来|到院)|预约|约个时间/.test(text),
      reassure: /理解|顾虑|担心|别着急/.test(text),
      follow: /上次|之前提到|再确认|跟进|复查/.test(text)
    }
    for (const key of Object.keys(actions) as (keyof typeof actions)[]) {
      if (!actions[key]) continue
      stats[key]++
      if (firstReply) firstReply[key]++
    }
  }
  return { ...stats, byStage }
}

function string(value: unknown, limit: number) {
  if (typeof value !== 'string' || value.length > limit) throw new Error('Invalid value')
  return value.trim()
}

function validate(item: KnowledgeItem, previous?: KnowledgeItem): KnowledgeItem {
  const start = string(item.start, 10), end = string(item.end, 10)
  const title = string(item.title, 90), body = string(item.body, 3000)
  const amount = item.kind === '价格' ? string(item.amount, 10) : ''
  if (!title || !body || !knowledgeKinds.includes(item.kind) || (start && end && end < start)
    || [start, end].some(date => date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(date).toISOString().slice(0, 10) !== date))
    || (item.kind === '价格' && !/^(0|[1-9]\d{0,6})(\.\d{1,2})?$/.test(amount))) throw new Error('Invalid knowledge')
  return {
    id: previous?.id || randomUUID(), title, body, kind: item.kind, amount,
    keywords: string(item.keywords, 180), branch: string(item.branch, 60), start, end,
    approved: item.approved === true, version: (previous?.version || 0) + 1
  }
}

// 资料由本机维护。每个工作号只保留统计计数和手动偏好，不保存用于学习的聊天正文。
export class AssistantClinic {
  private data: Data = { revision: 0, knowledge: [], agents: {} }
  private file?: string
  private blocked = false
  private learning?: AbortController

  constructor(dir?: string) {
    if (!dir) return
    this.file = join(dir, 'clinic.json')
    try {
      mkdirSync(dir, { recursive: true })
      if (!existsSync(this.file)) return
      const data = JSON.parse(readFileSync(this.file, 'utf8'))
      if (!Array.isArray(data.knowledge) || !data.agents || !Number.isInteger(data.revision)) throw new Error()
      this.data = data
    } catch { this.blocked = true }
  }

  private commit(data: Data) {
    if (this.blocked) throw new Error('Clinic data unavailable')
    if (this.file) {
      const temp = this.file + '.' + randomUUID() + '.tmp'
      try {
        writeFileSync(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
        renameSync(temp, this.file)
      } finally {
        if (existsSync(temp)) unlinkSync(temp)
      }
    }
    this.data = data
  }

  private agent(scope: string): Agent {
    return this.data.agents[scope] || {
      preferences: { tone: '', habits: '', avoid: '', excluded: [] }, learnedAt: 0, samples: {}
    }
  }

  snapshot(account: string): ClinicSettings {
    if (this.blocked) throw new Error('Clinic data unavailable')
    const scope = accountKey(account)
    const { preferences, samples, learnedAt } = this.agent(scope)
    const stats = emptyStats()
    const byStage: Record<string, StageStats> = {}
    for (const sample of Object.values(samples)) {
      for (const key of Object.keys(stats) as (keyof StyleStats)[]) stats[key] += sample[key]
      for (const [stage, counts] of Object.entries(sample.byStage || {})) {
        const total = byStage[stage] ??= stageStats()
        for (const key of Object.keys(total) as (keyof StageStats)[]) total[key] += counts[key]
      }
    }
    return {
      scope, preferences, stats, byStage, learnedAt, sampled: Object.keys(samples).length,
      knowledge: this.data.knowledge, revision: this.data.revision
    }
  }

  stop() { this.learning?.abort() }

  async change(account: string, revision: number, change: ClinicChange, chats: AssistantChats, valid: () => boolean) {
    const scope = accountKey(account)
    if (!valid() || revision !== this.data.revision) return null
    this.stop()
    const agent = this.agent(scope)
    let next = { ...agent }
    let knowledge = this.data.knowledge
    switch (change.action) {
      case 'save': {
        const previous = knowledge.find(item => item.id === change.item.id)
        if (change.item.id && !previous) return null
        const item = validate(change.item, previous)
        knowledge = [item, ...knowledge.filter(k => k.id !== item.id)]
        break
      }
      case 'delete':
        knowledge = knowledge.filter(k => k.id !== change.id)
        break
      case 'style': {
        if (!account) return null
        const p = change.preferences
        const excluded = [...new Set(p.excluded.filter(key => /^[0-9a-f]{64}$/.test(key)))]
        next.preferences = { tone: string(p.tone, 100), habits: string(p.habits, 400), avoid: string(p.avoid, 160), excluded }
        next.samples = Object.fromEntries(Object.entries(agent.samples).filter(([id]) => !excluded.includes(id)))
        break
      }
      case 'resetStyle':
        next = { ...agent, learnedAt: 0, samples: {} }
        break
      case 'learn': {
        if (!account) return null
        const controller = new AbortController()
        this.learning = controller
        const current = () => !controller.signal.aborted && valid() && this.data.revision === revision
        const people = await fetchPeople(chats, account, controller.signal)
        const samples: Record<string, Sample> = {}
        const exclude = new Set(agent.preferences.excluded)
        let checked = 0
        for (const person of people) {
          if (!current()) return null
          if (exclude.has(person.key)) continue
          const page = chats.getMessagesByOffsetStable
            ? await chats.getMessagesByOffsetStable(person.sessionId, 0, 50)
            : await chats.getLatestMessages(person.sessionId, 50)
          if (!current()) return null
          if (!page.success || !page.messages) continue
          checked++
          const stats = countStyle(textMessages(page.messages, person.sessionId))
          if (stats.count) samples[person.key] = stats
        }
        if (!current() || !checked) return null
        next = { ...agent, learnedAt: Date.now(), samples }
        break
      }
      default: return null
    }
    if (!valid() || this.data.revision !== revision) return null
    this.commit({ revision: revision + 1, knowledge, agents: { ...this.data.agents, [scope]: next } })
    return this.snapshot(account)
  }

  updateSample(account: string, key: string, rows: TextMessage[]) {
    const scope = accountKey(account)
    const agent = this.agent(scope)
    if (!agent.learnedAt || agent.preferences.excluded.includes(key)) return
    const stats = countStyle(rows)
    if (!stats.count || JSON.stringify(stats) === JSON.stringify(agent.samples[key])) return
    const next = { ...agent, samples: { ...agent.samples, [key]: stats } }
    this.commit({ ...this.data, agents: { ...this.data.agents, [scope]: next } })
  }
}
