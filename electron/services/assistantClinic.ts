import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { ClinicStore } from './assistantClinicStore'
import { join } from 'node:path'
import { defaultPreferences, importItemLimit, type AgentPreferences, type ClinicChange, type ClinicSettings, type LearningSchedule, type LearningStatus } from '../../shared/clinic'
import { accountKey } from './assistantContextService'
import { aggregate, type Sample } from './assistantLearning'
import { emptyWork, type WorkData } from './assistantWorkData'
import { augment, migrateLibrary, upsert, type Library, type Merge } from './assistantMaterials'
import { containsIdentifier } from '../../shared/assistantPrivacy'
export { validateKnowledge } from './assistantMaterials'
export { countStyle } from './assistantLearning'

export type Agent = {
  preferencesInitialized?: boolean
  work?: WorkData
  preferences: AgentPreferences; samples: Record<string, Sample>; learnedAt: number
  strategyAt?: number; rebuiltAt?: number; schedule?: LearningSchedule; autoDraft?: boolean; autoExpand?: boolean
}
export type Rule = { label:string; subject:string; since:number }
export type ClinicData = Library & { schema:2; revision:number; agents:Record<string,Agent>; rules:Rule[] }
export type Transaction = Library & {
  scope:string; revision:number; rules:Rule[]; agent:Agent & {work:WorkData}
}

// 所有资料共用一份，画像、样本决策和学习进度仍按工作号隔离。模型请求结束时再核对版本。
export class AssistantClinic {
  private database?:ClinicStore
  private phraseCache?:Library['knowledge']
  private blocked = false
  private data:ClinicData = { schema:2, revision:0, agents:{}, rules:[], ...migrateLibrary([]) }
  private lifecycle = new AbortController()
  merge?: (signal:AbortSignal)=>Merge|undefined

  constructor(dir?:string) {
    if (!dir) return
    try {
      mkdirSync(dir,{recursive:true})
      this.database = new ClinicStore(join(dir,'clinic.sqlite'))
      this.data = this.database.load(()=>this.legacy(join(dir,'clinic.json')))
    } catch {
      this.database?.close()
      this.database = undefined
      this.blocked = true
    }
  }

  private legacy(file:string):ClinicData {
    if (!existsSync(file)) return this.data
    const data = JSON.parse(readFileSync(file,'utf8'))
    if (!Array.isArray(data.knowledge) || !data.agents || !Number.isInteger(data.revision)) throw new Error()
    if (data.schema === 2) {
      if (!Array.isArray(data.rules) || !Array.isArray(data.conflicts)) throw new Error('资料结构不完整')
      return data
    }
    if (data.schema !== undefined && data.schema !== 1) throw new Error('暂不支持该版本的资料')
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
    return {schema:2,revision:data.revision+1,rules:[],agents,...migrateLibrary(items)}
  }

  private commit(data: ClinicData) {
    if (this.blocked) throw new Error('Clinic data unavailable')
    this.database?.save(this.data,data)
    this.phraseCache = undefined
    this.data = data
  }

  phrases() {
    if (this.blocked) return []
    return this.phraseCache ??= this.database?.materials('常用话术') ?? this.data.knowledge.filter(k=>k.kind==='常用话术')
  }

  close() {
    this.stop()
    this.database?.close()
    this.database = undefined
    this.blocked = true
  }

  private agent(scope: string): Agent {
    let agent = this.data.agents[scope]
    if (!agent && this.database) {
      const saved = this.database.agent(scope)
      if (saved) this.data.agents[scope] = agent = saved
    }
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
  rules() { return this.data.rules.slice() }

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
