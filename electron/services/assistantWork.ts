import { nextDue, workKinds, type WorkAction, type WorkView } from '../../shared/assistantWork'
import type { AssistantChats } from './assistantContextService'
import type { AssistantClinic } from './assistantClinic'
import { checkedPreferences } from './assistantWorkData'
import { invalidateStyle, WorkTasks, type Valid, type WorkRequest } from './assistantWorkTasks'
import { AssistantError } from './assistantStreamService'
import { WorkBatch, RecentHistory } from './assistantWorkBatch'
import { aggregate } from './assistantLearning'

export class AssistantWork {
  private controller?:AbortController
  private history = new RecentHistory()
  private owner = ''
  private status = ''
  private failure = false

  constructor(private clinic:AssistantClinic,private chats:AssistantChats,private ask:WorkRequest,
    private priority:()=>boolean=()=>false) {}

  stop() {
    this.controller?.abort()
    this.history.clear()
    this.controller = undefined
    this.status = this.owner = ''
    this.failure = false
  }

  view(owner:string):WorkView {
    const {preferences,style,last,errors,rebuild} = this.clinic.work(owner).work
    const data = this.clinic.snapshot(owner)
    const next:WorkView['next'] = {}
    for (const kind of workKinds) if (preferences[kind].enabled) next[kind]=nextDue(preferences[kind],last[kind],Date.now())
    return {preferences,style,last,next,errors,rebuild,ruleCount:this.clinic.ruleCount(),
      profile:{preferences:data.preferences,stats:data.stats,byStage:data.byStage,preferred:data.preferred,revision:data.revision},
      status:this.status,running:!!this.controller,failed:this.failure}
  }

  async due(owner:string,valid:Valid,now=Date.now()) {
    if (!valid() || this.priority() || this.controller) return false
    if (this.owner!==owner) { this.stop(); this.owner=owner }
    const {work} = this.clinic.work(owner)
    const {preferences,last,errors} = work
    const due = workKinds.filter(k=> (k!=='topics' || this.clinic.ruleCount()) && preferences[k].enabled &&
      !errors[k] && nextDue(preferences[k],last[k],now)<=now)
    if (!due.length) return false
    const batch = new WorkBatch(now,this.chats,owner,due,work,this.clinic.rules(),this.history)
    let changed = false
    for (const task of due) {
      if (!valid() || this.priority() || this.controller) break
      const result = await this.action(owner,{type:'run',task},valid,false,batch)
      if (!valid() || !result) break
      changed = true
    }
    return changed
  }

  async action(owner:string,action:WorkAction,allowed:Valid,manual=true,batch?:WorkBatch):Promise<WorkView|null> {
    if (!allowed()) return null
    if (this.owner!==owner || action.type==='stop') {this.stop(); this.owner=owner}
    if (action.type==='read' || action.type==='stop') return this.view(owner)
    if (this.controller) return {...this.view(owner),failed:true,status:'正在处理其他任务，请稍后重试。'}
    const tx = this.clinic.begin(owner)
    const job = this.controller = new AbortController()
    const valid = ()=>allowed() && !job.signal.aborted && job===this.controller
    const {work,samples,preferences} = tx.agent
    this.failure = false
    this.status = '处理中…'
    const tasks = new WorkTasks(tx,owner,this.chats,this.clinic,this.ask,job.signal,valid,s=>{if(valid()) this.status=s},batch)
    const extras:Partial<WorkView> = {}
    let status = '', save = false
    try {
      if ('days' in action && ![0,7,30,60,90,180].includes(action.days)) throw new Error()
      if (action.type==='settings') {
        this.history.clear()
        work.preferences = checkedPreferences(action.value)
        work.errors = {}
        save = true
        status = '配置已保存'
      } else if (action.type==='run') {
        if (!workKinds.includes(action.task)) throw new Error()
        status = await tasks.run(action.task,manual)
        work.last[action.task] = tasks.now
        delete work.errors[action.task]
        save = true
      } else if (action.type==='conversation'||action.type==='sample') {
        const {key,days} = action
        const rows = extras.conversation = await tasks.conversation(key,days)
        if (action.type==='sample') {
          const choice = action.choice
          const sample = samples[key] ??= {...aggregate({}).stats}
          const decisions = sample.decisions ??= {}
          if (choice==='exclude' || choice==='include') {
            const removed = new Set(preferences.excluded)
            if (choice==='exclude') removed.add(key)
            else removed.delete(key)
            preferences.excluded = [...removed]
          } else if (choice==='reset') {
            sample.decisions = {}
            for (const row of rows) if (row.token) row.choice='auto'
          } else {
            const row = rows.find(r=>r.token && r.token===action.token)
            if (!row?.token) throw new Error()
            if (choice==='collect') {
              await tasks.favorite(row.text)
              status = '已收藏到共享话术列表'
            } else {
              if (choice==='auto') delete decisions[row.token]
              else if (choice==='prefer'||choice==='ignore') decisions[row.token] = choice
              else throw new Error()
              row.choice = choice
            }
          }
          if (choice!=='collect') {
            this.history.clear()
            invalidateStyle(tx)
            status = work.rebuild ? '配置已保存。原画像已停止使用，下次学习将按新规则重算。' : '样本配置已保存'
          }
          save = true
        }
      } else if (action.type==='topics'||action.type==='process') {
        const from = action.days ? Math.floor(tasks.now/1000)-action.days*86400 : 0
        const list = await tasks.rounds(from)
        if (action.type==='process') {
          const index = list.findIndex(r=>r.id===action.id && r.key===action.key)
          if (index<0) throw new AssistantError('这轮问答已变化，请刷新列表。')
          await tasks.process(list[index],action.mode)
          list.splice(index,1)
          save=true
          status = action.mode==='ignore'?'已忽略本轮':action.mode==='auto'?'已处理。同类问答将按计划逐轮判断。':'已整理到共享资料'
        }
        const page = Math.min(Math.max(1,action.page),Math.ceil(list.length/10)||1)
        extras.turns = list.slice((page-1)*10,page*10)
        extras.total = list.length
      } else if (action.type==='enrich') {
        extras.enriched = await tasks.preview(action.item)
        status = extras.enriched===action.item?'近 30 天未找到可补充的匹配信息':'已补充匹配字段，请核对后保存'
      }
      if (!valid()) return null
      if (save) this.clinic.save(tx)
      this.status = status
    } catch (e) {
      if (!valid()) return null
      this.status = e instanceof AssistantError ? e.message : '处理失败，请检查连接、资料版本或模型返回内容后重试。'
      this.failure = true
      if (action.type==='run' && !manual) {
        const failed = this.clinic.begin(owner)
        failed.agent.work.errors[action.task] = this.status
        this.clinic.save(failed)
      }
    } finally {
      if (job===this.controller) this.controller=undefined
    }
    return allowed()?{...this.view(owner),...(this.failure?{}:extras)}:null
  }
}
