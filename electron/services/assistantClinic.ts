import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  defaultSchedule, importIdentity, importItemLimit, isStage, knowledgeKinds, type AgentPreferences, type ClinicChange, type ClinicSettings,
  type KnowledgeItem, type LearningSchedule, type LearningStatus
} from '../../shared/clinic'
import { accountKey, fetchPeople, type AssistantChats, type TextMessage } from './assistantContextService'
import { aggregate, countStyle, readSampleRows, sentSamples, type Sample } from './assistantLearning'
import { containsIdentifier } from '../../shared/assistantPrivacy'

export { countStyle } from './assistantLearning'

type Agent = {
  preferences: AgentPreferences; samples: Record<string, Sample>; learnedAt: number
  strategyAt?: number; rebuiltAt?: number; schedule?: LearningSchedule; autoDraft?: boolean
}
type Data = { revision: number; knowledge: KnowledgeItem[]; agents: Record<string, Agent>; manager?: string }
type Valid = () => boolean

function validateSchedule(value: LearningSchedule): LearningSchedule {
  const { enabled, expressionDays, strategyDays, rebuildDays } = value
  if (typeof enabled !== 'boolean' || ![expressionDays, strategyDays, rebuildDays].every(
    days => Number.isInteger(days) && days >= 1 && days <= 365
  )) throw new Error('Invalid schedule')
  return { enabled, expressionDays, strategyDays, rebuildDays }
}

function string(value: unknown, limit: number) {
  if (typeof value !== 'string' || value.length > limit) throw new Error('Invalid value')
  return value.trim()
}

export function validateKnowledge(item: KnowledgeItem, previous?: KnowledgeItem): KnowledgeItem {
  const start = string(item.start, 10), end = string(item.end, 10)
  const title = string(item.title, 90), body = string(item.body, 3000)
  const amount = item.kind === '价格' ? string(item.amount, 10) : ''
  if (!title || !body || !knowledgeKinds.includes(item.kind) || (start && end && end < start)
    || [start, end].some(date => date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(date).toISOString().slice(0, 10) !== date))
    || (item.kind === '价格' && !/^(0|[1-9]\d{0,6})(\.\d{1,2})?$/.test(amount))) throw new Error('Invalid knowledge')
  let example: KnowledgeItem['example']
  if (item.kind === '优秀案例') {
    const ref = item.example
    if (!ref || (ref.stage !== '' && !isStage(ref.stage))) throw new Error('Invalid example stage')
    example = {
      stage: ref.stage, question: string(ref.question, 300), reply: string(ref.reply, 600),
      followUp: string(ref.followUp, 200), invitation: string(ref.invitation, 200), conditions: string(ref.conditions, 300)
    }
    if (!example.question || !example.reply) throw new Error('Incomplete example')
  }
  const stage = item.kind === '常用话术' ? item.stage ?? '' : undefined
  if (stage !== undefined && stage !== '' && !isStage(stage)) throw new Error('Invalid stage')
  const result = {
    example, stage, id: previous?.id || randomUUID(), title, body, kind: item.kind, amount,
    keywords: string(item.keywords, 180), branch: string(item.branch, 60), start, end,
    approved: item.approved === true, version: (previous?.version || 0) + 1
  }
  if ((example || item.kind === '常用话术') &&
    [title, body, result.branch, result.keywords, ...Object.values(example || {})].some(containsIdentifier)) {
    throw new Error('Remove identifiers')
  }
  return result
}

// 各工作号独立保存偏好、周期、统计和消息标记，不保存用于学习的聊天正文。
export class AssistantClinic {
  private data: Data = { revision: 0, knowledge: [], agents: {} }
  private file?: string
  private blocked = false
  private lifecycle = new AbortController()
  private running = false

  constructor(dir?: string) {
    if (!dir) return
    this.file = join(dir, 'clinic.json')
    try {
      mkdirSync(dir, { recursive: true })
      if (!existsSync(this.file)) return
      const data = JSON.parse(readFileSync(this.file, 'utf8'))
      if (!Array.isArray(data.knowledge) || !data.agents || !Number.isInteger(data.revision)) throw new Error()
      if (data.manager !== undefined && !/^[0-9a-f]{64}$/.test(data.manager)) throw new Error()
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

  learningStatus(account: string): LearningStatus {
    const agent = this.agent(accountKey(account))
    return {
      revision: this.data.revision, learnedAt: agent.learnedAt,
      strategyAt: agent.strategyAt ?? agent.learnedAt, rebuiltAt: agent.rebuiltAt ?? agent.learnedAt,
      schedule: agent.schedule ?? defaultSchedule
    }
  }

  access(account: string) {
    return { restricted: !!this.data.manager, canManage: !this.data.manager || this.data.manager === accountKey(account) }
  }

  autoDraftEnabled(account: string) {
    return !!account && !this.blocked && this.agent(accountKey(account)).autoDraft === true
  }

  snapshot(account: string): ClinicSettings {
    if (this.blocked) throw new Error('Clinic data unavailable')
    const scope = accountKey(account)
    const { preferences, samples } = this.agent(scope)
    const access = this.access(account)
    const knowledge = access.canManage ? this.data.knowledge : this.data.knowledge.filter(k => k.approved)
    return { scope, preferences, knowledge, access, ...this.learningStatus(account), ...aggregate(samples) }
  }

  stop() {
    this.lifecycle.abort()
    this.lifecycle = new AbortController()
    this.running = false
  }

  private async reviewRows(account: string, key: string, chats: AssistantChats, valid: Valid) {
    const { signal } = this.lifecycle
    const agent = this.agent(accountKey(account))
    if (!valid() || !account || !agent.learnedAt || agent.preferences.excluded.includes(key)) return null
    const people = await fetchPeople(chats, account, signal)
    const person = people.find(p => p.key === key)
    if (!person || signal.aborted || !valid()) return null
    const rows = await readSampleRows(chats, person.sessionId)
    return rows && !signal.aborted && valid() ? { rows, last: person.last } : null
  }

  async learningSamples(account: string, key: string, chats: AssistantChats, valid: Valid) {
    const result = await this.reviewRows(account, key, chats, valid)
    if (!result || !valid()) return null
    return sentSamples(key, result.rows, this.agent(accountKey(account)).samples[key]?.decisions).reverse()
  }

  private async scan(account: string, chats: AssistantChats, valid: Valid, now: number, rebuild: boolean, strategy: boolean) {
    const { signal } = this.lifecycle
    const current = () => !signal.aborted && valid()
    if (!account || !current() || this.running) return null
    this.running = true
    try {
      const agent = this.agent(accountKey(account))
      const people = await fetchPeople(chats, account, signal)
      const exclude = new Set(agent.preferences.excluded)
      const samples: Record<string, Sample> = {}
      let checked = 0
      for (const person of people) {
        if (!current()) return null
        const { key, last } = person
        if (exclude.has(key)) continue
        const old = agent.samples[key]
        if (!rebuild && old?.last === last) {
          samples[key] = strategy && old.pendingStage
            ? { ...old, byStage: old.pendingStage, pendingStage: undefined } : old
        } else {
          const rows = await readSampleRows(chats, person.sessionId)
          if (!current()) return null
          if (!rows) {
            // 保留原有计数，下一次增量扫描时重试失败的会话。
            if (old) samples[key] = { ...old, last: undefined }
            continue
          }
          samples[key] = { ...countStyle(rows, key, old, strategy), last }
        }
        checked++
      }
      if (!current() || !checked) return null
      return {
        ...agent, samples, learnedAt: now,
        strategyAt: strategy ? now : agent.strategyAt ?? agent.learnedAt,
        rebuiltAt: rebuild ? now : agent.rebuiltAt ?? agent.learnedAt
      }
    } finally {
      if (!signal.aborted) this.running = false
    }
  }

  async runDue(account: string, chats: AssistantChats, valid: Valid, now = Date.now()) {
    if (!account || this.blocked || this.running || !valid()) return false
    const { learnedAt, strategyAt, rebuiltAt, schedule } = this.learningStatus(account)
    if (!learnedAt || !schedule.enabled) return false
    const due = (last: number, days: number) => now - last >= days * 86400000
    const rebuild = due(rebuiltAt, schedule.rebuildDays)
    const strategy = rebuild || due(strategyAt, schedule.strategyDays)
    if (!strategy && !due(learnedAt, schedule.expressionDays)) return false
    const { signal } = this.lifecycle
    const before = this.data
    const current = () => this.data === before && !signal.aborted && valid()
    const next = await this.scan(account, chats, current, now, rebuild, strategy)
    if (!next || !current()) return false
    // 自动更新仅替换统计，不使正在编辑的知识条目或手动偏好失效。
    this.commit({ ...this.data, agents: { ...this.data.agents, [accountKey(account)]: next } })
    return true
  }

  async change(account: string, revision: number, change: ClinicChange, chats: AssistantChats, valid: () => boolean) {
    const scope = accountKey(account)
    if (!valid() || revision !== this.data.revision) return null
    this.stop()
    const { signal } = this.lifecycle
    const agent = this.agent(scope)
    let next = { ...agent }
    let knowledge = this.data.knowledge
    let manager = this.data.manager
    const { canManage } = this.access(account)
    switch (change.action) {
      case 'autoDraft':
        if (!account || typeof change.enabled !== 'boolean') return null
        next.autoDraft = change.enabled
        break
      case 'import': {
        if (!canManage || !['knowledge', 'phrases'].includes(change.mode) || !Array.isArray(change.items)
          || !change.items.length || change.items.length > importItemLimit) return null
        const seen = new Set(knowledge.map(importIdentity))
        const drafts: KnowledgeItem[] = []
        for (const raw of change.items) {
          if (raw.kind === '优秀案例' || (raw.kind === '常用话术') !== (change.mode === 'phrases')) return null
          const item = validateKnowledge({ ...raw, approved: false })
          if ([item.title, item.body, item.keywords, item.branch].some(containsIdentifier)) return null
          const identity = importIdentity(item)
          if (seen.has(identity)) return null
          seen.add(identity)
          drafts.push(item)
        }
        knowledge = [...drafts, ...knowledge]
        break
      }
      case 'access':
        if (!account || !canManage || typeof change.restricted !== 'boolean') return null
        manager = change.restricted ? scope : undefined
        break
      case 'save': {
        if (!canManage && (change.item.id || change.item.kind !== '优秀案例' || change.item.approved !== false)) return null
        const previous = knowledge.find(item => item.id === change.item.id)
        if (change.item.id && !previous) return null
        const item = validateKnowledge(change.item, previous)
        knowledge = [item, ...knowledge.filter(k => k.id !== item.id)]
        break
      }
      case 'delete':
        if (!canManage) return null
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
        next = { ...agent, learnedAt: 0, strategyAt: 0, rebuiltAt: 0, samples: {},
          schedule: { ...(agent.schedule ?? defaultSchedule), enabled: false } }
        break
      case 'schedule':
        if (!account || !agent.learnedAt) return null
        next.schedule = validateSchedule(change.schedule)
        break
      case 'feedback':
      case 'clearFeedback': {
        const { key } = change
        const result = await this.reviewRows(account, key, chats, valid)
        if (!result) return null
        // 核对期间定时任务可能已经完成，保留其他联系人的最新统计。
        next = { ...this.agent(scope) }
        const previous = next.samples[key]
        const decisions = change.action === 'clearFeedback' ? {} : { ...previous?.decisions }
        if (change.action === 'feedback') {
          const { token, choice } = change
          if (!['auto', 'ignore', 'prefer'].includes(choice) || !sentSamples(key, result.rows).some(row => row.token === token)) return null
          if (choice === 'auto') delete decisions[token]
          else decisions[token] = choice
        }
        const stats = countStyle(result.rows, key, { ...previous, decisions })
        next.samples = { ...next.samples, [key]: { ...stats, last: result.last } }
        break
      }
      case 'learn': {
        const learned = await this.scan(account, chats, valid, Date.now(), true, true)
        if (!learned) return null
        next = learned
        break
      }
      default: return null
    }
    if (signal.aborted || !valid() || this.data.revision !== revision) return null
    this.commit({ revision: revision + 1, knowledge, manager, agents: { ...this.data.agents, [scope]: next } })
    return this.snapshot(account)
  }

  updateSample(account: string, key: string, rows: TextMessage[]) {
    const scope = accountKey(account)
    const agent = this.agent(scope)
    if (this.running || !agent.learnedAt || agent.preferences.excluded.includes(key)) return
    const stats = countStyle(rows, key, agent.samples[key], !agent.schedule?.enabled)
    if (JSON.stringify(stats) === JSON.stringify(agent.samples[key])) return
    const next = { ...agent, samples: { ...agent.samples, [key]: stats } }
    this.commit({ ...this.data, agents: { ...this.data.agents, [scope]: next } })
  }
}
