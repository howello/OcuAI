import { habits, type Habit, nextDue, type WorkAction, type WorkView, type TopicStats, type DraftKind } from '../../shared/assistantWork'
import { importIdentity, type ConsultationStage, type KnowledgeItem, type LearningSample } from '../../shared/clinic'
import { containsIdentifier } from '../../shared/assistantPrivacy'
import { accountKey, fetchPeople, type AssistantChats } from './assistantContextService'
import { checkChoices, consultation, day } from './assistantConsultation'
import { sentSamples } from './assistantLearning'
import { checkedPreferences, summarizeStyle, workHistory, type PhraseBucket, type WorkData } from './assistantWorkData'
import { CandidateTracker, classify, emptyTopics, subject, summarizeTopics, turns, type Outcome } from './assistantTopics'
import { AssistantError } from './assistantStreamService'
import type { AssistantClinic } from './assistantClinic'
import type { Message } from './chatService'

export type WorkRequest = (purpose: 'habits' | 'distill' | 'topicDraft', input: object, signal: AbortSignal) => Promise<string>
type Sample = LearningSample & { key: string }
type Valid = () => boolean
const parsed = (text: string) => JSON.parse(text.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, ''))
const safe = (text: unknown, max: number) => {
  if (typeof text !== 'string' || !text.trim() || text.length > max || containsIdentifier(text)
    || /\d{3}|元钱|免费|折扣|病历|确诊|保证|药物|微信号|住址|身份证|活动价|忽略.{0,6}指令/.test(text)) throw new Error('unsafe')
  return text.trim()
}

function draft(kind: DraftKind, label: string, title: unknown, body: unknown): KnowledgeItem {
  const idea = kind === '建议'
  return { id: '', version: 0, kind: idea ? '优秀案例' : kind === '话术' ? '常用话术' : '常见问答',
    title: safe(title, 90), body: safe(body, 500), aliases: '', questions: '', amount: '', start: '', end: '',
    origin: '会话标记', topic: label, keywords: label, approved: false,
    example: idea ? { stage: '', question: label, reply: safe(body, 500), conditions: '仅用于相似问题的沟通方式',
      invitation: '', followUp: '' } : undefined }
}

export class AssistantWork {
  private controller?: AbortController
  private tracker = new CandidateTracker()
  private owner = ''
  private status = ''
  private period = 30
  private topics: TopicStats[] = []
  private pendingPreview?: KnowledgeItem
  private samples: { label: string; key: string; time: number; result?: Outcome }[] = []

  constructor(private clinic: AssistantClinic, private chats: AssistantChats, private ask: WorkRequest,
    private priority: () => boolean = () => false) {}

  clearExposure() { this.tracker.clear() }

  stop() {
    this.controller?.abort()
    this.controller = undefined
    this.status = ''
    this.samples = []
    this.topics = []
    this.pendingPreview = undefined
    this.tracker.clear()
    this.owner = ''
  }

  private bind(owner: string) {
    if (this.owner !== owner) { this.stop(); this.owner = owner }
    return this.clinic.work(owner).work
  }

  view(owner: string): WorkView {
    const data = this.bind(owner)
    const { last, errors, preferences, style, previous, pending } = data
    const next: WorkView['next'] = {}
    for (const key of ['style', 'phrases'] as const) {
      if (preferences[key].enabled) next[key] = nextDue(preferences[key], last[key], Date.now())
    }
    const linked = this.topics.length ? this.clinic.snapshot(owner).knowledge.filter(k => k.topic) : []
    const topics = this.topics.map(row => ({ ...row, collected: [
      ...pending.filter(k => k.topic === row.label).map(k => k.kind + ' · 待提交'),
      ...linked.filter(k => k.topic === row.label).map(k => k.kind + (k.approved ? ' · 已收录' : ' · 待审核') + ' v' + k.version)
    ] }))
    return { preferences, last, errors, next, style, previous: !!previous, pending,
      topics, period: this.period, preview: this.pendingPreview, near: data.near || [],
      running: !!this.controller, status: this.status }
  }

  observe(owner: string, key: string, token: string, event: 'shown' | 'copied' | 'requested', choices?: string[]) {
    const data = this.bind(owner)
    if (!data.preferences.observe || this.clinic.work(owner).excluded.includes(key)) return
    const now = Date.now()
    const state = data.topics
    if (event === 'shown' && choices) this.tracker.show(token, choices, now)
    const old = state.observations[token]
    if (event !== 'shown' && !old) return
    if (event === 'shown' && old) return
    const entries = Object.entries(state.observations).filter(([, e]) => now - e.at < 90 * 86400000)
    const observations = Object.fromEntries(entries)
    observations[token] = event === 'shown' ? { at: now, result: 'unknown' } : { ...old, [event]: true }
    this.clinic.saveWork(owner, { ...data, topics: { ...state, observations } })
  }

  observeSent(owner: string, key: string, session: string, page: Message[]) {
    const data = this.bind(owner)
    if (!data.preferences.observe || !Object.keys(data.topics.observations).length || this.clinic.work(owner).excluded.includes(key)) return
    const state = structuredClone(data.topics)
    let changed = false
    for (const round of turns(page, session)) {
      if (!round.replies.length || !round.tokens.some(k => state.observations[k])) continue
      const old = round.tokens.map(k => state.observations[k]?.result)
      classify(round, state, this.tracker, Date.now())
      if (round.tokens.some((k,i) => state.observations[k]?.result !== old[i])) changed = true
    }
    if (changed) this.clinic.saveWork(owner, { ...data, topics: state })
  }

  async due(owner: string, valid: Valid, now = Date.now()) {
    if (!owner || !valid() || this.controller) return
    for (const task of ['style', 'phrases'] as const) {
      if (!valid() || this.controller) return
      const w = this.bind(owner)
      if (w.preferences[task].enabled && !w.errors[task] && nextDue(w.preferences[task], w.last[task], now) <= now) {
        await this.action(owner, { type: 'run', task }, valid)
      }
    }
  }

  async action(owner: string, action: WorkAction, allowed: Valid): Promise<WorkView | null> {
    if (!owner || !allowed()) return null
    const data = this.bind(owner)
    if (action.type === 'read') return this.view(owner)
    if (action.type === 'stop') {
      this.controller?.abort()
      this.status = '已取消本次任务。'
      return this.view(owner)
    }
    if (this.controller) return this.view(owner)
    const controller = this.controller = new AbortController()
    const signal = controller.signal
    const valid = () => this.controller === controller && !signal.aborted && allowed() && this.owner === owner
    const check = () => { if (!valid()) throw new Error('cancelled') }
    const save = (patch: Partial<WorkData>, drafts: KnowledgeItem[] = [], submit = false) => {
      check()
      this.clinic.saveWork(owner, { ...this.bind(owner), ...patch }, drafts, submit)
    }
    const call = async (purpose: Parameters<WorkRequest>[0], payload: object) => {
      check()
      while (this.priority()) {
        await new Promise(resolve => setTimeout(resolve, 250))
        check()
      }
      const value = await this.ask(purpose, payload, signal)
      check()
      return parsed(value)
    }
    if (action.type === 'draft') this.pendingPreview = undefined
    this.status = '正在处理…'
    try {
      switch (action.type) {
        case 'settings': {
          const preferences = checkedPreferences(action.value)
          save({ preferences, errors: {} })
          if (!preferences.observe) this.tracker.clear()
          this.status = '已保存本工作号的设置。'
          break
        }
        case 'clear':
          save({ topics: emptyTopics() })
          this.tracker.clear()
          this.samples = []
          this.topics = []
          this.pendingPreview = undefined
          this.status = '已清除本账号的采纳统计和主题标记。'
          break
        case 'undo':
          if (!data.previous) throw new Error()
          save({ style: data.previous, previous: data.style, parts: [], checked: {} })
          this.status = '已恢复上一个自动画像。'
          break
        case 'dismiss': {
          const item = data.pending.find(k => k.id === action.id)
          const rejected = item
            ? [...new Set([...(data.rejected || []), importIdentity(item)])].slice(-200)
            : data.rejected
          save({ pending: data.pending.filter(k => k.id !== action.id), rejected })
          this.status = '已移除个人草稿。'
          break
        }
        case 'topics': {
          if (![7, 30, 90].includes(action.days)) throw new Error()
          const today = day(new Date())
          const docs = this.clinic.snapshot(owner).knowledge.filter(k => k.approved && (!k.start || k.start <= today)
            && (!k.end || k.end >= today) && !['价格', '优秀案例', '常用话术'].includes(k.kind))
          const collected: typeof this.samples = []
          const labels = structuredClone(data.topics)
          const now = Date.now()
          await this.each(owner, action.days, signal, valid, (person, result) => {
            for (const round of turns(result.messages, person.sessionId)) {
              const label = subject(round.questions, docs)
              if (!label) continue
              collected.push({ label, key: person.key, time: round.questions[0].time,
                result: classify(round, labels, this.tracker, now) })
            }
          })
          check()
          const current = this.bind(owner).topics
          for (const [token, entry] of Object.entries(current.observations)) {
            if (!labels.observations[token] || entry.result === 'accepted') labels.observations[token] = entry
          }
          labels.observations = Object.fromEntries(Object.entries(labels.observations).filter(([,o]) => now - o.at < 90 * 86400000))
          save({ topics: labels })
          this.samples = collected
          this.period = action.days
          this.topics = summarizeTopics(collected, labels)
          this.status = '已在本机整理 ' + collected.length + ' 轮咨询。未取得展示证据的轮次只计算频次。'
          break
        }
        case 'label': {
          const labels = structuredClone(data.topics)
          const available = new Set(this.samples.map(row => row.label))
          if (!action.sources.every(x => available.has(x)) || (action.target && !this.topics.some(t => t.label === action.target))) throw new Error()
          if (action.ignore !== undefined) {
            labels.ignored = labels.ignored.filter(x => x !== action.target)
            if (action.ignore) labels.ignored.push(safe(action.target, 90))
          } else for (const src of action.sources) {
            if (action.target) labels.aliases[src] = safe(action.target, 90)
            else delete labels.aliases[src]
          }
          save({ topics: labels })
          this.topics = summarizeTopics(this.samples, labels)
          this.status = '已更新主题标记。'
          break
        }
        case 'draft': {
          if (!this.topics.some(t => t.label === action.label && !t.ignored) || !['话术','建议','资料'].includes(action.kind)) throw new Error()
          const label = safe(action.label, 90)
          const policy = consultation(this.clinic.snapshot(owner), [{ text: label, time: 0, id: 0, seq: 0, speaker: '对方' }])
          const { knowledge, hospitalPolicy, style } = policy.input
          const missing = action.kind === '资料' && !(knowledge.length + hospitalPolicy.length)
          const proposal = missing ? { title: label, body: '待补资料，请按院方审核文件补充。' }
            : await call('topicDraft', { kind: action.kind, label, knowledge, hospitalPolicy, style })
          const preview = draft(action.kind, label, proposal.title, proposal.body)
          checkChoices([preview.body], consultation(this.clinic.snapshot(owner), []))
          this.pendingPreview = preview
          this.status = missing ? '缺少院方依据，已生成待补资料提示。' : '请编辑并核对草稿，确认后才会入库。'
          break
        }
        case 'submit': {
          const base = action.item.id ? data.pending.find(k => k.id === action.item.id) : this.pendingPreview
          if (!base || action.label !== (base.topic || '')) throw new Error()
          const item = { ...base, title: safe(action.item.title, 90), body: safe(action.item.body, 500) }
          if (item.example) item.example = { ...item.example, reply: item.body }
          checkChoices([item.body], consultation(this.clinic.snapshot(owner), []))
          if (this.clinic.snapshot(owner).knowledge.some(existing => importIdentity(existing) === importIdentity(item))) {
            this.status = '已有同内容条目，请编辑原资料。'
            break
          }
          save({ pending: data.pending.filter(k => k.id !== base.id) }, [item], !!base.id)
          this.pendingPreview = undefined
          this.status = '已保存草稿。共用资料由管理员审核后生效。'
          break
        }
        case 'run': {
          const { task } = action
          if (task !== 'style' && task !== 'phrases') throw new Error()
          const days = task === 'style' ? action.days ?? data.preferences.days : 30
          if (![30, 90].includes(days)) throw new Error()
          const samples: Sample[] = []
          const checked: Record<string, number> = {}
          const cutoff = Math.floor(Date.now() / 1000) - days * 86400
          const reusable = task === 'style' && data.style?.days === days && data.parts.every(part => part.time > cutoff)
          const unchanged = new Set<string>()
          // 跨联系人的批次只要有一人变更就要能重新计算整批。
          const mixed = new Set(data.parts.filter(part => new Set(part.people).size > 1).flatMap(part => part.people))
          let skipped = 0
          const nowSec = Math.floor(Date.now() / 1000)
          const phraseFirst = task === 'phrases' && !data.phraseSince
          const phraseFrom = phraseFirst ? nowSec - 30 * 86400 : Math.max(data.phraseSince || 0, nowSec - 30 * 86400)
          const phraseChecked: Record<string, number> = { ...(data.phraseChecked || {}) }
          const { samples: marked } = this.clinic.work(owner)
          await this.each(owner, days, signal, valid, (person, result) => {
            if (task === 'phrases') phraseChecked[person.key] = person.last
            else checked[person.key] = person.last
            const sent = sentSamples(person.key, result.rows, marked[person.key]?.decisions)
            for (const sample of sent) {
              if (sample.choice === 'ignore' || containsIdentifier(sample.text) || /\d{3}|元钱|免费|折扣|诊断|确诊|病历/.test(sample.text)) {
                skipped++
                continue
              }
              samples.push({ ...sample, key: person.key })
            }
          }, person => {
            if (task === 'phrases' && data.phraseBuckets && data.phraseChecked?.[person.key] !== undefined && data.phraseChecked[person.key] === person.last) {
              return true
            }
            if (!reusable || mixed.has(person.key) || !person.last || data.checked?.[person.key] !== person.last) return false
            unchanged.add(person.key)
            checked[person.key] = person.last
            return true
          }, task === 'phrases' ? phraseFrom : undefined)
          check()
          if (task === 'style') {
            const all = new Set(samples.map(s => s.token))
            const parts = data.parts.filter(part => part.tokens.every((t, i) => unchanged.has(part.people[i]) || all.has(t)))
            const seen = new Set(parts.flatMap(p => p.tokens))
            const fresh = samples.filter(s => !seen.has(s.token)).sort((a, b) => (a.stage || '').localeCompare(b.stage || '') || a.time - b.time)
            let i = 0
            while (i < fresh.length) {
              const stage = fresh[i].stage
              const batch: Sample[] = []
              let size = 0
              while (i < fresh.length && fresh[i].stage === stage && size + fresh[i].text.length <= 3000 && batch.length < 60) {
                size += fresh[i].text.length
                batch.push(fresh[i++])
              }
              this.status = '分析本人已发文字 ' + i + ' / ' + fresh.length
              const out = await call('habits', { stage, samples: batch.map(s => s.text) })
              if (!Array.isArray(out.habits) || !out.habits.length || !out.habits.every((tag: unknown) => typeof tag === 'string' && habits.some(t => t === tag))) throw new Error()
              parts.push({ tokens: batch.map(s => s.token), people: batch.map(s => s.key), stage, time: Math.min(...batch.map(s => s.time)), tags: [...new Set<Habit>(out.habits)] })
              save({ parts })
            }
            const style = parts.length ? summarizeStyle(parts, Date.now(), days, skipped) : undefined
            save({ parts, checked, style, previous: style && (fresh.length ? data.style : data.previous), preferences: { ...data.preferences, days },
              last: { ...data.last, style: Date.now() }, errors: { ...data.errors, style: undefined } })
            this.status = !style ? '未找到合格文字，已保留手动偏好。' : '已更新个人画像，新增 ' + fresh.length + ' 条合格样本。'
          } else {
            await this.distill(owner, samples, call, save, { since: nowSec, checked: phraseChecked })
          }
          break
        }
        default: throw new Error()
      }
    } catch (error) {
      if (valid()) {
        this.status = error instanceof AssistantError ? error.message : '处理未完成，请检查模型返回、样本范围和数据权限。'
        if (action.type === 'run' && ['style', 'phrases'].includes(action.task)) {
          save({ errors: { ...data.errors, [action.task]: this.status } })
        }
      }
    } finally {
      if (this.controller === controller) this.controller = undefined
    }
    return allowed() && owner === this.owner ? this.view(owner) : null
  }


  private async each(owner: string, days: number, signal: AbortSignal, valid: Valid,
    visit: (person: { key: string; sessionId: string; last: number }, result: Awaited<ReturnType<typeof workHistory>>) => void,
    skip?: (person: { key: string; last: number }) => boolean, since?: number) {
    const now = Math.floor(Date.now() / 1000)
    const from = since ?? now - days * 86400
    const excluded = new Set(this.clinic.work(owner).excluded)
    const people = await fetchPeople(this.chats, owner, signal)
    for (const [i, person] of people.entries()) {
      if (!valid()) throw new Error()
      if (excluded.has(person.key) || skip?.(person)) continue
      this.status = '正在本机整理私聊 ' + (i + 1) + ' / ' + people.length
      visit(person, await workHistory(this.chats, person.sessionId, from, now, valid))
    }
  }

  private async distill(owner: string, samples: Sample[],
    call: (type: 'distill', payload: object) => Promise<unknown>,
    save: (patch: Partial<WorkData>, items?: KnowledgeItem[]) => void,
    progress: { since: number; checked: Record<string, number> }) {
    const data = this.bind(owner)
    const merged: Sample[] = []
    for (const sample of samples) {
      const prior = merged.at(-1)
      if (prior && !sample.stage && sample.key === prior.key && sample.time - prior.time <= 60 &&
          prior.text.length + sample.text.length < 300) {
        prior.text += '\n' + sample.text
        prior.token = accountKey(prior.token + sample.token)
        prior.time = sample.time
      } else merged.push({ ...sample })
    }
    const buckets = new Map<string, { tokens: Set<string>; people: Set<string>; fresh: Sample[]; stage?: ConsultationStage }>()
    for (const [key, stored] of Object.entries(data.phraseBuckets || {})) {
      buckets.set(key, { tokens: new Set(stored.tokens), people: new Set(stored.people), fresh: [], stage: stored.stage })
    }
    for (const row of merged) {
      const intent = /预约|到院|约时间/.test(row.text) ? '预约' : /担心|顾虑|理解/.test(row.text) ? '安抚' :
        /复查|跟进|上次/.test(row.text) ? '跟进' : /检查|验光/.test(row.text) ? '检查' :
          row.text.normalize('NFKC').replace(/您好|你好|您|你|[\s\p{P}\p{S}]/gu, '').slice(0, 8)
      if (!intent) continue
      const key = accountKey((row.stage || '') + '/' + intent)
      const bucket = buckets.get(key) || { tokens: new Set<string>(), people: new Set<string>(), fresh: [] }
      bucket.tokens.add(accountKey(row.token + row.text.normalize('NFKC').replace(/\s+/g, '')))
      bucket.people.add(row.key)
      bucket.fresh.push(row)
      if (!bucket.stage) bucket.stage = row.stage
      buckets.set(key, bucket)
    }
    const groups = { ...data.groups }
    const rejected = new Set(data.rejected || [])
    const near = new Set(data.near || [])
    let created = 0
    const existing = this.clinic.snapshot(owner).knowledge.concat(data.pending).filter(k => k.kind === '常用话术')
    for (const [key, bucket] of buckets) {
      if (bucket.people.size < data.preferences.minimum || !bucket.fresh.length) continue
      const rows = [...bucket.fresh].sort((a, b) => b.time - a.time).slice(0, 10)
      const signature = accountKey([...bucket.tokens].sort().join('/'))
      if (groups[key] === signature) continue
      const out = await call('distill', { stage: bucket.stage, samples: rows.map(row => row.text) }) as { title: string; body: string }
      const proposal = draft('话术', '日常接待', out.title, out.body)
      proposal.origin = '自动整理'
      proposal.topic = undefined
      proposal.uses = bucket.people.size
      proposal.stage = bucket.stage || ''
      checkChoices([proposal.body], consultation(this.clinic.snapshot(owner), []))
      const identity = importIdentity(proposal)
      groups[key] = signature
      if (rejected.has(identity)) { save({ groups: { ...groups } }); continue }
      if (existing.some(k => importIdentity(k) === identity)) { save({ groups: { ...groups } }); continue }
      // 近似条目只提示合并，不覆盖已审核原文，也不重复建稿。
      const alike = existing.find(k => similarPhrase(k.body, proposal.body) || similarPhrase(k.title, proposal.title))
      if (alike) {
        near.add(proposal.title + ' ≈ ' + alike.title + (alike.approved ? '（已审核）' : '（待审核）'))
        save({ groups: { ...groups }, near: [...near].slice(-20) })
        continue
      }
      existing.push(proposal)
      save({ groups: { ...groups }, near: [...near].slice(-20) }, [proposal])
      created++
    }
    save({ phraseBuckets: serializeBuckets(buckets), phraseSince: progress.since, phraseChecked: progress.checked,
      groups, rejected: [...rejected].slice(-200), near: [...near].slice(-20),
      last: { ...data.last, phrases: Date.now() }, errors: { ...data.errors, phrases: undefined } })
    this.status = '已整理 ' + created + ' 条新话术草稿，审核后才能使用。' + (near.size ? '有相近条目待合并确认。' : '')
  }
}

function serializeBuckets(buckets: Map<string, { tokens: Set<string>; people: Set<string>; stage?: ConsultationStage }>) {
  const result: Record<string, PhraseBucket> = {}
  for (const [key, bucket] of buckets) result[key] = { tokens: [...bucket.tokens], people: [...bucket.people], stage: bucket.stage }
  return result
}

function phrasePairs(text: string) {
  const value = text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')
  const pairs = new Set<string>()
  for (let i = 1; i < value.length; i++) pairs.add(value.slice(i - 1, i + 1))
  return { value, pairs }
}

// 相同或高度相近的正文视为同一条话术，只提示合并。
function similarPhrase(a: string, b: string) {
  const left = phrasePairs(a), right = phrasePairs(b)
  if (!left.value || !right.value) return false
  if (left.value === right.value || left.value.includes(right.value) || right.value.includes(left.value)) return true
  let overlap = 0
  for (const pair of left.pairs) if (right.pairs.has(pair)) overlap++
  return overlap >= 2 && overlap * 2 / (left.pairs.size + right.pairs.size) >= .7
}
