import { BookOpen, CircleUserRound, Info, Lightbulb, MessageCircleReply, Settings, Tag, Library, UserRoundPen } from 'lucide-react'
import type { AssistantTab } from '../../shared/assistant'

export const assistantMenu = [
  { id: 'overview', label: '助手概览', icon: MessageCircleReply },
  { id: 'profile', label: '咨询者画像', icon: CircleUserRound },
  { id: 'style', label: '我的客服画像', icon: UserRoundPen },
  { id: 'knowledge', label: '医院知识库', icon: Library },
  { id: 'tags', label: '会话标记', icon: Tag, detail: '为需要跟进的会话添加标记。' },
  { id: 'phrases', label: '话术列表', icon: BookOpen, detail: '整理和复用常用的回复。' },
  { id: 'recommend', label: '推荐话术', icon: Lightbulb, detail: '根据聊天内容，从几种回复中挑选适合的一条。' },
  { id: 'settings', label: '助手设置', icon: Settings },
  { id: 'about', label: '关于助手', icon: Info }
] as const satisfies readonly { id: AssistantTab; label: string; icon: typeof Info; detail?: string }[]

export type AssistantItem = typeof assistantMenu[number]

export function activeAssistantItem(location: { pathname: string; search: string }) {
  if (location.pathname !== '/home') return undefined
  const id = new URLSearchParams(location.search).get('assistant')
  return assistantMenu.find(item => item.id === id)
}
