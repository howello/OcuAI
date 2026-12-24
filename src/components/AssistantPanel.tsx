import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { ArrowUpRight, ChevronRight, ClipboardCheck, MousePointer2, MousePointerClick, SlidersHorizontal } from 'lucide-react'
import type { AssistantState } from '../../shared/assistant'
import { AssistantMark } from './AssistantMark'
import type { AssistantItem } from './assistantMenu'
import './AssistantPanel.scss'

const api = window.electronAPI.assistant
const instructions = [
  { icon: MousePointerClick, title: '左键生成', note: '单击小窗，查看三条不同思路的回复。核对联系人后，点击其中一条复制。' },
  { icon: SlidersHorizontal, title: '右键打开菜单', note: '打开助手、修改设置或隐藏小窗。按住左键拖动可调整位置。' },
  { icon: ClipboardCheck, title: '手动粘贴', note: '在目标聊天框粘贴并检查内容。助手不会自动发送消息。' }
]

export default function AssistantPanel({ tab }: { tab: AssistantItem }) {
  const [state, setState] = useState<AssistantState>()
  const [clearState, setClearState] = useState<'idle' | 'confirm' | 'cleared' | 'failed'>('idle')
  const location = useLocation()
  const navigate = useNavigate()

  useEffect(() => {
    let disposed = false
    const refresh = () => {
      void api.getState().then(next => { if (!disposed) setState(next) })
    }
    const offState = api.onStateChange(refresh)
    window.addEventListener('focus', refresh)
    refresh()
    return () => {
      disposed = true
      offState()
      window.removeEventListener('focus', refresh)
    }
  }, [])

  const modelLabel = !state?.unlocked ? '请先解锁' : state.configured ? state.model : '尚未配置模型'
  const contextLabel = state?.useChatHistory ? '当前私聊与摘要' : '通用回复'
  return (
    <section className="assistant-panel" key={tab.id} aria-label={tab.label}>
      <h1>{tab.label}</h1>
      {state && tab.id === 'overview' && (
        <>
          <section className="assistant-banner">
            <div>
              <h2>{state.floating ? '小窗已显示' : '小窗已隐藏'}</h2>
              <p>{state.floating ? '点击桌面小窗，选一条回复复制。' : '显示小窗后，可随时在桌面生成回复。'}</p>
              <button className="assistant-primary" onClick={() => state.floating ? api.hideFloating() : api.showFloating()}>
                {state.floating ? '隐藏小窗' : '显示小窗'}
              </button>
            </div>
            <div className="assistant-illustration" aria-hidden="true">
              <AssistantMark size={44} />
              <MousePointer2 size={36} fill="#163f37" color="white" strokeWidth={1.5} />
            </div>
          </section>
          <button className="assistant-model-row" onClick={() => navigate('/home?assistant=settings')}>
            <span className={state.configured ? 'ready' : ''} />
            <strong>{modelLabel}</strong>
            <span>{contextLabel}</span><ChevronRight size={16} />
          </button>
          <h2 className="reply-heading">小窗操作</h2>
          {instructions.map(item => (
            <div className="reply-step" key={item.title}>
              <item.icon size={19} />
              <div><h3>{item.title}</h3><p>{item.note}</p></div>
            </div>
          ))}
        </>
      )}
      {state && tab.id === 'settings' && (
        <>
          <section className="reply-setting">
            <h2>回复模型</h2>
            <strong>{modelLabel}</strong>
            <p>使用 AI 基础配置中的模型。三条回复会逐步显示，选中后才复制。</p>
            <button className="assistant-primary" onClick={() => navigate('/settings', {
              state: { initialTab: 'aiCommon', backgroundLocation: location }
            })}>
              打开模型配置 <ArrowUpRight size={15} />
            </button>
            <p>{state.thinkingFallback
              ? '此接口拒绝了关闭思考的参数，已使用兼容模式。模型可能仍会思考。'
              : '请求默认关闭思考。接口不支持时，会去掉相关参数重试一次。'}</p>
          </section>
          <section className="reply-setting">
            <div className="reply-setting-title">
              <h2>使用当前私聊和历史摘要</h2>
              <button role="switch" aria-label="使用当前私聊和历史摘要" aria-checked={state.useChatHistory}
                disabled={!state.unlocked || !state.chatAvailable} onClick={() => {
                  setClearState('idle')
                  void api.setUseChatHistory(!state.useChatHistory).then(setState)
                }}>
                <span />
              </button>
            </div>
            {state.chatAvailable ? (
              <>
                <p>开启后，点击小窗时会识别微信当前私聊。无法确认时使用最近活跃的私聊，并在小窗标明。识别到群聊会停止。</p>
                <p>每次将最近 20 条以内的文字和已有摘要发给所选模型。首次生成后，后台会把这位联系人近 90 天内最多 300 条文字发给模型整理摘要，以后只合并新消息。摘要按账号加密保存在本机，关闭开关会停止使用。</p>
                <div className="reply-memory-actions">
                  <span role="status">
                    {clearState === 'failed' ? '清除失败，请重试' :
                      state.memoryState === 'failed' ? '摘要不可用，请检查模型或本地存储' :
                      state.memoryState === 'updating' ? '正在后台整理摘要…' :
                      state.memoryState === 'saved' ? '摘要已保存到本机' :
                      clearState === 'cleared' ? '已清除当前账号的摘要' :
                      state.useChatHistory ? '已启用聊天历史' : '仅生成通用回复'}
                  </span>
                  {clearState === 'confirm' ? (
                    <>
                      <button onClick={() => setClearState('idle')}>取消</button>
                      <button className="confirm-clear" onClick={async () =>
                        setClearState(await api.clearMemory() ? 'cleared' : 'failed')}>确认清除本账号全部摘要</button>
                    </>
                  ) : (
                    <button disabled={!state.unlocked} onClick={() => setClearState('confirm')}>清除本账号摘要</button>
                  )}
                </div>
              </>
            ) : (
              <p>数据库配置尚未完成。现在只能生成通用回复，助手不会读取聊天记录。</p>
            )}
          </section>
        </>
      )}
      {state && tab.id === 'about' && (
        <section className="reply-placeholder">
          <AssistantMark size={52} />
          <h2>回复助手</h2>
          <p>应用版本 {state.version}</p>
          <p>只有点击候选回复时才会复制。粘贴和发送都由你完成。</p>
        </section>
      )}
      {'detail' in tab && (
        <section className="reply-placeholder">
          <tab.icon size={38} strokeWidth={1.6} />
          <h2>{tab.label}将在后续版本开放</h2>
          <p>{tab.detail}</p>
          <button className="assistant-primary" onClick={() => navigate('/home?assistant=overview')}>返回概览</button>
        </section>
      )}
    </section>
  )
}
