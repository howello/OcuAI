import { useState } from 'react'
import { AssistantWorkPanel } from './AssistantWorkPanel'
import { useAssistantState } from './useAssistantState'
import { ClinicPanel } from './ClinicPanel'
import type { AssistantItem } from './assistantMenu'
import './AssistantPanel.scss'

export default function AssistantPanel({ tab }: { tab: AssistantItem }) {
  const state = useAssistantState()
  const [version, setVersion] = useState(0)

  return (
    <section className="assistant-panel" key={tab.id} aria-label={tab.label}>
      <h1>{tab.label}</h1>
      {state?.unlocked && (tab.id === 'style' || tab.id === 'phrases' || tab.id === 'tags') &&
        <AssistantWorkPanel mode={tab.id} state={state} key={state.accountScope} refresh={() => setVersion(n => n + 1)}/>}
      {state && !state.unlocked && tab.id === 'tags' && <p>请先解锁应用。</p>}
      {state && tab.id !== 'tags' && (
        <ClinicPanel key={state.accountScope + version} section={tab.id} state={state} />
      )}
    </section>
  )
}
