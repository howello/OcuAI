import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import type { ConfigService } from '../electron/services/config'
import { AssistantReplyService } from '../electron/services/assistantReplyService'
import { chooseConversation, getReplyContext, type AssistantChats } from '../electron/services/assistantContextService'
import { readAssistantModel, streamReply, usesThinkingFallback } from '../electron/services/assistantStreamService'
import { AssistantMemory, collectHistory, type MemoryRecord } from '../electron/services/assistantMemory'
import type { ChatSession, ContactInfo, Message } from '../electron/services/chatService'
import type { AssistantStatus } from '../shared/assistant'
import { initializationFailure } from '../electron/services/wcdbConnectionError'

async function setup(t: TestContext, respond: (res: ServerResponse, count: number) => void) {
  const bodies: any[] = []
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.headers.authorization, 'Bearer synthetic')
    let body = ''
    for await (const chunk of req) body += chunk
    bodies.push(JSON.parse(body))
    respond(res, bodies.length)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No port')
  const settings = {
    aiInsightApiBaseUrl: 'http://127.0.0.1:' + address.port + '/v1/',
    aiInsightApiModel: 'fake', aiInsightApiKey: 'synthetic',
    onboardingDone: true, assistantUseChatHistory: false, assistantTimeoutMs: 2000, aiModelApiMaxTokens: 1000
  }
  const config = {
    get: (key: keyof typeof settings) => settings[key],
    getMyWxidCleaned: () => 'me', isUnlocked: () => true
  } as unknown as ConfigService
  const model = readAssistantModel(config)
  const copied: string[] = []
  const deltas: string[] = []
  const statuses: string[] = []
  const send = (signal = new AbortController().signal) => streamReply(model, '', signal, text => deltas.push(text))
  const service = new AssistantReplyService(config, {} as AssistantChats, {
    status: value => statuses.push(value.state), delta: text => deltas.push(text), copy: text => copied.push(text)
  })
  return { bodies, config, settings, model, copied, deltas, statuses, send, service }
}

const chunk = (content: string) => 'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\r\n\r\n'
const done = 'data: [DONE]\r\n\r\n'

test('初始化 -101 提示保留失败状态，其他错误保留原文', () => {
  const failure = initializationFailure('操作失败，错误码: -101')
  assert.equal(failure.success, false)
  assert.equal(failure.failureStage, 'initialization')
  assert.match(failure.error!, /WCDB.*初始化失败.*-101.*尚未打开数据库/)
  for (const message of ['操作失败，错误码: -1010', 'WCDB 未能成功初始化 (错误码: -2303)']) {
    assert.equal(initializationFailure(message).error, message)
  }
})

test('配置未完成或仅打开助手时，不读取聊天记录，也不更改原有偏好', async t => {
  const f = await setup(t, res => res.end(chunk('通用\n回复二\n回复三') + done))
  f.settings.assistantUseChatHistory = true
  f.settings.onboardingDone = false
  let reads = 0
  const replies = new AssistantReplyService(f.config, {
    getSessions: async () => { reads++; return { success: true, sessions: [] } },
    getLatestMessages: async () => { reads++; return { success: true, messages: [] } }
  }, { status: () => {}, delta: () => {}, copy: text => f.copied.push(text) })
  await replies.generate()
  assert.equal(f.settings.onboardingDone, false)
  f.settings.onboardingDone = true
  replies.setGeneralOnly(true)
  await replies.generate()
  assert.equal(reads, 0)
  assert.equal(f.bodies.length, 2)
  assert.deepEqual(f.copied, [])
  assert.ok(f.bodies.every(body => body.messages[1].content === '请写三条通用回复。'))
  assert.equal(f.settings.assistantUseChatHistory, true)
  replies.setGeneralOnly(false)
  assert.equal(replies.chatAvailable, true)
})

test('分包中文、多行 SSE、推理字段和完整复制', async t => {
  const f = await setup(t, async res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(': ping\r\n\r\ndata: {"choices":\r\ndata: [{"delta":{"reasoning_content":"hidden"}}]}\r\n\r\n')
    const bytes = Buffer.from(chunk('收到'))
    const boundary = bytes.indexOf('收') + 1
    res.write(bytes.subarray(0, boundary))
    await delay(10)
    res.write(bytes.subarray(boundary))
    res.end(chunk('，谢谢。\n二\n三') + done)
  })
  await f.service.generate()
  const body = f.bodies[0]
  assert.equal(body.stream, true)
  assert.equal(body.model, 'fake')
  assert.equal(body.max_tokens, 360)
  assert.equal(body.temperature, 0.7)
  assert.deepEqual(body.thinking, { type: 'disabled' })
  assert.equal(body.enable_thinking, false)
  assert.equal(body.messages[1].content, '请写三条通用回复。')
  assert.deepEqual(f.deltas, ['收到', '，谢谢。\n二\n三'])
  assert.equal(f.statuses.at(-1), 'ready')
  assert.deepEqual(f.copied, [])
  f.service.copyChoice(1, 0)
  assert.deepEqual(f.copied, ['收到，谢谢。'])
  assert.equal(f.statuses.at(-1), 'done')
})

test('只有拒绝思考字段才重试一次，按端点和模型缓存', async t => {
  const f = await setup(t, (res, count) => {
    if (count === 1) res.writeHead(400).end('unknown parameter enable_thinking')
    else res.end(chunk('收到') + 'data: {"choices":[{"finish_reason":"stop"}]}\n\n')
  })
  assert.equal(await f.send(), '收到')
  assert.equal(usesThinkingFallback(f.model), true)
  assert.equal(usesThinkingFallback({ ...f.model, model: 'another' }), false)
  await f.send()
  assert.equal(f.bodies.length, 3)
  assert.ok(f.bodies[0].thinking)
  assert.ok(f.bodies.slice(1).every(body => !('enable_thinking' in body) && !('thinking' in body)))
})

test('其他 400 不重试，服务端错误正文不外泄', async t => {
  const f = await setup(t, res => res.writeHead(400).end('private unsupported model'))
  await assert.rejects(f.send(), { message: '模型请求失败（HTTP 400）。' })
  assert.equal(f.bodies.length, 1)
})

test('兼容只有单换行和末尾无换行的事件', async t => {
  const f = await setup(t, res => res.end([chunk('甲').trim(), chunk('乙').trim(), done.trim()].join('\n')))
  assert.equal(await f.send(), '甲乙')
  assert.deepEqual(f.deltas, ['甲', '乙'])
})

test('流式响应期间切换账号，迟到的正文不会显示或复制', async t => {
  const f = await setup(t, res => {
    f.config.getMyWxidCleaned = () => 'different'
    res.end(chunk('旧账号') + done)
  })
  await f.service.generate()
  assert.deepEqual(f.deltas, [])
  assert.deepEqual(f.copied, [])
  assert.equal(f.statuses.at(-1), 'error')
})

test('等待会话时取消，不会发出模型请求', async t => {
  const f = await setup(t, res => res.end(done))
  f.settings.assistantUseChatHistory = true
  const replies = new AssistantReplyService(f.config, {
    getSessions: async () => { await delay(10); return { success: true, sessions: [] } },
    getLatestMessages: async () => { throw new Error('不应读消息') }
  }, { status: () => {}, delta: () => {}, copy: text => f.copied.push(text) })
  const pending = replies.generate()
  replies.cancel()
  await pending
  assert.deepEqual(f.bodies, [])
  assert.deepEqual(f.copied, [])
})

test('断流、空流、损坏事件、截断与内嵌推理均不复制', async t => {
  const samples = [chunk('未完成'), done, 'data: invalid\n\n', chunk('截断') + 'data: {"choices":[{"finish_reason":"length"}]}\n\n',
    chunk('<thi') + chunk('nk>hidden</think>') + done, 'data: {"error":"private"}\n\n']
  const f = await setup(t, (res, count) => res.end(samples[count - 1]))
  for (const _sample of samples) {
    await f.service.generate()
    assert.equal(f.statuses.at(-1), 'error')
  }
  assert.ok(!f.deltas.join('').includes('hidden'))
  assert.deepEqual(f.copied, [])
})

test('快速重启和主动取消时旧任务无法写入剪贴板', async t => {
  let received!: () => void
  const first = new Promise<void>(resolve => { received = resolve })
  const f = await setup(t, (res, count) => {
    if (count === 2) return res.end(chunk('新\n另一个\n再一条') + done)
    received()
    res.write(chunk('旧'))
    setTimeout(() => res.end(done), 60)
  })
  const pending = f.service.generate()
  await first
  await f.service.generate()
  f.service.copyChoice(1, 0)
  const cancel = f.service.generate()
  f.service.cancel()
  await Promise.all([pending, cancel, delay(80)])
  assert.deepEqual(f.copied, ['新'])
  assert.equal(f.statuses.at(-1), 'idle')
})

test('超时关闭请求，保持原剪贴板', async t => {
  const f = await setup(t, res => res.write(chunk('等待')))
  f.settings.assistantTimeoutMs = 60
  await f.service.generate()
  assert.equal(f.statuses.at(-1), 'error')
  assert.deepEqual(f.copied, [])
})

test('未配置和锁定状态都不发起网络请求', async t => {
  const f = await setup(t, res => res.end(done))
  f.config.isUnlocked = () => false
  await f.service.generate()
  f.config.isUnlocked = () => true
  f.settings.aiInsightApiKey = ''
  await f.service.generate()
  assert.equal(f.bodies.length, 0)
  assert.deepEqual(f.copied, [])
  assert.equal(f.statuses.filter(state => state === 'error').length, 2)
})

const sessions = [
  { username: 'friend', displayName: '昵称', lastTimestamp: 7 },
  { username: 'newer', displayName: '最新', lastTimestamp: 12 },
  ...['filehelper', 'gh_news', 'one@chatroom', 'me'].map(username => ({ username, displayName: '群名', lastTimestamp: 22 }))
] as ChatSession[]
function msg(id: number, text: string, time: number, isSend = 0, localType = 1) {
  return { localId: id, createTime: time, isSend, localType, parsedContent: text, sortSeq: id } as Message
}
const now = Math.floor(Date.now() / 1000) - 100
function fixture(messages: Message[]): AssistantChats {
  return {
    getSessions: async () => ({ success: true, sessions }),
    getLatestMessages: async () => ({ success: true, messages })
  }
}

test('打开的私聊优先于最新私聊，备注和别名可匹配，歧义明确降级，群聊停止', () => {
  const contacts = [{ username: 'friend', remark: '备注', nickname: '昵称', type: 'friend' }] as ContactInfo[]
  const selected = chooseConversation(sessions, contacts, 'me', ['备注'])
  assert.deepEqual(selected, { name: '备注', source: 'current', sessionId: 'friend' })
  assert.equal(chooseConversation(sessions, contacts, 'me', ['昵称']).sessionId, 'friend')
  contacts.push({ username: 'newer', nickname: '昵称', type: 'friend' } as ContactInfo)
  for (const hints of [[], ['昵称'], ['陌生标题'], ['备注', '最新']]) {
    const recent = chooseConversation(sessions, contacts, 'me', hints)
    assert.equal(recent.source, 'recent')
    assert.equal(recent.sessionId, 'newer')
  }
  for (const title of ['群名', '未知群（38）', '示例群 (12人)']) {
    assert.throws(() => chooseConversation(sessions, contacts, 'me', [title]), /群聊/)
  }
})

test('只取目标私聊文字，排除跨会话消息、非文字，按时间顺序返回', async () => {
  const chats = fixture([msg(2, '第二条', 2), msg(3, '图片', 3, 0, 3), msg(1, '第一条', 1, 1),
    Object.assign(msg(4, '别人的消息', 4), { sessionId: 'other' })])
  const signal = new AbortController().signal
  const result = await getReplyContext(chats, 'me', signal, async () => ['昵称'])
  assert.equal(result.sessionId, 'friend')
  assert.deepEqual(result.recent.map(m => m.text), ['第一条', '第二条'])
  assert.equal((await getReplyContext(chats, 'me', signal, async () => { throw Error() })).source, 'recent')
  await assert.rejects(getReplyContext(chats, '', signal), /账号/)
  await assert.rejects(getReplyContext(fixture([]), 'me', signal), /文字消息/)
})

test('识别出群聊时不读消息，也不会向模型发送任何材料', async t => {
  const f = await setup(t, res => res.end(done))
  f.settings.assistantUseChatHistory = true
  let reads = 0
  const chats = fixture([])
  chats.getLatestMessages = async () => { reads++; return { success: true, messages: [] } }
  const replies = new AssistantReplyService(f.config, chats, {
    status: value => f.statuses.push(value.state), copy: () => assert.fail(), delta: () => {}
  }, async () => ['群名'])
  await replies.generate()
  assert.equal(reads, 0)
  assert.equal(f.bodies.length, 0)
  assert.equal(f.statuses.at(-1), 'error')
})

test('只接受当前请求的有效选项，切换账号、锁定、重试和重复点击不会误复制', async t => {
  const f = await setup(t, res => res.end(chunk('1. 一\n2. 二\n3. 三') + done))
  await f.service.generate()
  await f.service.generate()
  f.service.copyChoice(1, 1)
  f.service.copyChoice(2, -1)
  f.service.copyChoice(2, 1.5)
  assert.deepEqual(f.copied, [])
  f.service.copyChoice(2, 2)
  f.service.copyChoice(2, 1)
  await f.service.generate()
  f.service.setLocked(true)
  f.service.copyChoice(3, 1)
  f.service.setLocked(false)
  await f.service.generate()
  f.config.getMyWxidCleaned = () => 'different'
  f.service.copyChoice(4, 0)
  assert.deepEqual(f.copied, ['三'])
})

test('不足三条、重复或多余的选项不可复制', async t => {
  const f = await setup(t, (res, n) => res.end(chunk(['甲\n乙', '甲！\n甲。\n丙', '一\n二\n三\n四'][n - 1]) + done))
  for (let i = 0; i < 3; i++) {
    await f.service.generate()
    f.service.copyChoice(i + 1, 0)
    assert.equal(f.statuses.at(-1), 'error')
  }
  assert.deepEqual(f.copied, [])
})

test('摘要按独立页取 90 天内最近 300 条文字，去重并增量处理同秒消息', async () => {
  const rows = Array.from({ length: 450 }, (_, i) => msg(i + 1, '文本', now - 1, i % 2, i % 5 ? 1 : 3)).reverse()
  const chats = fixture([])
  chats.getMessagesByOffsetStable = async (_session, offset, limit) => ({
    success: true, messages: rows.slice(offset, offset + limit), hasMore: offset + limit < rows.length, nextOffset: offset + limit
  })
  const result = await collectHistory(chats, 'friend', undefined, () => true, now)
  assert.equal(result.length, 300)
  assert.equal(result.at(-1)?.id, 450)
  const extra = await collectHistory(chats, 'friend', { time: now - 1, seq: 448, id: 448 }, () => true, now)
  assert.deepEqual(extra.map(m => m.id), [449, 450])
  const boundary = now - 90 * 86400
  const dated = fixture([msg(1, '旧', boundary - 1), msg(2, '边界', boundary), msg(2, '边界', boundary)])
  assert.deepEqual((await collectHistory(dated, 'friend', undefined, () => true, now)).map(m => m.id), [2])
})

test('先生成三条，再后台摘要。下一次使用已存摘要，新摘要只发送增量且不重复', async t => {
  let finish!: () => void
  const paused = new Promise<void>(resolve => { finish = resolve })
  const f = await setup(t, async (res, n) => {
    if (n === 2) await paused
    res.end(chunk(n === 2 || n === 4 ? '摘要' + n : '甲\n乙\n丙') + done)
  })
  f.settings.assistantUseChatHistory = true
  const records = new Map<string, MemoryRecord>()
  const memory = new AssistantMemory({
    read: async (account, id) => records.get(account + id),
    write: async (account, id, record) => { records.set(account + id, record) },
    clear: () => records.clear()
  }, () => {})
  const rows = [msg(1, '第一段', now - 1)]
  const states: AssistantStatus[] = []
  const chats = fixture(rows)
  const replies = new AssistantReplyService(f.config, chats, {
    status: state => states.push(state), copy: text => f.copied.push(text), delta: () => {}
  }, async () => ['昵称'], memory)
  await replies.generate()
  assert.equal(states.at(-1)?.state, 'ready')
  assert.equal(records.size, 0)
  assert.ok(!f.bodies[0].messages[1].content.includes('昵称'))
  assert.ok(!f.bodies[0].messages[1].content.includes('friend'))
  finish()
  for (let i = 0; i < 120 && !records.size; i++) await delay(10)
  assert.equal(records.get('mefriend')?.summary, '摘要2')
  rows.push(msg(2, '第二段', now))
  await replies.generate()
  assert.ok(f.bodies[2].messages[1].content.includes('摘要2'))
  await memory.schedule(chats, 'me', 'friend', f.model, () => true)
  assert.equal(f.bodies.length, 4)
  const delta = JSON.parse(f.bodies[3].messages[1].content)
  assert.equal(delta.previousSummary, '摘要2')
  assert.deepEqual(delta.newMessages.map((m: any) => m.text), ['第二段'])
  assert.equal(records.get('mefriend')?.summary, '摘要4')
  assert.equal(await memory.read('other', 'friend'), undefined)
  assert.ok(memory.clear('me'))
  assert.equal(records.size, 0)
})

test('关闭历史功能后后台不写摘要，摘要失败不影响已生成的回复', async t => {
  const f = await setup(t, res => res.end(chunk('甲\n乙\n丙') + done))
  let writes = 0
  const memory = new AssistantMemory({
    read: async () => undefined, write: async () => { writes++ }, clear: () => {}
  }, () => {})
  const chats = fixture([msg(1, '合成', now)])
  const job = memory.schedule(chats, 'me', 'friend', f.model, () => true)
  memory.cancel()
  await job
  assert.equal(writes, 0)
  assert.equal(f.bodies.length, 0)
  f.settings.assistantUseChatHistory = true
  const broken = new AssistantMemory({
    read: async () => { throw Error('storage') }, write: async () => { writes++ }, clear: () => {}
  }, () => {})
  const replies = new AssistantReplyService(f.config, chats, {
    status: () => {}, copy: text => f.copied.push(text), delta: () => {}
  }, async () => ['昵称'], broken)
  await replies.generate()
  replies.copyChoice(1, 1)
  assert.deepEqual(f.copied, ['乙'])
  assert.equal(broken.state, 'failed')
  assert.equal(f.bodies.length, 1)
  assert.equal(writes, 0)
})
