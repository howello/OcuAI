import { lazy, useEffect, useState } from 'react'
import type { Dialogue } from '../../shared/assistantWork'
import { useLocation } from 'react-router-dom'
import { activeAssistantItem } from '../components/assistantMenu'
import type { AssistantState } from '../../shared/assistant'
import { queueTime } from '../../shared/assistantQueue'
import { useAssistantState } from '../components/useAssistantState'
import '../components/AssistantPanel.scss'
import './HomePage.scss'

const AnalyticsPage = lazy(() => import('./AnalyticsPage'))
const AssistantPanel = lazy(() => import('../components/AssistantPanel'))
const api = window.electronAPI.assistant

function Today({scope,contact}:{scope:string;contact:string}) {
  const [rows,show] = useState<Dialogue[]>()
  useEffect(()=>{
    let live = true
    void api.today(scope,contact).then(data=>{if(live)show(data)}).catch(()=>{if(live)show([])})
    return ()=>{live=false}
  },[scope,contact])
  return <div className="today-transcript">{rows?.length ? rows.map((r,i)=><p key={i}>
    <time>{new Date(r.time*1000).toLocaleTimeString('zh-CN')} · {r.speaker}</time>{r.text}
  </p>):rows?'暂时无法读取今日往来':'载入今日往来…'}</div>
}

function Reception({ state }: { state: AssistantState }) {
  const [now, setNow] = useState(Date.now)
  const [tab,setTab] = useState(0)
  const [expanded,setExpanded] = useState('')
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 10000)
    return () => clearInterval(tick)
  }, [])
  const lists = [state.queue.filter(r=>!r.pendingAt),state.queue.filter(r=>r.pendingAt)
    .sort((a,b)=>a.pendingAt!-b.pendingAt!),state.sent]
  return <section className="reception" aria-label="接待队列">
    <div className="report-header"><h2>接待队列</h2>
      <div className="home-switch">
        {['待回复','待发送','已发送'].map((label,i)=>
          <button type="button" key={label} aria-pressed={tab===i} onClick={()=>setTab(i)}>{label} {lists[i].length}</button>)}
      </div>
      {state.autoDraft && state.useChatHistory && <small>自动拟稿{state.floating ? '' : ' · 小窗已隐藏'}</small>}
    </div>
    <div className="reception-list">
      {lists[tab].map(row => <div className="reception-row" key={row.key}>
        <button type="button" className="attend" aria-expanded={tab===2 ? expanded===row.key : undefined}
          onClick={()=>tab===2 ? setExpanded(expanded===row.key?'':row.key) : api.attend(state.accountScope,row.key)}>
          <strong>{row.pinned && '置顶 · '}{row.name} {row.hint}</strong>
          <span className={expanded===row.key && tab===2 ? 'full' : ''}>{row.preview}</span>
          <time>{tab===2 ? new Date(row.since*1000).toLocaleTimeString('zh-CN') : queueTime(now/1000-(row.pendingAt ? row.pendingAt/1000 : row.since))}</time>
          <em className={row.overdue ? 'overdue' : ''}>{row.overdue && '超时 · '}{row.pendingAt ? row.delivery==='requested'?'已请求填入':row.delivery==='failed'?'填入失败，已复制':'仅复制':row.state}</em>
        </button>
        {tab===2 && expanded===row.key && <Today key={row.since} scope={state.accountScope} contact={row.key}/>}
        {tab!==2 && row.token && <button className="finish" onClick={()=>api.finishRound(state.accountScope,row.key,row.token!)}>结束本轮</button>}
      </div>)}
      {!lists[tab].length && <p>{!state.useChatHistory?'开启私聊历史后可查看接待队列': ['暂无待回复的私聊','暂无待发送的回复','今天暂无已发送的私聊'][tab]}</p>}
    </div>
  </section>
}

function Home() {
  const state = useAssistantState()
  const location = useLocation()
  useEffect(()=>{
    if (state?.unlocked && location.hash==='#private') document.getElementById('private')?.scrollIntoView()
  },[location.hash,state?.unlocked])
  return <section className="home-page">
    <h1>首页</h1>
    {state?.unlocked ? <>
      <Reception state={state} key={state.accountScope}/>
      <section id="private" className="home-report">{state.chatAvailable ?
        <AnalyticsPage key={state.accountScope} scope={state.accountScope}/> : <p>连接聊天数据后可查看私聊统计</p>}
      </section>
    </> : state && <p>请先解锁</p>}
  </section>
}

export default function HomePage() {
  const assistant = activeAssistantItem(useLocation())
  return assistant ? <AssistantPanel tab={assistant}/> : <Home/>
}
