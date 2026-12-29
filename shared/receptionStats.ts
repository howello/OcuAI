export interface ChatStatistics {
  totalMessages: number
  textMessages: number
  imageMessages: number
  voiceMessages: number
  videoMessages: number
  emojiMessages: number
  otherMessages: number
  sentMessages: number
  receivedMessages: number
  firstMessageTime: number | null
  lastMessageTime: number | null
  activeDays: number
  messageTypeCounts: Record<number, number>
}

export interface TimeDistribution {
  hourlyDistribution: Record<number, number>
  weekdayDistribution: Record<number, number>
  monthlyDistribution: Record<string, number>
}

export interface SelfSentDailyDistribution {
  unit: 'day'
  dailyDistribution: Record<string, number>
  totalMessages: number
  firstMessageTime: number | null
  lastMessageTime: number | null
  beginTimestamp: number
  endTimestamp: number
}

export interface ContactRanking {
  username: string
  displayName: string
  avatarUrl?: string
  wechatId?: string
  messageCount: number
  sentCount: number
  receivedCount: number
  lastMessageTime: number | null
}

export type ReceptionStats = {
  updated: number
  statistics: ChatStatistics
  rankings: ContactRanking[]
  timeDistribution: TimeDistribution
  selfSentDailyDistribution: SelfSentDailyDistribution
}

export const periods = ['今天','本周','本月','自定义'] as const
export function dateRange(period: string, now = new Date()) {
  const start = new Date(now), end = new Date(now)
  if (period === '本周') {
    start.setDate(now.getDate() - (now.getDay() + 6) % 7)
    end.setTime(start.getTime())
    end.setDate(start.getDate() + 6)
  }
  if (period === '本月') { start.setDate(1); end.setMonth(now.getMonth() + 1, 0) }
  const iso = (d: Date) => [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')
  return [iso(start),iso(end)] as const
}
