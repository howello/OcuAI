import { AssistantWorkPanel } from './AssistantWorkPanel'
import { useAssistantState } from './useAssistantState'
import { ClinicPanel } from './ClinicPanel'
import type { AssistantItem } from './assistantMenu'
import './AssistantPanel.scss'

export default function AssistantPanel({tab}:{tab:AssistantItem}) {
  const state = useAssistantState()
  return <section className="assistant-panel" key={tab.id} aria-label={tab.label}>
    <h1>{tab.label}</h1>
    {state && (!state.unlocked ? <p>请先解锁应用。</p> : !state.chatAvailable ? <p>请先连接工作号。</p> :
      tab.id==='style' || tab.id==='tags' ?
        <AssistantWorkPanel mode={tab.id} state={state} key={state.accountScope}/> :
        <ClinicPanel key={state.accountScope} section={tab.id} state={state}/>)}
  </section>
}
