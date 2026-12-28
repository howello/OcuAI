import type { ConsultationStage, KnowledgeItem, LearningSchedule } from './clinic'

export type WorkKind = 'style' | 'phrases'
export type Cadence = { enabled: boolean; time: string; interval: number }
export type WorkPreferences = {
  style: Cadence; phrases: Cadence; days: 30 | 90; minimum: number; observe: boolean
}
export const defaultWork: WorkPreferences = {
  style: { enabled: false, time: '02:00', interval: 1 },
  phrases: { enabled: false, time: '02:30', interval: 1 },
  days: 30, minimum: 3, observe: false
}
export const habits = [
  '亲切自然', '简洁直接', '礼貌正式', '习惯用您', '使用语气词', '偶尔用表情', '分段短句',
  '先回答再追问', '一次只问一个问题', '先共情再解释', '先解释流程', '说明选择差异',
  '确认需求后邀约', '先确认时间', '跟进前征求同意', '拒绝后停止跟进'
] as const
export type Habit = typeof habits[number]
export type LearnedStyle = {
  time: number; days: number; people: number; count: number; skipped: number
  habits: Habit[]; stages: Partial<Record<ConsultationStage, Habit[]>>
}
export type TopicStats = {
  label: string; rounds: number; people: number; shown: number; accepted: number; other: number
  edited: number; latest: number; ignored: boolean; sources: string[]; collected?: string[]
}
export type DraftKind = '话术' | '建议' | '资料'
export type WorkAction =
  | { type: 'read' | 'stop' | 'undo' | 'clear' }
  | { type: 'settings'; value: WorkPreferences }
  | { type: 'run'; task: WorkKind; days?: 30 | 90 }
  | { type: 'topics'; days: 7 | 30 | 90 }
  | { type: 'label'; sources: string[]; target: string; ignore?: boolean }
  | { type: 'draft'; label: string; kind: DraftKind }
  | { type: 'submit'; item: KnowledgeItem; label: string }
  | { type: 'dismiss'; id: string }
export type WorkView = {
  preferences: WorkPreferences; status: string; running: boolean
  style?: LearnedStyle; previous?: boolean; pending: KnowledgeItem[]
  last: Partial<Record<WorkKind, number>>; next: Partial<Record<WorkKind, number>>
  topics: TopicStats[]; period: number; preview?: KnowledgeItem
  near?: string[]
  errors: Partial<Record<WorkKind, string>>
}

export function adoption(t: TopicStats) {
  const n = t.accepted + t.other
  return n ? t.accepted / n : undefined
}

export function nextDue(setting: Cadence, last: number | undefined, now: number) {
  const [hour, minute] = setting.time.split(':').map(Number)
  const date = new Date(last || now)
  if (last) date.setDate(date.getDate() + setting.interval)
  date.setHours(hour, minute, 0, 0)
  return date.getTime()
}

// 本地时钟下最早到期的批处理；应用退出期间不运行，重新打开后补一次欠执行任务。
export function nextBatchAt(
  work: { preferences: WorkPreferences; last: Partial<Record<WorkKind, number>>; errors: Partial<Record<WorkKind, string>> },
  learning: { learnedAt: number; strategyAt: number; rebuiltAt: number; schedule: LearningSchedule },
  now: number
) {
  let next = Infinity
  for (const key of ['style', 'phrases'] as const) {
    if (work.preferences[key].enabled && !work.errors[key]) {
      next = Math.min(next, nextDue(work.preferences[key], work.last[key], now))
    }
  }
  if (learning.learnedAt && learning.schedule.enabled) {
    const { expressionDays, strategyDays, rebuildDays } = learning.schedule
    next = Math.min(next,
      learning.learnedAt + expressionDays * 86400000,
      learning.strategyAt + strategyDays * 86400000,
      learning.rebuiltAt + rebuildDays * 86400000)
  }
  return next
}
