import { createHash } from 'node:crypto'
import type { Person } from '../../shared/clinic'
import type { chatService, ChatSession, ContactInfo, Message } from './chatService'
import { AssistantError } from './assistantStreamService'

export type AssistantChats = Pick<typeof chatService, 'getSessions' | 'getLatestMessages'>
  & Partial<Pick<typeof chatService, 'getContacts' | 'getMessagesByOffsetStable' | 'addDbMonitorListener'>>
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

export function listPeople(sessions: ChatSession[], contacts: ContactInfo[], account: string, titles: string[] = []): ChatPerson[] {
  if (!account) return []
  const directory = new Map(contacts.map(item => [item.username, item]))
  const names = new Set(titles.map(clean).filter(Boolean))
  const matches = new Set<string>()
  const duplicate = new Map<string, number>()
  for (const contact of contacts) {
    if ([contact.displayName, contact.remark, contact.nickname, contact.alias, contact.username]
      .some(value => names.has(clean(value)))) matches.add(contact.username)
  }
  const result: ChatPerson[] = []
  const seen = new Set<string>()
  for (const session of sessions) {
    const id = session.username
    const contact = directory.get(id)
    if (names.has(clean(session.displayName)) || names.has(clean(id))) matches.add(id)
    if (seen.has(id) || !isPersonal(session, account, contact) || !(session.lastTimestamp > 0)) continue
    seen.add(id)
    const name = contact?.remark || contact?.displayName || session.displayName || id
    duplicate.set(clean(name), (duplicate.get(clean(name)) || 0) + 1)
    result.push({ key: accountKey(account + '\0' + id), sessionId: id, name, last: session.lastTimestamp })
  }
  const group = [...names].some(groupTitle)
  for (const person of result) {
    person.active = !group && matches.size === 1 && matches.has(person.sessionId)
    if ((duplicate.get(clean(person.name)) || 0) > 1) person.hint = '同名 · ' + person.sessionId.slice(-6)
  }
  return result.sort((a, b) => b.last - a.last)
}

export async function fetchPicker(chats: AssistantChats, account: string, signal: AbortSignal, probe?: ChatProbe) {
  if (!account) throw new AssistantError('请先选择微信账号。')
  const [result, titles, directory] = await Promise.all([
    chats.getSessions(),
    probe?.(signal).catch(() => []) ?? [],
    chats.getContacts?.({ lite: true }).catch(() => undefined)
  ])
  signal.throwIfAborted()
  if (!result.success || !result.sessions) throw new AssistantError('无法读取会话，请检查聊天数据连接。')
  const contacts = directory?.success ? directory.contacts || [] : []
  const people = listPeople(result.sessions, contacts, account, titles)
  const names = new Set(titles.map(clean).filter(Boolean))
  const groupDetected = names.size > 0 && ([...names].some(groupTitle)
    || result.sessions.some(s => s.username?.endsWith('@chatroom') && (names.has(clean(s.displayName)) || names.has(clean(s.username))))
    || contacts.some(c => c.type === 'group' && names.has(clean(c.displayName))))
  if (groupDetected) for (const person of people) person.active = false
  return { people, groupDetected }
}

export async function fetchPeople(chats: AssistantChats, account: string, signal: AbortSignal) {
  return (await fetchPicker(chats, account, signal)).people
}

export function publicPerson({ key, name, hint, active, last }: ChatPerson): Person {
  return { key, name, hint, active, last }
}

export function comparePosition(a: Pick<TextMessage, 'time' | 'seq' | 'id'>, b: Pick<TextMessage, 'time' | 'seq' | 'id'>) {
  return a.time - b.time || a.seq - b.seq || a.id - b.id
}

export function textMessages(messages: Message[], sessionId: string): TextMessage[] {
  return messages.flatMap<TextMessage>(item => {
    if (item.localType !== 1 || (item.isSend !== 0 && item.isSend !== 1) || !item.parsedContent?.trim()) return []
    if (!Number.isFinite(item.createTime) || item.createTime <= 0) return []
    if ('sessionId' in item && item.sessionId && item.sessionId !== sessionId) return []
    return [{
      time: item.createTime > 1e12 ? Math.floor(item.createTime / 1000) : item.createTime,
      seq: item.sortSeq || 0, id: item.localId || 0,
      speaker: item.isSend === 1 ? '我' : '对方',
      text: item.parsedContent.trim().slice(0, 300)
    }]
  }).sort(comparePosition)
}

// 模型仅接收文字、时间及发言方向。排序键、联系人名和账号留在本机。
export function forModel(messages: TextMessage[]) {
  return messages.map(({ time, speaker, text }) => ({ time: new Date(time * 1000).toLocaleString('zh-CN'), speaker, text }))
}

export function lastIncoming(messages: Message[], sessionId: string) {
  const last = messages.filter(m => !('sessionId' in m) || !m.sessionId || m.sessionId === sessionId)
    .sort((a, b) => b.createTime - a.createTime || b.sortSeq - a.sortSeq || b.localId - a.localId)[0]
  if (!last || last.isSend !== 0 || last.localType !== 1 || !last.parsedContent?.trim() ||
    /^(我通过了你的朋友验证|以上是打招呼|对方撤回了一条消息)/.test(last.parsedContent)) return undefined
  const row = textMessages([last], sessionId)[0]
  return row && { time: row.time, token: accountKey(JSON.stringify([sessionId, row, last.parsedContent])) }
}

export async function getReplyContext(chats: AssistantChats, account: string, signal: AbortSignal,
  selected: ChatPerson | string, valid: () => boolean = () => true) {
  // 用户点选后重新检查本账号的私聊列表。会话消失时不回退到其他人。
  if (!selected || !account) throw new AssistantError('请先选择咨询者。')
  const key = typeof selected === 'string' ? selected : selected.key
  const confirmed = (await fetchPeople(chats, account, signal)).find(p => p.key === key)
  if (!valid() || !confirmed || (typeof selected !== 'string' && confirmed.sessionId !== selected.sessionId)) {
    throw new AssistantError('会话已变化，请重新选择。')
  }
  const latest = await chats.getLatestMessages(confirmed.sessionId, 50)
  signal.throwIfAborted()
  if (!latest.success) throw new AssistantError('无法读取该私聊的消息。')
  const rows = (latest.messages || []).filter(m => !('sessionId' in m) || m.sessionId === confirmed.sessionId)
  const last = [...rows].sort((a, b) => b.createTime - a.createTime || b.sortSeq - a.sortSeq || b.localId - a.localId)[0]
  if (last?.isSend === 0 && (last.localType !== 1 || !last.parsedContent?.trim())) {
    throw new AssistantError('最后一条消息不是可读取的文字，请先在微信核对图片、语音或附件。')
  }
  const messages = textMessages(rows, confirmed.sessionId)
  const recent = messages.slice(-20)
  if (!recent.length) throw new AssistantError('这段私聊近期没有可用的文字消息。')
  return { ...confirmed, recent, messages, incoming: lastIncoming(rows, confirmed.sessionId) }
}
