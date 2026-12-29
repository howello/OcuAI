import type { KnowledgeItem } from '../../shared/clinic'
import type { Message } from './chatService'
import { conversationRows, lastIncoming, textMessages, type TextMessage } from './assistantContextService'
import { recallContext, selectKnowledge } from './assistantRecall'
import { inferStage } from './assistantStage'
import { containsIdentifier } from '../../shared/assistantPrivacy'

const groups: [RegExp, string][] = [
  [/位置|地址|在哪|怎么走|路线|停车|地铁/, '交通位置'], [/医院介绍|医院情况|医院怎么样/,'医院介绍'],
  [/军校|征兵|参军/, '征兵与军校咨询'], [/医生|大夫|主刀/, '医生团队'],
  [/金额|价格|多少钱|费用|价位|优惠|报价/, '费用咨询'], [/区别|对比|怎么选|做哪个/, '术式比较'],
  [/预约|挂号|约时间/, '预约安排'], [/复查|复诊/, '复查安排'], [/风险|安全|后遗症/, '风险顾虑'],
  [/手术条件|能不能做|能做吗/, '术前评估'], [/恢复|上班/, '恢复与工作安排']
]
export function subject(rows: TextMessage[], articles: KnowledgeItem[]) {
  const hit = selectKnowledge(articles, recallContext(rows))[0]
  if (hit && !containsIdentifier(hit.title)) return hit.title
  const text = rows.map(row => row.text).join('')
  const name = groups.find(([pattern]) => pattern.test(text))?.[1] || inferStage(rows)
  const procedure = text.match(/全飞秒|半飞秒|晶体|icl|smart/i)?.[0].toUpperCase()
  return procedure ? procedure + ' · ' + name : name
}

export type Round = { tokens: string[]; questions: TextMessage[]; replies: TextMessage[] }

// 连续提问和分段回复各自归在同一轮，媒体只参与判断边界。
export function turns(messages: Message[], session: string) {
  const rounds: Round[] = []
  let current: Round | undefined
  let answered = false
  for (const raw of conversationRows(messages, session).reverse()) {
    const row = textMessages([raw], session, Infinity)[0]
    if (raw.isSend === 1) {
      if (current && row && (!answered || current.replies.length)) current.replies.push(row)
      if (current) answered = true
      continue
    }
    if (answered) current = undefined
    answered = false
    const incoming = lastIncoming([raw], session)
    if (!row || !incoming) continue
    if (!current) {
      current = { tokens: [], questions: [], replies: [] }
      rounds.push(current)
    }
    current.questions.push(row)
    current.tokens.push(incoming.token)
  }
  return rounds
}
