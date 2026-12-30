import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { Agent, ClinicData } from './assistantClinic'
import type { KnowledgeItem } from '../../shared/clinic'
import { emptyWork } from './assistantWorkData'
import { workKinds } from '../../shared/assistantWork'

// 主进程独占写入。条目、联系人、样本决策和后台进度分别保存，不保存聊天原文。
function records(agent: Agent) {
  const { samples, work, ...profile } = agent
  const { phraseBuckets, ignored, processed, last, errors, ...prefs } = work ?? emptyWork()
  const rows = new Map<string, unknown>()
  rows.set('profile/', profile)
  rows.set('work/', prefs)
  for (const task of workKinds) rows.set('progress/' + task, { last: last[task], error: errors[task] })
  for (const [key, sample] of Object.entries(samples)) {
    const { decisions, ...stats } = sample
    rows.set('sample/' + key, stats)
    for (const [token, choice] of Object.entries(decisions ?? {})) rows.set('mark/' + key + '/' + token, choice)
  }
  for (const [key, value] of Object.entries(phraseBuckets ?? {})) rows.set('bucket/' + key, value)
  for (const id of ignored ?? []) rows.set('ignored/' + id, true)
  for (const id of processed ?? []) rows.set('processed/' + id, true)
  return rows
}

export class ClinicStore {
  private db: DatabaseSync
  constructor(file:string) {
    this.db = new DatabaseSync(file)
    try {
      const version = this.db.prepare('PRAGMA user_version').get()?.user_version
      if (version!==0 && version!==1) throw new Error('未知的助手数据库版本')
      this.db.exec(`
        PRAGMA busy_timeout = 3000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS materials(id TEXT PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS materials_kind ON materials(kind);
        CREATE TABLE IF NOT EXISTS records(scope TEXT NOT NULL, section TEXT NOT NULL, item TEXT NOT NULL,
          data TEXT NOT NULL, PRIMARY KEY(scope,section,item));
      `)
    } catch (error) { this.close(); throw error }
  }

  close() { this.db.close() }

  private revision() {
    return this.db.prepare('SELECT revision FROM state WHERE id=1').get()?.revision
  }

  materials(kind?:string):KnowledgeItem[] {
    const rows = kind
      ? this.db.prepare('SELECT data FROM materials WHERE kind=? ORDER BY rowid DESC').all(kind)
      : this.db.prepare('SELECT data FROM materials ORDER BY rowid DESC').all()
    return rows.map(row=>JSON.parse(String(row.data)))
  }

  private readRecords(scope:string) {
    return this.db.prepare('SELECT section,item,data FROM records WHERE scope=? ORDER BY rowid').all(scope)
      .map(row=>({ section:String(row.section), key:String(row.item), value:JSON.parse(String(row.data)) }))
  }

  agent(scope:string):Agent|undefined {
    const rows=this.readRecords(scope)
    if (!rows.length) return
    const profile=rows.find(row=>row.section==='profile')?.value
    if (!profile) throw new Error('Missing profile')
    const agent:Agent = { ...profile, samples:{} }
    const work = { ...emptyWork(), ...rows.find(row=>row.section==='work')?.value }
    agent.work = work
    for (const {section,key,value} of rows) {
      if (section==='sample') agent.samples[key]=value
      if (section==='bucket') work.phraseBuckets[key]=value
      if (section==='ignored') (work.ignored ??= []).push(key)
      if (section==='processed') (work.processed ??= []).push(key)
      if (section==='progress') {
        if (value.last !== undefined) work.last[key]=value.last
        if (value.error) work.errors[key]=value.error
      }
    }
    for (const {section,key,value} of rows) if (section==='mark') {
      const [person,token]=key.split('/')
      ;(agent.samples[person].decisions ??= {})[token]=value
    }
    return agent
  }

  load(initial:()=>ClinicData):ClinicData {
    const revision=this.revision()
    if (revision===undefined) {
      // 成功提交后才有版本行。失败保留原 JSON，下次可安全重试。
      const existing = this.db.prepare('SELECT 1 FROM records UNION ALL SELECT 1 FROM materials LIMIT 1').get()
      if (existing) throw new Error('数据库版本记录缺失')
      const data=initial()
      this.save(undefined,data)
      return data
    }
    const data:ClinicData={schema:2, revision:Number(revision), agents:{}, rules:[], conflicts:[], knowledge:this.materials()}
    for (const {section,value} of this.readRecords('')) {
      if (section==='rule') data.rules.push(value)
      if (section==='conflict') data.conflicts.push(value)
    }
    return data
  }

  private sync(scope:string, before:Map<string,unknown>, after:Map<string,unknown>) {
    const remove=this.db.prepare('DELETE FROM records WHERE scope=? AND section=? AND item=?')
    const upsert=this.db.prepare(`INSERT INTO records(scope,section,item,data) VALUES(?,?,?,?)
      ON CONFLICT(scope,section,item) DO UPDATE SET data=excluded.data`)
    for (const key of before.keys()) if (!after.has(key)) {
      const split=key.indexOf('/')
      remove.run(scope,key.slice(0,split),key.slice(split+1))
    }
    for (const [key,value] of after) {
      if (isDeepStrictEqual(before.get(key),value)) continue
      const split=key.indexOf('/')
      upsert.run(scope,key.slice(0,split),key.slice(split+1),JSON.stringify(value))
    }
  }

  save(before:ClinicData|undefined, data:ClinicData) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (this.revision()!==before?.revision) throw new Error('资料已更新')
      const prior=new Map(before?.knowledge.map(row=>[row.id,row]))
      const upsert=this.db.prepare(`INSERT INTO materials(id,kind,data) VALUES(?,?,?)
        ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,data=excluded.data`)
      const seen=new Set<string>()
      // 新增资料位于列表头，倒序写入，更新时保留 rowid。
      for (const item of [...data.knowledge].reverse()) {
        if (!item.id || seen.has(item.id)) throw new Error('资料编号重复或为空')
        seen.add(item.id)
        if (!isDeepStrictEqual(prior.get(item.id),item)) upsert.run(item.id,item.kind,JSON.stringify(item))
        prior.delete(item.id)
      }
      const remove=this.db.prepare('DELETE FROM materials WHERE id=?')
      for (const id of prior.keys()) remove.run(id)
      const shared=(d?:ClinicData)=>{
        const rows=new Map<string,unknown>()
        for (const row of d?.conflicts ?? []) rows.set('conflict/'+row.id,row)
        for (const [i,row] of (d?.rules ?? []).entries()) rows.set('rule/'+i,row)
        return rows
      }
      this.sync('', shared(before), shared(data))
      for (const [scope,agent] of Object.entries(data.agents)) {
        const old=before?.agents[scope]
        if (old!==agent) this.sync(scope,old?records(old):new Map(),records(agent))
      }
      this.db.prepare('INSERT OR REPLACE INTO state(id,revision) VALUES(1,?)').run(data.revision)
      if (!before) this.db.exec('PRAGMA user_version = 1')
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
