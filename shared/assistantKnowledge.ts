import type { KnowledgeItem } from './clinic'
import { containsIdentifier } from './assistantPrivacy'

export function questionFields(item: Pick<KnowledgeItem, 'aliases' | 'questions'>) {
  const values = (raw: unknown, separator: RegExp, label: string, limit: number, count: number, length: number) => {
    if (raw === undefined) return []
    if (typeof raw !== 'string') throw new Error(label + '应为文本')
    if (containsIdentifier(raw)) throw new Error(label + '含疑似个人标识，请改写')
    if (raw.length > limit) throw new Error(label + '总长不能超过 ' + limit + ' 字')
    const terms = new Map<string, string>()
    for (const part of raw.split(separator)) {
      const value = part.trim()
      if (!value) continue
      if (value.length > length) throw new Error(label + '每项最多 ' + length + ' 字')
      const key = value.normalize('NFKC').replace(/\s/g, '').toLowerCase()
      if (!terms.has(key)) terms.set(key, value)
    }
    if (terms.size > count) throw new Error(label + '最多 ' + count + ' 项')
    return Array.from(terms.values())
  }
  return {
    aliases: values(item.aliases, /[,，]/, '同义问法', 180, 8, 12).join('，'),
    questions: values(item.questions, /[\r\n]+/, '典型问句', 300, 5, 40).join('\n')
  }
}

export function questionProblem(item: KnowledgeItem) {
  try { questionFields(item); return '' }
  catch (error) { return error instanceof Error ? error.message : '请核对问法' }
}

export const pricePattern = /^(0|[1-9]\d{0,6})(\.\d{1,2})?$/
export function variablePrice(value: string) {
  const text = value.normalize('NFKC').replace(/\s+/g, '')
  return /(?:\d+(?:元|块|千|万)[-—~～至到][¥￥]?\d|\d+[-—~～至到]\d+(?:元|块|千|万)|\d{4,7}[-—~～至到]\d{4,7}(?![度年]))|\d+(?:\.\d+)?(?:万|千)?(?:元|块)?起(?:步|价)?|起步价|区间价|活动价|优惠价|折扣价|限时价|低至|特价|免费|免单|[零一二三四五六七八九十两\d]+折/.test(text)
}

// 仅迁移时读取旧版院区和可选的检索字段。
export type StoredKnowledge = Omit<KnowledgeItem, 'aliases' | 'questions'> &
  Partial<Pick<KnowledgeItem, 'aliases' | 'questions'>> & { branch?: string }

export function knowledgeView({ branch: _legacy, ...item }: StoredKnowledge): KnowledgeItem {
  return { ...item, aliases: item.aliases ?? '', questions: item.questions ?? '' }
}
