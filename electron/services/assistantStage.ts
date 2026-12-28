import { isStage, type ConsultationStage } from '../../shared/clinic'
import type { TextMessage } from './assistantContextService'

export const priceQuestion = /多少钱|价格|费用|价位|报价|优惠|折扣|收费|预算|贵不贵|怎么收|花多少|多少元|多少费用|价钱|要多少钱|大概要花/

export const stageGuidance: Record<ConsultationStage, string> = {
  初次咨询: '简短接待，先回应已提出的问题，允许对方自己决定要了解什么。',
  了解需求: '已有信息不重复问。确有必要时只确认一个与对方目标相关的问题。',
  术式咨询: '按院内资料解释对方关心的术式区别。个人适用性留给医生评估。',
  费用咨询: '先回应费用范围和条件。只允许使用 allowedPrice，没有有效金额时说明还需核实。',
  顾虑解答: '先理解当下顾虑，再给有依据的解释或核实途径。不淡化风险，不催预约。',
  意向确认: '尊重对方的节奏，先确认对方希望了解的下一步，不能把意向写成预约。',
  预约咨询: '按院方流程说明预约方式，了解方便的时间。没有确认结果不能声称预约成功。',
  已预约: '核对既有安排与待办，不重复邀约，不推测日期、医生或预约结果。',
  检查安排: '依据院内流程回应检查相关问题，不预设已经做过检查。',
  已检查: '关注对方希望核实的问题，个人报告请医生说明，不能判断是否适合手术。',
  术前准备: '以院方已核实的术前流程为依据，个体化要求请医护人员确认。',
  术后服务: '优先回应当前情况，避免营销和用药指导。需要时协助联系医护人员。',
  复查安排: '围绕复查时间与流程核实安排，不推断恢复情况或编造预约。',
  暂停跟进: '尊重对方的拒绝，只简短确认或回应其主动提出的问题，不追问、不邀约、不安排主动跟进。'
}

const stop = /(?:别|不必|不要|不用|不想|停止|谢绝)(?:再|继续|被|给我|主动|你们|发消息){0,3}(?:联系|打扰|跟进|发消息|发了|再发|打电话|推送)|请勿打扰|不想被打扰|不要再发/
const resume = /(?:可以|麻烦|请|希望)(?:你们|您|你)?(?:以后|再|继续|重新|主动|随时)?(?:联系我|给我打电话|跟进|提醒我)/
const inquiry = /如果|假如|想了解|打算|假设|要是|还没|没有做|没做过|没检查|没预约|完了吗|好了没|是否已/
const spokenStage: [RegExp, ConsultationStage][] = [
  [/取消.{0,4}预约|预约.{0,4}取消|(?:暂时|先)?不(?:想|打算)?预约|再考虑|暂时不做|没约好/, '了解需求'],
  [/担心|害怕|风险|后遗症|焦虑|有点怕|会不会疼/, '顾虑解答'],
  [priceQuestion, '费用咨询'],
  [/约时间|预约|到院|周末可以去|约个|挂号/, '预约咨询'],
  [/检查|验光|查眼睛/, '检查安排'],
  [/想做手术|决定做|准备做|打算做|有意向|想摘镜|想去看看/, '意向确认'],
  [/全飞秒|半飞秒|晶体|术式|激光|icl|术后|手术后|哪种手术|手术方式|手术种类|做哪个|做哪种|手术.{0,8}(区别|对比|怎么选|比较|选哪个)/i, '术式咨询'],
  [/能不能做|能做吗|适合做吗|近视|散光|度数|[0-9]度|配镜|戴眼镜/, '了解需求'],
  [/^(?:你好|您好|在吗|在不在|请问在吗)[呀哈吗？?！!。～~]*$/, '初次咨询']
]

// 只把明确的已发生表述当作进度。提问、否定和假设不能直接确认预约、手术或检查。
function detect(text: string): ConsultationStage | undefined {
  if (stop.test(text)) return '暂停跟进'
  if (/复查|复诊/.test(text) && !inquiry.test(text)) return '复查安排'
  if (!inquiry.test(text)) {
    if (/我(?:已|刚|昨天|前天|上周|上个月|今天|之前|去年|才|已经){0,3}做(?:完|了|过)(?:近视|激光|矫正|全飞秒|半飞秒|晶体|手术)|手术做完了|(?:术后|手术后)(?:第|已|今天|刚|[0-9一二三四五六七八九十])|做完手术了/.test(text)) return '术后服务'
    if (/术前准备|手术前|明天手术|[下本]周.{0,2}手术/.test(text)) return '术前准备'
    if (/(?:已经?|刚)(?:做了|做完|做过)?检查|检查完了|检查报告出来|拿到.{0,4}报告|做过检查了/.test(text)) return '已检查'
    if (!/没|取消|能否|是否|了吗|[吗么?？]$/.test(text) && /预约好了|已(?:经)?预约|约好了|已约好|预约成功/.test(text)) return '已预约'
  }
  return spokenStage.find(([pattern]) => pattern.test(text))?.[1]
}

export type StageState = { previous?: string; locked?: boolean; optOut?: boolean; suggested?: string }

export function assessStage(messages: TextMessage[], state: StageState = {}) {
  const previous = isStage(state.previous) ? state.previous : undefined
  const locked = !!(state.locked && previous)
  let optOut = !!state.optOut
  let stage = previous
  const changes: { stage: ConsultationStage; row: TextMessage }[] = []
  for (const row of messages) {
    if (row.speaker !== '对方') continue
    const text = row.text.normalize('NFKC').replace(/\s+/g, '')
    const detected = detect(text)
    if (detected === '暂停跟进') optOut = true
    else if (resume.test(text) && !/不可以|不希望|不要|请勿|不能/.test(text)) {
      optOut = false
      if (stage === '暂停跟进') {
        stage = '了解需求'
        changes.push({ stage, row })
      }
    }
    if (!detected || detected === stage || (detected === '初次咨询' && stage)) continue
    if (stage === '暂停跟进' && detected !== '暂停跟进') continue
    stage = detected
    changes.push({ stage, row })
  }
  const guess = stage || (isStage(state.suggested) && !['已预约', '已检查', '术后服务'].includes(state.suggested)
    ? state.suggested : '了解需求')
  const selected = locked ? previous! : guess
  const effective: ConsultationStage = optOut ? '暂停跟进' : selected
  return { stage: effective, stored: selected, locked: locked && selected === effective, changes, optOut }
}

export const inferStage = (messages: TextMessage[]) => assessStage(messages).stage
