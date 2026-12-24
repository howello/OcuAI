import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createServer, type ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import type { ConfigService } from '../electron/services/config'
import { AssistantReplyService } from '../electron/services/assistantReplyService'
import { listPeople, getReplyContext, textMessages, type AssistantChats } from '../electron/services/assistantContextService'
import { readAssistantModel, streamReply, usesThinkingFallback } from '../electron/services/assistantStreamService'
import { AssistantMemory, collectHistory, customerProfile, type MemoryRecord } from '../electron/services/assistantMemory'
import { assessStage, inferStage, stageGuidance } from '../electron/services/assistantStage'
import type { ChatSession, ContactInfo, Message } from '../electron/services/chatService'
import type { AssistantStatus } from '../shared/assistant'
import { AssistantClinic, countStyle } from '../electron/services/assistantClinic'
import { consultation, checkChoices, collectQuotes } from '../electron/services/assistantConsultation'
import { parseChoices } from '../electron/services/assistantReplyService'
import { consultationStages, type KnowledgeItem } from '../shared/clinic'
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
  const pending = replies.openContacts()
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

const chosen = listPeople(sessions, [], 'me').find(p => p.sessionId === 'friend')!

test('各咨询阶段有独立指引，处理否定、假设和阶段回退，仅依据对方文字判断', () => {
  const examples = [
    '您好', '近视600度', '想了解半飞秒', '多少钱', '我有点担心', '想摘镜', '想约个时间',
    '我已经预约好了', '周末能检查吗', '检查完了', '术前准备有哪些', '我上周做了全飞秒', '明天复查', '请不要再联系我'
  ]
  const stage = (content: string) => inferStage(textMessages([msg(1, content, now)], 'friend'))
  assert.deepEqual(examples.map(stage), consultationStages)
  assert.equal(new Set(Object.values(stageGuidance)).size, consultationStages.length)
  assert.equal(stage('还没预约好'), '预约咨询')
  assert.notEqual(stage('如果术后第一天需要请假吗'), '术后服务')
  assert.notEqual(stage('检查完了吗？'), '已检查')
  assert.equal(stage('已取消预约'), '了解需求')
  const rows = textMessages([msg(1, '已预约', now), msg(2, '我想再考虑一下', now + 1), msg(3, '明天复查', now + 2, 1)], 'friend')
  assert.equal(inferStage(rows), '了解需求')
  assert.equal(assessStage([], { previous: '术前准备' }).stage, '术前准备')
})

test('明确拒绝跟进优先于锁定阶段，普通追问不会解除暂停，明确恢复后才允许继续', () => {
  const updates = textMessages([msg(1, '不要再联系我', now), msg(2, '检查价格呢', now + 1)], 'friend')
  const locked = { previous: '预约咨询', locked: true, updates }
  const policy = consultation(new AssistantClinic().snapshot('me'), updates, new Date(), [], locked)
  assert.equal(policy.stage, '暂停跟进')
  assert.equal(policy.stageLocked, false)
  assert.throws(() => checkChoices(['我明天再联系您'], policy), /邀约/)
  assert.doesNotThrow(() => checkChoices(['好的，后续不会再联系您。'], policy))
  assert.equal(assessStage([], { ...locked, optOut: true }).stage, '暂停跟进')
  const resume = textMessages([msg(3, '可以再联系我', now + 2)], 'friend')
  assert.equal(assessStage(resume, { ...locked, optOut: true }).stage, '预约咨询')
})

test('按最后消息排序、名称与备注只作标记，不自动选择，不展示群聊、本人或系统会话', () => {
  const contacts = [{ username: 'friend', remark: '备注', nickname: '昵称', type: 'friend' }] as ContactInfo[]
  const people = listPeople(sessions, contacts, 'me', ['备注'])
  assert.deepEqual(people.map(p => p.sessionId), ['newer', 'friend'])
  assert.equal(people[1].name, '备注')
  assert.ok(people[1].active)
  contacts.push({ username: 'newer', nickname: '昵称', type: 'friend' } as ContactInfo)
  for (const hints of [[], ['昵称'], ['群名'], ['未知群（38）'], ['备注', '最新']]) {
    assert.equal(listPeople(sessions, contacts, 'me', hints).some(p => p.active), false)
  }
  assert.notEqual(listPeople(sessions, [], 'other')[0].key, people[0].key)
})

test('只取指定私聊的文字。最新收到图片、无记录或会话失效时停止', async () => {
  const chats = fixture([msg(2, '第二条', 3), msg(3, '图片', 2, 0, 3), msg(1, '第一条', 1, 1),
    Object.assign(msg(4, '其他消息', 4), { sessionId: 'other' })])
  const signal = new AbortController().signal
  const result = await getReplyContext(chats, 'me', signal, chosen)
  assert.equal(result.sessionId, 'friend')
  assert.deepEqual(result.recent.map(m => m.text), ['第一条', '第二条'])
  await assert.rejects(getReplyContext(chats, '', signal, chosen), /选择/)
  await assert.rejects(getReplyContext(fixture([]), 'me', signal, chosen), /文字消息/)
  await assert.rejects(getReplyContext(fixture([msg(2, '图片', 2, 0, 3)]), 'me', signal, chosen), /图片/)
  await assert.rejects(getReplyContext(chats, 'me', signal, { ...chosen, key: 'stale' }), /重新选择/)
})

test('打开选人框不读消息。伪造标识、切换账号或取消选择后不能生成', async t => {
  const f = await setup(t, res => res.end(done))
  f.settings.assistantUseChatHistory = true
  let reads = 0
  const chats = fixture([])
  chats.getLatestMessages = async () => { reads++; return { success: true, messages: [] } }
  const events: AssistantStatus[] = []
  const replies = new AssistantReplyService(f.config, chats, {
    status: value => events.push(value), copy: () => assert.fail(), delta: () => {}
  }, async () => ['群名'])
  await replies.openContacts()
  const picker = events.at(-1)
  assert.ok(picker?.state === 'picker' && picker.limit === 10)
  assert.equal(picker.people.length, 2)
  assert.ok(!JSON.stringify(picker.people).includes('sessionId'))
  await replies.generate('one@chatroom')
  f.config.getMyWxidCleaned = () => 'other'
  await replies.generate(chosen.key)
  f.config.getMyWxidCleaned = () => 'me'
  replies.cancel()
  await replies.generate(chosen.key)
  assert.equal(reads, 0)
  assert.equal(f.bodies.length, 0)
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
  await replies.openContacts()
  await replies.generate(chosen.key)
  assert.equal(states.at(-1)?.state, 'ready')
  assert.equal(records.size, 0)
  assert.ok(!f.bodies[0].messages[1].content.includes('昵称'))
  assert.ok(!f.bodies[0].messages[1].content.includes('friend'))
  finish()
  for (let i = 0; i < 120 && !records.size; i++) await delay(10)
  assert.equal(records.get('mefriend')?.summary, '摘要2')
  rows.push(msg(2, '第二段', now))
  await replies.generate(chosen.key)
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

function profileStore() {
  const data = new Map<string, MemoryRecord>()
  const memory = new AssistantMemory({
    read: async (account, id) => data.get(account + '/' + id),
    write: async (account, id, value, current) => { if (current()) data.set(account + '/' + id, value) },
    clear: account => { for (const key of data.keys()) if (key.startsWith(account + '/')) data.delete(key) }
  }, () => {})
  return { data, memory }
}

test('空白档案可手动创建，版本按账号及联系人隔离，旧表单不能覆盖新内容', async () => {
  const { memory, data } = profileStore()
  const form = customerProfile('me', 'a')
  form.summary = '手动建档'
  form.fields.needs = '周末方便'
  form.fields.stage = '预约咨询'
  form.locked = ['stage', 'needs']
  const current = () => true
  for (const [account, session] of [['other', 'a'], ['me', 'b']]) {
    assert.equal(await memory.edit(account, session, form, current), null)
  }
  assert.equal(await memory.edit('me', 'a', form, () => false), null)
  assert.equal(data.size, 0)
  const saved = await memory.edit('me', 'a', form, current)
  assert.ok(saved)
  assert.equal(saved.events[0].label, '客服建档')
  assert.equal(await memory.edit('me', 'a', form, current), null)
  assert.equal(await memory.edit('me', 'a', { ...saved, fields: { ...saved.fields, stage: '未定义' } }, current), null)
  assert.equal((await memory.read('me', 'a'))?.fields?.needs, '周末方便')
  assert.equal(memory.clear('me'), true)
  assert.equal(await memory.edit('me', 'a', saved, current), null)
})

test('增量摘要保留锁定字段和已完成待办，解锁后才更新；核对原文要求当前版本和消息一致', async t => {
  const f = await setup(t, (res, n) => res.end(chunk(JSON.stringify({
    summary: '摘要' + n, stage: '了解需求', needs: '新需求' + n, concerns: '新顾虑' + n, next: '待办' + n
  })) + done))
  const { memory } = profileStore()
  const current = () => true
  const rows = [msg(1, '下周能预约吗', now - 10)]
  const chats = fixture(rows)
  const schedule = () => memory.schedule(chats, 'me', 'a', f.model, current)
  await schedule()
  const record = await memory.read('me', 'a')
  assert.ok(record)
  const form = customerProfile('me', 'a', record)
  const index = form.events.findIndex(e => e.hasSource)
  assert.equal(await memory.source(chats, 'me', 'a', form.revision, index, current), '下周能预约吗')
  assert.equal(await memory.source(chats, 'me', 'b', form.revision, index, current), null)
  assert.ok(!JSON.stringify(record).includes('下周能预约吗'))
  rows[0] = msg(1, '消息已变更', now - 10)
  assert.equal(await memory.source(chats, 'me', 'a', form.revision, index, current), null)
  form.summary = '客服手写'
  form.fields.stage = '已预约'
  form.locked = ['summary', 'needs', 'stage', 'next']
  form.nextDone = true
  const edited = await memory.edit('me', 'a', form, current)
  assert.ok(edited)
  rows.push(msg(2, '全飞秒多少钱', now - 6))
  await schedule()
  const merged = await memory.read('me', 'a')
  assert.ok(merged)
  assert.equal(merged.summary, '客服手写')
  assert.equal(merged.fields?.stage, '已预约')
  assert.equal(merged.fields?.needs, '新需求1')
  assert.equal(merged.fields?.concerns, '新顾虑2')
  assert.equal(merged.fields?.next, '待办1')
  assert.equal(merged.nextDone, true)
  assert.equal(await memory.edit('me', 'a', edited, current), null)
  const newest = customerProfile('me', 'a', merged)
  assert.ok(await memory.edit('me', 'a', { ...newest, locked: [] }, current))
  rows.push(msg(3, '明天来复查', now - 4))
  await schedule()
  const unlocked = await memory.read('me', 'a')
  assert.equal(unlocked?.fields?.stage, '复查安排')
  assert.equal(unlocked?.fields?.next, '待办3')
  assert.equal(unlocked?.nextDone, false)
  assert.equal(unlocked?.summary, '摘要3')
  assert.equal(f.bodies.length, 3)
  assert.ok(!f.bodies[1].messages[1].content.includes('fingerprint'))
})

test('下次生成使用锁定的阶段和已完成标记，更正同一人的档案才撤回旧候选', async t => {
  const f = await setup(t, res => res.end(chunk('甲\n乙\n丙') + done))
  f.settings.assistantUseChatHistory = true
  const { data, memory } = profileStore()
  const form = customerProfile('me', 'friend')
  form.fields.stage = '已预约'
  form.fields.next = '确认安排'
  data.set('me/friend', {
    summary: '合成的简短摘要', fields: form.fields, locked: ['stage'], nextDone: true,
    through: { time: now, seq: 1, id: 1 }
  })
  const service = new AssistantReplyService(f.config, fixture([msg(1, '还有顾虑', now)]), {
    status: () => {}, delta: () => {}, copy: text => f.copied.push(text)
  }, undefined, memory)
  await service.openContacts()
  await service.generate(chosen.key)
  const input = JSON.parse(f.bodies[0].messages[1].content)
  assert.equal(input.stage, '已预约')
  assert.equal(input.profile.stage, '已预约')
  assert.equal(input.nextDone, true)
  assert.ok(input.stageGuidance.includes('不重复邀约'))
  service.invalidateProfile('other')
  service.copyChoice(1, 1)
  assert.deepEqual(f.copied, ['乙'])
  await service.generate(chosen.key)
  service.invalidateProfile(chosen.key)
  service.copyChoice(2, 0)
  assert.deepEqual(f.copied, ['乙'])
})

test('兼容只有纯文本的老档案，批量阶段变化只保留最近 40 个事件', async t => {
  const f = await setup(t, res => res.end(chunk('原格式摘要') + done))
  const { memory, data } = profileStore()
  data.set('me/a', { summary: '旧摘要', through: { time: now - 100, seq: 1, id: 1 } })
  const before = customerProfile('me', 'a', data.get('me/a'))
  assert.equal(before.fields.stated, '')
  assert.deepEqual(before.events, [])
  const rows = Array.from({ length: 65 }, (_, i) => msg(i + 2, i % 2 ? '全飞秒多少钱' : '我担心风险', now - 65 + i))
  await memory.schedule(fixture(rows), 'me', 'a', f.model, () => true)
  const after = customerProfile('me', 'a', data.get('me/a'))
  assert.equal(after.events.length, 40)
  assert.equal(after.events[0].time, now - 1)
  assert.equal(after.fields.stage, '顾虑解答')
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
  await replies.openContacts()
  await replies.generate(chosen.key)
  replies.copyChoice(1, 1)
  assert.deepEqual(f.copied, ['乙'])
  assert.equal(broken.state, 'failed')
  assert.equal(f.bodies.length, 1)
  assert.equal(writes, 0)
})

const article: KnowledgeItem = { title: '全飞秒', id: '', kind: '价格', keywords: '全飞秒', amount: '12000',
  body: '合成资料', branch: '', start: '', end: '', approved: true, version: 0 }
const offer = (items: KnowledgeItem[], history = '') => {
  const messages = textMessages([msg(1, history, now, 1), msg(2, '全飞秒多少钱', now + 1)], 'friend')
  return consultation({ ...new AssistantClinic().snapshot('me'), knowledge: items }, messages)
}

test('冲突、资料过期、未审核、院区不明和无依据的报价均拦截', () => {
  const conflict = offer([article], '历史报价 9800元')
  assert.ok(conflict.price?.history.includes('9800'))
  assert.ok(conflict.price?.current.includes('12000'))
  assert.equal(offer([article], '价格1.2万').price, undefined)
  assert.doesNotThrow(() => checkChoices(['12000元'], offer([article])))
  assert.throws(() => checkChoices(['13000元'], offer([article])), /价格/)
  for (const policy of [conflict, offer([]), offer([{ ...article, approved: false }]), offer([{ ...article, branch: '东院' }]),
    offer([{ ...article, end: '2020-01-01' }]), offer([article, article])]) {
    assert.equal(policy.input.allowedPrice, null)
    assert.ok(policy.price)
    for (const reply of ['12000元', '¥12000', '1.2万', '一万二千元', '免费']) {
      assert.throws(() => checkChoices([reply], policy), /价格/)
    }
  }
})

test('较早的报价随档案增量保留，列出不一致的金额，未采信咨询者转述', () => {
  const old = collectQuotes(textMessages([msg(1, '报价 9800元', now - 10, 1), msg(2, '上次说过 8000元', now - 4)], 'friend'))
  const recent = textMessages([msg(3, '现在价格 12000元', now, 1), msg(4, '全飞秒多少钱', now + 1)], 'friend')
  const policy = consultation({ ...new AssistantClinic().snapshot('me'), knowledge: [article] }, recent, new Date(), old)
  assert.equal(old.length, 1)
  assert.equal(policy.input.allowedPrice, null)
  assert.ok(policy.price?.history.includes('9800'))
  assert.ok(policy.price?.current.includes('12000'))
  for (const text of ['大约 11900 到 12000元', '12000元，限时免费', '9折，12000元', '报价 12900']) {
    assert.throws(() => checkChoices([text], offer([article])), /价格/)
  }
})

test('按咨询者明确提及的院区筛选报价和流程', () => {
  const other = { ...article, branch: '南院', amount: '14000' }
  const instructions: KnowledgeItem = { ...other, kind: '接待流程', body: '仅南院适用' }
  const settings = { ...new AssistantClinic().snapshot('me'), knowledge: [other, { ...article, branch: '北院' }, instructions] }
  const policy = consultation(settings, textMessages([msg(1, '北院全飞秒多少钱', now)], 'friend'))
  assert.equal(policy.input.allowedPrice?.amount, '12000')
  assert.deepEqual(policy.input.knowledge, [])
  assert.equal(offer(settings.knowledge).input.allowedPrice, null)
})

test('保留一条内的自然分段，同时拦截不当承诺和未经确认的预约', () => {
  assert.deepEqual(parseChoices('第一段\n第二段\n---\n乙\n---\n丙'), ['第一段\n第二段', '乙', '丙'])
  for (const phrase of ['绝对安全', '保证恢复', '您适合做全飞秒', '已帮您约好']) {
    assert.throws(() => checkChoices([phrase], offer([])), /承诺/)
  }
  const urgent = consultation(new AssistantClinic().snapshot('me'), textMessages([msg(1, '术后剧痛', now)], 'friend'))
  assert.ok(urgent.warning)
  assert.throws(() => checkChoices(['等等看'], urgent), /医护/)
})

test('按阶段统计首句习惯。不重复计算连续分段，不将其他会话的文字或无关阶段传给模型', () => {
  const rows = textMessages([
    msg(1, '价格多少', now), msg(2, '您想了解哪种？', now + 1, 1),
    msg(3, '方便到院吗？', now + 2, 1), msg(4, '我担心有风险', now + 3),
    msg(5, '理解您的顾虑', now + 4, 1)
  ], 'friend')
  const result = countStyle(rows)
  assert.equal(result.byStage?.['费用咨询'].question, 1)
  assert.equal(result.byStage?.['费用咨询'].invite, 0)
  assert.equal(result.byStage?.['顾虑解答'].reassure, 1)
  const stats = result.byStage!['费用咨询']
  const settings = { ...new AssistantClinic().snapshot('me'), byStage: result.byStage! }
  const price = textMessages([msg(1, '全飞秒多少钱', now)], 'friend')
  assert.equal(consultation(settings, price).input.style.sameStage, undefined)
  settings.byStage['费用咨询'] = { ...stats, count: 3, question: 2 }
  const style = consultation(settings, price).input.style
  assert.equal(style.sameStage?.question, 2)
  assert.ok(!JSON.stringify(style).includes('您想了解哪种'))
  assert.equal(consultation(settings, rows).input.style.sameStage, undefined)
})

test('知识审核、版本、失效与账号风格隔离。排除名单生效，学习仅统计已发送的特征', async () => {
  const clinic = new AssistantClinic()
  const chats = fixture([msg(1, '对方的文字', now), msg(2, '您好呀？', now, 1), msg(3, '系统通知', now, 1)])
  const valid = () => true
  const saved = await clinic.change('me', 0, { action: 'save', item: article }, chats, valid)
  assert.ok(saved && saved.knowledge[0].version === 1)
  assert.equal(await clinic.change('me', 0, { action: 'save', item: article }, chats, valid), null)
  const updated = await clinic.change('me', 1, { action: 'save', item: { ...saved.knowledge[0], approved: false } }, chats, valid)
  assert.equal(updated?.knowledge[0].version, 2)
  const prefs = { tone: '简洁', habits: '', avoid: '', excluded: [chosen.key] }
  await clinic.change('me', 2, { action: 'style', preferences: prefs }, chats, valid)
  const learned = await clinic.change('me', 3, { action: 'learn' }, chats, valid)
  assert.equal(learned?.sampled, 1)
  assert.equal(learned?.stats.count, 1)
  assert.equal(learned?.stats.formal, 1)
  assert.ok(!JSON.stringify(learned).includes('您好呀'))
  assert.equal(clinic.snapshot('other').stats.count, 0)
  assert.equal(clinic.snapshot('other').preferences.tone, '')
  assert.equal(clinic.snapshot('other').knowledge.length, 1)
  await clinic.change('me', 4, { action: 'delete', id: saved.knowledge[0].id }, chats, valid)
  assert.equal(clinic.snapshot('me').knowledge.length, 0)
})

test('从本机重新载入已审核知识和账号统计，不在资料文件存储学习时的原始消息', async t => {
  const directory = mkdtempSync(join('node_modules', '.cache', 'clinic-test-'))
  const file = join(directory, 'clinic.json')
  t.after(() => {
    unlinkSync(file)
    rmdirSync(directory)
  })
  const chats = fixture([msg(1, '模拟顾虑', now), msg(2, '我理解您的担心', now + 1, 1)])
  const clinic = new AssistantClinic(directory)
  await clinic.change('me', 0, { action: 'save', item: article }, chats, () => true)
  await clinic.change('me', 1, { action: 'learn' }, chats, () => true)
  const persisted = new AssistantClinic(directory)
  assert.equal(persisted.snapshot('me').stats.reassure, 2)
  assert.equal(persisted.snapshot('other').stats.count, 0)
  assert.equal(persisted.snapshot('other').knowledge[0].amount, article.amount)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /模拟顾虑|我理解您的担心/)
})
