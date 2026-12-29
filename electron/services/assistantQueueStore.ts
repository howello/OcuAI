import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { accountKey } from './assistantContextService'

export type QueueMark = {
  key: string
  since: number
  token: string
  pinned: boolean
  pendingAt?: number
  manual?: boolean
  ended?: boolean
  delivery?: 'copy' | 'requested' | 'failed'
}
export type QueueStore = {
  load(owner: string): QueueMark[]
  write(owner: string, rows: QueueMark[]): void
}

// 严格白名单。即使传入内存任务，文件也不包含姓名、原始 ID、消息、模型输入和候选。
function mark({ key, since, token, pinned, pendingAt, manual, ended, delivery }: QueueMark): QueueMark {
  return { key, since, token, pinned: pinned === true,
    pendingAt: Number.isSafeInteger(pendingAt) && pendingAt! > 0 ? pendingAt : undefined, manual: manual === true,
    ended: ended === true, delivery: delivery === 'requested' || delivery === 'copy' || delivery === 'failed' ? delivery : undefined }
}

export function queueStore(dir: string): QueueStore {
  const path = (owner: string) => join(dir, accountKey(owner) + '.json')
  return {
    load(owner) {
      try {
        const rows = JSON.parse(readFileSync(path(owner), 'utf8'))
        return Array.isArray(rows) ? rows.filter(row => row && /^[0-9a-f]{64}$/.test(row.key)
          && Number.isSafeInteger(row.since) && row.since > 0 && /^[0-9a-f]{64}$/.test(row.token)).map(mark) : []
      } catch { return [] }
    },
    write(owner, rows) {
      const file = path(owner)
      if (!rows.length) {
        if (existsSync(file)) unlinkSync(file)
        return
      }
      mkdirSync(dir, { recursive: true })
      writeFileSync(file + '.tmp', JSON.stringify(rows.map(mark)), { mode: 0o600 })
      renameSync(file + '.tmp', file)
    }
  }
}
