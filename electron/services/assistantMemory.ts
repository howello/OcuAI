import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SafeStorage } from 'electron'
import type { AssistantState } from '../../shared/assistant'
import { comparePosition, forModel, textMessages, type AssistantChats, type TextMessage } from './assistantContextService'
import { streamReply, type readAssistantModel } from './assistantStreamService'

type Position = Pick<TextMessage, 'time' | 'seq' | 'id'>
export type MemoryRecord = { summary: string; through: Position }
export interface MemoryStore {
  read(account: string, session: string): Promise<MemoryRecord | undefined>
  write(account: string, session: string, record: MemoryRecord, current: () => boolean): Promise<void>
  clear(account: string): void
}

const digest = (id: string) => createHash('sha256').update(id).digest('hex')

// 每个账号一个目录，每位联系人一份密文。不保留原始对话或模型请求。
export function localMemoryStore(root: string, storage: Pick<SafeStorage,
  'isAsyncEncryptionAvailable' | 'getSelectedStorageBackend' | 'encryptStringAsync' | 'decryptStringAsync'>): MemoryStore {
  const path = (account: string, session: string) => join(root, digest(account), digest(session) + '.bin')
  return {
    async read(account, session) {
      if (!await storage.isAsyncEncryptionAvailable() ||
        (process.platform === 'linux' && storage.getSelectedStorageBackend() === 'basic_text')) {
        throw new Error('Secure storage unavailable')
      }
      const file = path(account, session)
      if (!existsSync(file)) return
      const { result } = await storage.decryptStringAsync(await readFile(file))
      const value = JSON.parse(result)
      if (value.scope !== digest(account + '\0' + session) || typeof value.summary !== 'string'
        || !value.summary || value.summary.length > 1600
        || ![value.through?.time, value.through?.seq, value.through?.id].every(Number.isFinite)) {
        throw new Error('Invalid memory record')
      }
      return { through: value.through, summary: value.summary }
    },
    async write(account, session, record, current) {
      const encrypted = await storage.encryptStringAsync(JSON.stringify({
        ...record, scope: digest(account + '\0' + session)
      }))
      if (!current()) return
      mkdirSync(join(root, digest(account)), { recursive: true, mode: 0o700 })
      const file = path(account, session)
      const temp = file + '.' + randomUUID() + '.tmp'
      try {
        writeFileSync(temp, encrypted, { flag: 'wx', mode: 0o600 })
        renameSync(temp, file)
      } finally {
        if (existsSync(temp)) unlinkSync(temp)
      }
    },
    clear(account) {
      const dir = join(root, digest(account))
      if (!existsSync(dir)) return
      for (const file of readdirSync(dir)) {
        if (/^[0-9a-f]{64}\.bin(\.[0-9a-f-]+\.tmp)?$/.test(file)) unlinkSync(join(dir, file))
      }
    }
  }
}

export async function collectHistory(chats: AssistantChats, session: string, through: Position | undefined,
  current: () => boolean, now = Math.floor(Date.now() / 1000)) {
  const oldest = now - 90 * 86400
  const found = new Map<string, TextMessage>()
  let offset = 0
  while (found.size < 300 && current()) {
    const page = chats.getMessagesByOffsetStable
      ? await chats.getMessagesByOffsetStable(session, offset, 160)
      : await chats.getLatestMessages(session, 500)
    if (!current()) return []
    if (!page.success || !page.messages) throw new Error('Cannot load conversation history')
    let reachedStart = false
    for (const item of textMessages(page.messages, session)) {
      if (item.time < oldest || (through && comparePosition(item, through) <= 0)) {
        reachedStart = true
        continue
      }
      if (!Number.isFinite(item.time) || item.time > now) continue
      found.set([item.time, item.seq, item.id].join('/'), item)
    }
    if (page.messages.some(m => m.createTime > 0 && (m.createTime > 1e12 ? m.createTime / 1000 : m.createTime) < oldest)) reachedStart = true
    if (reachedStart || !page.hasMore || !chats.getMessagesByOffsetStable) break
    const next = page.nextOffset ?? offset + page.messages.length
    if (next <= offset) break
    offset = next
  }
  return [...found.values()].sort(comparePosition).slice(-300)
}

export class AssistantMemory {
  state: AssistantState['memoryState'] = 'idle'
  private controller = new AbortController()
  private tail = Promise.resolve()

  constructor(private store: MemoryStore, private changed: () => void) {}

  private report(state: AssistantState['memoryState']) {
    this.state = state
    this.changed()
  }

  async read(account: string, session: string) {
    const { signal } = this.controller
    try {
      return await this.store.read(account, session)
    } catch {
      if (!signal.aborted) this.report('failed')
      return null
    }
  }

  cancel() {
    this.controller.abort()
    this.controller = new AbortController()
    this.tail = Promise.resolve()
    this.state = 'idle'
  }

  clear(account: string) {
    this.cancel()
    try {
      this.store.clear(account)
      this.report('idle')
      return true
    } catch {
      this.report('failed')
      return false
    }
  }

  // 后台串行合并。同一联系人被连续点击时，执行到这里再读最新游标，避免重复计费。
  schedule(chats: AssistantChats, account: string, session: string, model: ReturnType<typeof readAssistantModel>,
    valid: () => boolean) {
    const { signal } = this.controller
    const current = () => !signal.aborted && valid()
    this.tail = this.tail.then(async () => {
      if (!current()) return
      this.report('updating')
      const previous = await this.store.read(account, session)
      const messages = await collectHistory(chats, session, previous?.through, current)
      let summary = previous?.summary || ''
      for (let start = 0; start < messages.length && current();) {
        // 控制单次输入的大小。只将未合并的新消息和上一次摘要交给模型。
        let end = start, size = 0
        while (end < messages.length && size < 12000) size += messages[end++].text.length + 55
        const batch = messages.slice(start, end)
        const input = JSON.stringify({ previousSummary: summary, newMessages: forModel(batch) })
        summary = await streamReply(model, input, signal, () => {}, 'summary')
        if (!current()) return
        if (summary.length > 1600) throw new Error('Summary too long')
        const { time, seq, id } = batch[batch.length - 1]
        await this.store.write(account, session, { summary, through: { time, seq, id } }, current)
        start = end
      }
      if (current()) this.report(summary ? 'saved' : 'idle')
      else if (!signal.aborted) this.report('idle')
    }).catch(() => {
      if (!signal.aborted) this.report('failed')
    })
    return this.tail
  }
}
