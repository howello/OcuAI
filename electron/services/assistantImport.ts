import { importIdentity, importItemLimit, importLimit, isStage, type ImportMode, type ImportResult, type KnowledgeItem } from '../../shared/clinic'
import { questionProblem, variablePrice } from '../../shared/assistantKnowledge'
import { maskIdentifiers } from '../../shared/assistantPrivacy'
import { validateKnowledge } from './assistantClinic'
import { AssistantError, streamReply, type readAssistantModel } from './assistantStreamService'

export function importChunks(text: string) {
  if (!text.trim() || text.length > importLimit) throw new AssistantError('请输入 1 至 60000 个字符。')
  const chunks: string[] = []
  let rest = maskIdentifiers(text).trim()
  while (rest) {
    const limit = 2200
    let end = Math.min(limit, rest.length)
    if (end < rest.length) {
      const slice = rest.slice(0, limit)
      const cut = [slice.lastIndexOf('\n\n'), slice.lastIndexOf('\n'), slice.lastIndexOf('。'), slice.lastIndexOf('；')]
        .find(pos => pos > limit / 3)
      if (cut !== undefined) end = cut + 1
      if (/[\uD800-\uDBFF]/.test(rest[end - 1])) end--
    }
    chunks.push(rest.slice(0, end).trim())
    rest = rest.slice(end).trim()
  }
  return chunks
}

export function parseItems(reply: string, mode: ImportMode, source: string): KnowledgeItem[] {
  try {
    const parsed = JSON.parse(reply.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, ''))
    const rows: unknown[] = Array.isArray(parsed) ? parsed : parsed.items
    if (!Array.isArray(rows) || rows.length > importItemLimit) throw new Error()
    return rows.map((value, index) => {
      if (!value || typeof value !== 'object') throw new Error()
      const row = value as Record<string, unknown>
      const field = (name: string) => {
        const value = row[name] ?? ''
        if (typeof value !== 'string') throw new Error()
        return value.trim()
      }
      let kind = mode === 'phrases' ? '常用话术' : field('kind') as KnowledgeItem['kind']
      if (mode === 'knowledge' && (kind === '常用话术' || kind === '优秀案例')) throw new Error()
      const stage = mode === 'phrases' ? field('stage') : ''
      if (stage !== '' && !isStage(stage)) throw new Error()
      const keywords = Array.isArray(row.keywords) && row.keywords.every(k => typeof k === 'string')
        ? row.keywords.join('，') : field('keywords')
      const title = field('title'), body = field('body')
      if (kind === '价格' && variablePrice(title + ' ' + body)) kind = '常见问答'
      const amount = kind === '价格' ? String(row.amount ?? '').trim() : ''
      if (kind === '价格') {
        const numbers = source.normalize('NFKC').replace(/(\d),(?=\d{3}(?!\d))/g, '$1').match(/\d+(?:\.\d+)?/g) || []
        if (!numbers.some(n => Number(n) === Number(amount))) throw new AssistantError('有报价未在原文找到对应数字，请核对原文后重试。')
      }
      const candidate: KnowledgeItem = {
        id: '', version: 0, approved: true, title, body, kind,
        keywords, aliases: field('aliases'), questions: field('questions'), start: '', end: '', amount, stage
      }
      const problem = questionProblem(candidate)
      if (problem) throw new AssistantError('第 ' + (index + 1) + ' 条 · ' + problem)
      const item = validateKnowledge(candidate)
      return { ...item, id: '', version: 0 }
    })
  } catch (error) {
    if (error instanceof AssistantError) throw error
    throw new AssistantError('模型返回的资料格式或内容无效，请先检查原文是否含个人信息，或分段重试。')
  }
}

export class AssistantImport {
  private task?: AbortController
  cancel() { this.task?.abort() }

  async parse(model: ReturnType<typeof readAssistantModel>, mode: ImportMode, text: string, _existing: KnowledgeItem[],
    valid: () => boolean, progress: (part: number, total: number) => void): Promise<ImportResult> {
    if (!valid() || typeof text !== 'string' || !['knowledge', 'phrases'].includes(mode)) return { error: '当前账号无权导入资料。' }
    if (!model.apiKey || !model.apiBaseUrl) return { error: '请先在 AI 设置中配置模型。' }
    this.cancel()
    const task = this.task = new AbortController()
    const current = () => !task.signal.aborted && valid()
    let part = 0
    try {
      const chunks = importChunks(text)
      const seen = new Set<string>()
      const items: KnowledgeItem[] = []
      let duplicates = 0
      for (const source of chunks) {
        if (!current()) throw new Error()
        progress(++part, chunks.length)
        const result = await streamReply(model, JSON.stringify({ source }), task.signal, () => {}, mode)
        if (!current()) throw new Error()
        for (const item of parseItems(result, mode, source)) {
          const id = JSON.stringify([importIdentity(item),item.keywords,item.aliases,item.questions])
          if (seen.has(id)) { duplicates++; continue }
          seen.add(id)
          if (items.length >= importItemLimit) throw new AssistantError('单次最多导入 300 条，请分批处理。')
          items.push(item)
        }
      }
      if (!items.length) return { error: duplicates ? '解析结果均已存在，如需补充问法请编辑原条目。' : '没有识别到可导入条目，请调整原文。' }
      return { items, duplicates }
    } catch (error) {
      const cause = !current() ? '已取消解析，未写入资料。' : error instanceof AssistantError ? error.message : '解析失败，请检查连接或重试。'
      return { error: (part && current() ? '第 ' + part + ' 段 · ' : '') + cause }
    } finally {
      if (this.task === task) this.task = undefined
    }
  }
}
