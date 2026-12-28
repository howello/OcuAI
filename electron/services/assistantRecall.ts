import type { KnowledgeItem, SummaryFields } from '../../shared/clinic'
import type { TextMessage } from './assistantContextService'

export const compact = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')
const generic = /^(医生吗|手术|近视|眼睛|价格|价位|多少钱|费用|报价|价钱|收费|预算|手术费|问题|怎么|可以|多少|咨询|请问|医院|有什么|有什么区别|区别|比较|对比|需要|一下|介绍|流程|注意事项|常见问答|相关|说明|安排|能不能|做手术|治疗|什么|时间|怎么选)$/
const surgery = /做哪个|做哪种|术式|手术|全飞|半飞|激光|晶体|icl|smile|摘镜/
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const informative = (term: string) => term.length >= 2 && !generic.test(term)

function pairs(value: string) {
  const result = new Set<string>()
  for (let i = 1; i < value.length; i++) result.add(value.slice(i - 1, i + 1))
  return result
}

function dice(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0
  let overlap = 0
  for (const word of b) if (a.has(word)) overlap++
  return overlap >= 2 ? 2 * overlap / (a.size + b.size) : 0
}

function titleTerms(title: string) {
  const whole = compact(title)
  const tokens = Array.from(segmenter.segment(title), part => compact(part.segment))
  const stem = whole.replace(/(?:价格表?|费用|收费|报价|手术费|项目|构成|介绍|说明|流程|团队介绍|多少钱|手术方式)$/, '')
  return [...new Set([whole, stem, ...tokens])].filter(informative)
}

function prepareFields(item: KnowledgeItem) {
  return {
    title: titleTerms(item.title),
    aliases: (item.aliases || '').split(/[,，]/).map(compact).filter(Boolean),
    questions: (item.questions || '').split(/\r?\n/).map(q => pairs(compact(q))),
    keywords: item.keywords.split(/[，,、\s;；]+/).map(compact).filter(informative),
    body: compact(item.body)
  }
}

// 统计一批主题时复用同一份只读资料快照的分词结果。
const prepared = new WeakMap<KnowledgeItem, ReturnType<typeof prepareFields>>()
function prepare(item: KnowledgeItem) {
  const cached = prepared.get(item)
  if (cached) return cached
  const value = prepareFields(item)
  prepared.set(item, value)
  return value
}

function line(text: string, index: number, weight: number) {
  const value = compact(text.slice(-300))
  const core = value.replace(/^(?:请问|想问下|我想了解|我想问|你好|想了解)/,'').replace(/(?:是怎么回事|是什么|怎么办|怎么样|有哪些|吗|呢|呀|啊)$/, '')
  return { value, core, index, weight, pairs: pairs(value) }
}

export type RecallProfile = Pick<SummaryFields, 'needs' | 'concerns' | 'preference'>

// 连续提问可补全省略的主语，完整的新问题优先，不把客服自己说的话拼入问句。
export function recallContext(messages: TextMessage[], fields?: RecallProfile) {
  const rows = messages.slice(-20).filter(m => m.speaker === '对方').slice(-4)
  const lines = rows.map((row, index) => line(row.text, index, index === rows.length - 1 ? 3 : 1))
  const latest = lines.at(-1)?.value || ''
  const brief = !/全飞秒|半飞秒|晶体|icl|医生|主刀|预约|军校|复查|发票|天气|时间|几点/.test(latest) && (latest.length <= 4 || /^(那|这个|那个|这种|它|还有|大概|一般)?(呢|多少钱|价格|费用|怎么收费|多久|什么区别|怎么办|可以吗|有啥区别|怎么样)/.test(latest))
  const end = messages.lastIndexOf(rows.at(-1)!)
  const adjacent = end > 0 && messages[end - 1].speaker === '对方' && rows.length > 1
  const lastPair = adjacent ? rows.slice(-2).map(row => row.text.slice(0, 300)).join('') : ''
  if (lastPair && (brief || rows.at(-2)!.text.trim().length <= 1)) lines.push(line(lastPair, rows.length - 1, 2))
  if (fields && latest && brief && !/^(你好|您好|谢谢|再见|在吗|好|哦|嗯)$/.test(latest)) {
    for (const value of [fields.needs, fields.concerns, fields.preference]) {
      if (value) lines.push(line(value, -1, .35))
    }
  }
  return { latest, lines, rows, lastPair, brief }
}

export function rankKnowledge(items: KnowledgeItem[], context: ReturnType<typeof recallContext>) {
  const ranked = items.map(k => {
    const terms = prepare(k)
    let rank = 0, recent = -1, length = 0
    for (const q of context.lines) {
      if (!context.brief && q.index !== context.rows.length - 1) continue
      const named = q.value.match(/全飞秒|半飞秒|晶体|icl|smart/g)
      if (named && /全飞秒|半飞秒|晶体|icl|smart/i.test(k.title) &&
        !named.some(t => compact(k.title).includes(t) || terms.aliases.includes(t))) continue
      const match = (term: string) => q.value.includes(term) &&
        (informative(term) || (term.length === 1 ? q.value === term : surgery.test(q.value)))
      const exact = [...terms.title, ...terms.aliases].filter(match)
      const keywords = terms.keywords.filter(match)
      const specificity = Math.max(0, ...exact.map(t => t.length), ...keywords.map(t => t.length))
      const similarity = Math.max(0, ...terms.questions.map(b => dice(q.pairs, b)))
      const direct = exact.length ? 3 : 0
      const similar = similarity >= .46 ? 2.5 * similarity : 0
      const keyword = keywords.some(t => !exact.includes(t)) ? 1.5 : 0
      const fallback = !direct && !similar && !keyword && q.core.length >= 4 &&
        informative(q.core) && terms.body.includes(q.core)
      const total = q.weight * (direct + similar + keyword + (fallback ? .5 : 0))
      if (total > rank || (total === rank && q.index > recent)) {
        rank = total
        recent = q.index
        length = specificity
      }
    }
    return { k, rank, recent, length }
  })
  return ranked.filter(r => r.rank > 0)
    .sort((a, b) => b.rank - a.rank || b.recent - a.recent || b.length - a.length || a.k.id.localeCompare(b.k.id))
}

export function selectKnowledge(items: KnowledgeItem[], context: ReturnType<typeof recallContext>) {
  const ranked = rankKnowledge(items, context)
  const selected: KnowledgeItem[] = []
  let policies = 0
  for (const { k } of ranked) {
    if (k.kind === '医院规范' && ++policies > 2) continue
    selected.push(k)
    if (selected.length === 5) break
  }
  return selected
}

// 价格需要当前问题明确命中项目。正文、通用问价词、档案和相似度均不能单独放行。
export function priceMatches(k: KnowledgeItem, context: ReturnType<typeof recallContext>) {
  const terms = prepare(k)
  const name = compact(k.title).replace(/(?:手术)?(?:价格表?|费用|报价|收费|价位|多少钱|手术费)$/, '')
  const target = context.latest
  const noProject = /^(?:那|这个|大概|一般|请问|需要|大约|要|得|得花|要花)*(?:多少钱|价格|价位|费用|怎么收费|怎么收|收费|多少费用|预算|报价|贵不贵)(?:呢|呀|啊|多少|是多少|吗)*$/.test(target)
  if (noProject && !context.lastPair) return false
  const text = noProject ? compact(context.lastPair) : target
  const project = /全飞秒|半飞秒|晶体|icl|smart|表层激光|全激光|飞秒激光|smile/g
  const projects = [...new Set(text.match(project) || [])]
  if (projects.length > 1) return false
  const named: string[] = name.match(project) || []
  const unique = [...new Set(projects)]
  if (named.length && unique.length && !unique.every(p => named.includes(p))) return false
  const names = [name, ...terms.aliases, ...terms.keywords].filter(t =>
    informative(t) && !/^(?:要花|需要|大概|一般|双眼|单眼|检查|费用|价钱|价格|手术|激光|优惠|活动|折扣|收费|怎么收|贵不贵|花多少|大概要花多少|多少钱|多少元|手术多少钱)$/.test(t))
  if (projects.length && !projects.some(p => names.some(n => n.includes(p)))) return false
  return names.some(term => text.includes(term))
}
