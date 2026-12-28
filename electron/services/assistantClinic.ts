import { emptyWork, type WorkData } from './assistantWorkData'
import { randomUUID } from 'node:crypto'
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  defaultSchedule, importIdentity, importItemLimit, isStage, knowledgeKinds, type AgentPreferences, type ClinicChange, type ClinicSettings,
  type KnowledgeItem, type LearningSchedule, type LearningStatus
} from '../../shared/clinic'
import { accountKey, fetchPeople, type AssistantChats, type TextMessage } from './assistantContextService'
import { aggregate, countStyle, readSampleRows, sentSamples, type Sample } from './assistantLearning'
import { knowledgeView, questionFields, reviewKnowledge, pricePattern, variablePrice, type StoredKnowledge } from '../../shared/assistantKnowledge'
import { containsIdentifier } from '../../shared/assistantPrivacy'

export { countStyle } from './assistantLearning'

type Agent = {
  work?: WorkData
  preferences: AgentPreferences; samples: Record<string, Sample>; learnedAt: number
  strategyAt?: number; rebuiltAt?: number; schedule?: LearningSchedule; autoDraft?: boolean; autoExpand?: boolean
}
type Data = { revision: number; knowledge: StoredKnowledge[]; agents: Record<string, Agent>; manager?: string }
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
    || (item.kind === '价格' && (!pricePattern.test(amount) || Number(amount) <= 0 || variablePrice(title + ' ' + body)))) throw new Error('Invalid knowledge')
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
    ...(previous?.origin ? { origin: previous.origin, topic: previous.topic, uses: previous.uses, generatedAt: previous.generatedAt } : {}),
    example, stage, id: previous?.id || randomUUID(), title, body, kind: item.kind, amount,
    keywords: string(item.keywords, 180), ...questionFields(item), start, end,
    approved: item.approved === true, version: (previous?.version || 0) + 1
  }
  if ([title, body, result.keywords, ...Object.values(example || {})].some(containsIdentifier)) {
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
      if (existsSync(this.file) && data.knowledge !== this.data.knowledge &&
        this.data.knowledge.some(k => 'branch' in k && !data.knowledge.includes(k))) {
        const backup = this.file + '.before-questions.bak'
        if (!existsSync(backup)) copyFileSync(this.file, backup, constants.COPYFILE_EXCL)
      }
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

  autoExpandEnabled(account: string) {
    return !!account && !this.blocked && this.agent(accountKey(account)).autoExpand !== false
  }

  autoDraftEnabled(account: string) {
    return !!account && !this.blocked && this.agent(accountKey(account)).autoDraft === true
  }

  work(account: string) {
    if (!account || this.blocked) throw new Error('Missing work account')
    const agent = this.agent(accountKey(account))
    return { work: agent.work ?? emptyWork(), samples: agent.samples, excluded: agent.preferences.excluded }
  }

  // 批处理仅能写入未审核草稿。受限工作号的草稿先留在个人待提交区。
  saveWork(account: string, work: WorkData, drafts: KnowledgeItem[] = [], submit = false) {
    if (!account || this.blocked) throw new Error('Missing work account')
    const scope = accountKey(account)
    const manage = this.access(account).canManage
    const current = this.agent(scope)
    const identities = new Set(this.data.knowledge.map(k => importIdentity(knowledgeView(k))))
    const knowledge = [...this.data.knowledge]
    const pending = [...work.pending]
    for (const raw of drafts) {
      const item: KnowledgeItem = { ...validateKnowledge({ ...raw, approved: false }),
        origin: raw.origin === '会话标记' ? '会话标记' : '自动整理', topic: raw.topic, uses: raw.uses, generatedAt: Date.now() }
      const identity = importIdentity(item)
      if (identities.has(identity)) continue
      identities.add(identity)
      if (manage || submit) knowledge.unshift(item)
      else if (!pending.some(k => importIdentity(k) === identity)) pending.unshift(item)
    }
    const changed = knowledge.length !== this.data.knowledge.length
    const next = { ...current, work: { ...work, pending } }
    this.commit({ ...this.data, knowledge: changed ? knowledge : this.data.knowledge,
      revision: this.data.revision + Number(changed), agents: { ...this.data.agents, [scope]: next } })
  }

  snapshot(account: string): ClinicSettings {
    if (this.blocked) throw new Error('Clinic data unavailable')
    const scope = accountKey(account)
    const { preferences, samples } = this.agent(scope)
    const access = this.access(account)
    const visible = access.canManage ? this.data.knowledge : this.data.knowledge.filter(k => k.approved)
    return { scope, preferences, learnedStyle: this.agent(scope).work?.style, knowledge: visible.map(knowledgeView), access, ...this.learningStatus(account), ...aggregate(samples) }
  }

  managementSnapshot(account: string) {
    const settings = this.snapshot(account)
    if (settings.access.canManage) settings.review = reviewKnowledge(this.data.knowledge)
    return settings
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
      case 'autoExpand':
      case 'autoDraft':
        if (!account || typeof change.enabled !== 'boolean') return null
        next[change.action] = change.enabled
        break
      case 'import': {
        if (!canManage || !['knowledge', 'phrases'].includes(change.mode) || !Array.isArray(change.items)
          || !change.items.length || change.items.length > importItemLimit) return null
        const seen = new Set(knowledge.map(k => importIdentity(knowledgeView(k))))
        const drafts: KnowledgeItem[] = []
        for (const raw of change.items) {
          if (raw.kind === '优秀案例' || (raw.kind === '常用话术') !== (change.mode === 'phrases')) return null
          const item = validateKnowledge({ ...raw, approved: false })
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
        if (change.item.id && (!previous || change.item.version !== previous.version)) return null
        const item = validateKnowledge(change.item, previous && knowledgeView(previous))
        knowledge = previous ? knowledge.map(k => k.id === item.id ? item : k) : [item, ...knowledge]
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
    const latest = this.agent(scope).work
    if (latest) {
      next.work = latest
      if (change.action === 'resetStyle' || change.action === 'feedback' || change.action === 'clearFeedback' ||
          (change.action === 'style' && JSON.stringify(agent.preferences.excluded) !== JSON.stringify(next.preferences.excluded))) {
        const preferences = structuredClone(latest.preferences)
        if (change.action === 'resetStyle') preferences.style.enabled = false
        next.work = { ...latest, preferences, previous: undefined, style: undefined, parts: [], checked: {}, groups: {} }
      }
    }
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
