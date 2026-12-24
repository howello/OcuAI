import { useNavigate } from 'react-router-dom'
import { useAssistantState } from './useAssistantState'
import { ClinicPanel } from './ClinicPanel'
import type { AssistantItem } from './assistantMenu'
import './AssistantPanel.scss'

export default function AssistantPanel({ tab }: { tab: AssistantItem }) {
  const state = useAssistantState()
  const navigate = useNavigate()

  return (
    <section className="assistant-panel" key={tab.id} aria-label={tab.label}>
      <h1>{tab.label}</h1>
      {state && tab.id !== 'tags' && (
        <ClinicPanel key={state.accountScope} section={tab.id} state={state} />
      )}
      {'detail' in tab && (
        <section className="reply-placeholder">
          <tab.icon size={38} strokeWidth={1.6} />
          <h2>{tab.label}将在后续版本开放</h2>
          <p>{tab.detail}</p>
          <button className="assistant-primary" onClick={() => navigate('/home')}>返回首页</button>
        </section>
      )}
    </section>
  )
}
