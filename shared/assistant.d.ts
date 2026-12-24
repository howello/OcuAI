import type { ClinicSettings, ClinicChange, CustomerProfile, ProfileEdit, Person, PriceNotice, LearningSample, LearningStatus, ClinicAccess, PhraseCopy, PhraseResult } from './clinic'
import type { ImportMode, ImportResult } from './clinic'
export type AssistantTab = 'profile' | 'phrases' | 'recommend' | 'tags' | 'knowledge' | 'style'
export type AssistantPoint = { x: number; y: number }
export type AssistantState = {
  model: string
  configured: boolean
  unlocked: boolean
  floating: boolean
  chatAvailable: boolean
  useChatHistory: boolean
  autoDraft: boolean
  recentCount: number
  accountScope: string
  memoryState: 'idle' | 'updating' | 'saved' | 'failed'
  thinkingFallback: boolean
  learning?: LearningStatus
  clinicAccess?: ClinicAccess
}

export type AssistantTarget = {
  source: 'selected' | 'general'
  autoKey?: string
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
  onWaiting(callback: (count: number) => void): () => void
}

export interface AssistantBridge {
  open(): Promise<void>
  showFloating(): Promise<void>
  hideFloating(): Promise<void>
  getState(): Promise<AssistantState>
  setRecentCount(count: number): Promise<AssistantState>
  getClinic(): Promise<ClinicSettings | null>
  changeClinic(scope: string, revision: number, change: ClinicChange): Promise<ClinicSettings | null>
  parseImport(scope: string, mode: ImportMode, text: string): Promise<ImportResult>
  cancelImport(): void
  onImportProgress(callback: (progress: { part: number; total: number }) => void): () => void
  getPeople(scope: string): Promise<Person[]>
  getLearningSamples(scope: string, key: string): Promise<LearningSample[] | null>
  recommendPhrases(scope: string, key: string): Promise<PhraseResult | null>
  copyPhrase(scope: string, request: PhraseCopy): Promise<boolean>
  cancelPhrases(): void
  getProfile(scope: string, key: string): Promise<CustomerProfile | null>
  saveProfile(scope: string, key: string, profile: ProfileEdit): Promise<CustomerProfile | null>
  profileSource(scope: string, key: string, revision: string, index: number): Promise<string | null>
  setUseChatHistory(enabled: boolean): Promise<AssistantState>
  clearMemory(scope: string): Promise<boolean>
  setLocked(locked: boolean): void
  onStateChange(callback: () => void): () => void
}
