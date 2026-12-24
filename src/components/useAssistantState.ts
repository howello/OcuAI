import { useEffect, useState } from 'react'
import type { AssistantState } from '../../shared/assistant'

export function useAssistantState() {
  const [state, setState] = useState<AssistantState | null>()
  useEffect(() => {
    const api = window.electronAPI.assistant
    let sequence = 0
    const refresh = async () => {
      const request = ++sequence
      const next = await api.getState().catch(() => null)
      if (request === sequence) setState(next)
    }
    const unsubscribe = api.onStateChange(refresh)
    window.addEventListener('focus', refresh)
    void refresh()
    return () => {
      sequence++
      unsubscribe()
      window.removeEventListener('focus', refresh)
    }
  }, [])
  return state
}
