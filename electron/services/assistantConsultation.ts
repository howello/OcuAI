import type { ClinicSettings, ConsultationStage, KnowledgeItem } from '../../shared/clinic'
import { comparePosition, type TextMessage } from './assistantContextService'
import type { MemoryRecord } from './assistantMemory'
import { AssistantError } from './assistantStreamService'
import { recallContext, selectKnowledge, type RecallProfile } from './assistantRecall'
import { containsIdentifier } from '../../shared/assistantPrivacy'
import { assessStage, priceQuestion, stageGuidance, type StageState } from './assistantStage'

export function day(now: Date) {
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
}

export const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
const money = /(?:[¥￥]|人民币)\d+(?:\.\d+)?[万千百]?|\d+(?:\.\d+)?(?:[万千百]?(?:块钱?|元|rmb)|万|千)|[零〇一二两三四五六七八九十百千万]+(?:元|块|万|千)/gi

export function amounts(text: string, checkingReply = false) {
  const normalized = normalize(text).replace(/(\d),(?=\d{3}(?!\d))/g, '$1')
  const values: string[] = []
  const rest = normalized.replace(money, amount => { values.push(amount); return ' ' })
  if (checkingReply || values.length || priceQuestion.test(text) || /^(?:大概|大约|只要|约)?\d{4,7}(?:左右|起)?$/.test(normalized)) {
    values.push(...(rest.match(/(?<!\d)\d{4,7}(?:\.\d+)?(?!\d|度|年)/g) || []))
  }
  const implied = /(?:价格|价钱|费用|原价|现价|报价|收费|合计|总价|只要|一共)(?:是|为|:)?(\d{1,3}(?:\.\d+)?)(?![\d度天年月日时分])/g
  for (const match of rest.matchAll(implied)) values.push(match[1])
  return values
}

export function withoutPrices(text: string) {
  return text.normalize('NFKC')
    .replace(/(\d),(?=\d{3}(?!\d))/g, '$1')
    .replace(/(?:[¥￥]?\d+(?:\.\d+)?\s*(?:千|万|元)?\s*[-—~～到至]\s*[¥￥]?\d+(?:\.\d+)?\s*(?:千|万)?(?:元|块钱?)?)(?![\d度天年日时分])/g,
      (value, _offset, full) => /元|块|¥|￥|千|万/.test(value) || priceQuestion.test(full) ? '需核实' : value)
    .replace(money, '需核实')
    .replace(/(?:价格|报价|活动价|收费|费用|原价|现价|优惠价)\s*[:为是]?\s*\d+(?:\.\d+)?(?![\d度年月日])/g, '价格需核实')
    .replace(/免费|免单|[零一二三四五六七八九十两\d]+折/g, '需核实')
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
    fields: record.fields, previous: record.fields?.stage, locked: record.locked?.includes('stage'), optOut: record.optOut,
    updates: record.fields?.stage ? messages.filter(m => comparePosition(m, record.through) > 0) : messages
  } : undefined)
}

export function consultation(settings: ClinicSettings, messages: TextMessage[], _now = new Date(), _previous?: PreviousQuote[],
  context?: StageState & { updates: TextMessage[]; fields?: RecallProfile }) {
  const { knowledge, stats, preferences } = settings
  const recent = messages.slice(-20)
  const contextQuery = recallContext(recent, context?.fields)
  const incoming = contextQuery.rows
  const question = normalize(incoming.map(m => m.text).join(' '))
  const { stage, locked: stageLocked } = assessStage(context?.updates ?? recent, context)
  const ordinary = knowledge.filter(k => k.kind !== '价格' && k.kind !== '常用话术' && k.kind !== '优秀案例')
  const selected = selectKnowledge(ordinary, contextQuery)
  const docs = (policy: boolean) => selected.filter(k => (k.kind === '医院规范') === policy)
    .map(k => ({ title: withoutPrices(k.title), body: withoutPrices(k.body).slice(0, 1000) }))
  const warning = /剧痛|疼得厉害|突然看不清|视力骤降|突然失明|越来越模糊|视力突然下降/.test(question)
    ? '可能需要紧急处理，请先联系医护人员并提示及时就医。' : undefined
  const examples = warning || stage === '暂停跟进' ? []
    : examplesFor(knowledge.filter(k => k.kind === '优秀案例'), stage, incoming)
  return {
    stage, warning, stageLocked,
    input: {
      hospitalPolicy: docs(true), knowledge: docs(false),
      style: { tone: preferences.tone, habits: preferences.habits, avoid: preferences.avoid,
        learned: settings.learnedStyle ? { habits: settings.learnedStyle.habits, stages: settings.learnedStyle.stages } : undefined,
        preferred: settings.preferred.count ? { ...settings.preferred, unit: '本人主动精选的已发消息特征计数' } : undefined,
        byStage: settings.byStage,
        observed: stats.count ? { ...stats, unit: '个人已发送消息的各项计数，允许参考，禁止透露统计信息' } : undefined },
      examples, stage, stageGuidance: stageGuidance[stage],
      directive: warning || (stage === '暂停跟进' ? '尊重拒绝，不邀约。' : '')
    }
  }
}

export function checkChoices(choices: string[], policy: ReturnType<typeof consultation>) {
  for (const [index,text] of choices.entries()) {
    if (containsIdentifier(text)) throw new AssistantError('回复中含疑似个人信息或隐藏标记，请核对后重新生成。')
    const compact = normalize(text)
    // 个别候选含金额时改用沟通句，其他候选照常可用。完整报价只从独立话术入口选取。
    if (amounts(compact,true).length || /[¥￥]|人民币|\d+(?:\.\d+)?[wWkK](?![a-z])/i.test(compact)) {
      choices[index] = policy.warning || (policy.stage === '暂停跟进' ? '好的，了解您的意思了。' :
        ['您想了解的是哪一项费用呢？', '我先帮您核对一下费用和包含的项目。', '您更关心总费用，还是具体项目的收费明细呢？'][index % 3])
      continue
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
