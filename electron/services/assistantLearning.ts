import type { LearningChoice, LearningSample, StageStats, StyleStats } from '../../shared/clinic'
import { accountKey, type TextMessage } from './assistantContextService'
import { inferStage } from './assistantStage'
import { maskIdentifiers } from '../../shared/assistantPrivacy'

type Decisions = Record<string, Exclude<LearningChoice, 'auto'>>
export type Sample = StyleStats & {
  last?: number
  byStage?: Record<string, StageStats>
  pendingStage?: Record<string, StageStats>
  preferred?: StyleStats
  decisions?: Decisions
}

const emptyStats = (): StyleStats => ({
  count: 0, chars: 0, question: 0, formal: 0, emoji: 0, friendly: 0, paragraph: 0, invite: 0, reassure: 0, follow: 0
})
const stageStats = (): StageStats => ({ count: 0, question: 0, invite: 0, reassure: 0, follow: 0 })

// 样本文字只在读取和计算时存在。联系人摘要已包含工作号，标记绑定消息位置和内容。
export function sampleToken(key:string, row:TextMessage) {
  return accountKey(JSON.stringify([key, row.time, row.seq, row.id, row.text.trim()]))
}
export function sentSamples(key: string, rows: TextMessage[], decisions: Decisions = {}): LearningSample[] {
  const result: LearningSample[] = []
  let pending: TextMessage[] = []
  for (const row of rows) {
    if (row.speaker === '对方') {
      pending.push(row)
      continue
    }
    // 连续分段只将第一句与前一轮咨询配对。
    const stage = pending.length ? inferStage(pending) : undefined
    pending = []
    const text = row.text.trim()
    if (!text || /https?:|群发|系统通知|自动回复|撤回了一条|转账给|百分之百|保证恢复|绝对安全|零风险|^我通过了你的朋友验证/.test(text)) continue
    const token = sampleToken(key,row)
    const masked = maskIdentifiers(text)
    if (!masked.replaceAll('【信息已隐藏】', '').trim()) continue
    result.push({ token, text: masked, stage, time: row.time, choice: decisions[token] ?? 'auto' })
  }
  return result
}

function addReply(stats: StyleStats, text: string, firstReply?: StageStats) {
  stats.count++
  stats.chars += Array.from(text).length
  if (/您/.test(text)) stats.formal++
  if (/\p{Extended_Pictographic}|\[[^\]]{1,5}\]/u.test(text)) stats.emoji++
  if (/[呢呀哈哦啦]/.test(text)) stats.friendly++
  if (text.includes('\n')) stats.paragraph++
  if (firstReply) firstReply.count++
  const actions = {
    question: /[？?]|吗$|呢$/.test(text),
    invite: /方便.{0,6}(来|到院)|预约|约个时间/.test(text),
    reassure: /理解|顾虑|担心|别着急/.test(text),
    follow: /上次|之前提到|再确认|跟进|复查/.test(text)
  }
  for (const key of Object.keys(actions) as (keyof typeof actions)[]) {
    if (!actions[key]) continue
    stats[key]++
    if (firstReply) firstReply[key]++
  }
}

export function addSample(stats:Sample|undefined, row:LearningSample): Sample {
  stats ??= emptyStats()
  stats.byStage ??= {}
  addReply(stats, row.text, row.stage ? stats.byStage[row.stage] ??= stageStats() : undefined)
  if (row.choice === 'prefer') addReply(stats.preferred ??= emptyStats(),row.text)
  return stats
}

export function countStyle(rows: TextMessage[], key = '', previous?: Sample, updateStage = true): Sample {
  const stats = emptyStats()
  const preferred = emptyStats()
  const byStage: Record<string, StageStats> = {}
  const seen = new Set<string>()
  const decisions: Decisions = {}
  for (const sample of sentSamples(key, rows, previous?.decisions)) {
    const { token, choice, text, stage } = sample
    if (choice !== 'auto') decisions[token] = choice
    if (choice === 'ignore') continue
    if (choice === 'prefer') addReply(preferred, text)
    if (seen.has(text)) continue
    seen.add(text)
    addReply(stats, text, stage ? byStage[stage] ??= stageStats() : undefined)
  }
  return {
    ...stats, last: previous?.last,
    byStage: updateStage ? byStage : previous?.byStage,
    pendingStage: updateStage ? undefined : byStage,
    preferred: preferred.count ? preferred : undefined,
    decisions: Object.keys(decisions).length ? decisions : undefined
  }
}

export function aggregate(samples: Record<string, Sample>) {
  const stats = emptyStats()
  const preferred = emptyStats()
  const byStage: Record<string, StageStats> = {}
  let sampled = 0
  for (const sample of Object.values(samples)) {
    if (sample.count) sampled++
    for (const key of Object.keys(stats) as (keyof StyleStats)[]) {
      stats[key] += sample[key]
      preferred[key] += sample.preferred?.[key] ?? 0
    }
    for (const [stage, counts] of Object.entries(sample.byStage || {})) {
      const total = byStage[stage] ??= stageStats()
      for (const key of Object.keys(total) as (keyof StageStats)[]) total[key] += counts[key]
    }
  }
  return { stats, preferred, byStage, sampled }
}
