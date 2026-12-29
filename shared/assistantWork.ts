import type { ConsultationStage, KnowledgeItem, LearningChoice, ClinicSettings } from './clinic'

export const workKinds = ['style','phrases','knowledge','topics'] as const
export type WorkKind = typeof workKinds[number]
export type Period = 0 | 30 | 60 | 90 | 180
export type Cadence = { enabled: boolean; time: string; interval: number }
export type WorkPreferences = {
  style: Cadence; phrases: Cadence; knowledge: Cadence; topics: Cadence; days: Period; minimum: number
}
export const defaultWork: WorkPreferences = {
  style: { enabled: false, time: '02:00', interval: 1 },
  phrases: { enabled: false, time: '02:30', interval: 1 },
  knowledge: { enabled: false, time: '03:00', interval: 1 },
  topics: { enabled: true, time: '03:30', interval: 1 },
  days: 30, minimum: 3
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
export type Dialogue = { time: number; text: string; speaker: '我'|'对方'; token?: string; choice?: LearningChoice }
export type MarkedTurn = { id:string; name:string; key:string; label:string; time:number; rows: Dialogue[]; before: Dialogue[]; after: Dialogue[] }
export type ProcessMode = 'knowledge'|'phrases'|'ignore'|'auto'
export type WorkAction =
  | { type:'read'|'stop' }
  | { type:'settings'; value: WorkPreferences }
  | { type:'run'; task:WorkKind }
  | { type:'conversation'; key:string; days: Period }
  | { type:'sample'; key:string; days: Period; token?:string; choice:LearningChoice|'collect'|'reset'|'exclude'|'include' }
  | { type:'topics'; days:Period|7; page:number }
  | { type:'process'; id:string; key:string; mode: ProcessMode; days:Period|7; page:number }
  | { type:'enrich'; item:KnowledgeItem }
export type WorkView = {
  preferences: WorkPreferences; status:string; running:boolean; failed?:boolean
  style?: LearnedStyle; rebuild?: boolean
  last: Partial<Record<WorkKind,number>>; next: Partial<Record<WorkKind,number>>
  errors: Partial<Record<WorkKind,string>>
  profile: Pick<ClinicSettings,'preferences'|'stats'|'byStage'|'preferred'|'revision'>
  conversation?: Dialogue[]
  turns?: MarkedTurn[]; total?: number; ruleCount:number
  enriched?: KnowledgeItem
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
  ruleCount: number,
  now: number
) {
  let next = Infinity
  for (const key of workKinds) {
    if (key === 'topics' && !ruleCount) continue
    if (work.preferences[key].enabled && !work.errors[key]) {
      next = Math.min(next, nextDue(work.preferences[key], work.last[key], now))
    }
  }
  return next
}
