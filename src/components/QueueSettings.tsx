import { useState } from 'react'
import type { AssistantState } from '../../shared/assistant'
import type { QueueOptions } from '../../shared/assistantQueue'

export const replyTabs = [
  { id: 'replyAssistant', label: '基础设置' },
  { id: 'replyQueue', label: '接待队列' },
  { id: 'replyGeneration', label: '回复生成' },
  { id: 'replyWechat', label: '微信操作' },
  { id: 'replyLearning', label: '学习与整理' },
  { id: 'replyPrompts', label: '提示词' }
] as const
export type ReplyTab = typeof replyTabs[number]['id']

export function QueueSettings({ tab, state }: { tab: ReplyTab; state: AssistantState }) {
  const [value, setValue] = useState(state.queueOptions)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const change = (patch: Partial<QueueOptions>) => {
    setValue(prev => ({ ...prev, ...patch }))
    setNotice('')
  }
  const toggle = (key: 'allowPin' | 'restore' | 'locate' | 'autoPaste' | 'autoNext', label: string, hint: string) =>
    <div className="form-group">
      <div className="assistant-setting-line">
        <label htmlFor={key}>{label}</label>
        <label className="switch">
          <input id={key} type="checkbox" role="switch" className="switch-input" checked={value[key]}
            disabled={busy} onChange={e => change({ [key]: e.target.checked })}/>
          <span className="switch-slider"/>
        </label>
      </div>
      <span className="form-hint">{hint}</span>
    </div>
  const number = (key: 'prefetch' | 'reminderMinutes', label: string, max: number, hint: string) =>
    <div className="form-group">
      <div className="assistant-setting-line">
        <label htmlFor={key}>{label}</label>
        <input id={key} style={{ width: 95 }} type="number" min={1} max={max} step={1} required disabled={busy}
          value={value[key] || ''} onChange={e => change({ [key]: Number(e.target.value) })}/>
      </div>
      <span className="form-hint">{hint}</span>
    </div>
  return <form className="tab-content assistant-settings" onSubmit={async e => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    const ok = await window.electronAPI.assistant.setQueueOptions(state.accountScope, value).catch(() => false)
    setBusy(false)
    setNotice(ok ? '设置已保存。' : '设置未保存，请检查数值和当前工作号。')
  }}>
    <h2>{replyTabs.find(row => row.id === tab)?.label}</h2>
    {tab === 'replyQueue' && <>
      {number('prefetch', '提前生成客户数量', 10, '1 至 10 人，包含队首当前客户。默认 2 人，其他客户排队，手动点选优先。数量越多，同时调用模型的费用可能越高。')}
      {number('reminderMinutes', '待发送提醒（分钟）', 120, '1 至 120 分钟，超时后在浮窗和首页提醒，不会自动发送。')}
      {toggle('allowPin', '允许手动置顶', '优先展示和生成置顶客户的回复，其他客户按首次等待时间排序。')}
      {toggle('restore', '重启恢复置顶', '启动时核对近 7 天的私聊。待发送与手动结束状态始终保留，仅在本机记录标识、时间与状态。')}
    </>}
    {tab === 'replyGeneration' && <>
      <div className="form-group">
        <label htmlFor="assistant-update">客户补充消息后</label>
        <select id="assistant-update" value={value.update} disabled={busy}
          onChange={e => change({ update: e.target.value as QueueOptions['update'] })}>
          <option value="manual">手动更新（默认）</option>
          <option value="auto">自动更新</option>
          <option value="background">后台更新，提示切换</option>
        </select>
        <span className="form-hint">手动更新时原候选仍可粘贴。后台更新会保留原候选，点击「切换新回复」才替换。自动更新会直接重新拟稿。</span>
      </div>
      <div className="form-group"><label>三条候选回复</label>
        <span className="form-hint">以客服本人的口吻，分别从直接解答、了解需求和推进下一步三个角度拟稿，复制时保留分段。</span>
      </div>
    </>}
    {tab === 'replyWechat' && <>
      {toggle('autoPaste', '点击候选自动粘贴', '仅 Windows 支持。关闭后只复制到剪贴板。所有回复均由客服手动发送。')}
      {toggle('locate', '自动定位联系人', '优先使用目标聊天窗口，必要时搜索。关闭后仅核对当前聊天，无法确认联系人时只复制。识别可在本机读取微信标题区域，不保存截图。')}
      <div className="form-group">
        <label htmlFor="assistant-draft">草稿处理方式</label>
        <select id="assistant-draft" disabled={busy} value={value.draft}
          onChange={e => change({ draft: e.target.value as QueueOptions['draft'] })}>
          <option value="replace">覆盖（默认）</option>
          <option value="append">换行追加</option>
          <option value="copy">仅复制</option>
        </select>
        <span className="form-hint">{value.draft === 'replace' ? '覆盖会替换输入框里原有的未发送内容，不再弹窗确认。'
          : value.draft === 'append' ? '保留原草稿，换行追加内容。' : '仅写入剪贴板，不切换微信、不自动粘贴。'}</span>
      </div>
      {toggle('autoNext', '粘贴后自动展开下一位', '微信停留在刚填入的客户，浮窗展示下一位。仅复制或定位失败时保持当前客户。')}
    </>}
    <div className="assistant-setting-line">
      <span className="form-hint" role="status">{notice}</span>
      <button type="submit" className="btn btn-primary" disabled={busy}>保存设置</button>
    </div>
  </form>
}
