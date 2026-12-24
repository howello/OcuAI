import type { ClinicSettings, KnowledgeItem, PhraseCopy, PhraseResult } from '../../shared/clinic'
import { accountKey, getReplyContext, type AssistantChats, type TextMessage } from './assistantContextService'
import { checkChoices, consultation, consultationWithRecord, day, normalize, score } from './assistantConsultation'
import type { AssistantMemory, MemoryRecord } from './assistantMemory'
import type { AssistantClinic } from './assistantClinic'

function active(item: KnowledgeItem, today: string) {
  return item.kind === '常用话术' && item.approved && (!item.start || item.start <= today) && (!item.end || item.end >= today)
}

function safe(text: string, policy: ReturnType<typeof consultation>) {
  try { checkChoices([text], policy); return true } catch { return false }
}

export function matchPhrases(settings: ClinicSettings, key: string, messages: TextMessage[],
  record?: MemoryRecord, now = new Date()): PhraseResult {
  const policy = consultationWithRecord(settings, messages, record, now)
  const { stage, warning, price } = policy
  const today = day(now)
  const fingerprint = accountKey(JSON.stringify([settings.scope, settings.revision, key, messages, record, today]))
  const incoming = messages.filter(row => row.speaker === '对方').slice(-4).map(row => normalize(row.text))
  const notice = warning || (stage === '暂停跟进' ? '该联系人已暂停跟进。' : price ? price.reason + '，请先核对价格。'
    : !incoming.length ? '近期没有可用于匹配的对方文字。' : undefined)
  if (notice) return { stage, fingerprint, notice, choices: [] }
  const choices = settings.knowledge
    .filter(k => active(k, today) && (!k.stage || k.stage === stage)
      && (!k.branch || incoming.some(text => text.includes(normalize(k.branch)))))
    .map(k => ({ k, rank: score(k, incoming.join(' ')) + score(k, incoming.at(-1)!) * 2 }))
    .filter(({ k, rank }) => (rank || (k.stage && !k.keywords)) && safe(k.body, policy))
    .sort((a, b) => b.rank - a.rank || Number(!!b.k.stage) - Number(!!a.k.stage))
    .slice(0, 5)
    .map(({ k, rank }) => ({
      id: k.id, version: k.version, title: k.title, body: k.body,
      reason: [k.stage, rank && '问题匹配', k.branch].filter(Boolean).join(' · ')
    }))
  return { stage, fingerprint, choices }
}

// 仅主进程持有可复制正文。再次读取会话，拒绝已变化的联系人、档案、报价或话术版本。
export class AssistantPhrases {
  private task?: AbortController

  constructor(private clinic: AssistantClinic, private chats: AssistantChats, private memory: Pick<AssistantMemory, 'read'>,
    private write: (text: string) => void) {}

  cancel() { this.task?.abort() }

  async recommend(account: string, key: string, valid: () => boolean) {
    this.cancel()
    const task = this.task = new AbortController()
    const current = () => !task.signal.aborted && valid()
    if (!current() || !account || !key) return null
    try {
      const { messages, sessionId } = await getReplyContext(this.chats, account, task.signal, key, current)
      if (!current()) return null
      const record = await this.memory.read(account, sessionId)
      if (record === null || !current()) return null
      return matchPhrases(this.clinic.snapshot(account), key, messages, record)
    } catch { return null }
  }

  async copy(account: string, request: PhraseCopy, valid: () => boolean) {
    if (!request || !valid()) return false
    const settings = this.clinic.snapshot(account)
    if (request.revision !== settings.revision) return false
    if (request.key !== undefined || request.fingerprint !== undefined) {
      if (!request.key || !request.fingerprint) return false
      const result = await this.recommend(account, request.key, valid)
      if (!result || result.fingerprint !== request.fingerprint || !valid()) return false
      const choice = result.choices.find(item => item.id === request.id && item.version === request.version)
      if (!choice) return false
      this.write(choice.body)
    } else {
      this.cancel()
      const item = settings.knowledge.find(k => k.id === request.id && k.version === request.version)
      if (!item || !active(item, day(new Date())) || item.branch || !safe(item.body, consultation(settings, []))) return false
      this.write(item.body)
    }
    return true
  }
}
