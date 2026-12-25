import { lazy } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { ChevronRight, ClipboardCheck, MousePointer2, MousePointerClick, SlidersHorizontal } from 'lucide-react'
import { activeAssistantItem } from '../components/assistantMenu'
import { AssistantMark } from '../components/AssistantMark'
import { useAssistantState } from '../components/useAssistantState'
import '../components/AssistantPanel.scss'
import './HomePage.scss'

const AssistantPanel = lazy(() => import('../components/AssistantPanel'))
const api = window.electronAPI.assistant

function Home() {
  const state = useAssistantState()
  const navigate = useNavigate()
  const location = useLocation()
  const model = !state?.unlocked ? '请先解锁' : state.configured ? state.model : '尚未配置模型'
  const auto = state?.autoDraft && state.useChatHistory
  const instructions = [
    { icon: MousePointerClick, title: '左键选择咨询者', note: '从最近私聊中选择联系人，查看直接解答、了解需求和推进下一步三条建议。' },
    { icon: SlidersHorizontal, title: '右键打开菜单', note: '打开助手、修改设置或隐藏小窗。按住左键拖动可调整位置。' },
    { icon: ClipboardCheck, title: '核对后使用', note: 'Windows 上点击候选会尝试粘贴到微信当前聊天。请先核对联系人，也可选「仅复制」。始终由你发送。' }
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
