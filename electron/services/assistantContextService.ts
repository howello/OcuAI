import type { chatService, ChatSession, ContactInfo, Message } from './chatService'
import { AssistantError } from './assistantStreamService'

export type AssistantChats = Pick<typeof chatService, 'getSessions' | 'getLatestMessages'>
  & Partial<Pick<typeof chatService, 'getContacts' | 'getMessagesByOffsetStable'>>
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

function isPersonal(session: ChatSession, account: string, contact?: ContactInfo) {
  const id = session.username
  return !!id && !session.isFolded && !id.includes('@') && !excluded.test(id)
    && clean(id) !== clean(account) && (!session.selfWxid || clean(session.selfWxid) === clean(account))
    && (!contact || contact.type === 'friend')
}

export function chooseConversation(sessions: ChatSession[], contacts: ContactInfo[], account: string, titles: string[]) {
  const names = new Set(titles.map(clean).filter(Boolean))
  const group = () => { throw new AssistantError('当前是群聊，回复助手仅支持私聊。') }
  if ([...names].some(name => /\(\s*\d+\s*(人)?\s*\)$/.test(name))) group()

  const byId = new Map(contacts.map(contact => [contact.username, contact]))
  const matches = new Set<string>()
  if (names.size) {
    for (const contact of contacts) {
      if ([contact.displayName, contact.remark, contact.nickname, contact.alias, contact.username]
        .some(value => names.has(clean(value)))) {
        if (contact.type === 'group') group()
        matches.add(contact.username)
      }
    }
    for (const session of sessions) {
      if (names.has(clean(session.displayName)) || names.has(clean(session.username))) {
        if (session.username.endsWith('@chatroom')) group()
        matches.add(session.username)
      }
    }
  }

  const personal = sessions.filter(item => isPersonal(item, account, byId.get(item.username)))
  // 同名、不同来源相互冲突时不猜测当前会话，明确标记为最近私聊。
  const current = matches.size === 1 ? personal.find(item => matches.has(item.username)) : undefined
  if (!current && matches.size === 1) throw new AssistantError('当前会话不是可用的私聊。')
  const session = current || personal.filter(item => item.lastTimestamp > 0)
    .sort((a, b) => b.lastTimestamp - a.lastTimestamp)[0]
  if (!session) throw new AssistantError('找不到可用私聊，请检查聊天数据。')
  const contact = byId.get(session.username)
  return {
    sessionId: session.username,
    name: contact?.remark || contact?.displayName || session.displayName || session.username,
    source: current ? 'current' as const : 'recent' as const
  }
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

export async function getReplyContext(chats: AssistantChats, account: string, signal: AbortSignal, probe?: ChatProbe) {
  if (!account) throw new AssistantError('请先选择微信账号。')
  const [result, titles, directory] = await Promise.all([
    chats.getSessions(),
    probe?.(signal).catch(() => []) ?? [],
    chats.getContacts?.({ lite: true }).catch(() => undefined)
  ])
  signal.throwIfAborted()
  if (!result.success || !result.sessions) throw new AssistantError('无法读取会话，请检查聊天数据连接。')
  const selected = chooseConversation(result.sessions, directory?.success ? directory.contacts || [] : [], account, titles)
  const latest = await chats.getLatestMessages(selected.sessionId, 50)
  signal.throwIfAborted()
  if (!latest.success) throw new AssistantError('无法读取该私聊的消息。')
  const recent = textMessages(latest.messages || [], selected.sessionId).slice(-20)
  if (!recent.length) throw new AssistantError('这段私聊近期没有可用的文字消息。')
  return { ...selected, recent }
}
