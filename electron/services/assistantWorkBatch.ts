import { accountKey, fetchWorkPeople, type AssistantChats } from './assistantContextService'
import { workHistory, type WorkData } from './assistantWorkData'
import type { WorkKind } from '../../shared/assistantWork'
import type { Rule } from './assistantClinic'

const sec = (v:number)=>Math.floor(v/1000)
const time = (v:number)=>v>1e12?sec(v):v
type History = Awaited<ReturnType<typeof workHistory>>

export function sinceTask(kind:WorkKind, work:WorkData, rules:Rule[], now:number, manual=false) {
  const last = work.last[kind]
  if (kind==='style') {
    const initial = work.preferences.days ? sec(now)-work.preferences.days*86400 : 0
    if (manual) return initial
    return !work.style || work.rebuild ? work.styleFrom ?? initial : sec(last || work.style.time)
  }
  if (kind==='topics' && rules.length) return sec(Math.max(last||0,Math.min(...rules.map(r=>r.since))))
  return last ? sec(last) : sec(now)-30*86400
}

type Contact=Awaited<ReturnType<typeof fetchWorkPeople>>[number]

// 错峰任务重新核对会话摘要后复用未变化的记录。只保存在主进程内存，切号和锁定立即释放。
export class RecentHistory {
  private entries=new Map<string,{stamp:string; from:number; until:number; data:History}>()
  private count=0
  private size=0
  private timer?:ReturnType<typeof setTimeout>
  clear() {
    this.entries.clear()
    this.count=this.size=0
    clearTimeout(this.timer)
    this.timer=undefined
  }
  find(p:Contact,from:number,to:number) {
    const old=this.entries.get(p.key)
    if (old && old.stamp===p.stamp && old.from<=from && old.until<=to && time(p.last)<old.until) return old.data
  }
  keep(p:Contact,from:number,until:number,data:History) {
    if (time(p.last)>=until || data.messages.length+this.count>20000) return
    const length=data.rows.reduce((sum,m)=>sum+m.text.length,0)
    if (this.size+length>4000000) return
    if (!this.timer) {
      this.timer=setTimeout(()=>this.clear(),2*60*60*1000)
      this.timer.unref()
    }
    this.count+=data.messages.length
    this.size+=length
    // 不保留图片、附件和完整原始消息对象。
    const messages=data.messages.filter(m=>!('sessionId' in m) || !m.sessionId || m.sessionId===p.sessionId).map(m=>({
      localId:m.localId, localType:m.localType, sortSeq:m.sortSeq, createTime:m.createTime,
      isSend:m.isSend, parsedContent:m.localType===1?m.parsedContent:''
    })) as History['messages']
    this.entries.set(p.key,{stamp:p.stamp, from:data.complete?0:from, until, data:{...data,messages}})
  }
}

// 同一批次只取一次联系人和各会话记录，按每项进度裁剪。

export class WorkBatch {
  private people?: Awaited<ReturnType<typeof fetchWorkPeople>>
  private history = new Map<string,History>()
  private answers = new Map<string,string>()
  private rowCount = 0
  private earliest:number

  constructor(readonly now:number, private chats:AssistantChats, private owner:string,
    tasks:WorkKind[], work:WorkData, rules:Rule[],private cache:RecentHistory) {
    this.earliest = Math.min(...tasks.map(kind=>sinceTask(kind,work,rules,now) -
      (kind==='knowledge'||kind==='topics'?7*86400:0)))
  }

  async contacts(signal:AbortSignal) {
    return this.people ??= await fetchWorkPeople(this.chats,this.owner,signal)
  }

  async read(person:Contact,from:number,valid:()=>boolean) {
    const session=person.sessionId
    let data=this.history.get(session)
    if (!data) {
      const lower=Math.max(0,Math.min(this.earliest,from))
      data=this.cache.find(person,lower,sec(this.now))
      if (!data) {
        data=await workHistory(this.chats,session,lower,sec(this.now),valid)
        if (!valid()) throw new Error('cancelled')
        this.cache.keep(person,lower,sec(this.now),data)
      }
      if (this.rowCount+data.messages.length<=50000) {
        this.history.set(session,data)
        this.rowCount+=data.messages.length
      }
    }
    return {complete:data.complete,messages:data.messages.filter(m=>time(m.createTime)>=from),rows:data.rows.filter(row=>row.time>=from)}
  }

  async once(purpose:string,payload:object,ask:()=>Promise<string>) {
    const id=accountKey(purpose+'|'+JSON.stringify(payload))
    if (this.answers.has(id)) return this.answers.get(id)!
    const value=await ask()
    this.answers.set(id,value)
    return value
  }
}
