export const knowledgeKinds = ['常见问答', '价格', '术式科普', '接待流程', '医院规范', '优秀案例'] as const
export type KnowledgeItem = {
  id: string
  kind: typeof knowledgeKinds[number]
  title: string
  body: string
  keywords: string
  branch: string
  start: string
  end: string
  approved: boolean
  amount: string
  version: number
}

export type AgentPreferences = { tone: string; habits: string; avoid: string; excluded: string[] }
export type StyleStats = { count: number; chars: number; question: number; formal: number; emoji: number
  friendly: number; paragraph: number; invite: number; reassure: number; follow: number }
export type StageStats = Pick<StyleStats, 'count' | 'question' | 'invite' | 'reassure' | 'follow'>
export type ClinicSettings = {
  scope: string; revision: number; knowledge: KnowledgeItem[]; preferences: AgentPreferences
  stats: StyleStats; byStage: Record<string, StageStats>; sampled: number; learnedAt: number
}
export type ClinicChange =
  | { action: 'save'; item: KnowledgeItem }
  | { action: 'delete'; id: string }
  | { action: 'style'; preferences: AgentPreferences }
  | { action: 'learn' | 'resetStyle' }

export type Person = { key: string; name: string; last: number; hint?: string; active?: boolean }
export type PriceNotice = { history: string; current: string; reason: string }
export const consultationStages = [
  '初次咨询', '了解需求', '术式咨询', '费用咨询', '顾虑解答', '意向确认', '预约咨询',
  '已预约', '检查安排', '已检查', '术前准备', '术后服务', '复查安排', '暂停跟进'
] as const
export type ConsultationStage = typeof consultationStages[number]
export function isStage(name?: string): name is ConsultationStage {
  return !!name && consultationStages.some(stage => stage === name)
}
export type ProfileEvent = {
  time: number
  label: string
  source: '对话识别' | '客服更正' | 'AI 整理'
  hasSource: boolean
}
export type SummaryFields = {
  stage: string; concerns: string; stated: string; verified: string; answered: string; next: string; preference: string
  background: string; needs: string; history: string
}
export type ProfileField = keyof SummaryFields | 'summary'
export type CustomerProfile = {
  summary: string; fields: SummaryFields; time: number; revision: string; locked: ProfileField[]; editedAt?: number
  events: ProfileEvent[]; nextDone: boolean; optOut: boolean
}
export type ProfileEdit = Pick<CustomerProfile, 'summary' | 'fields' | 'locked' | 'revision' | 'nextDone'>
export const strategies = ['直接解答', '了解需求', '推进下一步']
export const fieldLabels: Record<keyof SummaryFields, string> = {
  stage: '咨询阶段', background: '基本情况', needs: '需求与计划', concerns: '主要顾虑',
  stated: '眼部自述及日期', verified: '已核实事项', history: '重要约定与历史报价',
  answered: '已答问题', next: '约定和跟进时间', preference: '沟通偏好'
}
export function splitReplies(text: string) {
  const parts = text.trim().split(/\r?\n[ \t]*---+[ \t]*(?:\r?\n|$)/)
  return (parts.length === 1 ? text.split(/\r?\n/) : parts)
    .map(line => line.trim().replace(/^(?:[-*•]\s+|[（(]?[123一二三][）).、:：](?!\d)\s*)/, '').trim()).filter(Boolean)
}
