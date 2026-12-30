// Run from OcuAI with node scripts/check-assistant.cjs. All contacts, responses and storage are synthetic.
const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { once } = require('node:events')
const { setImmediate: tick } = require('node:timers/promises')
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { buildSync } = require('esbuild')
const modules = ['Inbox','Reception','QueueStore','ContextService','Memory','Materials','Work','Clinic','Consultation','StreamService','ReplyService']
const bundle = buildSync({
  stdin: {
    contents: modules.map(m=>"export * from './electron/services/assistant"+m+"'").join('\n') +
      "\nexport * from './electron/prompts/catalog'\nexport * from './shared/assistantQueue'\nexport * from './shared/receptionStats'\nexport * from './shared/advancedMenus'\nexport * from './electron/services/analyticsService'",
    resolveDir: process.cwd()
  },
  external:['electron','./config','./wcdbService'],platform:'node',bundle:true,write:false,format:'cjs'
})
const context = {exports:{}}
let temporary
const mocks = {electron:{app:{getPath:()=>temporary}},'./config':{ConfigService:class{}},'./wcdbService':{wcdbService:{}}}
new Function('require','module','exports',bundle.outputFiles[0].text)(id=>mocks[id]||require(id),context,context.exports)
const { AssistantInbox, AssistantReception, AssistantClinic, AssistantMemory, AssistantWork, AssistantReplyService,
  queueOptions, queueStore, material, upsert, migrateLibrary, accountKey, dateRange,
  matchesMenuCode, analyticsService, readAssistantModel, lastIncoming } = context.exports
const valid = ()=>true
const now = ()=>Math.floor(Date.now()/1000)
const midnight = ()=>new Date().setHours(0,0,0,0)/1000
function temp(t) {
  const path = mkdtempSync(join(tmpdir(),'ocuai-reception-'))
  t.after(()=>rmSync(path,{recursive:true,force:true}))
  return path
}
function fixtures() {
  const rows = new Map()
  let id = 0
  function add(sessionId,isSend,parsedContent,createTime=now()) {
    if (!rows.has(sessionId)) rows.set(sessionId,[])
    rows.get(sessionId).unshift({createTime,sortSeq:++id,localId:id,localType:1,sessionId,isSend,parsedContent})
  }
  const chats = {
    getSessions:async()=>({success:true,sessions:[...rows].map(([username,list])=>({
      username,displayName:username,lastTimestamp:list[0].createTime,messageCountHint:list.length,unreadCount:0
    }))}),
    getLatestMessages:async(key,n)=>({success:true,messages:rows.get(key).slice(0,n)}),
    getMessagesByOffsetStable:async(key,offset,n)=>({success:true,messages:rows.get(key).slice(offset,offset+n),
      hasMore:rows.get(key).length>offset+n,nextOffset:offset+n})
  }
  return {chats,add,rows}
}

test('local minute code, calendar ranges and cache isolation', async t=>{
  const clock = new Date(2026,11,29,10,12)
  assert(matchesMenuCode('2026122910121',clock))
  assert(!matchesMenuCode('2026122910131',clock))
  assert.deepEqual(dateRange('本周',clock),['2026-12-28','2027-01-03'])
  assert.deepEqual(dateRange('本周',new Date(2027,0,3)),['2026-12-28','2027-01-03'])
  assert.deepEqual(dateRange('本月',new Date(2024,1,19)),['2024-02-01','2024-02-29'])
  temporary = temp(t)
  let account='demo',runs=0
  Object.assign(analyticsService,{
    configService:{getMyWxidCleaned:()=>account},
    getExcludedUsernamesSet:()=>new Set(),
    ensureConnected:async()=>({success:true,cleanedWxid:account}),
    getPrivateSessions:async()=>{runs++;return {usernames:[]}}
  })
  const read=(force=false)=>analyticsService.receptionStats(...dateRange('本周',clock),force,valid)
  await Promise.all([read(),read()])
  await read()
  assert.equal(runs,1)
  await read(true)
  assert.equal(runs,2)
  account='demo2'
  await read()
  assert.equal(runs,3)
})

test('private stats skip sessions without message db and still use the others', async t=>{
  temporary = temp(t)
  const start = Math.floor(new Date(2026,11,28).getTime()/1000)
  const wcdb = mocks['./wcdbService'].wcdbService
  Object.assign(wcdb,{
    openMessageCursor: async (sessionId)=>sessionId === 'stale'
      ? {success:false, error:'创建游标失败: -3（消息数据库未找到）'}
      : {success:true, cursor:7},
    fetchMessageBatch: async ()=>({success:true, hasMore:false, rows:[{create_time:start+60, local_type:1, is_send:0}]}),
    closeMessageCursor: async ()=>({success:true}),
    getDisplayNames: async ()=>({success:true, map:{}}),
    getAvatarUrls: async ()=>({success:true, map:{}})
  })
  Object.assign(analyticsService,{
    configService:{getMyWxidCleaned:()=>'demo'},
    getExcludedUsernamesSet:()=>new Set(),
    ensureConnected:async()=>({success:true,cleanedWxid:'demo'}),
    getPrivateSessions:async()=>({usernames:['ok','stale']})
  })
  const data = await analyticsService.receptionStats('2026-12-28','2027-01-03',true,valid)
  assert.equal(data.statistics.totalMessages,1)
  assert.equal(data.statistics.receivedMessages,1)
  assert.equal(data.rankings[0].username,'ok')
})

test('read messages, today sent, keyword matching, failed paste, finish and restart', async t=>{
  const {chats,add}=fixtures()
  add('old',0,'过期',now()-8*86400)
  add('past',0,'位置',now()-3*86400)
  add('client',0,'专家',midnight()-60)
  add('client',1,'已回复',midnight()-30)
  add('client',0,'多少度',midnight()-1)
  add('client',0,'位置')
  add('sent',1,'实发')
  add('gh_ignored',0,'公众号')
  add('ignored@chatroom',0,'群聊')
  const store=queueStore(temp(t))
  const lib = migrateLibrary([]).knowledge
  let copies=0, generated=0
  const port = {account:()=>'agent',automatic:()=>false,phrases:()=>lib,options:()=>queueOptions(),store,
    generate:async()=>{generated++},changed:()=>{},copy:()=>{copies++},paste:async()=>'manual'}
  const inbox = new AssistantInbox(chats,port)
  t.after(()=>inbox.stop())
  await inbox.sync()
  assert.equal(generated,0)
  assert.equal(inbox.view().rows.length,2)
  assert.equal(inbox.sentToday().length,1)
  const client = ()=>inbox.view().rows.find(row=>row.name==='client')
  const {key,token} = client()
  inbox.action('select',key)
  await tick()
  const hits=inbox.view().matches
  assert.equal(hits.length,2)
  assert(hits.some(m=>m.title==='报价'))
  assert(hits.some(m=>m.title==='来院位置'))
  await inbox.copyChoice(0,0,true,{key,token,id:hits[0].id,version:-1})
  assert.equal(copies,0)
  await inbox.copyChoice(0,0,true,{key,token,id:hits[0].id,version:hits[0].version})
  assert.equal(copies,1)
  assert.equal(client().state,'待发送')
  assert.equal(client().delivery,'failed')
  inbox.stop()
  await inbox.sync()
  assert.equal(client().state,'待发送')
  add('client',0,'又一条')
  await inbox.scan()
  assert(!client().pendingAt)
  inbox.finish(key,token)
  assert(client())
  inbox.finish(key,client().token)
  inbox.stop()
  await inbox.sync()
  assert(!client())
  assert.equal(inbox.sentToday().length,1)
  add('client',0,'新来信')
  await inbox.scan()
  assert(client())
  add('client',1,'实发')
  await inbox.scan()
  assert(!client())
  assert.equal(inbox.sentToday().length,2)
  add('client',0,'谢谢')
  await inbox.scan()
  assert(client())
  assert.equal(inbox.sentToday().length,1)
})

test('manual finish after hundreds of consecutive messages still exposes actual sent history',async t=>{
  const {chats,add}=fixtures()
  add('p',1,'today')
  for(let i=0;i<250;i++)add('p',0,'follow up')
  const inbox = new AssistantInbox(chats,{account:()=>'demo',automatic:()=>false,options:()=>queueOptions(),
    store:queueStore(temp(t)),changed:()=>{},copy:()=>assert.fail(),generate:async()=>assert.fail()})
  t.after(()=>inbox.stop())
  await inbox.sync()
  const {key,token} = inbox.view().rows[0]
  inbox.finish(key,token)
  assert.equal(inbox.sentToday().length,1)
  assert.equal((await inbox.today(key)).length,251)
})

test('100 waiting contacts, bounded prefetch, copy only replenishes one',async t=>{
  const {chats,add}=fixtures()
  for(let i=0;i<100;i++) add('p'+i,0,'问题',now()-200+i)
  let calls=0,copies=0
  const inbox = new AssistantInbox(chats,{account:()=>'demo',automatic:()=>true,options:()=>queueOptions({prefetch:2}),
    store:queueStore(temp(t)),changed:()=>{},copy:()=>{copies++},generate:async(job,signal,status)=>{
      calls++
      status({state:'ready',choices:['A','B','C'],target:{source:'selected',name:'test',hasMemory:false}})
    }})
  t.after(()=>inbox.stop())
  await inbox.sync()
  await tick()
  assert.equal(inbox.view().rows.length,100)
  assert.equal(calls,2)
  inbox.action('select',inbox.view().rows[0].key)
  await inbox.copyChoice(inbox.view().detail.requestId,0,false)
  assert.equal(copies,1)
  assert.equal(inbox.view().rows.filter(r=>r.pendingAt).length,1)
  assert.equal(calls,3)
})

test('migration, shared records, quote conflicts, semantic upsert and protected fields',async t=>{
  const path = temp(t)
  const legacy = {...material('价格','项目甲','双眼条件，费用 9800 元','价格'),amount:'9800',approved:false,end:'2001-01-01'}
  const draft = {...material('常见问答','检查安排','检查前请核对时间','检查'),start:'2099-01-01'}
  writeFileSync(join(path,'clinic.json'),JSON.stringify({revision:1,agents:{},knowledge:[legacy,legacy,draft]}))
  const clinic=new AssistantClinic(path)
  const data=clinic.snapshot('a')
  assert(data.knowledge.every(k=>k.approved&&!k.start&&!k.end&&k.kind!=='价格'))
  assert.equal(data.knowledge.filter(k=>k.body.includes('9800')).length,1)
  const tx=clinic.begin('a')
  await upsert(tx,{...material('常用话术','项目甲','双眼条件，费用 8800 元','项目甲'),id:''})
  assert.equal(tx.conflicts.length,1)
  assert(tx.knowledge.find(k=>k.id===legacy.id).body.includes('9800'))
  await upsert(tx,{...material('常见问答','检查须知','请提前确认时间','时间'),id:''},
    async(_,items)=>({index:items.findIndex(i=>i.id===draft.id),body:'检查前请提前核对时间'}))
  assert.equal(tx.knowledge.find(k=>k.id===draft.id).body,'检查前请提前核对时间')
  clinic.save(tx)
  assert(await clinic.change('b',clinic.snapshot('b').revision,{action:'resolve',id:tx.conflicts[0].id,overwrite:true},valid))
  clinic.close()
  const reopened=new AssistantClinic(path)
  const saved=reopened.snapshot('a')
  reopened.close()
  assert(saved.knowledge.find(k=>k.id===legacy.id).body.includes('8800'))
  assert.equal(saved.conflicts.length,0)
})

test('preference defaults fill legacy blanks once and respect edits by account',async t=>{
  const dir=temp(t)
  const agent={learnedAt:0,samples:{},preferences:{tone:'保留语气',habits:'',avoid:'',excluded:['excluded']}}
  writeFileSync(join(dir,'clinic.json'),JSON.stringify({
    schema:2,revision:1,knowledge:[],rules:[],conflicts:[],agents:{[accountKey('old')]:agent}
  }))
  const clinic=new AssistantClinic(dir)
  const defaults=clinic.snapshot('new').preferences
  assert(defaults.tone && defaults.habits.split('\n').length>=3 && defaults.avoid.split('\n').length>=3)
  const {preferences,revision}=clinic.snapshot('old')
  assert.deepEqual(preferences,{...defaults,tone:'保留语气',excluded:['excluded']})
  const custom={...preferences,tone:'',habits:'先问候',avoid:''}
  assert(await clinic.change('old',revision,{action:'style',preferences:custom},valid))
  clinic.close()
  const reload=new AssistantClinic(dir)
  assert.deepEqual(reload.snapshot('old').preferences,custom)
  assert.deepEqual(reload.snapshot('new').preferences,defaults)
  reload.close()
})

test('only actual staff samples, cumulative learning, exclusions, favorite, turns and global rules',async()=>{
  const {chats,add}=fixtures()
  const clinic=new AssistantClinic()
  const time=now()-100
  add('p',0,'咨询价格',time)
  add('p',0,'费用问题',time+1)
  add('p',1,'您好，请先确认项目',time+2)
  add('p',1,'方便了解一下吗',time+3)
  const requests=[]
  const work=new AssistantWork(clinic,chats,async(purpose,payload)=>{
    requests.push([purpose,payload])
    if(purpose==='habits')return JSON.stringify({habits:['亲切自然'],stages:{}})
    if(purpose==='enrich')return JSON.stringify({keywords:['价格'],aliases:['怎么收费'],questions:['怎样收费？']})
    return JSON.stringify({kind:'话术',title:'确认项目',body:'请先确认项目',keywords:'项目'})
  })
  async function act(action,owner='demo',manual=true) {
    const result=await work.action(owner,action,valid,manual)
    assert(result&&!result.failed,result?.status)
    return result
  }
  const key=accountKey('demo\0p')
  const rows=(await act({type:'conversation',key,days:30})).conversation
  assert.equal(rows.length,4)
  const sample=(choice,i)=>act({type:'sample',key,days:30,choice,token:rows[i]?.token})
  await sample('prefer',3)
  await sample('ignore',2)
  const run={type:'run',task:'style'}
  const style=await act(run)
  assert.equal(style.profile.stats.count,1)
  assert.equal(style.profile.preferences.habits,'亲切自然')
  assert.equal(requests[0][1].samples[0].priority,true)
  assert(!JSON.stringify(requests[0]).includes('费用问题'))
  assert(!JSON.stringify(requests[0]).includes('您好'))
  add('p',1,'补充一句')
  await act(run,'demo',false)
  assert.equal(requests[1][1].samples.length,1)
  assert.equal(requests[1][1].current.habits.length,1)
  await sample('exclude')
  await act(run,'demo',false)
  assert.equal(clinic.snapshot('demo').stats.count,0)
  await sample('collect',2)
  assert(clinic.snapshot('other').knowledge.some(k=>k.title==='确认项目'))
  const item=material('常见问答','确认项目','您好，请先确认项目','原词')
  const preview=(await act({type:'enrich',item})).enriched
  assert.equal(preview.body,item.body)
  assert(preview.keywords.includes('原词')&&preview.keywords.includes('价格'))
  const list=await act({type:'topics',days:7,page:1})
  assert.equal(list.turns.length,1)
  assert.equal(list.turns[0].rows.length,5)
  await act({type:'process',days:7,page:1,key,id:list.turns[0].id,mode:'auto'})
  const transaction=clinic.begin('other')
  assert.equal(transaction.rules.length,1)
  transaction.rules[0].since=(now()-60)*1000
  clinic.save(transaction)
  add('p2',0,'费用问题',now()-2)
  add('p2',1,'另一回复',now()-1)
  await act({type:'run',task:'topics'},'other',false)
  await act({type:'run',task:'topics'},'other',false)
  assert.equal(requests.filter(([p])=>p==='classify').length,2)
  assert.equal(clinic.snapshot('other').knowledge.filter(k=>k.title==='确认项目').length,1)
})

test('multi-contact threshold ignores one-off discounts and keeps separate price units',async()=>{
  const {chats,add}=fixtures()
  const clinic=new AssistantClinic()
  for (const who of ['p1','p2','p3']) {
    add(who,0,'费用问题',now()-4)
    add(who,1,'项目甲双眼收费 8600 元',now()-3)
  }
  add('p1',1,'项目甲双眼收费 6500 元',now()-1)
  let requests=0
  const work=new AssistantWork(clinic,chats,async(purpose,payload)=>{
    assert.equal(purpose,'distill')
    assert(!JSON.stringify(payload).includes('6500'))
    requests++
    return JSON.stringify({title:'项目甲',body:'项目甲双眼收费 8600 元',keywords:'项目甲'})
  })
  const action={type:'run',task:'phrases'}
  assert(!(await work.action('demo',action,valid,false)).failed)
  await work.action('demo',action,valid,false)
  assert.equal(requests,1)
  const tx=clinic.begin('demo')
  await upsert(tx,{...material('常用话术','项目甲','项目甲单眼收费 4300 元'),id:''})
  assert.equal(tx.knowledge.filter(k=>k.title==='项目甲').length,2)
  assert.equal(tx.conflicts.length,0)
})

test('manual changes, AI question enrichment, batch deletion and optimistic version checks',async t=>{
  const clinic=new AssistantClinic(temp(t))
  const save=(change,revision=clinic.snapshot('demo').revision)=>clinic.change('demo',revision,change,valid)
  const item={...material('常见问答','开放时间','每天上午开放','接待、时间'),id:''}
  assert(await save({action:'save',item}))
  const {revision,knowledge}=clinic.snapshot('demo')
  const original=knowledge.find(k=>k.title===item.title)
  clinic.merge=()=>async()=>assert.fail('a metadata-only edit cannot rewrite a document')
  assert(await save({action:'save',item:{...original,questions:'几点开放？'}}))
  assert(!await save({action:'delete',ids:[original.id]},revision))
  const {chats,add}=fixtures()
  add('p',0,'几点开放？',now()-3)
  add('p',1,'每天上午开放',now()-2)
  const work=new AssistantWork(clinic,chats,async()=>JSON.stringify({
    title:'ignored',body:'ignored',keywords:['上午'],aliases:['何时开放'],questions:['什么时候开放？']
  }))
  assert(!(await work.action('demo',{type:'run',task:'knowledge'},valid,false)).failed)
  const updated=clinic.snapshot('demo').knowledge.find(k=>k.id===original.id)
  assert.equal(updated.body,original.body)
  assert.equal(updated.keywords,'接待、时间，上午')
  assert(updated.questions.startsWith('几点开放？'))
  assert(await save({action:'delete',ids:[original.id,knowledge[1].id]}))
  assert(!clinic.snapshot('demo').knowledge.some(k=>k.id===original.id))
  clinic.close()
})

test('no state change on failed copy or stale selection, failed prefetch stays bounded',async t=>{
  const {chats,add}=fixtures()
  for(let i=0;i<10;i++)add('p'+i,0,'费用问题')
  const store=queueStore(temp(t))
  let calls=0,attempts=0
  const port={account:()=>'demo',automatic:()=>true,options:()=>queueOptions(),store,
    changed:()=>{},copy:()=>{attempts++;throw new Error('busy')},
    generate:async(job,signal,status)=>{
      calls++
      status(calls===1?{state:'ready',choices:['A','B','C']}:{state:'error',message:'offline'})
    }}
  const inbox=new AssistantInbox(chats,port)
  t.after(()=>inbox.stop())
  await inbox.sync()
  await tick()
  assert.equal(calls,2)
  inbox.action('select',inbox.view().rows[0].key)
  const {requestId}=inbox.view().detail
  await inbox.copyChoice(requestId+1,0,false)
  assert.equal(attempts,0)
  await inbox.copyChoice(requestId,0,false)
  assert.equal(attempts,1)
  assert(!inbox.view().rows.some(p=>p.pendingAt))
  inbox.stop()
  assert.equal(inbox.view().rows.length,0)
})

test('local model, complete history, protected fields, ordered reply and amount-free candidates',async t=>{
  const {chats,add,rows}=fixtures()
  const calls=[]
  const server=http.createServer(async(req,res)=>{
    let raw=''
    for await(const part of req)raw+=part
    const pair=JSON.parse(raw).messages
    const input=JSON.parse(pair[1].content)
    assert.equal(pair[0].content,input.newMessages?'模拟档案提示':'模拟回复提示')
    calls.push(input)
    const content=input.newMessages?JSON.stringify({summary:'演示摘要',needs:'模型建议'}):'项目 8000 元\n---\n请问您方便吗？\n---\n我可以先帮您了解。'
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    res.end('data: '+JSON.stringify({choices:[{delta:{content}}]})+'\n\ndata: [DONE]\n\n')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  const values={aiModelApiBaseUrl:'http://127.0.0.1:'+server.address().port,aiModelApiKey:'synthetic',assistantUseChatHistory:true,onboardingDone:true}
  const config={get:k=>values[k],getMyWxidCleaned:()=>'demo',isUnlocked:valid}
  values.assistantPrompts={reply:'模拟回复提示',summary:'模拟档案提示','stage/费用咨询':'测试费用阶段'}
  const model=readAssistantModel(config)
  for(let i=0;i<360;i++)add('p',i%2,'模拟记录',now()-120*86400+i)
  add('p',0,'价格',now()-1)
  let saved={summary:'原摘要',fields:{needs:'人工核对'},locked:['needs'],through:{time:0,seq:0,id:0}},writes=0
  const memory=new AssistantMemory({read:async()=>saved,write:async(_,__,r)=>{saved=r;writes++}},()=>{})
  assert(await memory.schedule(chats,'demo','p',model,valid))
  assert.equal(writes,1)
  assert.equal(saved.fields.needs,'人工核对')
  assert.equal(calls.reduce((n,i)=>n+i.newMessages.length,0),361)
  add('p',0,'位置')
  await memory.schedule(chats,'demo','p',model,valid)
  assert.equal(calls.at(-1).newMessages.length,1)
  let final
  const worker=new AssistantReplyService(config,chats,{status:s=>{final=s},delta:()=>{},copy:()=>assert.fail()},undefined,memory,new AssistantClinic())
  const person={sessionId:'p',name:'p',key:accountKey('demo\0p')}
  await worker.generate(person.key,{valid,person,token:lastIncoming(rows.get('p'),'p').token})
  assert.equal(final.state,'ready',final.message)
  assert(!final.choices.join('').includes('8000'))
  const input=calls.at(-1),keys=Object.keys(input)
  assert(keys.indexOf('style')<keys.indexOf('profile')&&keys.indexOf('profile')<keys.indexOf('knowledge'))
  assert.equal(keys.at(-1),'recent')
  assert.equal(input.stageGuidance,'测试费用阶段')
  assert(!JSON.stringify(input).includes('医院定位'))
})

test('reception runs without a window and re-subscribing never restarts draft jobs',async t=>{
  const {chats,add}=fixtures()
  const clinic=new AssistantClinic()
  assert(await clinic.change('a',0,{action:'autoDraft',enabled:true},valid))
  const cfg={getMyWxidCleaned:()=>'a',get:k=>({aiModelApiBaseUrl:'http://127.0.0.1',aiModelApiKey:'demo'}[k])}
  let listeners=0, drafts=0
  chats.addDbMonitorListener=()=>{listeners++;return ()=>{listeners--}}
  const replies={unlocked:true,useChatHistory:true,knownPeople:()=>undefined,
    draft:async (job,signal,status)=>{
      drafts++
      await tick()
      if(!signal.aborted)status({state:'ready',choices:['A','B','C'],target:{source:'selected',name:'demo',hasMemory:false}})
    }}
  const service=new AssistantReception(chats,cfg,clinic,replies,{store:queueStore(temp(t)),copy:()=>assert.fail()})
  t.after(()=>service.stop())
  add('p',0,'示例')
  await service.start()
  const unsubscribe=service.subscribe({changed:()=>{}})
  unsubscribe()
  service.inbox.detach()
  await tick()
  assert.equal(service.inbox.view().rows[0].state,'已生成')
  await service.start()
  assert.equal(listeners,1)
  assert.equal(drafts,1)
  add('q',0,'第二位')
  await service.inbox.scan()
  assert.equal(service.inbox.view().rows.length,2)
  replies.unlocked=false
  await service.sync()
  assert.equal(listeners,0)
  assert.equal(service.inbox.view().rows.length,0)
  service.stop()
  replies.unlocked=true
  await service.sync()
  assert.equal(listeners,0)
})

test('SQLite migrates once, isolates progress and writes only changed rows',t=>{
  const {DatabaseSync}=require('node:sqlite')
  const fs=require('node:fs')
  const path=temp(t), legacy=join(path,'clinic.json'), dbPath=join(path,'clinic.sqlite')
  const original=JSON.stringify({schema:2,revision:11,knowledge:migrateLibrary([]).knowledge,agents:{},conflicts:[],rules:[]})
  writeFileSync(legacy,original)
  const first=new AssistantClinic(path)
  const copy=new AssistantClinic(path)
  const db=new DatabaseSync(dbPath)
  try {
    db.exec("CREATE TRIGGER noRewrite BEFORE UPDATE ON materials BEGIN SELECT RAISE(ABORT,'unchanged material rewritten'); END")
    const tx=first.begin('a')
    tx.agent.samples.p={count:1,decisions:{m:'prefer'}}
    tx.agent.work.last.style=123
    tx.agent.work.ignored=['t']
    tx.agent.work.phraseBuckets.a={tokens:['x'],people:['p']}
    tx.agent.work.errors.knowledge='模拟失败'
    first.save(tx)
    assert.throws(()=>copy.save(copy.begin('b')))
    assert.equal(first.phrases().length,4)
    assert.equal(db.prepare("SELECT count(*) n FROM records WHERE section='mark'").get().n,1)
    assert(fs.readFileSync(legacy,'utf8')===original)
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
  } finally {db.close();first.close();copy.close()}
  writeFileSync(legacy,'bad backup')
  const after=new AssistantClinic(path)
  try {
    const {work,samples}=after.work('a')
    assert.deepEqual(samples.p.decisions,{m:'prefer'})
    assert.equal(work.last.style,123)
    assert.equal(work.errors.knowledge,'模拟失败')
    assert.deepEqual(work.ignored,['t'])
    assert.deepEqual(work.phraseBuckets.a.tokens,['x'])
    assert.equal(after.work('b').work.last.style,undefined)
    assert.equal(after.snapshot('b').revision,12)
  } finally {after.close()}
})

test('four due tasks share contacts and history, commit successful cursors independently',async()=>{
  const {chats,add}=fixtures(), clinic=new AssistantClinic()
  const at=Date.now(), tx=clinic.begin('demo'), tasks=['style','phrases','knowledge','topics']
  for(const key of tasks) tx.agent.work.preferences[key]={enabled:true,time:'00:00',interval:1}
  tx.rules.push({label:'交通位置',subject:'来院',since:at-60000})
  tx.knowledge.push(material('常见问答','来院','请从南门进入','位置'))
  clinic.save(tx)
  add('p',0,'位置',Math.floor(at/1000)-1)
  add('p',1,'请从南门进入',Math.floor(at/1000))
  let contacts=0, reads=0
  const get=chats.getSessions, read=chats.getMessagesByOffsetStable
  chats.getSessions=async()=>{contacts++;return get()}
  chats.getMessagesByOffsetStable=async(...args)=>{reads++;return read(...args)}
  const requests=[]
  const scheduler=new AssistantWork(clinic,chats,async purpose=>{
    requests.push(purpose)
    if(purpose==='habits') return JSON.stringify({habits:[],stages:{}})
    if(purpose==='classify')return JSON.stringify({relevant:false})
    throw Error('synthetic failure')
  })
  assert(await scheduler.due('demo',valid,at))
  const {work}=clinic.work('demo')
  assert.equal(contacts,1)
  assert.equal(reads,1)
  assert.deepEqual(requests,['habits','enrich','classify'])
  assert(work.errors.knowledge)
  assert.equal(work.last.knowledge,undefined)
  for(const k of ['style','phrases','topics']) assert.equal(work.last[k],at)
  await scheduler.action('demo',{type:'run',task:'topics'},valid,false)
  assert.equal(requests.length,3)
})

test('prompt catalog round trip, existing AI preferences and invalid saves',()=>{
  const {promptList,savePrompt,promptFor}=context.exports
  const values={aiInsightSystemPrompt:'保留已有设置'}
  const config={get:key=>values[key],set:(key,v)=>values[key]=v}
  const list=promptList(config)
  assert.equal(list.length,37)
  assert.equal(promptFor(config,'insight'),'保留已有设置')
  for(const row of list){
    assert(row.defaultText.trim())
    const {id,text:previous}=row
    const edit={id,previous,text:'模拟修改'}
    assert.equal(savePrompt(config,edit).text,'模拟修改')
    assert.equal(promptFor(config,id),edit.text)
    assert.equal(savePrompt(config,edit),null)
    assert.equal(savePrompt(config,{id,previous:edit.text,text:row.defaultText}).text,row.defaultText)
  }
  assert.equal(savePrompt(config,{id:'constructor',text:'x',previous:''}),null)
  assert.equal(savePrompt(config,{id:'reply',text:' ',previous:promptFor(config,'reply')}),null)
})

test('staggered automatic work reuses only unchanged sessions',async()=>{
  const {chats,add}=fixtures(), clinic=new AssistantClinic()
  const tx=clinic.begin('account'), day=new Date(2026,11,29)
  const at=(h,m)=>new Date(day.getFullYear(),day.getMonth(),day.getDate(),h,m).getTime()
  const pref=tx.agent.work.preferences
  for (const [key,time] of [['style','02:00'],['phrases','02:30'],['knowledge','03:00']]) {
    pref[key]={enabled:true,time,interval:1}
  }
  clinic.save(tx)
  for(const id of ['a','b']) {
    add(id,0,'问询',at(1,20)/1000)
    add(id,1,'可以',at(1,40)/1000)
  }
  const reads=[],read=chats.getMessagesByOffsetStable
  chats.getMessagesByOffsetStable=async(...args)=>{reads.push(args[0]);return read(...args)}
  const scheduler=new AssistantWork(clinic,chats,async()=>JSON.stringify({habits:[],stages:{}}))
  await scheduler.due('account',valid,at(2,0))
  assert.equal(reads.length,2)
  await scheduler.due('account',valid,at(2,30))
  assert.equal(reads.length,2)
  add('b',0,'新消息',at(2,35)/1000)
  await scheduler.due('account',valid,at(3,0))
  assert.equal(reads.length,3)
  assert.equal(reads.at(-1),'b')
  scheduler.stop()
})

test('bad legacy storage blocks writes and permits a later clean retry',t=>{
  const dir=temp(t), file=join(dir,'clinic.json')
  writeFileSync(file,'invalid')
  const broken=new AssistantClinic(dir)
  assert.throws(()=>broken.snapshot('demo'))
  broken.close()
  writeFileSync(file,JSON.stringify({schema:2,revision:42,knowledge:[],rules:[],agents:{},conflicts:[]}))
  const fixed=new AssistantClinic(dir)
  try {assert.equal(fixed.snapshot('demo').revision,42)} finally {fixed.close()}
})
