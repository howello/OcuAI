import type { AssistantStatus } from './assistant'

export type QueueOptions = {
  prefetch: number
  allowPin: boolean
  restore: boolean
  reminderMinutes: number
  update: 'manual' | 'auto' | 'background'
  locate: boolean
  autoPaste: boolean
  autoNext: boolean
  draft: 'replace' | 'append' | 'copy'
}

export function queueOptions(raw?: Partial<QueueOptions> | null): QueueOptions {
  const value = raw || {}
  const limit = (n: number | undefined, max: number) =>
    typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= max ? n : 2
  return {
    prefetch: limit(value.prefetch, 10), reminderMinutes: limit(value.reminderMinutes, 120),
    allowPin: value.allowPin !== false, restore: value.restore !== false,
    update: value.update === 'auto' || value.update === 'background' ? value.update : 'manual',
    locate: value.locate !== false, autoPaste: value.autoPaste !== false, autoNext: value.autoNext !== false,
    draft: value.draft === 'append' || value.draft === 'copy' ? value.draft : 'replace'
  }
}

export type QueuePerson = {
  key: string
  name: string
  hint?: string
  since: number
  pinned: boolean
  preview: string
  state: '待选择' | '排队中' | '生成中' | '已生成' | '有补充' | '待发送' | '生成失败' | '已发送'
  token?: string
  delivery?: 'copy' | 'requested' | 'failed'
  pendingAt?: number
  overdue?: boolean
}
export type QueueAction = 'select' | 'next' | 'close' | 'pin' | 'refresh' | 'adopt' | 'finish'
export type PhraseHit = { id: string; version: number; title: string; body: string; hits: string[] }
export type QueueView = {
  matches?: PhraseHit[]
  rows: QueuePerson[]
  selected?: string
  detail?: AssistantStatus
  partial?: string
  replacement?: boolean
  notice?: string
  options: QueueOptions
  side?: 'left' | 'right' | 'below'
}
export const emptyQueue = (): QueueView => ({ rows: [], options: queueOptions() })

export function following(keys: string[], current: string, skipped: Set<string>) {
  skipped.add(current)
  const at = keys.indexOf(current)
  const order = keys.slice(at + 1).concat(keys.slice(0, at + 1)).filter(key => key !== current)
  const next = order.find(key => !skipped.has(key))
  if (next) return next
  skipped.clear()
  return order[0]
}

export function queueTime(seconds: number) {
  if (seconds < 60) return Math.max(0, Math.floor(seconds)) + '秒'
  if (seconds < 3600) return Math.floor(seconds / 60) + '分'
  if (seconds < 86400) return Math.floor(seconds / 3600) + '小时'
  return Math.floor(seconds / 86400) + '天'
}
