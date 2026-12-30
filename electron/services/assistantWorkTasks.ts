import { habits, type Dialogue, type Habit, type LearnedStyle, type MarkedTurn, type WorkKind } from '../../shared/assistantWork'
import { consultationStages, defaultPreferences, type KnowledgeItem, type LearningSample } from '../../shared/clinic'
import { maskIdentifiers } from '../../shared/assistantPrivacy'
import { accountKey, fetchPeople, type AssistantChats, type TextMessage } from './assistantContextService'
import { addSample, aggregate, sampleToken, sentSamples } from './assistantLearning'
import { sinceTask, type WorkBatch } from './assistantWorkBatch'
import { workHistory, type PhraseBucket } from './assistantWorkData'
import { subject, turns } from './assistantTopics'
import { augment, material, similarity, upsert } from './assistantMaterials'
import { amounts } from './assistantConsultation'
import type { AssistantClinic, Transaction } from './assistantClinic'
import type { workPrompts } from '../prompts/assistant'
import { AssistantError } from './assistantStreamService'

export type WorkRequest = (purpose:keyof typeof workPrompts, payload:object, signal:AbortSignal)=>Promise<string>
export type Valid = ()=>boolean
const seconds = (t:number)=>Math.floor(t>1e12?t/1000:t)
const start = (days:number,now:number)=> days ? seconds(now)-days*86400 : 0
const terms = (v:unknown,join='，') => Array.isArray(v) ? v.filter(t=>typeof t==='string').join(join) : typeof v==='string'?v:''
const tags = (v:unknown):Habit[]=>Array.isArray(v)?[...new Set<Habit>(v.filter(t=>habits.includes(t)))].slice(0,8):[]
const masked = (rows:Dialogue[])=>rows.map(row=>maskIdentifiers(row.text))
export function parseResult(raw:string) {
  const value = JSON.parse(raw.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi,''))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('模型结果无效')
  return value
}

export function invalidateStyle(tx:Transaction) {
  const {work,preferences,samples} = tx.agent
  if (!work.style && !tx.agent.learnedAt) return
  // 旧画像中无法可靠减去一条消息的语义影响，立即停止引用，下次从原起点重算。
  work.rebuild = true
  work.style = undefined
  if (!work.customHabits && work.aiDefaults === preferences.habits) preferences.habits = defaultPreferences.habits
  for (const [key,sample] of Object.entries(samples)) samples[key] = { ...aggregate({}).stats,decisions:sample.decisions }
  tx.agent.learnedAt = 0
}

export class WorkTasks {
  readonly now: number
  private get work() { return this.tx.agent.work }
  constructor(readonly tx:Transaction, private owner:string, private chats:AssistantChats, private clinic:AssistantClinic,
    private ask:WorkRequest, private signal:AbortSignal, private valid:Valid, private report:(s:string)=>void, private batch?:WorkBatch) {
    this.now = batch?.now ?? Date.now()
  }

  private async call(purpose:keyof typeof workPrompts,payload:object) {
    if (!this.valid()) throw new Error('cancelled')
    const request = () => this.ask(purpose,payload,this.signal)
    const value = parseResult(await (this.batch ? this.batch.once(purpose,payload,request) : request()))
    if (!this.valid()) throw new Error('cancelled')
    return value
  }

  // 排除名单只在客服学习时传入。其他整理任务和配置预览仍可看到这些私聊。
  private async each(from:number,visit:(key:string,name:string,data:Awaited<ReturnType<typeof workHistory>>,session:string)=>void,
    skip:string[]=[],only?:string,activeSince=from) {
    const people = this.batch ? await this.batch.contacts(this.signal) : await fetchPeople(this.chats,this.owner,this.signal)
    for (const [i,p] of people.entries()) {
      if (!this.valid()) throw new Error('cancelled')
      if (only && p.key!==only || skip.includes(p.key) || !only && p.last && seconds(p.last)<activeSince) continue
      this.report('正在读取私聊 '+(i+1)+' / '+people.length)
      const data = this.batch && 'stamp' in p && typeof p.stamp==='string' ? await this.batch.read({...p,stamp:p.stamp},from,this.valid)
        : await workHistory(this.chats,p.sessionId,from,seconds(this.now),this.valid)
      if (!this.valid()) throw new Error('cancelled')
      visit(p.key,p.name,data,p.sessionId)
    }
  }

  async conversation(key:string,days:number) {
    let result:Dialogue[]|undefined
    await this.each(start(days,this.now),(_,__,{rows})=>{
      const decisions = this.tx.agent.samples[key]?.decisions
      result = rows.map(({time,speaker,text},i)=>{
        const token = speaker==='我'?sampleToken(key,rows[i]):undefined
        return {time,speaker,text,token,choice:token ? decisions?.[token] || 'auto' : undefined}
      })
    },[],key)
    if (!result) throw new Error('missing person')
    return result
  }

  async learn(manual:boolean) {
    const {preferences,samples} = this.tx.agent
    const work = this.work
    const days = work.preferences.days
    const reset = manual || work.rebuild || !work.style
    const base = manual ? start(days,this.now) : work.styleFrom ?? start(days,this.now)
    const since = sinceTask('style',work,this.tx.rules,this.now,manual)
    const previous = reset ? undefined : work.style
    const boundary = new Set(reset ? [] : work.lastTokens)
    const nextTokens = new Set(since===seconds(this.now) ? boundary : [])
    const selected:(LearningSample & {key:string})[] = []
    if (reset) {
      for (const [key,sample] of Object.entries(samples)) samples[key] = {...aggregate({}).stats,decisions:sample.decisions}
    }
    await this.each(since,(key,_,{rows})=>{
      for (const row of sentSamples(key,rows,samples[key]?.decisions)) {
        if (row.choice==='ignore' || boundary.has(row.token)) continue
        if (row.time===seconds(this.now)) nextTokens.add(row.token)
        samples[key] = addSample(samples[key],row)
        selected.push({...row,key})
      }
    },preferences.excluded)
    const {stats,sampled} = aggregate(samples)
    // 手动重学从空画像开始。增量只提交现有特征与新增实发文字，不提交咨询者、姓名或原始标识。
    const style:LearnedStyle = { time:this.now,days:previous?.days ?? days,people:sampled,count:stats.count,
      skipped:preferences.excluded.length,habits:previous?.habits || [],stages:{...previous?.stages} }
    selected.sort((a,b)=>Number(b.choice==='prefer')-Number(a.choice==='prefer'))
    for (let i=0;i<selected.length;) {
      this.report('学习实发回复 '+(i+1)+' / '+selected.length)
      const batch = []
      let size = 0
      while (i<selected.length && size<10000 && batch.length<80) {
        const {stage,text,choice} = selected[i++]
        size += text.length
        batch.push({stage,text,priority:choice==='prefer'})
      }
      const out = await this.call('habits',{current:{habits:style.habits,stages:style.stages},samples:batch})
      if (!Array.isArray(out.habits)) throw new Error('invalid habits')
      style.habits = tags(out.habits)
      for (const stage of consultationStages) {
        if (Array.isArray(out.stages?.[stage])) style.stages[stage] = tags(out.stages[stage])
      }
    }
    if (!work.customHabits && (!preferences.habits || preferences.habits === defaultPreferences.habits || preferences.habits === work.aiDefaults)) {
      preferences.habits = work.aiDefaults = style.habits.join('\n') || defaultPreferences.habits
    }
    work.styleFrom = base
    work.lastTokens = [...nextTokens]
    work.style = style
    work.rebuild = false
    this.tx.agent.learnedAt = this.now
    return selected.length ? '已学习 '+selected.length+' 条实发回复' : reset ? '所选范围没有可学习的实发回复' : '暂无新增回复'
  }

  async rounds(from:number,only?:string,includeHandled=false,activeSince=from) {
    const result:MarkedTurn[] = []
    const handled = new Set(includeHandled ? [] : [...(this.work.ignored||[]), ...(this.work.processed||[])])
    await this.each(from,(key,name,{messages,rows},session)=>{
      const positions = new Map(rows.map((r,i)=>[[r.time,r.seq,r.id].join('/'),i]))
      const rounds = turns(messages,session)
      for (const {questions,replies,tokens} of rounds) {
        if (!replies.length) continue
        const id = accountKey(key+'|'+tokens.join('|'))
        if (handled.has(id)) continue
        const toView = ({time,text,speaker}:TextMessage)=>({time,text,speaker})
        const first = questions[0]
        const index = positions.get([first.time,first.seq,first.id].join('/')) ?? 0
        const end = index + questions.length + replies.length
        result.push({key,name,id,label:subject(questions,[]),time:replies.at(-1)!.time,
          rows:[...questions,...replies].map(toView),before:rows.slice(Math.max(0,index-4),index).map(toView),after:rows.slice(end,end+4).map(toView)})
      }
    },[],only,activeSince)
    return result.sort((a,b)=>b.time-a.time)
  }

  private async collect(purpose:'classify'|'distill',payload:object,source:string,forced?:boolean) {
    const out = await this.call(purpose,payload)
    if (purpose==='classify' && 'subjects' in payload && out.relevant === false) return
    if (!out.title || !out.body || typeof out.body!=='string' || (forced===undefined && !['话术','知识','常用话术','知识库'].includes(out.kind))) throw new Error('invalid record')
    const phrase = forced ?? out.kind.includes('话术')
    if (amounts(out.body).some(a=>!source.normalize('NFKC').replace(/[,\s]/g,'').includes(a.replace(/[^\d.]/g,'')))) throw new AssistantError('生成内容出现原文没有的金额，请重新处理。')
    const item = augment(material(phrase?'常用话术':'常见问答',out.title,out.body),{
      keywords:terms(out.keywords) || out.title,aliases:terms(out.aliases),questions:terms(out.questions,'\n')})
    await upsert(this.tx,{...item,id:'',origin:purpose==='classify'?'会话标记':'自动整理'},this.clinic.merge?.(this.signal))
    return item.title
  }

  async favorite(text:string) {
    await this.collect('distill',{samples:[maskIdentifiers(text)]},text,true)
  }

  async process(turn:MarkedTurn,mode:'knowledge'|'phrases'|'auto'|'ignore',remember=true) {
    if (mode==='ignore') { (this.work.ignored ??= []).push(turn.id); return }
    const questions = masked(turn.rows.filter(r=>r.speaker==='对方'))
    const replies = masked(turn.rows.filter(r=>r.speaker==='我'))
    const subjects = remember ? undefined : this.tx.rules
      .filter(r=>r.label===turn.label && turn.rows[0].time*1000>=r.since).map(r=>r.subject)
    const topic = await this.collect('classify',{questions,replies,...(subjects ? {subjects} : {}),target:mode==='auto'?'自动':mode==='phrases'?'话术':'知识'},
      replies.join('\n'),mode==='auto'?undefined:mode==='phrases')
    if (!topic) return false
    if (remember && mode==='auto' && !this.tx.rules.some(rule=>rule.label===turn.label && rule.subject===topic)) {
      this.tx.rules.push({label:turn.label,subject:topic,since:this.now})
    }
    this.work.processed ??= []
    this.work.processed.push(turn.id)
    return true
  }

  private async enrich(item:KnowledgeItem,rounds:MarkedTurn[]) {
    const hits = rounds.map(t=>({turn:t,score:similarity(item.body,t.rows.filter(r=>r.speaker==='我').map(r=>r.text).join(''))}))
      .filter(hit=>hit.score>=0.24).sort((a,b)=>b.score-a.score).slice(0,30)
    if (!hits.length) return item
    const questions = hits.flatMap(hit=>masked(hit.turn.rows.filter(r=>r.speaker==='对方'))).map(s=>s.slice(0,300))
    const out = await this.call('enrich',{title:item.title,body:item.body,questions})
    const next = augment(item,{keywords:terms(out.keywords),aliases:terms(out.aliases),questions:terms(out.questions,'\n')})
    return JSON.stringify(next)===JSON.stringify(item) ? item : next
  }

  async preview(item:KnowledgeItem) {
    if (item.kind==='常用话术') throw new Error()
    return this.enrich(item,await this.rounds(start(30,this.now),undefined,true))
  }

  private async phrases(from:number) {
    const buckets:Record<string,PhraseBucket> = this.work.phraseBuckets ??= {}
    const fresh = new Map<string,string[]>()
    await this.each(from,(key,_,{rows})=>{
      for (const row of sentSamples(key,rows)) {
        const text = row.text
        const intent = text.normalize('NFKC').replace(/您好|你好|您|你|[\s\p{P}\p{S}]/gu,'').slice(0,10)
        if (!intent) continue
        // 金额分桶，不把一人的一次性优惠混入多人重复的正常报价。
        const id = accountKey([row.stage,intent,amounts(text,true).join('/')].join('|'))
        const b = buckets[id] ??= {tokens:[],people:[],stage:row.stage}
        if (b.tokens.includes(row.token)) continue
        b.tokens.push(row.token)
        if (!b.people.includes(key)) b.people.push(key)
        const list = fresh.get(id) || []
        list.push(text)
        fresh.set(id,list)
      }
    })
    let count = 0
    for (const [id,values] of fresh) {
      const b = buckets[id]
      if (b.people.length<this.work.preferences.minimum) continue
      const samples = values.slice(-10)
      await this.collect('distill',{stage:b.stage,samples},samples.join('\n'),true)
      count++
    }
    return '整理完成，共处理 '+count+' 组重复话术'
  }

  async run(kind:WorkKind,manual:boolean) {
    if (kind==='style') return this.learn(manual)
    const from = sinceTask(kind,this.work,this.tx.rules,this.now)
    if (kind==='phrases') return this.phrases(from)
    if (kind==='topics' && !this.tx.rules.length) return '还没有同类问答规则'
    const cursor = this.work.boundary ??= {}
    const previous = new Set(cursor[kind] ?? [])
    const edge = new Set(from===seconds(this.now)?previous:[])
    const rounds = (await this.rounds(Math.max(0,from-7*86400),undefined,kind==='knowledge',from)).filter(t=>{
      if (t.time<from) return false
      const token = accountKey(t.id+JSON.stringify(t.rows))
      if (t.time===seconds(this.now)) edge.add(token)
      return t.time!==from || !previous.has(token)
    })
    cursor[kind]=[...edge]
    let count = 0
    if (kind==='topics') {
      for (const turn of rounds.reverse()) {
        if (!this.tx.rules.some(rule=>rule.label===turn.label && turn.rows[0].time*1000>=rule.since)) continue
        if (await this.process(turn,'auto',false)) count++
      }
    } else {
      for (const [i,item] of this.tx.knowledge.entries()) {
        if (item.kind==='常用话术') continue
        const enriched = await this.enrich(item,rounds)
        if (enriched!==item) { this.tx.knowledge[i] = {...enriched,version:item.version+1}; count++ }
      }
    }
    return kind==='topics'?'已处理 '+count+' 轮同类问答':'已补充 '+count+' 条知识的匹配信息'
  }
}
