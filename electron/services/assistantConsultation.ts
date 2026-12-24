import type { ClinicSettings, ConsultationStage, KnowledgeItem, PriceNotice } from '../../shared/clinic'
import { comparePosition, type TextMessage } from './assistantContextService'
import type { MemoryRecord } from './assistantMemory'
import { AssistantError } from './assistantStreamService'
import { containsIdentifier } from '../../shared/assistantPrivacy'
import { assessStage, priceQuestion, stageGuidance, type StageState } from './assistantStage'

export function day(now: Date) {
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
}

export const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
const money = /(?:[¥￥]|人民币)\d+(?:\.\d+)?[万千百]?|\d+(?:\.\d+)?(?:[万千百]?(?:块钱?|元|rmb)|万|千)|[零〇一二两三四五六七八九十百千万]+(?:元|块|万|千)/gi

function amounts(text: string, checkingReply = false) {
  const normalized = normalize(text).replace(/(\d),(?=\d{3}(?!\d))/g, '$1')
  const values: string[] = []
  const rest = normalized.replace(money, amount => { values.push(amount); return ' ' })
  if (checkingReply || values.length || priceQuestion.test(text) || /^(?:大概|大约|只要|约)?\d{4,7}(?:左右|起)?$/.test(normalized)) {
    values.push(...(rest.match(/(?<!\d)\d{4,7}(?:\.\d+)?(?!\d|度|年)/g) || []))
  }
  return values
}

function amountValue(value: string) {
  const raw = value.replaceAll(',', '').match(/\d+(?:\.\d+)?/)?.[0]
  return raw ? Number(raw) * (value.includes('万') ? 10000 : value.includes('千') ? 1000 : value.includes('百') ? 100 : 1) : NaN
}

export function score(item: KnowledgeItem, question: string) {
  const terms = [item.title, ...item.keywords.split(/[，,、\s;；]+/)].map(normalize).filter(term => term.length >= 2)
  return terms.reduce((total, term) => total + (question.includes(term) ? term.length : 0), 0)
}

// 本机按场景词和问题中的连续字对检索。仅阶段相同不足以推荐案例。
function exampleScore(item: KnowledgeItem, incoming: string[]) {
  const compact = (text: string) => normalize(text).replace(/[\p{P}\p{S}]/gu, '')
  const question = compact(item.example?.question || '')
  const pairs = new Set<string>()
  for (let i = 1; i < question.length; i++) pairs.add(question.slice(i - 1, i + 1))
  return Math.max(0, ...incoming.map((line, i) => {
    const text = compact(line)
    const overlap = [...pairs].filter(pair => text.includes(pair)).length
    const similar = question.length >= 2 && text.includes(question) ? question.length
      : overlap >= 2 && overlap >= pairs.size * .35 ? overlap : 0
    return (score(item, line) + similar) * (i === incoming.length - 1 ? 3 : 1)
  }))
}

function examplesFor(items: KnowledgeItem[], stage: ConsultationStage, incoming: TextMessage[]) {
  const lines = incoming.map(row => normalize(row.text))
  return items.filter(k => !k.example?.stage || k.example.stage === stage)
    .map(k => ({ k, rank: exampleScore(k, lines) }))
    .filter(entry => entry.rank > 0)
    .sort((a, b) => Number(!!b.k.example?.stage) - Number(!!a.k.example?.stage) || b.rank - a.rank)
    .slice(0, 2)
    // 问题与示范回复留在本机，不把其他人的完整问答拼进模型请求。
    .map(({ k }) => ({
      title: k.title, body: k.body.slice(0, 1000), conditions: k.example?.conditions,
      followUp: k.example?.followUp, invitation: k.example?.invitation
    }))
}

export type PreviousQuote = { amount: string; date: string }

// 金额来自本人已发消息。与档案一起保存用于本机核对，不以模型推断的金额为依据。
export function collectQuotes(messages: TextMessage[], previous: PreviousQuote[] = []) {
  const result = new Map(previous.map(q => [q.amount, q]))
  for (const row of messages) {
    if (row.speaker !== '我') continue
    for (const amount of amounts(row.text)) {
      result.delete(amount)
      result.set(amount, { amount, date: day(new Date(row.time * 1000)) })
    }
  }
  return [...result.values()].slice(-20)
}

export function consultationWithRecord(settings: ClinicSettings, messages: TextMessage[], record?: MemoryRecord | null, now = new Date()) {
  return consultation(settings, messages, now, record?.quotes, record ? {
    previous: record.fields?.stage, locked: record.locked?.includes('stage'), optOut: record.optOut,
    updates: record.fields?.stage ? messages.filter(m => comparePosition(m, record.through) > 0) : messages
  } : undefined)
}

export function consultation(settings: ClinicSettings, messages: TextMessage[], now = new Date(), previous?: PreviousQuote[],
  context?: StageState & { updates: TextMessage[] }) {
  const { knowledge, stats, preferences } = settings
  const recent = messages.slice(-20)
  const incoming = recent.filter(m => m.speaker === '对方').slice(-4)
  const latest = incoming.at(-1)?.text || ''
  const question = normalize(incoming.map(m => m.text).join(' '))
  const { stage, locked: stageLocked } = assessStage(context?.updates ?? recent, context)
  const firstReply = settings.byStage[stage]
  const today = day(now)
  const valid = (k: KnowledgeItem) => k.approved && (!k.start || k.start <= today) && (!k.end || k.end >= today)
  const items = knowledge.filter(k => k.approved && k.kind !== '常用话术').map(k => ({ k, rank: score(k, question) + score(k, normalize(latest)) * 2 }))
    .sort((a, b) => b.rank - a.rank)
  const applies = (k: KnowledgeItem) => !k.branch || question.includes(normalize(k.branch))
  const selected = items.filter(({ k, rank }) => valid(k) && applies(k) && k.kind !== '价格' && k.kind !== '优秀案例' && (rank || k.kind === '医院规范'))
  const docs = (kind: 'policy' | 'knowledge') => selected.filter(({ k }) =>
    (k.kind === '医院规范' ? 'policy' : 'knowledge') === kind)
    .slice(0, kind === 'knowledge' ? 5 : 2).map(({ k }) => ({ title: k.title, branch: k.branch, body: k.body.slice(0, 1000) }))
  const prices = items.filter(({ k, rank }) => k.kind === '价格' && rank > 0).map(({ k }) => k)
  const active = prices.filter(valid)
  const applicable = active.filter(applies)
  const quoted = collectQuotes(messages, previous)
  const item = applicable.length === 1 ? applicable[0] : undefined
  const asksPrice = priceQuestion.test(question)
  const conflict = item && quoted.filter(q => amountValue(q.amount) !== Number(item.amount)).at(-1)
  const quote = conflict ?? quoted.at(-1)
  const allowedPrice = asksPrice && item && !conflict
    ? { title: item.title, amount: item.amount, branch: item.branch, conditions: item.body.slice(0, 500) } : null
  let price: PriceNotice | undefined
  if ((asksPrice || quote && prices.length) && !allowedPrice && (asksPrice || conflict || !item)) {
    const current = item || applicable[0] || active[0] || prices[0]
    price = {
      reason: conflict ? '历史报价与现行资料不一致' : applicable.length > 1 ? '多条报价匹配，请核对项目' :
        active.length ? '需核实适用院区' : prices.length ? '报价未生效或已过期' : '未找到有效价格',
      history: quote ? quote.amount + ' · ' + quote.date : '暂无可核实记录',
      current: current ? current.title + ' ' + current.amount + ' 元' + (current.branch ? ' · ' + current.branch : '')
        + (current.end ? ' · 至 ' + current.end : '') : '暂无匹配资料'
    }
  }
  const warning = /剧痛|疼得厉害|突然看不清|视力骤降|突然失明|越来越模糊|视力突然下降/.test(question)
    ? '可能需要紧急处理，请先联系医护人员并提示及时就医。' : undefined
  const examples = warning || stage === '暂停跟进' || price ? []
    : examplesFor(knowledge.filter(k => k.kind === '优秀案例' && valid(k) && applies(k)), stage, incoming)
  return {
    stage, price, warning, stageLocked,
    input: {
      hospitalPolicy: docs('policy'), knowledge: docs('knowledge'), allowedPrice,
      style: { tone: preferences.tone, habits: preferences.habits, avoid: preferences.avoid,
        preferred: settings.preferred.count ? { ...settings.preferred, unit: '本人主动精选的已发消息特征计数' } : undefined,
        sameStage: firstReply?.count >= 3 ? { ...firstReply, unit: '本阶段首句回应计数，仅参考追问、邀约、安抚和跟进的节奏' } : undefined,
        observed: stats.count ? { ...stats, unit: '个人已发送消息的各项计数，允许参考，禁止透露统计信息' } : undefined },
      examples, stage, stageGuidance: stageGuidance[stage],
      directive: warning || (stage === '暂停跟进' ? '尊重拒绝，不邀约。' : price ? '本次不提供具体金额，先核实。' : '')
    }
  }
}

export function checkChoices(choices: string[], policy: ReturnType<typeof consultation>) {
  const allowed = policy.input.allowedPrice
  for (const text of choices) {
    if (containsIdentifier(text)) throw new AssistantError('回复中含疑似个人信息或隐藏标记，请核对后重新生成。')
    const compact = normalize(text)
    const quoted = amounts(compact, true)
    if (quoted.some(value => !allowed || amountValue(value) !== Number(allowed.amount)) ||
      /[零一二三四五六七八九十两\d]+折/.test(compact) || (/免费/.test(compact) && Number(allowed?.amount) !== 0) ||
      (!allowed && /¥|￥|人民币/.test(compact))) {
      throw new AssistantError('回复含未核实的价格，已拦截。请核对院内资料后重试。')
    }
    if (/零风险|0风险|绝对安全|百分百安全|100%安全|完全没有风险|肯定能做|一定能做|保证.{0,8}(恢复|视力|效果|成功)|[你您].{0,6}(适合做|可以直接做|确诊)|建议[你您](做|选择)(全飞秒|半飞秒|icl)|停药|加大剂量|预约成功|已(经)?(帮|为)?[你您]?约好/.test(compact)) {
      throw new AssistantError('回复含未经核实的医疗或业务承诺，请人工核对。')
    }
    const outreach = compact.replace(/(?:不再|不会再|不主动|停止)(?:主动)?(?:给|跟)?[你您]?(?:联系|跟进|打电话|发信息)/g, '')
    if ((policy.stage === '暂停跟进' || policy.warning) &&
      /预约|邀约|活动|优惠|名额|(?:再|稍后|明天|下次|回头)(?:跟|给|和)?[你您]?(?:联系|打电话|跟进|发信息)|方便.{0,5}(?:来|到院)/.test(outreach)) {
      throw new AssistantError('当前场景不适合邀约，请人工跟进。')
    }
    if (policy.warning && !/立即|尽快|及时|急诊/.test(compact)) {
      throw new AssistantError('请优先联系医护人员并提示及时就医。')
    }
  }
}
