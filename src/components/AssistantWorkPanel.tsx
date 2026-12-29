import { useEffect, useRef, useState } from 'react'
import { Ban, CalendarClock, Check, Flag, Settings2, Sparkles, Star } from 'lucide-react'
import type { AssistantState } from '../../shared/assistant'
import { consultationStages, type LearningChoice, type Person } from '../../shared/clinic'
import { workKinds, type WorkAction, type WorkView, type WorkKind, type Dialogue, type Period, type ProcessMode } from '../../shared/assistantWork'
import { AssistantDialog, Pages } from './AssistantDialog'
import './AssistantWorkPanel.scss'

const api = window.electronAPI.assistant
const when = (n?:number)=>n?new Date(n).toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}):'暂无'
const taskName = {style:'客服画像增量学习',phrases:'重复话术整理',knowledge:'医院知识库整理',topics:'同类问答自动收录'}
const rangeLabel = (days:number)=>days?'近 '+days+' 天':'全部历史'
const periods:Period[] = [30,60,90,180,0]
type Props = {state:AssistantState;mode:'style'|'settings'|'tags'}
type Control = {
  state:AssistantState; view:WorkView; busy:boolean; send:(action:WorkAction)=>Promise<WorkView|null>; message:string
}
export function AssistantWorkPanel({state,mode}:Props) {
  const [view,setView] = useState<WorkView>()
  const [busy,setBusy] = useState(false)
  const [message,notify] = useState('')
  const serial = useRef(0)
  const scope = state.accountScope
  const send = async (action:WorkAction)=>{
    const ticket = ++serial.current
    setBusy(true)
    notify(action.type==='read'?'':'正在处理…')
    try {
      const next = await api.work(scope,action)
      if (ticket!==serial.current) return null
      if (!next) throw new Error()
      setView(old=>({...old,...next}))
      notify(action.type==='read' && !next.running?'':next.status)
      return next.failed ? null : next
    } catch {
      if (ticket===serial.current) notify('无法完成操作，请核对工作号与聊天历史设置。')
      return null
    } finally { if(ticket===serial.current) setBusy(false) }
  }
  useEffect(()=>{
    const timer = setTimeout(()=>void send({type:'read'}),0)
    return ()=>{clearTimeout(timer);++serial.current}
  },[scope])
  useEffect(()=>{
    if (!busy&&!view?.running) return
    const id = setInterval(async ()=>{
      const ticket = serial.current
      const result = await api.work(scope,{type:'read'})
      if (ticket!==serial.current||!result) return
      if (result.running) notify(result.status)
      if (!busy) setView(prev=>({...prev,...result}))
    },1500)
    return ()=>clearInterval(id)
  },[scope,busy,view?.running])
  if (!state.chatAvailable) return <p>请先连接工作号。</p>
  if (!view) return <p>{message||'正在载入…'}</p>
  const props = {state,view,busy:busy||view.running,send,message}
  return <div className="clinic assistant-work">
    {(message||props.busy)&&<div role="status" className="work-status">{message}
      {props.busy&&<button onClick={()=>send({type:'stop'})}>取消任务</button>}</div>}
    {!state.useChatHistory && <p>聊天历史关闭时，学习、会话标记与定时任务暂停。</p>}
    {mode==='settings'?<Schedules {...props}/>:mode==='style'?<Style {...props}/>:state.useChatHistory&&<Turns {...props}/>}
  </div>
}

function Schedules({view,send,busy,state}:Control) {
  const [draft,edit] = useState(view.preferences)
  const dirty = JSON.stringify(draft)!==JSON.stringify(view.preferences)
  const change = (kind:WorkKind,patch:Partial<typeof draft.style>)=>edit({...draft,[kind]:{...draft[kind],...patch}})
  const hints = {style:'将现有画像和新增的实发回复交给 AI，学习范围和排除项在「我的客服画像」配置。',
    phrases:'从多位联系人中重复出现的回复提炼话术，允许包含原文金额。',
    knowledge:'匹配增量问答，只补关键词、同义问法和典型问句。',
    topics:'按本机共用的 '+view.ruleCount+' 条规则逐轮判断，应原样使用的存话术，其余存知识。'}
  return <form className="work-planner" onSubmit={e=>{e.preventDefault();void send({type:'settings',value:draft})}}>
    <h2>学习与整理</h2>
    <p>按本机时间运行。应用需开启并解锁，切换工作号后按当前工作号的计划处理。</p>
    {workKinds.map(kind=><section key={kind} className="work-card">
      <div className="work-line"><CalendarClock size={17}/><h3>{taskName[kind]}</h3>
        <label><input type="checkbox" checked={draft[kind].enabled} onChange={e=>change(kind,{enabled:e.target.checked})}/> 定时执行</label></div>
      <p>{hints[kind]}</p>
      <div className="work-line">
        <label>每 <input type="number" min={1} max={365} required value={draft[kind].interval||''}
          onChange={e=>change(kind,{interval:Number(e.target.value)})}/> 天</label>
        <input type="time" aria-label={taskName[kind]+'时间'} value={draft[kind].time} required onChange={e=>change(kind,{time:e.target.value})}/>
        {kind==='phrases'&&<label>至少 <input type="number" required min={2} max={50} value={draft.minimum||''}
          onChange={e=>edit({...draft,minimum:Number(e.target.value)})}/> 位联系人</label>}
        <small>上次 {when(view.last[kind])}{view.next[kind]?' · 下次 '+when(view.next[kind]):''}</small>
        {kind!=='style'&&<button type="button" disabled={busy||dirty||!state.useChatHistory} onClick={()=>send({type:'run',task:kind})}>立即整理</button>}
      </div>
      {view.errors[kind]&&<p role="alert">{view.errors[kind]} 保存计划后重试。</p>}
    </section>)}
    <button type="submit" className="assistant-primary" disabled={busy}>保存计划</button>
  </form>
}

const percentage = (n:number,total:number)=>total?Math.round(n*100/total)+'%':'—'
function Style(props:Control) {
  const {state,view,busy,send} = props
  const [open,configure] = useState(false)
  const {stats,byStage,preferred,preferences} = view.profile
  const [draft,edit] = useState(preferences)
  const [saving,setSaving] = useState(false)
  const [feedback,notify] = useState('')
  useEffect(()=>{edit(preferences)},[preferences.habits,preferences.avoid,preferences.tone])
  const save = async ()=>{
    setSaving(true)
    try {
      const data = await api.changeClinic(state.accountScope,view.profile.revision,{action:'style',preferences:draft})
      notify(data?'已保存个人偏好':'保存失败，请核对输入和资料版本')
      if(data) await send({type:'read'})
    } finally {setSaving(false)}
  }
  const features = [['平均字数',stats.count?(stats.chars/stats.count).toFixed(1):'—'],['使用敬语',percentage(stats.formal,stats.count)],
    ['使用表情',percentage(stats.emoji,stats.count)],['使用语气词',percentage(stats.friendly,stats.count)],
    ['分段表达',percentage(stats.paragraph,stats.count)],['主动标记',preferred.count]]
  return <>
    <section className="work-card">
      <div className="work-line"><h2>AI 学习</h2><small>{rangeLabel(view.preferences.days)} · 上次 {when(view.last.style)}</small>
        <button onClick={()=>configure(true)} disabled={busy||!state.useChatHistory}><Settings2 size={15}/>配置</button>
        <button className="assistant-primary" disabled={busy||!state.useChatHistory||saving} onClick={()=>send({type:'run',task:'style'})}>
          <Sparkles size={15}/>学习</button></div>
      <p>{view.rebuild?'已停止使用旧画像，定时任务会从原起点重算。':view.style?'已学习 '+view.style.people+' 位咨询者的 '+view.style.count+' 条实发回复。':'配置样本后开始学习。'}
        手动学习按所选范围重新生成，定时学习持续积累。</p>
      {view.style?.habits.map(tag=><span className="habit" key={tag}>{tag}</span>)}
    </section>
    <section className="work-card"><h2>文字特征</h2><div className="style-stats">
      {features.map(([key,value])=><div key={key}><small>{key}</small><strong>{value}</strong></div>)}</div>
    </section>
    <section className="work-card"><h2>各阶段回应分析</h2>
      <div className="stage-table"><table><thead><tr>{['阶段','首句数','追问','安抚','邀约','跟进','回应习惯'].map(t=><th key={t}>{t}</th>)}</tr></thead>
        <tbody>{consultationStages.map(stage=>{
          const v = byStage[stage]
          return <tr key={stage}><td>{stage}</td><td>{v?.count||0}</td>
            {(['question','reassure','invite','follow'] as const).map(k=><td key={k}>{v?percentage(v[k],v.count):'—'}</td>)}
            <td>{view.style?.stages[stage]?.join('、')||'—'}</td></tr>
        })}</tbody></table></div>
    </section>
    <section className="work-card"><div className="work-line"><h2>个人偏好</h2><small>{feedback}</small>
      <button disabled={saving||busy} onClick={save}><Check size={15}/>保存偏好</button></div>
      <div className="clinic-form">{(['tone','habits','avoid'] as const).map(k=>
        <label key={k}>{{tone:'表达语气',habits:'偏好列表 · 每行一条',avoid:'避免使用'}[k]}
          <textarea value={draft[k]} rows={k==='habits'?5:k==='avoid'?3:2} maxLength={1000}
            placeholder={k==='habits'?'学习后自动填写，也可手动编辑':''} onChange={e=>edit({...draft,[k]:e.target.value})}/></label>)}</div>
    </section>
    {open&&<Samples {...props} close={()=>configure(false)}/>}
  </>
}

function Samples({state,view,busy,send,message,close}:Control&{close:()=>void}) {
  const [people,setPeople] = useState<Person[]>([])
  const [query,search] = useState('')
  const [key,select] = useState('')
  const [filter,filterBy] = useState<LearningChoice|''>('')
  const [onlyExcluded,setOnly] = useState(false)
  const [rows,setRows] = useState<Dialogue[]>([])
  const [shown,more] = useState(80)
  const days = view.preferences.days
  const excluded = view.profile.preferences.excluded
  const person = people.find(p=>p.key===key)
  const removed = excluded.includes(key)
  useEffect(()=>{
    let alive=true
    void api.getPeople(state.accountScope).then(list=>{if(alive){setPeople(list);select(list[0]?.key||'')}})
    return ()=>{alive=false}
  },[state.accountScope])
  useEffect(()=>{
    if (!key) return
    let alive=true
    setRows([]);more(80)
    const timer = setTimeout(()=>void send({type:'conversation',key,days}).then(v=>{if(alive)setRows(v?.conversation||[])}),0)
    return ()=>{clearTimeout(timer);alive=false}
  },[key,days])
  const sample = async (choice:Extract<WorkAction,{type:'sample'}>['choice'],token?:string)=>{
    const next = await send({type:'sample',key,choice,token,days})
    if(next?.conversation) setRows(next.conversation)
  }
  // 筛选已发回复时保留所属轮次的提问，问题只在本机展示。
  const visible:Dialogue[] = []
  let questions:Dialogue[] = []
  let replied = false
  for (const row of rows) {
    if (!filter) { visible.push(row); continue }
    if (row.speaker==='对方') {
      if (replied) questions = []
      questions.push(row)
      replied = false
    } else {
      replied = true
      if (row.choice===filter) { visible.push(...questions,row); questions=[] }
    }
  }
  return <AssistantDialog title="学习配置" wide close={close} busy={busy} actions={
    <select aria-label="学习范围" disabled={busy} value={days} onChange={e=>send({type:'settings',value:{...view.preferences,days:Number(e.target.value) as Period}})}>
      {periods.map(v=><option key={v} value={v}>{rangeLabel(v)}</option>)}
    </select>}>
    <small>仅客服实发回复参与学习，咨询者来信留在本机辅助判断阶段。标记优先，排除整人优先于单条设置。更改自动保存。</small>
    <div className="sample-columns">
      <aside>
        <input type="search" placeholder="搜索联系人" value={query} onChange={e=>search(e.target.value)}/>
        <label><input type="checkbox" checked={onlyExcluded} onChange={e=>setOnly(e.target.checked)}/> 仅排除名单 ({excluded.length})</label>
        {people.filter(p=>(!onlyExcluded||excluded.includes(p.key))&&(p.name+(p.hint||'')).includes(query)).map(p=>
          <button disabled={busy} aria-pressed={p.key===key} key={p.key} onClick={()=>select(p.key)}>{p.name} {p.hint}
            {excluded.includes(p.key)&&<Ban size={13}/>}</button>)}
      </aside>
      <div className="sample-right">
        {person&&<div className="work-line">
          <strong>{person.name}</strong>
          <select value={filter} onChange={e=>{more(80);filterBy(e.target.value as LearningChoice|'')}}>
            <option value="">全部对话</option><option value="prefer">已标记</option><option value="ignore">已排除</option><option value="auto">自动</option>
          </select>
          <button disabled={busy} onClick={()=>sample('reset')}>全部恢复自动</button>
          <button disabled={busy} onClick={()=>sample(removed?'include':'exclude')}>{removed?'移出排除名单':'排除此人'}</button>
        </div>}
        <div className="sample-stream" key={key+filter}>
          {visible.length>shown&&<button onClick={()=>more(shown+80)}>加载更早的记录</button>}
          {visible.slice(-shown).map((r,i)=><div className={'sample-line '+(r.token?'own':'')} key={r.token||i}>
            <small>{r.speaker} · {when(r.time*1000)} {r.choice==='prefer'?' · 已标记':r.choice==='ignore'?' · 已排除':''}</small>
            <div><p>{r.text}</p>
              {r.token&&<span className="sample-tools">
                <button disabled={busy} aria-pressed={r.choice==='prefer'} title="标记 · 优先学习" onClick={()=>sample(r.choice==='prefer'?'auto':'prefer',r.token)}><Flag size={15}/></button>
                <button disabled={busy} aria-pressed={r.choice==='ignore'} title="排除 · 不学习" onClick={()=>sample(r.choice==='ignore'?'auto':'ignore',r.token)}><Ban size={15}/></button>
                <button disabled={busy} title="AI 收藏到话术列表" onClick={()=>sample('collect',r.token)}><Star size={15}/></button>
              </span>}
            </div>
          </div>)}
          {!visible.length&&!busy&&<p>没有符合条件的记录</p>}
        </div>
        <div role="status">{message}{busy&&<button onClick={()=>send({type:'stop'})}>取消任务</button>}</div>
      </div>
    </div>
    <div className="clinic-actions"><button className="assistant-primary" disabled={busy} onClick={close}>完成</button></div>
  </AssistantDialog>
}

function Conversation({rows}:{rows:Dialogue[]}) {
  return <>{rows.map((r,i)=><p key={i} className="turn-text"><b>{r.speaker==='我'?'客服':'咨询者'}</b>{r.text}</p>)}</>
}

function Turns({view,busy,send}:Control) {
  const [days,range] = useState<Period|7>(7)
  const [page,go] = useState(1)
  const [version,refresh] = useState(0)
  useEffect(()=>{
    const timer=setTimeout(()=>void send({type:'topics',days,page}),0)
    return ()=>clearTimeout(timer)
  },[days,page,version])
  const current = Math.min(page,Math.ceil((view.total||0)/10)||1)
  const buttons:[ProcessMode,string][] = [['knowledge','加入知识库'],['phrases','加入话术列表'],['ignore','忽略'],['auto','AI 处理']]
  return <>
    <div className="work-line">
      <select disabled={busy} value={days} onChange={e=>{range(Number(e.target.value) as Period|7);go(1)}}>
        {[7,...periods].map(n=><option key={n} value={n}>{rangeLabel(n)}</option>)}
      </select>
      <small>仅处理所选一轮。「AI 处理」还会让本机所有工作号按计划收录同类问答。</small>
      <button disabled={busy} onClick={()=>refresh(n=>n+1)}>刷新</button>
    </div>
    {view.turns?.map(t=><article className="work-card" key={t.id}>
      <div className="work-line"><strong>{t.name}</strong><span className="habit">{t.label}</span><small>{when(t.time*1000)}</small></div>
      <Conversation rows={t.rows}/>
      {!!(t.before.length+t.after.length)&&<details><summary>查看前后文</summary>
        <Conversation rows={t.before}/><hr/><Conversation rows={t.rows}/><hr/><Conversation rows={t.after}/></details>}
      <div className="work-line turn-actions">{buttons.map(([mode,label])=>
        <button key={mode} disabled={busy} onClick={()=>send({type:'process',key:t.key,id:t.id,mode,days,page:current})}>{label}</button>)}</div>
    </article>)}
    {!view.turns?.length&&!busy&&<p>所选范围没有待处理问答</p>}
    <Pages page={current} setPage={go} size={10} total={view.total||0}/>
  </>
}
