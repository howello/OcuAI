import { useState } from 'react'
import type { AssistantState } from '../../shared/assistant'
import { useAssistantState } from './useAssistantState'

import { PromptSettings } from './PromptSettings'
import { AssistantWorkPanel } from './AssistantWorkPanel'
import { QueueSettings, type ReplyTab } from './QueueSettings'

type Props = { onOpenModel: () => void }

export function AssistantSettings({ onOpenModel, tab, initialPrompt }: Props & { tab: ReplyTab; initialPrompt?:string }) {
  const state = useAssistantState()
  if (!state) return <p role="status">{state === null ? '读取回复助手设置失败，请重新打开设置。' : '正在载入…'}</p>
  if (!state.unlocked) return <p>请先在主窗口解锁。</p>
  if (tab === 'replyPrompts') return <PromptSettings initial={initialPrompt}/>
  if (tab === 'replyLearning') return <div className="tab-content assistant-settings">
    <AssistantWorkPanel key={state.accountScope} state={state} mode="settings"/>
  </div>
  if (tab !== 'replyAssistant') return <QueueSettings key={tab + state.accountScope} tab={tab} state={state} />
  return <AssistantOptions key={state.accountScope} state={state} onOpenModel={onOpenModel} />
}

function AssistantOptions({ state, onOpenModel }: Props & { state: AssistantState }) {
  const api = window.electronAPI.assistant
  const [count, setCount] = useState<string | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const limit = Number(count)
  const valid = Number.isInteger(limit) && limit >= 1 && limit <= 50
  const status = state.memoryState === 'failed' ? '摘要不可用，请检查模型或本地存储' :
    state.memoryState === 'updating' ? '正在后台整理摘要…' :
      state.memoryState === 'saved' ? '摘要已保存到本机' :
        state.useChatHistory ? '已启用聊天历史' : '仅生成通用回复'

  const apply = async (action: () => Promise<string>) => {
    setMessage('')
    setConfirm(false)
    setBusy(true)
    try {
      setMessage(await action())
    } catch {
      setMessage('操作失败，请重试。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="tab-content assistant-settings" aria-label="回复助手">
      <div className="form-group">
        <div className="assistant-setting-line">
          <label>回复模型</label>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenModel}>打开模型配置</button>
        </div>
        <span className="form-hint">{state.configured ? state.model : '尚未配置模型'} · 使用「基础配置」中的通用模型。生成三条候选，选中后才复制。</span>
        <span className="form-hint">{state.thinkingFallback
          ? '此接口拒绝了关闭思考的参数，已使用兼容模式。模型可能仍会思考。'
          : '请求默认关闭思考。接口不支持时，会去掉相关参数重试一次。'}</span>
      </div>

      <div className="form-group">
        <div className="assistant-setting-line">
          <label htmlFor="assistant-history">使用选中私聊和历史摘要</label>
          <label className="switch">
            <input type="checkbox" role="switch" className="switch-input" id="assistant-history"
              aria-label="使用选中私聊和历史摘要" checked={state.useChatHistory}
              disabled={busy || !state.chatAvailable}
              onChange={() => apply(async () => {
                const updated = await api.setUseChatHistory(!state.useChatHistory)
                return updated.useChatHistory === !state.useChatHistory ? '' : '请先完成数据库配置并解锁。'
              })} />
            <span className="switch-slider" />
          </label>
        </div>
        {state.chatAvailable ? (
          <>
            <span className="form-hint">手动拟稿时先选人。微信当前会话只作标记。关闭聊天历史后仅生成通用回复，并暂停自动拟稿。</span>
            <span className="form-hint">拟稿时会向模型提交最近 20 条以内的文字、档案、客服偏好和匹配的院内资料。首次生成档案会分批提交全部历史文字，之后只合并新消息。</span>
            <span className="form-hint">即时回复和后台摘要会在本机遮盖部分姓名、电话、证件号、微信号、邮箱、地址和链接。规则可能漏识别，病史、度数和其他健康描述仍可能发给外部模型。请使用模拟或已脱敏数据测试。</span>
            <form className="assistant-setting-line clinic-count" onSubmit={event => {
              event.preventDefault()
              if (!valid || busy || limit === state.recentCount) return
              void apply(async () => {
                const updated = await api.setRecentCount(limit)
                if (updated.recentCount !== limit) return '保存失败，请重试。'
                setCount(null)
                return '最近联系人数量已保存。'
              })
            }}>
              <label htmlFor="assistant-recent-count">最近联系人数量</label>
              <input id="assistant-recent-count" type="number" min="1" max="50" step="1" required disabled={busy}
                value={count ?? state.recentCount} onChange={event => setCount(event.target.value)}
                onFocus={event => event.target.select()} />
              <button type="submit" className="btn btn-secondary btn-sm" disabled={!valid || busy || limit === state.recentCount}>保存</button>
            </form>
            <span className="form-hint">可设置 1 至 50 人，也可在小窗搜索更早的会话。</span>
          </>
        ) : <span className="form-hint">数据库配置尚未完成。现在只能生成通用回复，助手不会读取聊天记录。</span>}
      </div>

      <div className="form-group">
        <div className="assistant-setting-line">
          <label htmlFor="show-assistant">显示置顶小窗</label>
          <label className="switch">
            <input type="checkbox" role="switch" className="switch-input" id="show-assistant" checked={state.floating}
              disabled={busy} onChange={() => apply(async () => {
                await (state.floating ? api.hideFloating() : api.showFloating())
                return state.floating ? '小窗已隐藏。' : '小窗已显示。'
              })}/>
            <span className="switch-slider"/>
          </label>
        </div>
      </div>
      {state.learning && <div className="form-group">
        <div className="assistant-setting-line">
          <label htmlFor="assistant-auto-expand">新消息自动展开接待列表</label>
          <label className="switch">
            <input type="checkbox" role="switch" className="switch-input" id="assistant-auto-expand" aria-label="新消息自动展开接待列表"
              checked={state.autoExpand} disabled={busy} onChange={() => apply(async () => {
                const updated = await api.changeClinic(state.accountScope, state.learning!.revision, { action: 'autoExpand', enabled: !state.autoExpand })
                return updated ? '已更新本工作号的来信提醒。' : '设置未保存，请刷新后重试。'
              })}/>
            <span className="switch-slider"/>
          </label>
        </div>
        <span className="form-hint">默认开启。解锁、显示小窗并允许聊天历史后，新私聊文字会展开列表。只开启此项不会调用模型。闲置 5 秒后收回悬浮球。</span>
      </div>}
      {state.learning && <div className="form-group">
        <div className="assistant-setting-line">
          <label htmlFor="assistant-auto-draft">新消息自动拟稿</label>
          <label className="switch">
            <input type="checkbox" role="switch" className="switch-input" id="assistant-auto-draft" aria-label="新消息自动拟稿"
              checked={state.autoDraft} disabled={busy || (!state.autoDraft && (!state.useChatHistory || !state.configured))}
              onChange={() => apply(async () => {
                const updated = await api.changeClinic(state.accountScope, state.learning!.revision, { action: 'autoDraft', enabled: !state.autoDraft })
                return updated ? '已更新本工作号的自动拟稿设置。' : '设置未保存，请核对账号和模型配置。'
              })}/>
            <span className="switch-slider"/>
          </label>
        </div>
        <span className="form-hint">开启后，队首私聊的近期文字、已有档案和匹配资料会提交给所配模型，可能产生费用。启动时核对近 7 天最后一条来自对方的所有私聊，按配置人数预生成。来信时不会操作微信。点击候选才会按「微信操作」设置填入，始终由你发送。</span>
        <span className="form-hint">{!state.useChatHistory || !state.configured ? '请先开启聊天历史并配置模型。' :
          '解锁且启用聊天历史后持续接待。隐藏小窗不影响首页和自动拟稿。'}</span>
      </div>}
      {state.chatAvailable && (
        <div className="form-group">
          <label>本账号档案</label>
          <span className="form-hint">档案按账号加密保存在本机。清除档案不会修改微信聊天记录。</span>
          <div className="assistant-setting-line">
            <span className="form-hint" role="status">{confirm ? '手动档案、待办和时间线也会删除，无法恢复。' : message || status}</span>
            {confirm ? <>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setConfirm(false)}>取消</button>
              <button type="button" className="btn btn-danger btn-sm" onClick={() =>
                apply(async () => await api.clearMemory(state.accountScope) ? '已清除当前账号的全部档案' : '清除失败，请重试')
              }>确认清除本账号全部档案</button>
            </> : <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => setConfirm(true)}>清除本账号档案</button>}
          </div>
        </div>
      )}
    </div>
  )
}
