import { ConfigService } from './config'
import { wcdbService } from './wcdbService'
import { join } from 'path'
import { readFile, writeFile, rm, mkdir, rename } from 'fs/promises'
import { app } from 'electron'
import { createHash } from 'crypto'

import type { ChatStatistics, TimeDistribution, SelfSentDailyDistribution, ContactRanking, ReceptionStats } from '../../shared/receptionStats'
export type { ChatStatistics, TimeDistribution, SelfSentDailyDistribution, ContactRanking } from '../../shared/receptionStats'

class AnalyticsService {
  private configService: ConfigService
  private fallbackAggregateCache: { key: string; data: any; updatedAt: number } | null = null
  private aggregateCache: { key: string; data: any; updatedAt: number } | null = null
  private selfSentDailyCache: { key: string; data: SelfSentDailyDistribution; updatedAt: number } | null = null
  private aggregatePromise: { key: string; promise: Promise<{ success: boolean; data?: any; source?: string; error?: string }> } | null = null

  constructor() {
    this.configService = new ConfigService()
  }

  private normalizeUsername(username: string): string {
    return username.trim().toLowerCase()
  }

  private normalizeExcludedUsernames(value: unknown): string[] {
    if (!Array.isArray(value)) return []
    const normalized = value
      .map((item) => typeof item === 'string' ? item.trim().toLowerCase() : '')
      .filter((item) => item.length > 0)
    return Array.from(new Set(normalized))
  }

  private getExcludedUsernamesList(): string[] {
    return this.normalizeExcludedUsernames(this.configService.get('analyticsExcludedUsernames'))
  }

  private getExcludedUsernamesSet(): Set<string> {
    return new Set(this.getExcludedUsernamesList())
  }

  private async getAliasMap(usernames: string[]): Promise<Record<string, string>> {
    const map: Record<string, string> = {}
    if (usernames.length === 0) return map

    const result = await wcdbService.getContactAliasMap(usernames)
    if (!result.success || !result.map) return map
    for (const [username, alias] of Object.entries(result.map)) {
      if (username && alias) map[username] = alias
    }

    return map
  }

  private cleanAccountDirName(name: string): string {
    const trimmed = name.trim()
    if (!trimmed) return trimmed
    if (trimmed.toLowerCase().startsWith('wxid_')) {
      const match = trimmed.match(/^(wxid_[^_]+)/i)
      if (match) return match[1]
      return trimmed
    }

    const suffixMatch = trimmed.match(/^(.+)_([a-zA-Z0-9]{4})$/)
    const cleaned = suffixMatch ? suffixMatch[1] : trimmed
    
    return cleaned
  }

  private buildIdentityKeys(raw: string): string[] {
    const value = String(raw || '').trim()
    if (!value) return []
    const lowerRaw = value.toLowerCase()
    const cleaned = this.cleanAccountDirName(value).toLowerCase()
    if (cleaned && cleaned !== lowerRaw) {
      return [cleaned, lowerRaw]
    }
    return [lowerRaw]
  }

  private isPrivateSession(username: string, cleanedWxid: string): boolean {
    if (!username) return false
    if (username.toLowerCase() === cleanedWxid.toLowerCase()) return false
    if (username.includes('@chatroom')) return false
    if (username === 'filehelper') return false
    if (username.startsWith('gh_')) return false

    if (username.toLowerCase() === 'weixin') return false

    const excludeList = [
      'qqmail', 'fmessage', 'medianote', 'floatbottle',
      'newsapp', 'brandsessionholder', 'brandservicesessionholder',
      'notifymessage', 'opencustomerservicemsg', 'notification_messages',
      'userexperience_alarm', 'helper_folders', 'placeholder_foldgroup',
      '@helper_folders', '@placeholder_foldgroup'
    ]

    for (const prefix of excludeList) {
      if (username.startsWith(prefix) || username === prefix) return false
    }

    if (username.includes('@kefu.openim') || username.includes('@openim')) return false
    if (username.includes('service_')) return false

    return true
  }

  private async ensureConnected(): Promise<{ success: boolean; cleanedWxid?: string; error?: string }> {
    const wxid = this.configService.get('myWxid')
    const dbPath = this.configService.get('dbPath')
    const decryptKey = this.configService.get('decryptKey')

    if (!wxid) return { success: false, error: '未配置微信ID' }
    if (!dbPath) return { success: false, error: '未配置数据库路径' }
    if (!decryptKey) return { success: false, error: '未配置解密密钥' }

    const accountDir = this.configService.getAccountDir(dbPath, wxid)
    if (!accountDir) return { success: false, error: '未找到账号目录' }

    const ok = await wcdbService.open(accountDir, decryptKey)
    if (!ok) return { success: false, error: 'WCDB 打开失败' }

    const cleanedWxid = this.cleanAccountDirName(wxid)

    return { success: true, cleanedWxid }
  }

  private async getPrivateSessions(
    cleanedWxid: string,
    excludedUsernames?: Set<string>, strict = false
  ): Promise<{ usernames: string[]; numericIds: string[] }> {
    const sessionResult = await wcdbService.getSessions()
    if (!sessionResult.success || !sessionResult.sessions) {
      if (strict) throw new Error('sessions')
      return { usernames: [], numericIds: [] }
    }
    const rows = sessionResult.sessions as Record<string, any>[]
    const excluded = excludedUsernames ?? this.getExcludedUsernamesSet()

    const sample = rows[0]
    void sample

    const sessions = rows.map((row) => {
      const username = row.username || row.user_name || row.userName || ''
      const idValue =
        row.id ??
        row.session_id ??
        row.sessionId ??
        row.sid ??
        row.local_id ??
        row.user_id ??
        row.userId ??
        row.chatroom_id ??
        row.chatroomId ??
        null
      return { username, idValue }
    })
    const usernames = sessions.map((s) => s.username)
    const privateSessions = sessions.filter((s) => {
      if (!this.isPrivateSession(s.username, cleanedWxid)) return false
      if (excluded.size === 0) return true
      return !excluded.has(this.normalizeUsername(s.username))
    })
    const privateUsernames = privateSessions.map((s) => s.username)
    const numericIds = privateSessions
      .map((s) => s.idValue)
      .filter((id) => typeof id === 'number' || (typeof id === 'string' && /^\d+$/.test(id)))
      .map((id) => String(id))
    return { usernames: privateUsernames, numericIds }
  }

  private async iterateSessionMessages(
    sessionId: string,
    onRow: (row: Record<string, any>) => void,
    beginTimestamp = 0,
    endTimestamp = 0, valid?: () => boolean
  ): Promise<boolean> {
    const cursorResult = await wcdbService.openMessageCursor(sessionId, 500, true, beginTimestamp, endTimestamp)
    if (!cursorResult.success || !cursorResult.cursor) {
      if (valid && !valid()) throw new Error('scope')
      // 历史会话可能已没有对应消息库（WCDB 返回 -3），跳过该会话继续统计其余私聊。
      return false
    }

    try {
      let hasMore = true
      let batchCount = 0
      while (hasMore) {
        if (valid && !valid()) throw new Error('scope')
        const batch = await wcdbService.fetchMessageBatch(cursorResult.cursor)
        if (!batch.success || !batch.rows) break
        for (const row of batch.rows) {
          onRow(row)
        }
        hasMore = batch.hasMore === true

        // 每处理完一个批次，如果已经处理了较多数据，暂时让出执行权
        batchCount++
        if (batchCount % 10 === 0) {
          await new Promise(resolve => setImmediate(resolve))
        }
      }
      return true
    } finally {
      await wcdbService.closeMessageCursor(cursorResult.cursor)
    }
  }

  private getRowCreateTime(row: Record<string, any>): number {
    const raw = row.create_time ?? row.createTime ?? row.create_time_ms ?? '0'
    const parsed = parseInt(String(raw), 10)
    if (!Number.isFinite(parsed) || parsed <= 0) return 0
    return parsed > 1e12 ? Math.floor(parsed / 1000) : parsed
  }

  private isRowSentByMe(row: Record<string, any>, cleanedWxid: string): boolean {
    const isSendRaw = row.computed_is_send ?? row.is_send ?? row.isSend ?? row.WCDB_CT_is_send
    const normalized = String(isSendRaw).trim().toLowerCase()
    let isSend = isSendRaw === 1 || isSendRaw === true || normalized === '1' || normalized === 'true'

    const senderUsername = row.sender_username || row.senderUsername || row.sender || row.WCDB_CT_sender_username
    if (senderUsername && cleanedWxid) {
      const senderKeys = this.buildIdentityKeys(String(senderUsername))
      const selfKeys = this.buildIdentityKeys(cleanedWxid)
      const selfMatched = senderKeys.some(senderKey =>
        selfKeys.some(selfKey =>
          senderKey === selfKey ||
          senderKey.startsWith(`${selfKey}_`) ||
          selfKey.startsWith(`${senderKey}_`)
        )
      )
      if (selfMatched) isSend = true
    }

    return isSend
  }

  private formatDayKey(timestamp: number): string {
    const date = new Date(timestamp * 1000)
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
  }

  private sortDailyDistribution(daily: Record<string, number>): Record<string, number> {
    const sorted: Record<string, number> = {}
    for (const key of Object.keys(daily).sort()) {
      sorted[key] = daily[key]
    }
    return sorted
  }

  private completeDailyDistribution(
    daily: Record<string, number>,
    firstTimestamp: number,
    lastTimestamp: number
  ): Record<string, number> {
    if (!firstTimestamp || !lastTimestamp || lastTimestamp < firstTimestamp) {
      return this.sortDailyDistribution(daily)
    }

    const start = new Date(firstTimestamp * 1000)
    const end = new Date(lastTimestamp * 1000)
    start.setHours(0, 0, 0, 0)
    end.setHours(0, 0, 0, 0)

    const roughDays = Math.floor((end.getTime() - start.getTime()) / 86400000) + 1
    if (roughDays <= 0 || roughDays > 5000) {
      return this.sortDailyDistribution(daily)
    }

    const completed: Record<string, number> = {}
    const cursor = new Date(start)
    while (cursor.getTime() <= end.getTime()) {
      const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`
      completed[key] = daily[key] || 0
      cursor.setDate(cursor.getDate() + 1)
    }

    return completed
  }

  private setProgress(window: any, status: string, progress: number) {
    if (window && !window.isDestroyed()) {
      window.webContents.send('analytics:progress', { status, progress })
    }
  }

  private buildAggregateCacheKey(sessionIds: string[], beginTimestamp: number, endTimestamp: number): string {
    if (sessionIds.length === 0) {
      return `${beginTimestamp}-${endTimestamp}-0-empty`
    }
    const normalized = Array.from(new Set(sessionIds.map((id) => String(id)))).sort()
    const hash = createHash('sha1').update(normalized.join('|')).digest('hex').slice(0, 12)
    return `${beginTimestamp}-${endTimestamp}-${normalized.length}-${hash}`
  }

  private async computeAggregateByCursor(sessionIds: string[], beginTimestamp = 0, endTimestamp = 0, valid?: () => boolean) {
    const cleanedWxid = this.configService.getMyWxidCleaned() || ''

    const aggregate = {
      total: 0,
      sent: 0,
      received: 0,
      firstTime: 0,
      lastTime: 0,
      typeCounts: {} as Record<number, number>,
      hourly: {} as Record<number, number>,
      weekday: {} as Record<number, number>,
      daily: {} as Record<string, number>,
      sentDaily: {} as Record<string, number>,
      monthly: {} as Record<string, number>,
      sessions: {} as Record<string, { total: number; sent: number; received: number; lastTime: number }>,
      idMap: {}
    }

    let openedSessions = 0
    for (const sessionId of sessionIds) {
      if (valid && !valid()) throw new Error('scope')
      const sessionStat = { total: 0, sent: 0, received: 0, lastTime: 0 }
      const opened = await this.iterateSessionMessages(sessionId, (row) => {
        const createTime = this.getRowCreateTime(row)
        if (!createTime) return
        if (beginTimestamp > 0 && createTime < beginTimestamp) return
        if (endTimestamp > 0 && createTime > endTimestamp) return

        const localType = parseInt(row.local_type || row.type || '1', 10)
        const isSend = this.isRowSentByMe(row, cleanedWxid)

        aggregate.total += 1
        sessionStat.total += 1

        aggregate.typeCounts[localType] = (aggregate.typeCounts[localType] || 0) + 1

        if (isSend) {
          aggregate.sent += 1
          sessionStat.sent += 1
        } else {
          aggregate.received += 1
          sessionStat.received += 1
        }

        if (aggregate.firstTime === 0 || createTime < aggregate.firstTime) {
          aggregate.firstTime = createTime
        }
        if (createTime > aggregate.lastTime) {
          aggregate.lastTime = createTime
        }
        if (createTime > sessionStat.lastTime) {
          sessionStat.lastTime = createTime
        }

        const date = new Date(createTime * 1000)
        const hour = date.getHours()
        const weekday = date.getDay()
        const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
        const dayKey = `${monthKey}-${String(date.getDate()).padStart(2, '0')}`

        aggregate.hourly[hour] = (aggregate.hourly[hour] || 0) + 1
        aggregate.weekday[weekday] = (aggregate.weekday[weekday] || 0) + 1
        aggregate.monthly[monthKey] = (aggregate.monthly[monthKey] || 0) + 1
        aggregate.daily[dayKey] = (aggregate.daily[dayKey] || 0) + 1
        if (isSend) {
          aggregate.sentDaily[dayKey] = (aggregate.sentDaily[dayKey] || 0) + 1
        }
      }, beginTimestamp, endTimestamp, valid)
      if (opened) openedSessions++

      if (sessionStat.total > 0) {
        aggregate.sessions[sessionId] = sessionStat
      }
    }

    if (valid && sessionIds.length > 0 && openedSessions === 0) throw new Error('cursor')
    return aggregate
  }

  private async computeSelfSentDailyDistribution(
    sessionIds: string[],
    cleanedWxid: string,
    beginTimestamp = 0,
    endTimestamp = 0
  ): Promise<SelfSentDailyDistribution> {
    const dailyDistribution: Record<string, number> = {}
    let totalMessages = 0
    let firstMessageTime = 0
    let lastMessageTime = 0

    for (const sessionId of sessionIds) {
      await this.iterateSessionMessages(sessionId, (row) => {
        const createTime = this.getRowCreateTime(row)
        if (!createTime) return
        if (beginTimestamp > 0 && createTime < beginTimestamp) return
        if (endTimestamp > 0 && createTime > endTimestamp) return
        if (!this.isRowSentByMe(row, cleanedWxid)) return

        const dayKey = this.formatDayKey(createTime)
        dailyDistribution[dayKey] = (dailyDistribution[dayKey] || 0) + 1
        totalMessages += 1

        if (firstMessageTime === 0 || createTime < firstMessageTime) {
          firstMessageTime = createTime
        }
        if (createTime > lastMessageTime) {
          lastMessageTime = createTime
        }
      }, beginTimestamp, endTimestamp)
    }

    return {
      unit: 'day',
      dailyDistribution: this.completeDailyDistribution(dailyDistribution, firstMessageTime, lastMessageTime),
      totalMessages,
      firstMessageTime: firstMessageTime || null,
      lastMessageTime: lastMessageTime || null,
      beginTimestamp,
      endTimestamp
    }
  }

  private async getAggregateWithFallback(
    sessionIds: string[],
    beginTimestamp = 0,
    endTimestamp = 0,
    window?: any,
    force = false
  ): Promise<{ success: boolean; data?: any; source?: string; error?: string }> {
    const cacheKey = this.buildAggregateCacheKey(sessionIds, beginTimestamp, endTimestamp)

    if (force) {
      if (this.aggregateCache) this.aggregateCache = null
      if (this.fallbackAggregateCache) this.fallbackAggregateCache = null
    }

    if (!force && this.aggregateCache && this.aggregateCache.key === cacheKey) {
      if (Date.now() - this.aggregateCache.updatedAt < 5 * 60 * 1000) {
        return { success: true, data: this.aggregateCache.data, source: 'cache' }
      }
    }

    // 尝试从文件加载缓存
    if (!force) {
      const fileCache = await this.loadCacheFromFile()
      if (fileCache && fileCache.key === cacheKey) {
        this.aggregateCache = fileCache
        return { success: true, data: fileCache.data, source: 'file-cache' }
      }
    }

    if (this.aggregatePromise && this.aggregatePromise.key === cacheKey) {
      return this.aggregatePromise.promise
    }

    const promise = (async () => {
      const result = await wcdbService.getAggregateStats(sessionIds, beginTimestamp, endTimestamp)
      if (result.success && result.data && result.data.total > 0) {
        this.aggregateCache = { key: cacheKey, data: result.data, updatedAt: Date.now() }
        return { success: true, data: result.data, source: 'dll' }
      }

      if (this.fallbackAggregateCache && this.fallbackAggregateCache.key === cacheKey) {
        if (Date.now() - this.fallbackAggregateCache.updatedAt < 5 * 60 * 1000) {
          return { success: true, data: this.fallbackAggregateCache.data, source: 'cursor-cache' }
        }
      }

      if (window) {
        this.setProgress(window, '原生聚合为0，使用游标统计...', 45)
      }

      const data = await this.computeAggregateByCursor(sessionIds, beginTimestamp, endTimestamp)
      this.fallbackAggregateCache = { key: cacheKey, data, updatedAt: Date.now() }
      this.aggregateCache = { key: cacheKey, data, updatedAt: Date.now() }
      return { success: true, data, source: 'cursor' }
    })()

    this.aggregatePromise = { key: cacheKey, promise }
    try {
      const result = await promise
      // 如果计算成功，同时写入此文件缓存
      if (result.success && result.data && result.source !== 'cache') {
        this.saveCacheToFile({ key: cacheKey, data: this.aggregateCache?.data, updatedAt: Date.now() })
      }
      return result
    } finally {
      if (this.aggregatePromise && this.aggregatePromise.key === cacheKey) {
        this.aggregatePromise = null
      }
    }
  }

  private getCacheFilePath(): string {
    return join(app.getPath('documents'), 'WeFlow', 'analytics_cache.json')
  }

  private async loadCacheFromFile(): Promise<{ key: string; data: any; updatedAt: number } | null> {
    try {
      const raw = await readFile(this.getCacheFilePath(), 'utf-8')
      return JSON.parse(raw)
    } catch { return null }
  }

  private async saveCacheToFile(data: any) {
    try {
      await writeFile(this.getCacheFilePath(), JSON.stringify(data))
    } catch (e) {
      console.error('保存统计缓存失败:', e)
    }
  }

  private normalizeAggregateSessions(
    sessions: Record<string, any> | undefined,
    idMap: Record<string, string> | undefined
  ): Record<string, any> {
    if (!sessions) return {}
    if (!idMap) return sessions
    const keys = Object.keys(sessions)
    if (keys.length === 0) return sessions
    const numericKeys = keys.every((k) => /^\d+$/.test(k))
    if (!numericKeys) return sessions
    const remapped: Record<string, any> = {}
    for (const [id, stat] of Object.entries(sessions)) {
      const username = idMap[id] || id
      remapped[username] = stat
    }
    return remapped
  }

  private async logAggregateDiagnostics(sessionIds: string[]): Promise<void> {
    const samples = sessionIds.slice(0, 5)
    const results = await Promise.all(samples.map(async (sessionId) => {
      const countResult = await wcdbService.getMessageCount(sessionId)
      return { sessionId, success: countResult.success, count: countResult.count, error: countResult.error }
    }))
    void results
  }

  async getExcludedUsernames(): Promise<{ success: boolean; data?: string[]; error?: string }> {
    try {
      return { success: true, data: this.getExcludedUsernamesList() }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  async setExcludedUsernames(usernames: string[]): Promise<{ success: boolean; data?: string[]; error?: string }> {
    try {
      const normalized = this.normalizeExcludedUsernames(usernames)
      this.configService.set('analyticsExcludedUsernames', normalized)
      await this.clearCache()
      return { success: true, data: normalized }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  async getExcludeCandidates(): Promise<{ success: boolean; data?: Array<{ username: string; displayName: string; avatarUrl?: string; wechatId?: string }>; error?: string }> {
    try {
      const conn = await this.ensureConnected()
      if (!conn.success || !conn.cleanedWxid) return { success: false, error: conn.error }

      const excluded = this.getExcludedUsernamesSet()
      const sessionInfo = await this.getPrivateSessions(conn.cleanedWxid, new Set())

      const usernames = new Set<string>(sessionInfo.usernames)
      for (const name of excluded) usernames.add(name)

      if (usernames.size === 0) {
        return { success: true, data: [] }
      }

      const usernameList = Array.from(usernames)
      const [displayNames, avatarUrls, aliasMap] = await Promise.all([
        wcdbService.getDisplayNames(usernameList),
        wcdbService.getAvatarUrls(usernameList),
        this.getAliasMap(usernameList)
      ])

      const entries = usernameList.map((username) => {
        const displayName = displayNames.success && displayNames.map
          ? (displayNames.map[username] || username)
          : username
        const avatarUrl = avatarUrls.success && avatarUrls.map
          ? avatarUrls.map[username]
          : undefined
        const alias = aliasMap[username]
        const wechatId = alias || (!username.startsWith('wxid_') ? username : '')
        return { username, displayName, avatarUrl, wechatId }
      })

      return { success: true, data: entries }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  private reports = new Map<string, Promise<ReceptionStats>>()
  private statsDir() { return join(app.getPath('userData'), 'private-statistics') }
  async receptionStats(from: string, to: string, force: boolean, valid: () => boolean) {
    const first = new Date(from + 'T00:00:00'), last = new Date(to + 'T00:00:00')
    if (![from, to].every(v => /^\d{4}-\d\d-\d\d$/.test(v)) || !valid() ||
      this.formatDayKey(+first/1000) !== from || this.formatDayKey(+last/1000) !== to || first > last) throw new Error('dates')
    last.setDate(last.getDate()+1)
    const start = +first/1000, end = +last/1000 - 1
    const owner = this.configService.getMyWxidCleaned()
    if (!owner) throw new Error('account')
    const excluded = this.getExcludedUsernamesSet()
    const key = createHash('sha256').update(JSON.stringify([1,owner,start,end,[...excluded].sort()])).digest('hex')
    const file = join(this.statsDir(), key+'.json')
    if (!force) {
      try {
        const cached = JSON.parse(await readFile(file, 'utf8'))
        if (cached.updated && cached.statistics && cached.rankings && cached.timeDistribution && cached.selfSentDailyDistribution) return cached as ReceptionStats
      } catch { /* 首次或损坏的快照重建 */ }
    }
    const running = this.reports.get(key)
    if (running) return running
    const calculate = async (): Promise<ReceptionStats> => {
      const conn = await this.ensureConnected()
      if (!conn.success || !valid() || conn.cleanedWxid !== owner) throw new Error('not connected')
      const { usernames } = await this.getPrivateSessions(owner, excluded, true)
      const d = await this.computeAggregateByCursor(usernames, start, end, valid)
      if (!valid()) throw new Error('scope')
      const ids = Object.keys(d.sessions).sort((a,b) => d.sessions[b].total - d.sessions[a].total).slice(0,20)
      const names = ids.length ? await wcdbService.getDisplayNames(ids) : null
      const avatars = ids.length ? await wcdbService.getAvatarUrls(ids) : null
      const c = d.typeCounts, text = (c[1]||0)+(c[244813135921]||0)
      const data: ReceptionStats = {
        updated: Date.now(),
        statistics: { totalMessages:d.total, textMessages:text, imageMessages:c[3]||0, voiceMessages:c[34]||0,
          videoMessages:c[43]||0, emojiMessages:c[47]||0, otherMessages:d.total-text-[3,34,43,47].reduce((n,k)=>n+(c[k]||0),0),
          sentMessages:d.sent, receivedMessages:d.received, firstMessageTime:d.firstTime||null, lastMessageTime:d.lastTime||null,
          activeDays:Object.keys(d.daily).length, messageTypeCounts:c },
        rankings:ids.map(username=>({ username, displayName:names?.map?.[username] || username,
          avatarUrl:avatars?.map?.[username], messageCount:d.sessions[username].total, sentCount:d.sessions[username].sent,
          receivedCount:d.sessions[username].received, lastMessageTime:d.sessions[username].lastTime })),
        timeDistribution:{ hourlyDistribution:d.hourly, weekdayDistribution:{...d.weekday,7:d.weekday[0]||0}, monthlyDistribution:d.monthly },
        selfSentDailyDistribution:{ unit:'day', dailyDistribution:this.completeDailyDistribution(d.sentDaily,start,Math.min(end,Math.floor(Date.now()/1000))),
          totalMessages:d.sent,firstMessageTime:d.firstTime||null,lastMessageTime:d.lastTime||null,beginTimestamp:start,endTimestamp:end }
      }
      if (!valid()) throw new Error('scope')
      await mkdir(this.statsDir(), {recursive:true})
      await writeFile(file+'.tmp', JSON.stringify(data), {mode:0o600})
      await rename(file+'.tmp',file)
      return data
    }
    const task = calculate().finally(() => this.reports.delete(key))
    this.reports.set(key, task)
    return task
  }

  async getOverallStatistics(force = false): Promise<{ success: boolean; data?: ChatStatistics; error?: string }> {
    try {
      const conn = await this.ensureConnected()
      if (!conn.success || !conn.cleanedWxid) return { success: false, error: conn.error }

      const sessionInfo = await this.getPrivateSessions(conn.cleanedWxid)
      if (sessionInfo.usernames.length === 0) {
        return { success: false, error: '未找到消息会话' }
      }

      const { BrowserWindow } = require('electron')
      const win = BrowserWindow.getAllWindows()[0]
      this.setProgress(win, '正在执行原生数据聚合...', 30)

      const result = await this.getAggregateWithFallback(sessionInfo.usernames, 0, 0, win, force)

      if (!result.success || !result.data) {
        return { success: false, error: result.error || '聚合统计失败' }
      }

      this.setProgress(win, '同步分析结果...', 90)
      const d = result.data
      if (d.total === 0 && sessionInfo.usernames.length > 0) {
        await this.logAggregateDiagnostics(sessionInfo.usernames)
      }

      const textTypes = [1, 244813135921]
      let textMessages = 0
      for (const t of textTypes) textMessages += (d.typeCounts[t] || 0)
      const imageMessages = d.typeCounts[3] || 0
      const voiceMessages = d.typeCounts[34] || 0
      const videoMessages = d.typeCounts[43] || 0
      const emojiMessages = d.typeCounts[47] || 0
      const otherMessages = d.total - textMessages - imageMessages - voiceMessages - videoMessages - emojiMessages

      // 估算活跃天数（按月分布估算或从日期列表中提取，由于 C++ 只返回了月份映射，
      // 我们这里暂时返回月份数作为参考，或者如果需要精确天数，原生层需要返回 Set 大小）
      // 为了性能，我们先用月份数，或者后续再优化 C++ 返回 activeDays 计数。
      // 当前 C++ 逻辑中 gs.monthly.size() 就是活跃月份。
      const activeMonths = Object.keys(d.monthly).length

      return {
        success: true,
        data: {
          totalMessages: d.total,
          textMessages,
          imageMessages,
          voiceMessages,
          videoMessages,
          emojiMessages,
          otherMessages: Math.max(0, otherMessages),
          sentMessages: d.sent,
          receivedMessages: d.received,
          firstMessageTime: d.firstTime || null,
          lastMessageTime: d.lastTime || null,
          activeDays: activeMonths * 20, // 粗略估算，或改为返回活跃月份
          messageTypeCounts: d.typeCounts
        }
      }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  async getContactRankings(
    limit: number = 20,
    beginTimestamp: number = 0,
    endTimestamp: number = 0
  ): Promise<{ success: boolean; data?: ContactRanking[]; error?: string }> {
    try {
      const conn = await this.ensureConnected()
      if (!conn.success || !conn.cleanedWxid) return { success: false, error: conn.error }

      const sessionInfo = await this.getPrivateSessions(conn.cleanedWxid)
      if (sessionInfo.usernames.length === 0) {
        return { success: false, error: '未找到消息会话' }
      }

      const result = await this.getAggregateWithFallback(sessionInfo.usernames, beginTimestamp, endTimestamp)
      if (!result.success || !result.data) {
        return { success: false, error: result.error || '聚合统计失败' }
      }

      const d = result.data
      const sessions = this.normalizeAggregateSessions(d.sessions, d.idMap)
      const usernames = Object.keys(sessions)
      const [displayNames, avatarUrls, aliasMap] = await Promise.all([
        wcdbService.getDisplayNames(usernames),
        wcdbService.getAvatarUrls(usernames),
        this.getAliasMap(usernames)
      ])

      const rankings: ContactRanking[] = usernames
        .map((username) => {
          const stat = sessions[username]
          const displayName = displayNames.success && displayNames.map
            ? (displayNames.map[username] || username)
            : username
          const avatarUrl = avatarUrls.success && avatarUrls.map
            ? avatarUrls.map[username]
            : undefined
          const alias = aliasMap[username] || ''
          const wechatId = alias || (!username.startsWith('wxid_') ? username : '')
          return {
            username,
            displayName,
            avatarUrl,
            wechatId,
            messageCount: stat.total,
            sentCount: stat.sent,
            receivedCount: stat.received,
            lastMessageTime: stat.lastTime || null
          }
        })
        .sort((a, b) => b.messageCount - a.messageCount)
        .slice(0, limit)

      return { success: true, data: rankings }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  async getTimeDistribution(): Promise<{ success: boolean; data?: TimeDistribution; error?: string }> {
    try {
      const conn = await this.ensureConnected()
      if (!conn.success || !conn.cleanedWxid) return { success: false, error: conn.error }

      const sessionInfo = await this.getPrivateSessions(conn.cleanedWxid)
      if (sessionInfo.usernames.length === 0) {
        return { success: false, error: '未找到消息会话' }
      }

      const result = await this.getAggregateWithFallback(sessionInfo.usernames, 0, 0)
      if (!result.success || !result.data) {
        return { success: false, error: result.error || '聚合统计失败' }
      }

      const d = result.data

      // SQLite strftime('%w') 返回 0=周日, 1=周一...6=周六
      // 前端期望 1=周一...7=周日
      const weekdayDistribution: Record<number, number> = {}
      for (const [w, count] of Object.entries(d.weekday)) {
        const sqliteW = parseInt(w, 10)
        const jsW = sqliteW === 0 ? 7 : sqliteW
        weekdayDistribution[jsW] = count as number
      }

      // 补全 24 小时
      const hourlyDistribution: Record<number, number> = {}
      for (let i = 0; i < 24; i++) {
        hourlyDistribution[i] = d.hourly[i] || 0
      }

      return {
        success: true,
        data: {
          hourlyDistribution,
          weekdayDistribution,
          monthlyDistribution: d.monthly
        }
      }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  async getSelfSentDailyDistribution(
    beginTimestamp: number = 0,
    endTimestamp: number = 0,
    force = false
  ): Promise<{ success: boolean; data?: SelfSentDailyDistribution; error?: string }> {
    try {
      const conn = await this.ensureConnected()
      if (!conn.success || !conn.cleanedWxid) return { success: false, error: conn.error }

      const sessionInfo = await this.getPrivateSessions(conn.cleanedWxid)
      if (sessionInfo.usernames.length === 0) {
        return { success: false, error: '未找到消息会话' }
      }

      const cacheKey = `self-sent-daily-${this.buildAggregateCacheKey(sessionInfo.usernames, beginTimestamp, endTimestamp)}`
      if (force) this.selfSentDailyCache = null

      if (!force && this.selfSentDailyCache && this.selfSentDailyCache.key === cacheKey) {
        if (Date.now() - this.selfSentDailyCache.updatedAt < 5 * 60 * 1000) {
          return { success: true, data: this.selfSentDailyCache.data }
        }
      }

      const data = await this.computeSelfSentDailyDistribution(
        sessionInfo.usernames,
        conn.cleanedWxid,
        beginTimestamp,
        endTimestamp
      )
      const verifiedData = data

      this.selfSentDailyCache = { key: cacheKey, data: verifiedData, updatedAt: Date.now() }

      return { success: true, data: verifiedData }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  async clearCache(): Promise<{ success: boolean; error?: string }> {
    await rm(this.statsDir(), { recursive: true, force: true }).catch(() => {})
    this.aggregateCache = null
    this.fallbackAggregateCache = null
    this.selfSentDailyCache = null
    this.aggregatePromise = null
    try {
      await rm(this.getCacheFilePath(), { force: true })
      return { success: true }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }
}

export const analyticsService = new AnalyticsService()
