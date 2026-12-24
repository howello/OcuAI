import type { ClinicSettings, ClinicChange, CustomerProfile, ProfileEdit, Person, PriceNotice } from './clinic'
export type AssistantTab = 'overview' | 'profile' | 'phrases' | 'recommend' | 'tags' | 'settings' | 'about' | 'knowledge' | 'style'
export type AssistantPoint = { x: number; y: number }
export type AssistantState = {
  version: string
  model: string
  configured: boolean
  unlocked: boolean
  floating: boolean
  chatAvailable: boolean
  useChatHistory: boolean
  recentCount: number
  accountScope: string
  memoryState: 'idle' | 'updating' | 'saved' | 'failed'
  thinkingFallback: boolean
}

export type AssistantTarget = {
  source: 'selected' | 'general'
  stage?: string
  stageLocked?: boolean
  price?: PriceNotice
  warning?: string
  name: string
  hasMemory: boolean
}

export type AssistantStatus =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'picker'; people: Person[]; limit: number; history: boolean; groupDetected: boolean }
  | { state: 'generating'; target?: AssistantTarget }
  | { state: 'ready'; target: AssistantTarget; requestId: number; choices: string[] }
  | { state: 'done'; target: AssistantTarget; choice: string }
  | { state: 'error'; message: string; target?: AssistantTarget }

export interface FloatingAssistantBridge {
  showContacts(): Promise<void>
  generate(key: string): Promise<void>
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
  setRecentCount(count: number): Promise<AssistantState>
  getClinic(): Promise<ClinicSettings | null>
  changeClinic(scope: string, revision: number, change: ClinicChange): Promise<ClinicSettings | null>
  getPeople(scope: string): Promise<Person[]>
  getProfile(scope: string, key: string): Promise<CustomerProfile | null>
  saveProfile(scope: string, key: string, profile: ProfileEdit): Promise<CustomerProfile | null>
  profileSource(scope: string, key: string, revision: string, index: number): Promise<string | null>
  setUseChatHistory(enabled: boolean): Promise<AssistantState>
  clearMemory(scope: string): Promise<boolean>
  setLocked(locked: boolean): void
  onStateChange(callback: () => void): () => void
}
