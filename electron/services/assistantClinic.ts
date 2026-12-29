import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultPreferences, importItemLimit, type AgentPreferences, type ClinicChange, type ClinicSettings, type LearningSchedule, type LearningStatus } from '../../shared/clinic'
import { accountKey } from './assistantContextService'
import { aggregate, type Sample } from './assistantLearning'
import { emptyWork, type WorkData } from './assistantWorkData'
import { augment, migrateLibrary, upsert, type Library, type Merge } from './assistantMaterials'
import { containsIdentifier } from '../../shared/assistantPrivacy'
export { validateKnowledge } from './assistantMaterials'
export { countStyle } from './assistantLearning'

type Agent = {
  preferencesInitialized?: boolean
  work?: WorkData
  preferences: AgentPreferences; samples: Record<string, Sample>; learnedAt: number
  strategyAt?: number; rebuiltAt?: number; schedule?: LearningSchedule; autoDraft?: boolean; autoExpand?: boolean
}
export type Rule = { label:string; subject:string; since:number }
type Data = Library & { schema:2; revision:number; agents:Record<string,Agent>; rules:Rule[] }
export type Transaction = Library & {
  scope:string; revision:number; rules:Rule[]; agent:Agent & {work:WorkData}
}

// 所有资料共用一份，画像、样本决策和学习进度仍按工作号隔离。模型请求结束时再核对版本。
export class AssistantClinic {
  private file?:string
  private blocked = false
  private data:Data = { schema:2, revision:0, agents:{}, rules:[], ...migrateLibrary([]) }
  private lifecycle = new AbortController()
  merge?: (signal:AbortSignal)=>Merge|undefined

  constructor(dir?:string) {
    if (!dir) return
    this.file = join(dir,'clinic.json')
    try {
      mkdirSync(dir,{recursive:true})
      if (!existsSync(this.file)) return
      const data = JSON.parse(readFileSync(this.file,'utf8'))
      if (!Array.isArray(data.knowledge) || !data.agents || !Number.isInteger(data.revision)) throw new Error()
      if (data.schema === 2) { this.data = data; return }
      const agents: Record<string,Agent> = data.agents
      const items = [...data.knowledge]
      for (const agent of Object.values(agents)) {
        const previous = agent.work as (WorkData & { pending?: Library['knowledge'] }) | undefined
        const work = agent.work = emptyWork()
        if (previous) {
          work.last = previous.last || {}
          work.style = previous.style
          work.phraseBuckets = previous.phraseBuckets
        }
        work.preferences = {...emptyWork().preferences,...previous?.preferences}
        if (agent.schedule?.enabled && !work.preferences.style.enabled) {
          work.preferences.style = {enabled:true,time:'02:00',interval:agent.schedule.expressionDays}
        }
        if (previous?.pending) items.push(...previous.pending)
        if (work.style) work.styleFrom = Math.max(0,Math.floor(work.style.time/1000)-work.style.days*86400)
      }
      this.commit({schema:2,revision:data.revision+1,rules:[],agents,...migrateLibrary(items)})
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
    const agent = this.data.agents[scope]
    if (agent?.preferencesInitialized) return agent
    // 旧账号仅补空白项。保存后的主动留空也属于个人选择。
    const prior = agent?.preferences
    return {
      ...(agent ?? { learnedAt: 0, samples: {} }),
      preferencesInitialized: true,
      preferences: {
        tone: prior?.tone || defaultPreferences.tone,
        habits: agent?.work?.customHabits ? prior?.habits ?? '' : prior?.habits || defaultPreferences.habits,
        avoid: prior?.avoid || defaultPreferences.avoid,
        excluded: prior?.excluded || []
      }
    }
  }

  learningStatus(account: string): LearningStatus {
    const agent = this.agent(accountKey(account))
    return {
      revision: this.data.revision, learnedAt: agent.learnedAt
    }
  }


  autoExpandEnabled(account: string) {
    return !!account && !this.blocked && this.agent(accountKey(account)).autoExpand !== false
  }

  autoDraftEnabled(account: string) {
    return !!account && !this.blocked && this.agent(accountKey(account)).autoDraft === true
  }


  ruleCount() { return this.data.rules.length }

  work(account:string) {
    if (!account || this.blocked) throw new Error('Missing work account')
    const agent = this.agent(accountKey(account))
    return {work:agent.work ?? emptyWork(),samples:agent.samples,excluded:agent.preferences.excluded}
  }

  begin(account:string):Transaction {
    const scope = accountKey(account)
    const {work} = this.work(account)
    const {revision,rules,knowledge,conflicts} = this.data
    return structuredClone({scope,revision,rules,knowledge,conflicts,agent:{...this.agent(scope),work}})
  }

  save(tx:Transaction) {
    const {revision,rules,knowledge,conflicts,scope,agent} = tx
    if (revision !== this.data.revision) throw new Error('资料已更新')
    this.commit({schema:2,revision:revision+1,knowledge,conflicts,rules,agents:{...this.data.agents,[scope]:agent}})
  }

  snapshot(account:string):ClinicSettings {
    if (this.blocked) throw new Error('Clinic data unavailable')
    const scope = accountKey(account)
    const {preferences,samples,work} = this.agent(scope)
    return {scope,preferences,learnedStyle:work?.style,knowledge:this.data.knowledge,conflicts:this.data.conflicts,
      ...this.learningStatus(account),...aggregate(samples)}
  }

  managementSnapshot(account:string) { return this.snapshot(account) }

  stop() {
    this.lifecycle.abort()
    this.lifecycle = new AbortController()
  }

  async change(account:string,revision:number,change:ClinicChange,valid:()=>boolean) {
    if (!valid() || this.data.revision !== revision) return false
    const tx = this.begin(account)
    const {signal} = this.lifecycle
    const current = ()=> !signal.aborted && valid() && this.data.revision === revision
    const merge = this.merge?.(signal)
    switch (change.action) {
      case 'autoExpand':
      case 'autoDraft':
        if (typeof change.enabled !== 'boolean') return false
        tx.agent[change.action] = change.enabled
        break
      case 'style': {
        const {tone,habits,avoid} = change.preferences
        if ([tone,habits,avoid].some(v=>typeof v!=='string'||v.length>1000||containsIdentifier(v))) return false
        if (habits !== tx.agent.preferences.habits) tx.agent.work.customHabits = true
        tx.agent.preferences = {tone,habits,avoid,excluded:tx.agent.preferences.excluded}
        break
      }
      case 'save':
        await upsert(tx,change.item,merge)
        break
      case 'import':
        if (!Array.isArray(change.items) || !change.items.length || change.items.length > importItemLimit) return false
        for (const item of change.items) {
          if (!current() || item.kind === '优秀案例' || (item.kind==='常用话术') !== (change.mode==='phrases')) return false
          await upsert(tx,{...item,id:'',version:0},merge)
        }
        break
      case 'delete': {
        if (!Array.isArray(change.ids) || !change.ids.length) return false
        const ids = new Set(change.ids)
        tx.knowledge = tx.knowledge.filter(k=>!ids.has(k.id))
        tx.conflicts = tx.conflicts.filter(c=>!ids.has(c.target))
        break
      }
      case 'resolve': {
        const conflict = tx.conflicts.find(c=>c.id===change.id)
        if (!conflict) return false
        if (change.overwrite === true) {
          tx.knowledge = tx.knowledge.map(k=>k.id===conflict.target ?
            {...augment(k,conflict.proposal),body:conflict.proposal.body,title:conflict.proposal.title,version:k.version+1} : k)
        }
        tx.conflicts = tx.conflicts.filter(c=>c.id!==change.id)
        break
      }
      default: return false
    }
    if (!current()) return false
    this.save(tx)
    return true
  }
}
