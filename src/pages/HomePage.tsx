import { lazy } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { ChevronRight, ClipboardCheck, MousePointer2, MousePointerClick, SlidersHorizontal } from 'lucide-react'
import { activeAssistantItem } from '../components/assistantMenu'
import { useEffect, useState } from 'react'
import type { AssistantState } from '../../shared/assistant'
import { queueTime } from '../../shared/assistantQueue'
import { AssistantMark } from '../components/AssistantMark'
import { useAssistantState } from '../components/useAssistantState'
import '../components/AssistantPanel.scss'
import './HomePage.scss'

const AssistantPanel = lazy(() => import('../components/AssistantPanel'))
const api = window.electronAPI.assistant

function Reception({ state }: { state: AssistantState }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 10000)
    return () => clearInterval(tick)
  }, [])
  const pending = state.queue.filter(row => row.pendingAt).length
  return <section className="reception" aria-label="接待队列">
    <h2 className="reply-heading">接待队列 <small>待回复 {state.queue.length - pending}　待发送 {pending}</small></h2>
    {state.queue.length ? state.queue.map(row => (
      <button key={row.key} type="button" onClick={() => api.attend(state.accountScope, row.key)}>
        <strong>{row.pinned && '置顶 · '}{row.name} {row.hint}</strong>
        <span>{row.preview}</span>
        <time>{queueTime(row.pendingAt ? (now - row.pendingAt) / 1000 : now / 1000 - row.since)}</time>
        <em className={row.overdue ? 'overdue' : ''}>{row.overdue ? '待发送超时' : row.state}</em>
        <ChevronRight size={15}/>
      </button>
    )) : <p>{state.floating ? '暂时没有待处理的私聊' : '显示小窗后恢复接待'}</p>}
  </section>
}

function Home() {
  const state = useAssistantState()
  const navigate = useNavigate()
  const location = useLocation()
  const model = !state?.unlocked ? '请先解锁' : state.configured ? state.model : '尚未配置模型'
  const auto = state?.autoDraft && state.useChatHistory
  const instructions = [
    { icon: MousePointerClick, title: '左键选择咨询者', note: '从最近私聊中选择联系人，查看直接解答、了解需求和推进下一步三条建议。' },
    { icon: SlidersHorizontal, title: '右键打开菜单', note: '打开助手、修改设置或隐藏小窗。按住左键拖动可调整位置。' },
    { icon: ClipboardCheck, title: '核对后使用', note: '点击候选后按设置复制或尝试填入微信。请核对联系人和草稿，始终由你发送。' }
  ]
  return (
    <section className="home-page assistant-panel" aria-label="首页">
      <div className="home-header"><h1>首页</h1><span>OcuAI</span></div>
      <section className="assistant-banner">
        <div>
          <h2>{state?.floating ? '小窗已显示' : '小窗已隐藏'}</h2>
          <p>{auto ? state?.floating ? '收到新私聊文字后，小窗会自动生成回复建议。' : '显示小窗后，将恢复新消息自动拟稿。'
            : '显示小窗，选择咨询者后生成回复建议。'}</p>
          <button className="assistant-primary" disabled={!state?.unlocked}
            onClick={() => state?.floating ? api.hideFloating() : api.showFloating()}>
            {state?.floating ? '隐藏小窗' : '显示小窗'}
          </button>
        </div>
        <div className="assistant-illustration" aria-hidden="true">
          <AssistantMark size="fill"/><MousePointer2 size={36} fill="#163f37" color="white" strokeWidth={1.5}/>
        </div>
      </section>
      <button className="assistant-model-row" title="打开回复助手设置" onClick={() => navigate('/settings', {
        state: { initialTab: 'replyAssistant', backgroundLocation: location }
      })}>
        <span className={state?.configured ? 'ready' : ''}/>
        <strong>{model}</strong>
        <span>{auto ? '新消息自动拟稿' : state?.useChatHistory ? '选择私聊与摘要' : '通用回复'}</span><ChevronRight size={16}/>
      </button>
      {state?.unlocked && state.useChatHistory && (auto || state.queue.length > 0) && <Reception state={state}/>}
      <h2 className="reply-heading">小窗操作</h2>
      {instructions.map(item => <div className="reply-step" key={item.title}>
        <item.icon size={19}/><div><h3>{item.title}</h3><p>{item.note}</p></div>
      </div>)}
    </section>
  )
}

export default function HomePage() {
  const assistant = activeAssistantItem(useLocation())
  return assistant ? <AssistantPanel tab={assistant}/> : <Home/>
}
