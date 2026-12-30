import { createHash } from 'node:crypto'
import type { Person } from '../../shared/clinic'
import type { chatService, ChatSession, ContactInfo, Message } from './chatService'
import { AssistantError } from './assistantStreamService'

export type AssistantChats = Pick<typeof chatService, 'getSessions' | 'getLatestMessages'>
  & Partial<Pick<typeof chatService, 'getContacts' | 'getMessagesByOffsetStable' | 'addDbMonitorListener'
    | 'getAssistantSessions' | 'getAssistantContacts' | 'isAssistantConnected'>>
export type ChatProbe = (signal: AbortSignal) => Promise<string[]>
export type TextMessage = {
  time: number
  seq: number
  id: number
  speaker: '我' | '对方'
  text: string
}

const excluded = /^(gh_|filehelper$|weixin$|qqmail|fmessage|medianote|floatbottle|newsapp|brandsessionholder|brandservicesessionholder|notifymessage|opencustomerservicemsg|notification_messages|userexperience_alarm|helper_folders|placeholder_foldgroup|service_)/i
const clean = (value?: string) => value?.normalize('NFKC').replace(/[\u200b\ufeff]/g, '').trim().toLowerCase() || ''
const groupTitle = (name: string) => /\(\s*\d+\s*人?\s*\)$/.test(name)

function isPersonal(session: ChatSession, account: string, contact?: ContactInfo) {
  const id = session.username
  return !!id && !session.isFolded && !id.includes('@') && !excluded.test(id)
    && clean(id) !== clean(account) && (!session.selfWxid || clean(session.selfWxid) === clean(account))
    && (!contact || contact.type === 'friend')
}

export type ChatPerson = Person & { sessionId: string }
export function accountKey(account: string) {
  return createHash('sha256').update(account).digest('hex')
}

// 只索引名字和标识。不保留会话摘要，重名或群名不能让某个私聊被误标为当前聊天。
function cleanTitle(name?: string) {
  return clean(name).replace(/([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/gu, '$1')
}

function indexTitles(sessions: ChatSession[], contacts: ContactInfo[]) {
  const ids = new Map<string, string>()
  const groups = new Set<string>()
  const add = (id: string, group: boolean, values: (string | undefined)[]) => {
    for (const value of values) {
      const name = cleanTitle(value)
      if (!name) continue
      if (group) groups.add(name)
      ids.set(name, ids.has(name) && ids.get(name) !== id ? '' : id)
    }
  }
  for (const contact of contacts) {
    add(contact.username, contact.type === 'group', [contact.displayName, contact.remark, contact.nickname, contact.alias, contact.username])
  }
  for (const s of sessions) add(s.username, s.username.endsWith('@chatroom'), [s.displayName, s.username])
  return (titles: string[]) => {
    const names = titles.map(cleanTitle).filter(Boolean)
    const groupDetected = names.some(name => groupTitle(name) || groups.has(name))
    const matches = new Set(names.filter(name => ids.has(name)).map(name => ids.get(name)))
    return { groupDetected, activeId: !groupDetected && matches.size === 1 ? [...matches][0] : undefined }
  }
}

export function listPeople(sessions: ChatSession[], contacts: ContactInfo[], account: string, titles: string[] = []): ChatPerson[] {
  if (!account) return []
  const directory = new Map(contacts.map(item => [item.username, item]))
  const activeId = titles.length ? indexTitles(sessions, contacts)(titles).activeId : undefined
  const duplicate = new Map<string, number>()
  const result: ChatPerson[] = []
  const seen = new Set<string>()
  for (const session of sessions) {
    const id = session.username
    const contact = directory.get(id)
    if (seen.has(id) || !isPersonal(session, account, contact) || !(session.lastTimestamp > 0)) continue
    seen.add(id)
    const name = contact?.remark || contact?.displayName || session.displayName || id
    duplicate.set(cleanTitle(name), (duplicate.get(cleanTitle(name)) || 0) + 1)
    result.push({ key: accountKey(account + '\0' + id), sessionId: id, name, last: session.lastTimestamp })
  }
  for (const person of result) {
    person.active = person.sessionId === activeId
    if ((duplicate.get(cleanTitle(person.name)) || 0) > 1) person.hint = '同名 · ' + person.sessionId.slice(-6)
  }
  return result.sort((a, b) => b.last - a.last)
}

export function assistantSessions(chats: AssistantChats, selectedId?: string) {
  return chats.getAssistantSessions?.(selectedId) ?? chats.getSessions()
}

async function readDirectory(chats: AssistantChats, account: string, signal: AbortSignal, selectedId?: string) {
  if (!account) throw new AssistantError('请先选择微信账号。')
  const [result, directory] = await Promise.all([
    assistantSessions(chats, selectedId),
    chats.getAssistantContacts?.(selectedId) ?? chats.getContacts?.({ lite: true })
  ])
  signal.throwIfAborted()
  if (!result.success || !result.sessions) throw new AssistantError('无法读取会话，请检查聊天数据连接。')
  if (directory && !directory.success) throw new AssistantError('无法核对联系人，请刷新后重试。')
  const sessions = selectedId ? result.sessions.filter(s => s.username === selectedId) : result.sessions
  return { sessions, contacts: directory?.contacts || [] }
}

export async function fetchPicker(chats: AssistantChats, account: string, signal: AbortSignal) {
  const { sessions, contacts } = await readDirectory(chats, account, signal)
  const people = listPeople(sessions, contacts, account)
  return { people, byKey: new Map(people.map(p => [p.key, p])), match: indexTitles(sessions, contacts) }
}

export async function fetchPeople(chats: AssistantChats, account: string, signal: AbortSignal) {
  const { sessions, contacts } = await readDirectory(chats, account, signal)
  return listPeople(sessions, contacts, account)
}

// 定时任务仅在会话摘要、消息数量和最新时间都未改变时复用上轮扫描。
export async function fetchWorkPeople(chats: AssistantChats, account:string, signal:AbortSignal) {
  const {sessions,contacts} = await readDirectory(chats,account,signal)
  const byId = new Map(sessions.map(s=>[s.username,s]))
  return listPeople(sessions,contacts,account).map(person=>{
    const s=byId.get(person.sessionId)!
    const stamp=accountKey(JSON.stringify([s.lastTimestamp,s.messageCountHint,s.lastMsgType,s.lastMsgSender,s.summary]))
    return {...person,stamp}
  })
}

export function publicPerson({ key, name, hint, active, last }: ChatPerson): Person {
  return { key, name, hint, active, last }
}

export function comparePosition(a: Pick<TextMessage, 'time' | 'seq' | 'id'>, b: Pick<TextMessage, 'time' | 'seq' | 'id'>) {
  return a.time - b.time || a.seq - b.seq || a.id - b.id
}

export function textMessages(messages: Message[], sessionId: string, limit = 300): TextMessage[] {
  return messages.flatMap<TextMessage>(item => {
    if (item.localType !== 1 || (item.isSend !== 0 && item.isSend !== 1) || !item.parsedContent?.trim()) return []
    if (!Number.isFinite(item.createTime) || item.createTime <= 0) return []
    if ('sessionId' in item && item.sessionId && item.sessionId !== sessionId) return []
    return [{
      time: item.createTime > 1e12 ? Math.floor(item.createTime / 1000) : item.createTime,
      seq: item.sortSeq || 0, id: item.localId || 0,
      speaker: item.isSend === 1 ? '我' : '对方',
      text: item.parsedContent.trim().slice(0, limit)
    }]
  }).sort(comparePosition)
}

// 模型仅接收文字、时间及发言方向。排序键、联系人名和账号留在本机。
export function forModel(messages: TextMessage[]) {
  return messages.map(({ time, speaker, text }) => ({ time: new Date(time * 1000).toLocaleString('zh-CN'), speaker, text }))
}

export function conversationRows(messages: Message[], sessionId: string) {
  return messages.filter(m => (!('sessionId' in m) || !m.sessionId || m.sessionId === sessionId)
    && (m.isSend === 0 || m.isSend === 1) && m.localType !== 10000 && m.localType !== 10002)
    .sort((a, b) => b.createTime - a.createTime || b.sortSeq - a.sortSeq || b.localId - a.localId)
}

export function lastIncoming(messages: Message[], sessionId: string) {
  const last = conversationRows(messages, sessionId)[0]
  if (!last || last.isSend !== 0 || last.localType !== 1 || !last.parsedContent?.trim() ||
    /^(我通过了你的朋友验证|以上是打招呼|对方撤回了一条消息)/.test(last.parsedContent)) return undefined
  const row = textMessages([last], sessionId)[0]
  return row && { time: row.time, token: accountKey(JSON.stringify([sessionId, row, last.parsedContent])) }
}

export async function getReplyContext(chats: AssistantChats, account: string, signal: AbortSignal,
  selected: ChatPerson | string, valid: () => boolean = () => true) {
  // 浮窗选择保留在主进程，点人后只重新核对选中的私聊。话术页传入的散列仍需反查。
  if (!selected || !account) throw new AssistantError('请先选择咨询者。')
  const key = typeof selected === 'string' ? selected : selected.key
  const { sessions, contacts } = await readDirectory(chats, account, signal, typeof selected === 'string' ? undefined : selected.sessionId)
  const confirmed = listPeople(sessions, contacts, account).find(p => p.key === key)
  if (!valid() || !confirmed || (typeof selected !== 'string' && confirmed.sessionId !== selected.sessionId)) {
    throw new AssistantError('会话已变化，请重新选择。')
  }
  if (typeof selected !== 'string' && selected.hint) confirmed.hint = selected.hint
  const latest = await chats.getLatestMessages(confirmed.sessionId, 50)
  signal.throwIfAborted()
  if (!latest.success) throw new AssistantError('无法读取该私聊的消息。')
  const rows = (latest.messages || []).filter(m => !('sessionId' in m) || m.sessionId === confirmed.sessionId)
  const last = conversationRows(rows, confirmed.sessionId)[0]
  if (last?.isSend === 0 && (last.localType !== 1 || !last.parsedContent?.trim())) {
    throw new AssistantError('最后一条消息不是可读取的文字，请先在微信核对图片、语音或附件。')
  }
  const messages = textMessages(rows, confirmed.sessionId)
  const recent = messages.slice(-20)
  if (!recent.length) throw new AssistantError('这段私聊近期没有可用的文字消息。')
  return { ...confirmed, recent, messages, incoming: lastIncoming(rows, confirmed.sessionId) }
}
