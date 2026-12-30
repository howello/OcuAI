import type { ClinicSettings, ClinicChange, CustomerProfile, ProfileEdit, Person, LearningStatus, PhraseCopy } from './clinic'
import type { ImportMode, ImportResult } from './clinic'
import type { QueueAction, QueueOptions, QueuePerson, QueueView } from './assistantQueue'
export type AssistantTab = 'profile' | 'phrases' | 'tags' | 'knowledge' | 'style'
export type AssistantPoint = { x: number; y: number }
export type AssistantState = {
  model: string
  configured: boolean
  unlocked: boolean
  floating: boolean
  chatAvailable: boolean
  useChatHistory: boolean
  autoDraft: boolean
  autoExpand: boolean
  recentCount: number
  queueOptions: QueueOptions
  queue: QueuePerson[]
  sent: QueuePerson[]
  accountScope: string
  memoryProgress?: {done:number;total:number}
  memoryState: 'idle' | 'updating' | 'saved' | 'failed'
  thinkingFallback: boolean
  learning?: LearningStatus
}

export type AssistantTarget = {
  source: 'selected' | 'general'
  autoKey?: string
  stage?: string
  stageLocked?: boolean
  warning?: string
  name: string
  hasMemory: boolean
  latest?: string
}

export type AssistantStatus =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'picker'; people: Person[]; limit: number; history: boolean; groupDetected: boolean; query: string }
  | { state: 'generating'; target?: AssistantTarget }
  | { state: 'ready'; target: AssistantTarget; requestId: number; choices: string[] }
  | { state: 'pasting'; target: AssistantTarget }
  | { state: 'done'; target: AssistantTarget; choice: string; delivery?: 'requested' | 'manual' | 'changed'; pasteHint?: string }
  | { state: 'error'; message: string; target?: AssistantTarget }

export interface FloatingAssistantBridge {
  showContacts(refresh?: boolean): Promise<void>
  filterContacts(query: string): void
  generate(key: string): Promise<void>
  copyMatched(key: string, token: string, id: string, version: number, paste: boolean): Promise<void>
  copyChoice(requestId: number, index: number, paste?: boolean): Promise<void>
  openSettings(): Promise<void>
  cancel(): Promise<void>
  showMenu(): Promise<void>
  getFloatingBounds(): Promise<AssistantPoint>
  setFloatingBounds(position: AssistantPoint): void
  onStream(callback: (delta: string) => void): () => void
  onStatus(callback: (status: AssistantStatus) => void): () => void
  getQueue(): Promise<QueueView>
  onSide(callback: (side: NonNullable<QueueView['side']>) => void): () => void
  onQueue(callback: (view: QueueView) => void): () => void
  queueAction(action: QueueAction, key?: string, token?: string): Promise<void>
}

export interface AssistantBridge {
  prompts():Promise<import('./assistantPrompts').PromptEntry[]>
  savePrompt(edit:import('./assistantPrompts').PromptEdit):Promise<import('./assistantPrompts').PromptEntry|null>
  receptionStats(scope: string, from: string, to: string, force: boolean): Promise<import('./receptionStats').ReceptionStats | null>
  advancedMenus(code?: string): Promise<boolean>
  onMenusChange(callback: (visible: boolean) => void): () => void
  today(scope:string,key:string):Promise<import('./assistantWork').Dialogue[]>
  finishRound(scope: string, key: string, token: string): Promise<void>
  generateProfile(scope: string, key: string): Promise<CustomerProfile | null>
  cancelProfile(scope: string): Promise<void>
  open(): Promise<void>
  showFloating(): Promise<void>
  hideFloating(): Promise<void>
  getState(): Promise<AssistantState>
  setRecentCount(count: number): Promise<AssistantState>
  setQueueOptions(scope: string, options: QueueOptions): Promise<boolean>
  attend(scope: string, key: string): Promise<void>
  work(scope: string, action: import('./assistantWork').WorkAction): Promise<import('./assistantWork').WorkView | null>
  getClinic(): Promise<ClinicSettings | null>
  changeClinic(scope: string, revision: number, change: ClinicChange): Promise<ClinicSettings | null>
  parseImport(scope: string, mode: ImportMode, text: string): Promise<ImportResult>
  cancelImport(): void
  onImportProgress(callback: (progress: { part: number; total: number }) => void): () => void
  getPeople(scope: string): Promise<Person[]>
  copyPhrase(scope: string, request: PhraseCopy): Promise<boolean>
  getProfile(scope: string, key: string): Promise<CustomerProfile | null>
  saveProfile(scope: string, key: string, profile: ProfileEdit): Promise<CustomerProfile | null>
  profileSource(scope: string, key: string, revision: string, index: number): Promise<string | null>
  setUseChatHistory(enabled: boolean): Promise<AssistantState>
  clearMemory(scope: string): Promise<boolean>
  setLocked(locked: boolean): void
  onStateChange(callback: () => void): () => void
}
