import { randomUUID } from 'node:crypto'
import { knowledgeKinds, isStage, type KnowledgeItem, type QuoteConflict } from '../../shared/clinic'
import { knowledgeView, pricePattern, variablePrice, questionFields, type StoredKnowledge } from '../../shared/assistantKnowledge'
import { containsPrivateMaterial } from '../../shared/assistantPrivacy'
import { amounts, withoutPrices, normalize } from './assistantConsultation'

function string(value: unknown, limit: number) {
  if (typeof value !== 'string' || value.length > limit) throw new Error('Invalid value')
  return value.trim()
}

export function validateKnowledge(item: KnowledgeItem, previous?: KnowledgeItem): KnowledgeItem {
  const title = string(item.title, 90), body = string(item.body, 3000)
  const amount = item.kind === '价格' ? string(item.amount, 10) : ''
  if (!title || !body || !knowledgeKinds.includes(item.kind)
    || (item.kind === '价格' && (!pricePattern.test(amount) || Number(amount) <= 0 || variablePrice(title + ' ' + body)))) throw new Error('Invalid knowledge')
  let example: KnowledgeItem['example']
  if (item.kind === '优秀案例') {
    const ref = item.example
    if (!ref || (ref.stage !== '' && !isStage(ref.stage))) throw new Error('Invalid example stage')
    example = {
      stage: ref.stage, question: string(ref.question, 300), reply: string(ref.reply, 600),
      followUp: string(ref.followUp, 200), invitation: string(ref.invitation, 200), conditions: string(ref.conditions, 300)
    }
    if (!example.question || !example.reply) throw new Error('Incomplete example')
  }
  const stage = item.kind === '常用话术' ? item.stage ?? '' : undefined
  if (stage !== undefined && stage !== '' && !isStage(stage)) throw new Error('Invalid stage')
  const result = {
    ...(previous?.origin ? { origin: previous.origin, topic: previous.topic, uses: previous.uses, generatedAt: previous.generatedAt } : {}),
    example, stage, id: previous?.id || randomUUID(), title, body, kind: item.kind, amount,
    keywords: string(item.keywords, 180), ...questionFields(item), start: '', end: '',
    approved: true, version: (previous?.version || 0) + 1
  }
  if ([title, body, result.keywords, ...Object.values(example || {})].some(containsPrivateMaterial)) {
    throw new Error('Remove identifiers')
  }
  return result
}


export type Library = { knowledge: KnowledgeItem[]; conflicts: QuoteConflict[] }
export type Merge = (item: KnowledgeItem, candidates: KnowledgeItem[]) => Promise<{ index: number; body: string }>
type Fields = Pick<KnowledgeItem,'keywords'|'questions'|'aliases'>
const split = /[,，;；、\s|]+/
const canonical = (s: string) => normalize(s).replace(/[\p{P}\s]/gu,'')
const union = (a: string, b: string, sep: RegExp, join: string, length: number, count = 100, size = 180) => {
  const used = new Set(a.split(sep).map(normalize).filter(Boolean))
  let result = a
  for (const value of b.split(sep).map(word=>word.trim())) {
    if (!value || value.length>size || used.has(normalize(value)) || containsPrivateMaterial(value)) continue
    const next = result ? result + join + value : value
    if (used.size>=count || next.length>length) continue
    used.add(normalize(value))
    result = next
  }
  return result
}

export function augment<T extends Fields>(a: T, b: Partial<Fields>): T {
  return { ...a, keywords: union(a.keywords,b.keywords || '',split,'，',180),
    aliases: union(a.aliases,b.aliases || '',/[,，]/,'，',180,8,12),
    questions: union(a.questions,b.questions || '',/[\r\n]+/,'\n',300,5,40) }
}

export function material(kind: KnowledgeItem['kind'], title = '', body = '', keywords = ''): KnowledgeItem {
  return { id:randomUUID(),title,kind,body,keywords,amount:'',aliases:'',questions:'',approved:true,start:'',end:'',version:1 }
}

const defaults = [
  ['报价','您想了解哪一项的价格？我可以把费用和包含的项目一起发给您。','钱，价格，多少，费用，报价'],
  ['来院位置','您从哪里出发呢？我把医院定位和来院路线发给您。','地址，位置，在哪，怎么走，路线'],
  ['专家介绍','您想了解哪位医生，或主要想咨询哪方面的问题？我帮您找对应的专家介绍。','专家，医生，主任'],
  ['医院介绍','您想先了解医院的科室、服务项目，还是就诊流程呢？','医院介绍，医院情况，医院怎么样']
]
function priceValues(item: KnowledgeItem) {
  const text = item.title + ' ' + item.body
  return [...new Set(amounts(text,true).map(value=>{
    const number = value.match(/\d+(?:\.\d+)?/)?.[0]
    return number ? String(Number(number)*(value.includes('万')?10000:value.includes('千')?1000:value.includes('百')?100:1)) : value
  }))].sort().join('|')
}

function convert(raw: KnowledgeItem) {
  const item = { ...raw, id: raw.id || randomUUID(), approved:true, start:'', end:'', version:raw.version || 1 }
  if (item.kind === '常用话术' || item.kind === '优秀案例') return [item]
  const price = item.kind === '价格'
  if (!price && !amounts(item.title+' '+item.body).length) return [item]
  const value = item.amount
  const clean = (s: string) => {
    const body = withoutPrices(s)
    return value ? body.replace(new RegExp('(?<![0-9])'+value.replace('.', '\\.')+'(?![0-9])','g'),'需核实') : body
  }
  const phrase = augment({ ...item, kind:'常用话术' as const, amount:'',
    body: value && !item.body.includes(value) ? item.body+'\n报价 '+value+' 元' : item.body },{ keywords:'报价，价格，费用，多少，钱' })
  const doc = { ...item, id:randomUUID(), amount:'', title: clean(item.title), body:clean(item.body),
    kind:price ? '常见问答' as const : item.kind }
  return [phrase,doc]
}

function pairs(text: string) {
  const s = canonical(text)
  return new Set(Array.from({length:Math.max(0,s.length-1)},(_,i)=>s.slice(i,i+2)))
}

export function similarity(a: string,b: string) {
  const x = pairs(a), y = pairs(b)
  let hits = 0
  for (const word of x) if (y.has(word)) hits++
  return hits / Math.max(1,Math.min(x.size,y.size))
}

const moneyless = (s: string) => canonical(withoutPrices(s).replace(/\d{4,7}(?![年天度])/g,'需核实'))
function combine(lib: Library, old: KnowledgeItem, item: KnowledgeItem, improved?: string) {
  const base = augment(old,item)
  const prior = priceValues(old), next = priceValues(item)
  const conflict = prior && next && prior !== next
  const merged = { ...base, version:old.version+1 }
  if (conflict) {
    if (!lib.conflicts.some(c=>c.target === old.id && priceValues(c.proposal) === next)) {
      lib.conflicts.push({id:randomUUID(),target:old.id,proposal:item})
    }
  } else if (improved) {
    const candidate = { ...merged, body:improved }
    if (priceValues(candidate) === (prior || next) && (candidate.kind==='常用话术' || !amounts(improved).length)) {
      merged.body = improved
    }
  }
  if (!prior && next && !priceValues(merged)) merged.body = item.body
  if (merged.body!==old.body || merged.keywords!==old.keywords || merged.aliases!==old.aliases || merged.questions!==old.questions) {
    lib.knowledge[lib.knowledge.indexOf(old)] = merged
  }
}

function identity(item: KnowledgeItem) {
  const { kind, body, title } = item
  if (kind === '优秀案例') return JSON.stringify([kind,item.example])
  const phrase = kind === '常用话术'
  // 相同条件的金额差异进入比较器，项目与单眼、双眼等计价条件仍参与匹配。
  if (priceValues(item)) return JSON.stringify([phrase,'price',moneyless(title),moneyless(body)])
  return JSON.stringify([phrase,phrase ? '' : canonical(title),canonical(body)])
}

// 旧草稿与日期受限条目首次载入时统一转正。只做确定性归并，不在打开应用时调用模型。
export function migrateLibrary(raw: StoredKnowledge[]): Library {
  const lib: Library = {knowledge:[],conflicts:[]}
  const positions = new Map<string,number>()
  for (const row of [...raw.map(knowledgeView), ...defaults.map(([a,b,c])=>material('常用话术',a,b,c))]) {
    for (const item of convert(row)) {
      const key = identity(item)
      const index = positions.get(key)
      if (index !== undefined) combine(lib,lib.knowledge[index],item)
      else {
        positions.set(key,lib.knowledge.length)
        lib.knowledge.push(item)
      }
    }
  }
  return lib
}

export async function upsert(lib: Library, raw: KnowledgeItem, merge?: Merge) {
  const original = raw.id && lib.knowledge.find(k=>k.id === raw.id)
  if (raw.id && (!original || raw.version !== original.version)) throw new Error('资料已更新')
  const checked = validateKnowledge(raw,original || undefined)
  // 仅补问法或关键词时不让语义合并改写人工正文。
  if (original && checked.kind===original.kind && checked.body===original.body && checked.title===original.title) {
    lib.knowledge[lib.knowledge.indexOf(original)] = checked
    return
  }
  if (raw.origin) Object.assign(checked, { origin:raw.origin,topic:raw.topic,uses:raw.uses,generatedAt:Date.now() })
  for (const item of convert(checked)) {
    const pool = lib.knowledge.filter(k=>k.id !== item.id && (k.kind === '常用话术') === (item.kind === '常用话术')
      && (k.kind === '优秀案例') === (item.kind === '优秀案例'))
    const key = identity(item)
    const direct = pool.find(k=>identity(k)===key)
    let match = direct, improved: string | undefined
    if (!match && merge && pool.length && item.kind !== '优秀案例') {
      const options = pool.map(k=>({k,score:similarity(k.title,item.title)*2+similarity(k.body,item.body)+similarity(k.keywords,item.keywords)}))
        .sort((a,b)=>b.score-a.score).slice(0,8).map(a=>a.k)
      const out = await merge(item,options)
      if (Number.isInteger(out.index) && options[out.index]) {
        match = options[out.index]
        improved = string(out.body,3000)
        if (containsPrivateMaterial(improved)) throw new Error('合并结果包含个人信息')
      }
    }
    if (original && original.id === item.id) {
      if (!match) {
        if (priceValues(original) && priceValues(item) && priceValues(original)!==priceValues(item)) combine(lib,original,item)
        else lib.knowledge[lib.knowledge.indexOf(original)] = item
        continue
      }
      lib.knowledge.splice(lib.knowledge.indexOf(original),1)
      for (const c of lib.conflicts) if (c.target === original.id) c.target = match.id
    }
    if (match) combine(lib,match,item,improved)
    else lib.knowledge.unshift(item)
  }
}
