import { BookOpen, CircleUserRound, Lightbulb, Tag, Library, UserRoundPen, type LucideIcon } from 'lucide-react'
import type { AssistantTab } from '../../shared/assistant'

export const assistantMenu = [
  { id: 'profile', label: '咨询者画像', icon: CircleUserRound },
  { id: 'style', label: '我的客服画像', icon: UserRoundPen },
  { id: 'knowledge', label: '医院知识库', icon: Library },
  { id: 'tags', label: '会话标记', icon: Tag, detail: '为需要跟进的会话添加标记。' },
  { id: 'phrases', label: '话术列表', icon: BookOpen },
  { id: 'recommend', label: '推荐话术', icon: Lightbulb }
] as const satisfies readonly { id: AssistantTab; label: string; icon: LucideIcon; detail?: string }[]

export type AssistantItem = typeof assistantMenu[number]

export function activeAssistantItem(location: { pathname: string; search: string }) {
  if (location.pathname !== '/home') return undefined
  const id = new URLSearchParams(location.search).get('assistant')
  return assistantMenu.find(item => item.id === id)
}
