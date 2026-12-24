export type AssistantTab = 'overview' | 'profile' | 'phrases' | 'recommend' | 'tags' | 'settings' | 'about'
export type AssistantPoint = { x: number; y: number }
export type AssistantState = {
  version: string
  model: string
  configured: boolean
  unlocked: boolean
  floating: boolean
  chatAvailable: boolean
  useChatHistory: boolean
  memoryState: 'idle' | 'updating' | 'saved' | 'failed'
  thinkingFallback: boolean
}

export type AssistantTarget = {
  source: 'current' | 'recent' | 'general'
  name: string
  hasMemory: boolean
}

export type AssistantStatus =
  | { state: 'idle' }
  | { state: 'generating'; target?: AssistantTarget }
  | { state: 'ready'; target: AssistantTarget; requestId: number; choices: string[] }
  | { state: 'done'; target: AssistantTarget; choice: string }
  | { state: 'error'; message: string }

export interface FloatingAssistantBridge {
  generate(): Promise<void>
  copyChoice(requestId: number, index: number): Promise<void>
  openSettings(): Promise<void>
  cancel(): Promise<void>
  showMenu(): Promise<void>
  getFloatingBounds(): Promise<AssistantPoint>
  setFloatingBounds(position: AssistantPoint): void
  onStream(callback: (delta: string) => void): () => void
  onStatus(callback: (status: AssistantStatus) => void): () => void
}

export interface AssistantBridge {
  open(): Promise<void>
  showFloating(): Promise<void>
  hideFloating(): Promise<void>
  getState(): Promise<AssistantState>
  setUseChatHistory(enabled: boolean): Promise<AssistantState>
  clearMemory(): Promise<boolean>
  setLocked(locked: boolean): void
  onStateChange(callback: () => void): () => void
}
