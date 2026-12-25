import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createServer, type ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import type { ConfigService } from '../electron/services/config'
import { AssistantReplyService } from '../electron/services/assistantReplyService'
import { requestChatPaste } from '../electron/services/assistantChatPaste'
import { listPeople, getReplyContext, textMessages, type AssistantChats } from '../electron/services/assistantContextService'
import { readAssistantModel, streamReply, usesThinkingFallback } from '../electron/services/assistantStreamService'
import { AssistantMemory, collectHistory, customerProfile, type MemoryRecord } from '../electron/services/assistantMemory'
import { assessStage, inferStage, stageGuidance } from '../electron/services/assistantStage'
import type { ChatSession, ContactInfo, Message } from '../electron/services/chatService'
import type { AssistantStatus } from '../shared/assistant'
import { AssistantClinic, countStyle } from '../electron/services/assistantClinic'
import { AssistantPhrases, matchPhrases } from '../electron/services/assistantPhrases'
import { AssistantImport, importChunks, parseItems } from '../electron/services/assistantImport'
import { AssistantInbox, type IncomingDraft } from '../electron/services/assistantInbox'
import { accountKey, lastIncoming } from '../electron/services/assistantContextService'
import { queueOptions, type QueueOptions } from '../shared/assistantQueue'
import { queueStore, type QueueMark } from '../electron/services/assistantQueueStore'
import { assistantLayout } from '../shared/assistantLayout'
import { maskIdentifiers, maskModelContext } from '../shared/assistantPrivacy'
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

test('名单预热与首次打开共用请求，窗口识别不阻塞选人，搜索可找到首屏外的私聊', async t => {
  const f = await setup(t, res => res.end(done))
  f.settings.assistantUseChatHistory = true
  const rows = Array.from({ length: 1200 }, (_, i) => ({
    username: 'p' + i, displayName: '模拟' + i, lastTimestamp: i + 1
  })) as ChatSession[]
  const events: AssistantStatus[] = []
  const chats = fixture([])
  let loads = 0
  let resolveProbe!: (values: string[]) => void
  const probe = new Promise<string[]>(resolve => { resolveProbe = resolve })
  chats.getSessions = async () => assert.fail('不应加载主窗口会话')
  chats.getAssistantSessions = async () => { loads++; return { success: true, sessions: rows } }
  chats.getAssistantContacts = async () => ({ success: true, contacts: [] })
  chats.getLatestMessages = async () => assert.fail('选人不读聊天正文')
  const service = new AssistantReplyService(f.config, chats, {
    copy: () => assert.fail(), delta: () => {}, status: status => events.push(status)
  }, () => probe)
  const last = () => {
    const picker = events.at(-1)
    assert.ok(picker?.state === 'picker')
    return picker
  }
  service.syncContacts(true)
  await service.openContacts()
  assert.equal(loads, 1)
  assert.equal(last().people.length, 10)
  assert.equal(last().people[0].name, '模拟1199')
  assert.ok(!last().people.some(p => p.active))
  service.filterContacts('模拟')
  assert.equal(last().people.length, 100)
  service.filterContacts('模拟0')
  assert.equal(last().people.length, 1)
  resolveProbe(['模拟0'])
  await delay(0)
  assert.equal(last().query, '模拟0')
  assert.equal(last().people[0].active, true)
  const elapsed: number[] = []
  for (let n = 0; n < 20; ++n) {
    service.cancel()
    const start = performance.now()
    const opened = service.openContacts()
    assert.equal(last().people.length, 10)
    elapsed.push(performance.now() - start)
    await opened
  }
  t.diagnostic('20 warm opens, main process only, max ms = ' + Math.max(...elapsed).toFixed(2))
  assert.equal(events.filter(e => e.state === 'loading').length, 1)
  assert.equal(loads, 1)
  await service.openContacts(true)
  assert.equal(loads, 2)
  service.reset()
})

test('名单按账号隔离，断开、锁定、关闭历史和隐藏浮窗时释放。过期识别不能覆盖新名单', async t => {
  const f = await setup(t, res => res.end(done))
  f.settings.assistantUseChatHistory = true
  const chats = fixture([])
  let connected = true, reads = 0, subscriptions = 0
  const events: AssistantStatus[] = []
  chats.isAssistantConnected = () => connected
  chats.getSessions = async () => {
    reads++
    return connected ? { success: true, sessions } : { success: false }
  }
  chats.addDbMonitorListener = () => { subscriptions++; return () => { subscriptions-- } }
  let first: ((titles: string[]) => void) | undefined
  const service = new AssistantReplyService(f.config, chats, {
    status: value => events.push(value), copy: () => {}, delta: () => {}
  }, () => first ? Promise.resolve([]) : new Promise(resolve => { first = resolve }))
  await service.openContacts()
  f.config.getMyWxidCleaned = () => 'second'
  await service.openContacts()
  assert.ok(first)
  first(['昵称'])
  await delay(0)
  const last = events.at(-1)
  assert.ok(last?.state === 'picker' && !last.people.some(p => p.active || p.key === chosen.key))
  assert.equal(reads, 2)
  assert.equal(subscriptions, 1)
  connected = false
  await service.openContacts()
  assert.equal(events.at(-1)?.state, 'error')
  assert.equal(subscriptions, 0)
  connected = true
  await service.openContacts()
  service.setLocked(true)
  service.syncContacts(true)
  assert.equal(subscriptions, 0)
  service.setLocked(false)
  await service.openContacts()
  service.syncContacts(false)
  assert.equal(subscriptions, 0)
  await service.openContacts()
  f.settings.assistantUseChatHistory = false
  await service.openContacts()
  const off = events.at(-1)
  assert.ok(off?.state === 'picker' && !off.history && !off.people.length)
  assert.equal(subscriptions, 0)
  assert.equal(reads, 6)
})

test('多条会话变化合并刷新，只在下次展开时更新次序，不移动正在选择的联系人', async t => {
  const f = await setup(t, res => res.end(done))
  f.settings.assistantUseChatHistory = true
  const chats = fixture([])
  const names: string[] = []
  let changed!: () => void
  let reads = 0
  chats.addDbMonitorListener = listener => {
    changed = () => listener('session', '')
    return () => {}
  }
  chats.getSessions = async () => {
    reads++
    return { success: true, sessions: sessions.map(row =>
      row.username === 'friend' && reads > 1 ? { ...row, lastTimestamp: 50 } : row) }
  }
  const service = new AssistantReplyService(f.config, chats, {
    status: value => { if (value.state === 'picker') names.push(value.people[0].name) },
    copy: () => {}, delta: () => {}
  })
  await service.openContacts()
  changed()
  changed()
  changed()
  await delay(3100)
  assert.equal(reads, 2)
  assert.deepEqual(names, ['最新'])
  await service.openContacts()
  assert.deepEqual(names, ['最新', '昵称'])
  assert.equal(reads, 2)
  service.reset()
})

test('点选后只核对所选私聊，保留同名提示。选中的人已被拉黑时不取正文', async () => {
  const chats = fixture([])
  const ids: string[] = []
  let blocked = false
  let reads = 0
  chats.getAssistantSessions = async id => { ids.push(id!); return { success: true, sessions } }
  chats.getAssistantContacts = async id => {
    ids.push(id!)
    return { success: true, contacts: [{ username: 'friend', displayName: '测试', type: blocked ? 'blocked' : 'friend' }] }
  }
  chats.getLatestMessages = async id => {
    assert.equal(id, 'friend')
    reads++
    return { success: true, messages: [msg(1, '提问', 2)] }
  }
  const signal = new AbortController().signal
  const person = { ...chosen, hint: '同名提示' }
  assert.equal((await getReplyContext(chats, 'me', signal, person)).hint, person.hint)
  blocked = true
  await assert.rejects(getReplyContext(chats, 'me', signal, person), /重新选择/)
  assert.equal(reads, 1)
  assert.deepEqual(ids, Array(4).fill('friend'))
})

test('候选须主动点击才复制并请求粘贴一次。仅复制、取消、锁定和定位失败分别处理', async t => {
  const f = await setup(t, res => res.end(chunk('第一条\n---\n第二条\n第二段\n---\n第三条') + done))
  const statuses: AssistantStatus[] = []
  let pastes = 0
  let stop!: () => void
  const service = new AssistantReplyService(f.config, fixture([]), {
    status: value => statuses.push(value), delta: () => {}, copy: value => f.copied.push(value),
    paste: async (signal, current, choice) => {
      pastes++
      assert.equal(choice, f.copied.at(-1))
      assert.ok(current())
      if (pastes === 2) throw new Error('no editor')
      if (pastes === 3) {
        await new Promise<void>(resolve => { stop = resolve })
        assert.ok(signal.aborted && !current())
      }
      return 'requested'
    }
  })
  await service.generate()
  assert.equal(pastes, 0)
  assert.deepEqual(f.copied, [])
  await Promise.all([service.copyChoice(1, 1, true), service.copyChoice(1, 0, true)])
  assert.deepEqual(f.copied, ['第二条\n第二段'])
  const pasted = statuses.at(-1)
  assert.ok(pasted?.state === 'done' && pasted.delivery === 'requested')
  await service.generate()
  await service.copyChoice(2, 0)
  assert.equal(pastes, 1)
  await service.generate()
  await service.copyChoice(3, 2, true)
  const manual = statuses.at(-1)
  assert.ok(manual?.state === 'done' && manual.delivery === 'manual')
  assert.equal(f.copied.at(-1), '第三条')
  await service.generate()
  const pending = service.copyChoice(4, 2, true)
  service.setLocked(true)
  stop()
  await pending
  assert.equal(statuses.at(-1)?.state, 'idle')
  await service.copyChoice(4, 2, true)
  assert.equal(pastes, 3)
})

test('粘贴辅助程序只有在输入框就绪、任务有效且剪贴板未变时才收到一次许可', async () => {
  for (const mode of ['ok', 'clipboard', 'cancel', 'focus', 'stale', 'changedAfterReady', 'missing']) {
    const signal = new AbortController()
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, kill: () => true
    })
    let sent = ''
    child.stdin.on('data', bytes => { sent += bytes.toString() })
    let current = true
    const result = requestChatPaste('dummy', signal.signal, () => current, () => mode !== 'clipboard',
      () => child as unknown as ChildProcessWithoutNullStreams)
    if (mode === 'cancel') signal.abort()
    if (mode === 'stale') current = false
    if (mode === 'missing') child.emit('error', new Error('missing'))
    if (mode !== 'focus') {
      child.stdout.write('REA')
      child.stdout.write('DY\r\n')
      child.stdout.write('READY\n')
    }
    child.emit('close', mode === 'changedAfterReady' ? 2 : 0)
    assert.equal(await result, mode === 'ok' ? 'requested' : ['clipboard', 'changedAfterReady'].includes(mode) ? 'changed' : 'manual')
    assert.equal(sent, ['ok', 'changedAfterReady'].includes(mode) ? 'PASTE\n' : '')
  }
})

test('微信仅显示面板时，悬停、聚焦和粘贴逐步授权。移动、遮挡、中途取消与剪贴板变更均中止', async () => {
  for (const mode of ['ok', 'moved', 'covered', 'noCursor', 'skipFocus', 'cancel', 'changed', 'lostFocus']) {
    const controller = new AbortController()
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, kill: () => true
    })
    const commands: string[] = []
    child.stdin.on('data', bytes => commands.push(bytes.toString().trim()))
    let copied = true
    const result = requestChatPaste('dummy', controller.signal, () => true, () => copied,
      () => child as unknown as ChildProcessWithoutNullStreams)
    child.stdout.write('HOV')
    child.stdout.write('ER\r\n')
    assert.deepEqual(commands, ['CHECK'])
    if (mode === 'cancel') controller.abort()
    if (mode === 'changed') copied = false
    if (mode === 'skipFocus') child.stdout.write('READY\n')
    const failure = mode === 'covered' ? 16 : mode === 'moved' ? 17 : mode === 'noCursor' ? 18 : 0
    if (!failure) child.stdout.write('FOCUS\n')
    if (!failure && mode !== 'lostFocus') child.stdout.write('READY\n')
    child.emit('close', mode === 'lostFocus' ? 13 : failure)
    const delivery = await result
    if (mode === 'ok') {
      assert.equal(delivery, 'requested')
      assert.deepEqual(commands, ['CHECK', 'CLICK', 'PASTE'])
    } else {
      assert.deepEqual(commands, mode === 'lostFocus' ? ['CHECK', 'CLICK'] : ['CHECK'])
      if (failure || mode === 'lostFocus') assert.ok(typeof delivery === 'object' && delivery.reason.length > 0)
      else assert.equal(delivery, mode === 'changed' ? 'changed' : 'manual')
    }
  }
})

test('微信兼容定位失败时给出具体原因，不向未就绪的窗口发出点击或粘贴许可', async () => {
  const failures = new Map([[19, '控件'], [20, '布局'], [21, '聊天区'], [22, '太小'], [23, '位置']])
  for (const [code, hint] of failures) {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), exitCode: code, kill: () => true
    })
    const result = requestChatPaste('dummy', new AbortController().signal, () => true, () => true,
      () => child as unknown as ChildProcessWithoutNullStreams)
    if (code === 22 || code === 23) child.stdout.write('HOVER\n')
    child.emit('close', code)
    const delivery = await result
    assert.ok(typeof delivery === 'object' && delivery.reason.includes(hint))
    assert.equal(child.stdin.read()?.toString() || '', code >= 22 ? 'CHECK\n' : '')
  }
})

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

const exampleItem: KnowledgeItem = {
  ...article, kind: '优秀案例', title: '消除顾虑的思路', keywords: '担心', amount: '',
  body: '先确认对方主要顾虑', example: {
    stage: '顾虑解答', question: '模拟问题担心检查占用工作时间', reply: '示范回复仅在本机查看',
    followUp: '确认方便的时间', invitation: '等对方主动询问', conditions: '尚未确认具体时间'
  }
}

test('优秀案例仅在有效、审核且匹配时使用，优先同阶段。外部请求不含示范问答', async () => {
  const clinic = new AssistantClinic()
  const chats = fixture([])
  const saved = await clinic.change('me', 0, { action: 'save', item: exampleItem }, chats, () => true)
  assert.deepEqual(saved?.knowledge[0].example, exampleItem.example)
  await assert.rejects(clinic.change('me', 1, { action: 'save', item: {
    ...exampleItem, example: { ...exampleItem.example!, question: '  ' }
  } }, chats, () => true))
  const withStage = (stage: '顾虑解答' | '已检查' | '', title: string): KnowledgeItem => ({
    ...exampleItem, title, example: { ...exampleItem.example!, stage }
  })
  const knowledge = [
    { ...exampleItem, title: '过期', end: '2001-03-01' },
    { ...exampleItem, title: '尚未生效', start: '2099-01-01' },
    { ...exampleItem, title: '其他院区', branch: '南院' },
    { ...exampleItem, title: '草稿', approved: false },
    withStage('已检查', '不同阶段'), withStage('', '通用案例'),
    { ...exampleItem, title: '原有案例', example: undefined },
    { ...exampleItem, keywords: '其他' }
  ]
  const select = (content: string, items = knowledge) => consultation({ ...clinic.snapshot('me'), knowledge: items },
    textMessages([msg(1, content, now)], 'friend')).input
  const input = select('我很担心检查占用工作时间呀')
  assert.deepEqual(input.examples.map(k => k.title), [exampleItem.title, '通用案例'])
  assert.equal(input.examples[0].followUp, exampleItem.example?.followUp)
  assert.deepEqual(input.knowledge, [])
  assert.doesNotMatch(JSON.stringify(input), /模拟问题|示范回复/)
  assert.equal(select('我担心怎么办', [knowledge[6]]).examples.length, 1)
  assert.equal(select('有点怕疼', [exampleItem]).examples.length, 0)
  for (const text of ['担心，但不要再联系我', '我很担心，突然看不清', '担心价格多少']) {
    assert.deepEqual(select(text).examples, [])
  }
})

test('学习标记只作用于本人真实发出的合格样本，按账号与联系人隔离并持久化，排除和重置生效', async t => {
  const directory = mkdtempSync(join('node_modules', '.cache', 'clinic-test-'))
  const file = join(directory, 'clinic.json')
  t.after(() => { unlinkSync(file); rmdirSync(directory) })
  let clinic = new AssistantClinic(directory)
  const rows = [
    msg(1, '模拟问题有点担心', now), msg(2, '请问您在意什么呢？', now + 1, 1),
    msg(3, '稍后再确认', now + 2, 1), msg(4, '系统通知', now + 3, 1), msg(5, '零风险', now + 4, 1)
  ]
  const chats = fixture(rows)
  const valid = () => true
  const review = () => clinic.learningSamples('me', chosen.key, chats, valid)
  const mark = (token: string, choice: 'ignore' | 'prefer' | 'auto') => clinic.change('me', clinic.snapshot('me').revision,
    { action: 'feedback', key: chosen.key, token, choice }, chats, valid)
  assert.equal(await review(), null)
  await clinic.change('me', 0, { action: 'learn' }, chats, valid)
  const samples = (await review())!
  assert.deepEqual(samples.map(row => row.text), ['稍后再确认', '请问您在意什么呢？'])
  assert.equal(samples[1].stage, '顾虑解答')
  assert.equal(await mark('stale', 'prefer'), null)
  const other = listPeople(sessions, [], 'me').find(p => p.sessionId === 'newer')!
  assert.equal(await mark((await clinic.learningSamples('me', other.key, chats, valid))![0].token, 'ignore'), null)
  assert.equal((await mark(samples[0].token, 'ignore'))?.stats.count, 3)
  assert.equal((await mark(samples[1].token, 'prefer'))?.preferred.question, 1)
  clinic = new AssistantClinic(directory)
  assert.equal(clinic.snapshot('other').preferred.count, 0)
  assert.deepEqual((await review())?.map(row => row.choice), ['ignore', 'prefer'])
  assert.doesNotMatch(readFileSync(file, 'utf8'), /模拟问题|请问您在意什么呢|稍后再确认/)
  clinic.updateSample('me', chosen.key, textMessages(rows, 'friend'))
  const learned = (await clinic.change('me', 3, { action: 'learn' }, chats, valid))!
  assert.equal(learned.stats.follow, 1)
  const { style } = consultation(learned, []).input
  assert.equal(style.preferred?.question, 1)
  assert.doesNotMatch(JSON.stringify(style), /请问您在意什么呢|稍后再确认|token|decisions/)
  assert.equal((await mark(samples[0].token, 'auto'))?.stats.count, 4)
  rows[1] = msg(2, '内容已变化', now + 1, 1)
  assert.equal(await mark(samples[1].token, 'ignore'), null)
  const preferences = { ...learned.preferences, excluded: [chosen.key] }
  const excluded = await clinic.change('me', 5, { action: 'style', preferences }, chats, valid)
  assert.equal(excluded?.preferred.count, 0)
  assert.equal(await review(), null)
  assert.equal(await mark(samples[0].token, 'prefer'), null)
  assert.ok(!readFileSync(file, 'utf8').includes(samples[1].token))
  const reset = await clinic.change('me', 6, { action: 'resetStyle' }, chats, valid)
  assert.equal(reset?.learnedAt, 0)
  assert.equal(reset?.stats.count, 0)
})

test('定时学习需主动启用，按配置增量读取、更新阶段策略和全量整理，清除后不再读取', async () => {
  const clinic = new AssistantClinic()
  const people = sessions.slice(0, 2).map(row => ({ ...row }))
  const reads: string[] = []
  let listings = 0
  const valid = () => true
  const chats: AssistantChats = {
    async getSessions() { listings++; return { success: true, sessions: people } },
    async getLatestMessages(id) {
      reads.push(id)
      return { success: true, messages: id === 'friend' && people[0].lastTimestamp > 7
        ? [msg(1, '担心效果', now), msg(2, '理解您的担心', now + 1, 1)]
        : [msg(1, '您想了解什么？', now, 1)] }
    }
  }
  const schedule = { enabled: true, expressionDays: 2, strategyDays: 7, rebuildDays: 30 }
  assert.equal(await clinic.change('me', 0, { action: 'schedule', schedule }, chats, valid), null)
  assert.equal(await clinic.runDue('me', chats, valid), false)
  assert.equal(listings, 0)
  const start = (await clinic.change('me', 0, { action: 'learn' }, chats, valid))!
  assert.equal(start.schedule.enabled, false)
  const tick = (days: number) => clinic.runDue('me', chats, valid, start.learnedAt + days * 86400000)
  assert.equal(await tick(35), false)
  await assert.rejects(clinic.change('me', 1, { action: 'schedule', schedule: { ...schedule, strategyDays: 0 } }, chats, valid))
  await clinic.change('me', 1, { action: 'schedule', schedule }, chats, valid)
  people[0].lastTimestamp++
  reads.length = 0
  assert.equal(await tick(1), false)
  assert.equal(listings, 1)
  assert.equal(await tick(2), true)
  assert.equal(await tick(2), false)
  assert.deepEqual(reads, ['friend'])
  assert.equal(clinic.snapshot('me').stats.reassure, 1)
  assert.equal(clinic.snapshot('me').byStage['顾虑解答'], undefined)
  assert.equal(await tick(7), true)
  assert.equal(clinic.snapshot('me').byStage['顾虑解答'].reassure, 1)
  assert.deepEqual(reads, ['friend'])
  assert.equal(await tick(30), true)
  assert.deepEqual(reads, ['friend', 'newer', 'friend'])
  assert.equal(clinic.snapshot('me').revision, 2)
  assert.equal(clinic.snapshot('me').rebuiltAt, start.learnedAt + 30 * 86400000)
  assert.equal(clinic.snapshot('other').schedule.enabled, false)
  await clinic.change('me', 2, { action: 'resetStyle' }, chats, valid)
  assert.equal(await tick(60), false)
  assert.equal(clinic.snapshot('me').schedule.enabled, false)
  assert.equal(reads.length, 3)
})

test('定时学习和样本核对在锁定、切换或中止后不能返回正文或覆盖统计', async () => {
  const clinic = new AssistantClinic()
  const chats = fixture([msg(1, '首次样本', now, 1)])
  const valid = () => true
  await clinic.change('me', 0, { action: 'learn' }, chats, valid)
  const schedule = { enabled: true, expressionDays: 1, strategyDays: 1, rebuildDays: 1 }
  const before = await clinic.change('me', 1, { action: 'schedule', schedule }, chats, valid)
  const reads: string[] = []
  const changed: AssistantChats = {
    ...chats,
    async getLatestMessages(id) {
      reads.push(id)
      clinic.stop()
      return { success: true, messages: [msg(2, '中止后的私聊', now + 1, 1)] }
    }
  }
  assert.equal(await clinic.runDue('me', changed, () => false, Date.now() + 86400000), false)
  assert.deepEqual(reads, [])
  assert.equal(await clinic.runDue('me', changed, valid, Date.now() + 86400000), false)
  assert.equal(reads.length, 1)
  assert.equal(await clinic.learningSamples('me', chosen.key, changed, valid), null)
  assert.deepEqual(clinic.snapshot('me'), before)
})

test('人工标记与到期更新并发时互不覆盖，无论哪一方先写入', async () => {
  const valid = () => true
  for (const first of ['feedback', 'schedule']) {
    const clinic = new AssistantClinic()
    const rows = [msg(1, '合成回复', now, 1)]
    const chats = fixture(rows)
    await clinic.change('me', 0, { action: 'learn' }, chats, valid)
    const schedule = { enabled: true, expressionDays: 1, strategyDays: 1, rebuildDays: 1 }
    await clinic.change('me', 1, { action: 'schedule', schedule }, chats, valid)
    const [{ token }] = (await clinic.learningSamples('me', chosen.key, chats, valid))!
    let resume!: () => void
    const blocked = new Promise<void>(resolve => { resume = resolve })
    const feedback = clinic.change('me', 2, { action: 'feedback', key: chosen.key, token, choice: 'ignore' }, {
      ...chats, async getLatestMessages() {
        if (first === 'schedule') await blocked
        return { success: true, messages: rows }
      }
    }, valid)
    const due = clinic.runDue('me', {
      ...chats,
      async getLatestMessages(id) {
        if (first === 'feedback') await blocked
        return { success: true, messages: id === 'newer' ? [msg(2, '您方便吗？', now + 1, 1)] : rows }
      }
    }, valid, Date.now() + 86400000)
    await (first === 'feedback' ? feedback : due)
    resume()
    assert.ok(await feedback)
    assert.equal(await due, first === 'schedule')
    assert.equal(clinic.snapshot('me').stats.count, 1)
    assert.equal(clinic.snapshot('me').stats.formal, first === 'schedule' ? 1 : 0)
    assert.equal((await clinic.learningSamples('me', chosen.key, chats, valid))?.[0].choice, 'ignore')
  }
})

test('合成模型只收到沟通思路和精选统计，复制不会产生学习样本或把其他私聊原文发给模型', async t => {
  const f = await setup(t, res => res.end(chunk('合成甲\n合成乙\n合成丙') + done))
  f.settings.assistantUseChatHistory = true
  const clinic = new AssistantClinic()
  const valid = () => true
  const chats = fixture([])
  chats.getLatestMessages = async id => ({ success: true, messages: id === 'friend'
    ? [msg(1, '我很担心检查占用工作时间', now)]
    : [msg(1, '其他咨询者的合成问题', now), msg(2, '您是另一位咨询者吗？', now + 1, 1)] })
  const other = listPeople(sessions, [], 'me').find(p => p.sessionId === 'newer')!
  await clinic.change('me', 0, { action: 'save', item: exampleItem }, chats, valid)
  await clinic.change('me', 1, { action: 'learn' }, chats, valid)
  const [{ token }] = (await clinic.learningSamples('me', other.key, chats, valid))!
  await clinic.change('me', 2, { action: 'feedback', key: other.key, token, choice: 'prefer' }, chats, valid)
  const service = new AssistantReplyService(f.config, chats, {
    status: () => {}, delta: () => {}, copy: text => f.copied.push(text)
  }, undefined, undefined, clinic)
  await service.openContacts()
  assert.equal(f.bodies.length, 0)
  await service.generate(chosen.key)
  assert.equal(f.bodies.length, 1)
  const input = JSON.parse(f.bodies[0].messages[1].content)
  assert.equal(input.examples[0].body, exampleItem.body)
  assert.equal(input.style.preferred.formal, 1)
  assert.doesNotMatch(JSON.stringify(f.bodies), /其他咨询者的合成问题|您是另一位咨询者吗|示范回复仅在本机查看|模拟问题担心/)
  assert.ok(!JSON.stringify(f.bodies).includes(token))
  assert.deepEqual(f.copied, [])
  service.copyChoice(1, 1)
  assert.deepEqual(f.copied, ['合成乙'])
  assert.deepEqual(await clinic.learningSamples('me', chosen.key, chats, valid), [])
  assert.equal(clinic.snapshot('me').stats.count, 1)
})

const phrase: KnowledgeItem = {
  ...article, title: '检查时间', kind: '常用话术', body: '可以先了解流程。\n您更关心哪个环节呢？',
  stage: '检查安排', keywords: '检查、验光', amount: ''
}

test('本机推荐只用已审核且相关的话术，核对阶段、院区、时效、暂停、风险和价格，不进入模型知识', () => {
  const base = new AssistantClinic().snapshot('me')
  const knowledge: KnowledgeItem[] = [
    phrase, { ...phrase, title: '未通过审核', approved: false }, { ...phrase, branch: '南院' },
    { ...phrase, stage: '已预约' }, { ...phrase, end: '2001-01-01' }, { ...phrase, start: '2099-01-01' },
    { ...phrase, body: '保证恢复' }, { ...phrase, body: '费用 3000 元' },
    { ...phrase, title: '另一个主题', keywords: '其他内容' }
  ]
  const messages = textMessages([msg(1, '北院检查要多久', now)], 'friend')
  const result = matchPhrases({ ...base, knowledge }, chosen.key, messages)
  assert.equal(result.choices.length, 1)
  assert.equal(result.choices[0].body, phrase.body)
  assert.equal(result.stage, '检查安排')
  assert.doesNotMatch(JSON.stringify(result), /北院检查要多久/)
  assert.deepEqual(consultation({ ...base, knowledge }, messages).input.knowledge, [])
  const unrestricted = { ...phrase, stage: '' as const }
  for (const text of ['不要再联系我，检查不做了', '我视力骤降，想检查', '检查多少钱']) {
    const blocked = matchPhrases({ ...base, knowledge: [unrestricted] }, chosen.key, textMessages([msg(1, text, now)], 'friend'))
    assert.equal(blocked.choices.length, 0)
    assert.ok(blocked.notice)
  }
  const fields = customerProfile('me', 'friend').fields
  fields.stage = '已预约'
  const locked = matchPhrases({ ...base, knowledge: [phrase] }, chosen.key, messages,
    { summary: '合成', fields, locked: ['stage'], through: { time: now, id: 1, seq: 1 } })
  assert.equal(locked.stage, '已预约')
  assert.equal(locked.choices.length, 0)
})

test('推荐话术只在明确选人后读取，复制重新检查原会话、版本和内容，取消与图片不覆盖剪贴板', async () => {
  const clinic = new AssistantClinic()
  const rows = [msg(1, '想了解检查安排', now)]
  const chats = fixture(rows)
  let reads = 0
  const valid = () => true
  const saved = (await clinic.change('me', 0, { action: 'save', item: phrase }, chats, valid))!
  const writes: string[] = []
  const { memory } = profileStore()
  const service = new AssistantPhrases(clinic, chats, memory, text => writes.push(text))
  chats.getLatestMessages = async () => { reads++; return { success: true, messages: rows } }
  assert.equal(await service.recommend('me', 'stale', valid), null)
  assert.equal(await service.recommend('me', chosen.key, () => false), null)
  assert.equal(reads, 0)
  const { id, version } = saved.knowledge[0]
  const manual = { id, version, revision: saved.revision }
  assert.equal(await service.copy('me', manual, valid), true)
  assert.equal(reads, 0)
  const result = (await service.recommend('me', chosen.key, valid))!
  const request = { ...manual, key: chosen.key, fingerprint: result.fingerprint }
  assert.equal(await service.copy('me', request, valid), true)
  assert.equal(await service.copy('me', { ...request, version: 77 }, valid), false)
  assert.equal(await service.copy('me', { ...request, fingerprint: 'wrong' }, valid), false)
  assert.equal(await service.copy('other', request, valid), false)
  const pending = service.copy('me', request, valid)
  service.cancel()
  assert.equal(await pending, false)
  rows.push(msg(2, '下周检查', now + 1))
  assert.equal(await service.copy('me', request, valid), false)
  rows.push(msg(3, '模拟图片', now + 2, 0, 3))
  assert.equal(await service.recommend('me', chosen.key, valid), null)
  await clinic.change('me', 1, { action: 'save', item: { ...saved.knowledge[0], approved: false } }, chats, valid)
  assert.equal(await service.copy('me', manual, valid), false)
  assert.equal(await service.copy('me', { id, revision: 2, version: 2 }, valid), false)
  assert.deepEqual(writes, [phrase.body, phrase.body])
})

test('资料管理员由当前工作号确认，限制跨账号写入，普通客服可提交草稿及管理个人偏好', async t => {
  const dir = mkdtempSync(join('node_modules', '.cache', 'clinic-test-'))
  const file = join(dir, 'clinic.json')
  t.after(() => { unlinkSync(file); rmdirSync(dir) })
  const valid = () => true
  const chats = fixture([])
  let clinic = new AssistantClinic(dir)
  assert.equal(await clinic.change('', 0, { action: 'access', restricted: true }, chats, valid), null)
  await clinic.change('managerA', 0, { action: 'access', restricted: true }, chats, valid)
  const initial = await clinic.change('managerA', 1, { action: 'save', item: phrase }, chats, valid)
  const id = initial!.knowledge[0].id
  clinic = new AssistantClinic(dir)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /managerA/)
  assert.deepEqual(clinic.access('managerA'), { restricted: true, canManage: true })
  assert.deepEqual(clinic.access('agentB'), { restricted: true, canManage: false })
  assert.equal(await clinic.change('agentB', 2, { action: 'save', item: article }, chats, valid), null)
  assert.equal(await clinic.change('agentB', 2, { action: 'delete', id }, chats, valid), null)
  assert.equal(await clinic.change('agentB', 2, { action: 'access', restricted: false }, chats, valid), null)
  assert.equal(await clinic.change('agentB', 2, { action: 'save', item: exampleItem }, chats, valid), null)
  const draft = { ...exampleItem, approved: false }
  assert.equal(await clinic.change('agentB', 2, { action: 'save', item: { ...draft, id } }, chats, valid), null)
  const staff = await clinic.change('agentB', 2, { action: 'save', item: draft }, chats, valid)
  assert.equal(staff?.knowledge.length, 1)
  assert.equal(clinic.snapshot('managerA').knowledge.length, 2)
  const preferences = { tone: '简短', habits: '', avoid: '', excluded: [] }
  await clinic.change('agentB', 3, { action: 'style', preferences }, chats, valid)
  assert.equal(clinic.snapshot('agentB').preferences.tone, '简短')
  assert.equal(clinic.snapshot('managerA').preferences.tone, '')
  assert.equal(clinic.access('agentB').canManage, false)
  await clinic.change('managerA', 4, { action: 'access', restricted: false }, chats, valid)
  assert.equal(clinic.access('agentB').canManage, true)
})

test('按字段遮盖常见身份线索。保留术式、金额、日期及度数，案例和话术拒绝敏感原文', async () => {
  const fields = [
    '我叫合成甲，想咨询', '１３８００００００００', '电话 010-12345678', '+86 138 0000 0000',
    '身份证号 11000020000101000X', 'wxid_synthetic_test', '微信号: demo123456',
    'demo@example.invalid', '住址：模拟区示例路5号', 'https://example.invalid/abc', '门诊号 1234567'
  ]
  for (const text of fields) assert.match(maskIdentifiers(text), /信息已隐藏/)
  const info = '约 2026-12-20 上午 10:30。全飞秒 12000 元，近视 600 度，散光 100 度'
  assert.equal(maskIdentifiers(info), info)
  const masked = JSON.parse(maskModelContext(JSON.stringify({ recent: [{ text: fields[1], time: 11 }], info })))
  assert.deepEqual(masked, { recent: [{ text: '【信息已隐藏】', time: 11 }], info })
  const clinic = new AssistantClinic()
  for (const item of [{ ...phrase, body: fields[1] }, { ...exampleItem, example: { ...exampleItem.example!, reply: fields[6] } }]) {
    await assert.rejects(clinic.change('me', 0, { action: 'save', item }, fixture([]), () => true))
  }
  assert.throws(() => checkChoices(['【信息已隐藏】'], consultation(clinic.snapshot('me'), [])), /个人信息/)
  assert.equal(clinic.snapshot('me').knowledge.length, 0)
})

test('即时回复、关闭思考兼容重试与后台摘要请求都在本机处理直接身份信息', async t => {
  const f = await setup(t, (res, count) => {
    if (count === 1) return res.writeHead(400).end('unknown parameter enable_thinking')
    res.end(chunk(count === 2 ? '甲\n乙\n丙' : JSON.stringify({ summary: '联系方式 13800000000', needs: '咨询检查' })) + done)
  })
  f.settings.assistantUseChatHistory = true
  const rows = [msg(1, '我叫合成甲，手机13800000000，近视600度。', now)]
  const chats = fixture(rows)
  const { memory, data } = profileStore()
  data.set('me/friend', { summary: '住址：模拟区示例路5号', through: { time: now - 1, seq: 0, id: 0 } })
  const clinic = new AssistantClinic()
  await clinic.change('me', 0, { action: 'style', preferences: {
    tone: '', habits: '邮箱 demo@example.invalid', avoid: '', excluded: []
  } }, chats, () => true)
  const service = new AssistantReplyService(f.config, chats, {
    copy: () => assert.fail(), status: () => {}, delta: () => {}
  }, undefined, undefined, clinic)
  await service.openContacts()
  await service.generate(chosen.key)
  await memory.schedule(chats, 'me', 'friend', f.model, () => true)
  assert.equal(f.bodies.length, 3)
  for (const body of f.bodies) {
    const text = body.messages[1].content
    assert.doesNotMatch(text, /13800000000|合成甲|模拟区示例路|demo@example/)
    assert.match(text, /信息已隐藏/)
    assert.match(text, /600度/)
  }
  assert.equal(f.bodies[0].messages[1].content, f.bodies[1].messages[1].content)
  assert.doesNotMatch(data.get('me/friend')!.summary, /13800000000/)
  assert.match(data.get('me/friend')!.summary, /信息已隐藏/)
})

test('样本管理遮盖联系方式，批量恢复仅影响所选私聊，保留其他人的标记', async () => {
  const clinic = new AssistantClinic()
  const chats = fixture([msg(1, '请核对电话 13800000000', now, 1), msg(2, '备注已收到', now + 1, 1)])
  const valid = () => true
  await clinic.change('me', 0, { action: 'learn' }, chats, valid)
  const other = listPeople(sessions, [], 'me').find(p => p.sessionId === 'newer')!
  for (const { key } of [chosen, other]) {
    const rows = (await clinic.learningSamples('me', key, chats, valid))!
    assert.doesNotMatch(JSON.stringify(rows), /13800000000/)
    assert.match(rows[1].text, /信息已隐藏/)
    await clinic.change('me', clinic.snapshot('me').revision,
      { action: 'feedback', key, token: rows[1].token, choice: 'prefer' }, chats, valid)
  }
  assert.equal(clinic.snapshot('me').preferred.count, 2)
  const result = await clinic.change('me', 3, { action: 'clearFeedback', key: chosen.key }, chats, valid)
  assert.equal(result?.preferred.count, 1)
  assert.equal((await clinic.learningSamples('me', other.key, chats, valid))?.[1].choice, 'prefer')
  assert.equal((await clinic.learningSamples('me', chosen.key, chats, valid))?.[1].choice, 'auto')
})

test('长文本按段解析知识，过滤重复条目和模型的审核字段，用户确认后原子写入草稿', async t => {
  const first = { title: '合成检查流程', kind: '接待流程', body: '请先核对检查安排。', keywords: ['检查', '安排'], approved: true, id: 'untrusted' }
  const second = { title: '合成价格', kind: '价格', body: '仅用于合成测试', amount: 12000, approved: true }
  const f = await setup(t, (res, count) => res.end(chunk(JSON.stringify({ items: count === 1 ? [first] : [first, second] })) + done))
  const clinic = new AssistantClinic()
  const importer = new AssistantImport()
  const text = '模拟内容'.repeat(460) + '电话 13800000000\n\n' + '其他示例'.repeat(130) + '价格 12000 元'
  const progress: number[] = []
  const valid = () => true
  const result = await importer.parse(f.model, 'knowledge', text, [], valid, part => progress.push(part))
  assert.ok('items' in result)
  assert.deepEqual(progress, [1, 2])
  assert.equal(result.duplicates, 1)
  assert.equal(result.items.length, 2)
  assert.equal(result.items[0].keywords, '检查，安排')
  assert.equal(result.items[1].amount, '12000')
  assert.ok(result.items.every(k => !k.id && !k.approved && !k.version))
  assert.doesNotMatch(JSON.stringify(f.bodies), /13800000000/)
  assert.ok(f.bodies.every(body => body.stream && body.enable_thinking === false && body.max_tokens > 1000))
  assert.equal(clinic.snapshot('me').knowledge.length, 0)
  const forged = result.items.map(k => ({ ...k, approved: true, id: 'untrusted' }))
  const chats = fixture([])
  assert.equal(await clinic.change('me', 0, { action: 'import', mode: 'phrases', items: forged }, chats, valid), null)
  await assert.rejects(clinic.change('me', 0, { action: 'import', mode: 'knowledge',
    items: [forged[0], { ...forged[1], amount: '0.001' }] }, chats, valid))
  assert.equal(clinic.snapshot('me').knowledge.length, 0)
  const saved = await clinic.change('me', 0, { action: 'import', mode: 'knowledge', items: forged }, chats, valid)
  assert.equal(saved?.revision, 1)
  assert.ok(saved?.knowledge.every(k => !k.approved && k.version === 1 && k.id !== 'untrusted'))
  assert.equal(await clinic.change('me', 1, { action: 'import', mode: 'knowledge', items: forged }, chats, valid), null)
  assert.equal(clinic.snapshot('me').knowledge.length, 2)
})

test('话术导入保留自然分段和阶段，拒绝无效数据、无依据报价、超长输入和非管理员操作', async t => {
  const item = { title: '模拟接待', body: '合成第一行\n合成第二行', stage: '初次咨询', approved: true, kind: '价格' }
  const response = JSON.stringify({ items: [item] })
  const f = await setup(t, res => res.end(chunk(response) + done))
  const clinic = new AssistantClinic()
  const importer = new AssistantImport()
  const valid = () => true
  const result = await importer.parse(f.model, 'phrases', item.body, [], valid, () => {})
  assert.ok('items' in result)
  assert.equal(result.items[0].kind, '常用话术')
  assert.equal(result.items[0].stage, '初次咨询')
  assert.equal(result.items[0].body, item.body)
  assert.equal(result.items[0].approved, false)
  assert.match(f.bodies[0].messages[0].content, /客服回复/)
  assert.throws(() => parseItems('invalid', 'phrases', ''))
  assert.throws(() => parseItems(JSON.stringify([{ ...item, stage: '伪造阶段' }]), 'phrases', ''))
  assert.throws(() => parseItems(JSON.stringify([{ ...item, amount: '12000' }]), 'knowledge', '没有报价'), /原文/)
  assert.throws(() => importChunks('测'.repeat(60001)))
  const chats = fixture([])
  await clinic.change('me', 0, { action: 'access', restricted: true }, chats, valid)
  const change = { action: 'import', mode: 'phrases', items: result.items } as const
  assert.equal(await clinic.change('other', 1, change, chats, valid), null)
  assert.equal(await clinic.change('me', 0, change, chats, valid), null)
  assert.equal((await clinic.change('me', 1, change, chats, valid))?.knowledge[0].body, item.body)
  const denied = await importer.parse(f.model, 'knowledge', '模拟', [], () => false, () => {})
  assert.ok('error' in denied)
  assert.equal(f.bodies.length, 1)
})

test('中途取消或账号变化后批量解析不会继续或返回可保存的条目', async t => {
  const importer = new AssistantImport()
  let active = true
  const f = await setup(t, (res, count) => {
    if (count === 1) importer.cancel()
    else active = false
    res.end(chunk(JSON.stringify({ items: [{ title: '合成', body: '内容' }] })) + done)
  })
  for (let i = 0; i < 2; i++) {
    const result = await importer.parse(f.model, 'phrases', '测试'.repeat(1500), [], () => active, () => {})
    assert.ok('error' in result)
  }
  assert.equal(f.bodies.length, 2)
})

function inboxFixture() {
  const timestamp = Math.floor(Date.now() / 1000) + 2
  const people = ['friend', 'newer', 'room@chatroom', 'filehelper'].map(username =>
    ({ username, displayName: username, lastTimestamp: timestamp - 30, summary: '原有消息', unreadCount: 2 })) as ChatSession[]
  const rows = new Map<string, Message[]>()
  const reads: string[] = []
  const chats: AssistantChats = {
    getSessions: async () => ({ success: true, sessions: people }),
    getLatestMessages: async id => {
      reads.push(id)
      return { success: true, messages: rows.get(id) || [] }
    }
  }
  const add = (id: string, body: string, sent = 0, type = 1) => {
    const session = people.find(row => row.username === id)!
    const list = rows.get(id) ?? []
    const time = timestamp + list.length
    list.push(msg(list.length + 1, body, time, sent, type))
    rows.set(id, list)
    session.lastTimestamp = time
    session.summary = body
    session.unreadCount++
  }
  return { chats, rows, people, reads, add }
}

function deskFixture(t: TestContext, init: Partial<QueueOptions> = {}) {
  const f = inboxFixture()
  f.people.forEach(row => { row.unreadCount = 0 })
  for (const username of ['third', 'fourth', 'fifth']) {
    f.people.push({ ...f.people[0], username, displayName: username })
  }
  const opts = queueOptions(init)
  const jobs: IncomingDraft[] = []
  const copied: string[] = []
  const pasted: string[] = []
  const marks = new Map<string, QueueMark[]>()
  let owner = 'me', automatic = true
  let delivery: 'requested' | 'manual' | 'changed' = 'requested'
  const make = (generate?: ConstructorParameters<typeof AssistantInbox>[1]['generate']) => {
    const inbox = new AssistantInbox(f.chats, {
      account: () => owner, automatic: () => automatic, options: () => ({ ...opts }),
      store: {
        load: id => marks.get(id) || [],
        write: (id, values) => marks.set(id, values.map(({ key, token, since, pendingAt, pinned, manual }) =>
          ({ key, token, since, pendingAt, pinned, manual })))
      },
      changed() {}, copy: text => copied.push(text),
      paste: async (_, current, _choice, name) => {
        assert.ok(current())
        pasted.push(name)
        return delivery
      },
      generate: generate || (async (job, _signal, status) => {
        jobs.push(job)
        const name = job.person.name
        status({ state: 'ready', requestId: 1, target: { name, source: 'selected', hasMemory: false },
          choices: [name + jobs.length, '二', '三'] })
      })
    })
    t.after(() => inbox.stop())
    return inbox
  }
  const key = (name: string) => listPeople(f.people, [], owner).find(p => p.sessionId === name)!.key
  return { ...f, make, opts, jobs, copied, pasted, marks, key,
    owner: (s: string) => { owner = s }, automatic: (b: boolean) => { automatic = b },
    delivery: (s: typeof delivery) => { delivery = s } }
}

function selectedReady(inbox: AssistantInbox) {
  const detail = inbox.view().detail
  assert.ok(detail?.state === 'ready')
  return detail
}

test('多客户按最早未回复排队，前两人预生成，跳过 A 处理 B 后展示 C，其他人不串单', async t => {
  const f = deskFixture(t)
  const inbox = f.make()
  await inbox.sync()
  f.add('room@chatroom', '群聊')
  f.add('filehelper', '系统')
  f.add('friend', '第一个问题')
  f.add('friend', '连续提问')
  for (const id of ['newer', 'third', 'fourth', 'fifth']) f.add(id, '合成文字')
  await inbox.scan()
  await delay(0)
  assert.deepEqual(f.jobs.map(j => j.person.sessionId), ['friend', 'newer'])
  assert.equal(inbox.view().rows.length, 5)
  assert.equal(inbox.view().selected, undefined)
  assert.equal(f.copied.length, 0)
  inbox.action('select', f.key('friend'))
  const old = selectedReady(inbox)
  inbox.action('next', f.key('friend'))
  assert.equal(inbox.view().selected, f.key('newer'))
  await inbox.copyChoice(old.requestId, 0, true)
  assert.equal(f.copied.length, 0)
  const b = selectedReady(inbox)
  await Promise.all([inbox.copyChoice(b.requestId, 0, true), inbox.copyChoice(b.requestId, 0, true)])
  assert.deepEqual(f.pasted, ['newer'])
  assert.equal(inbox.view().selected, f.key('third'))
  assert.deepEqual(inbox.view().rows.map(r => r.name), ['friend', 'third', 'fourth', 'fifth', 'newer'])
  assert.equal(inbox.view().rows.at(-1)?.state, '待发送')
  assert.equal(f.jobs.length, 3)
  for (const id of ['third','fourth','fifth']) inbox.action('next', f.key(id))
  assert.equal(inbox.view().selected, f.key('friend'))
  f.add('newer', '补了一句')
  await inbox.scan()
  assert.equal(inbox.view().rows[1].state, '有补充')
  assert.equal(inbox.view().selected, f.key('friend'))
  f.add('newer', '本人语音', 1, 34)
  f.add('friend', '本人图片', 1, 3)
  f.add('third', '系统通知', 1, 10000)
  await inbox.scan()
  assert.deepEqual(inbox.view().rows.map(r => r.name), ['third', 'fourth', 'fifth'])
  assert.equal(inbox.view().selected, f.key('third'))
})

test('同一客户补充消息允许粘贴旧候选，复制和定位失败都不切换，实际回复后拒绝使用', async t => {
  const f = deskFixture(t)
  const inbox = f.make()
  await inbox.sync()
  f.add('friend', '第一次')
  await inbox.scan()
  inbox.action('select', f.key('friend'))
  const a = selectedReady(inbox)
  f.add('friend', '第二次')
  await inbox.scan()
  assert.equal(selectedReady(inbox).requestId, a.requestId)
  assert.equal(inbox.view().rows[0].state, '有补充')
  await inbox.copyChoice(a.requestId, 0, false)
  assert.equal(f.pasted.length, 0)
  f.delivery('manual')
  await inbox.copyChoice(a.requestId, 0, true)
  assert.equal(f.pasted.length, 1)
  assert.equal(inbox.view().selected, f.key('friend'))
  assert.equal(inbox.view().rows[0].pendingAt, undefined)
  f.add('friend', '本人已回复', 1)
  await inbox.copyChoice(a.requestId, 0, true)
  assert.equal(f.copied.length, 2)
  assert.equal(inbox.view().rows.length, 0)
})

test('旧异步结果不能覆盖新客户，手动点队尾优先，置顶与关闭、切号隔离', async t => {
  const f = deskFixture(t, { prefetch: 1 })
  const finish: (() => void)[] = []
  const inbox = f.make((job, _signal, status) => new Promise<void>(resolve => {
    f.jobs.push(job)
    finish.push(() => {
      status({ state: 'ready', target: { name: job.person.name, source: 'selected', hasMemory: false },
        requestId: 0, choices: [job.person.name, '二', '三'] })
      resolve()
    })
  }))
  await inbox.sync()
  for (const id of ['friend','newer','third']) f.add(id,'问题')
  await inbox.scan()
  assert.equal(f.jobs.length, 1)
  inbox.action('select', f.key('third'))
  finish[1]()
  await delay(0)
  assert.equal(selectedReady(inbox).choices[0], 'third')
  inbox.action('pin', f.key('third'))
  assert.equal(inbox.view().rows[0].name, 'third')
  finish[0]()
  await delay(0)
  assert.equal(selectedReady(inbox).choices[0], 'third')
  inbox.action('close')
  assert.equal(inbox.view().selected, undefined)
  assert.equal(inbox.view().rows[0].state, '已生成')
  f.owner('')
  await inbox.sync()
  assert.equal(inbox.view().rows.length, 0)
  assert.ok(f.jobs.every(job => !job.valid()))
})

test('首次手动开启不提交旧未读，配置关闭恢复时重启也不补入旧私聊', async t => {
  const f = deskFixture(t)
  const old = f.people[0]
  old.unreadCount = 3
  f.rows.set(old.username, [msg(1, '旧私聊', old.lastTimestamp)])
  const inbox = f.make()
  await inbox.sync(false)
  await inbox.scan()
  assert.equal(f.reads.length, 0)
  f.add('newer', '新来信')
  await inbox.scan()
  assert.deepEqual(f.jobs.map(j => j.person.sessionId), ['newer'])
  inbox.stop()
  f.opts.restore = false
  f.people[1].lastTimestamp = old.lastTimestamp
  await f.make().sync()
  assert.equal(f.jobs.length, 1)
})

test('恢复已读排队标记、待发送和未读私聊，丢弃关闭时已自行回复的客户', async t => {
  const f = deskFixture(t)
  f.add('friend', '恢复对象')
  f.add('newer', '不恢复')
  f.add('third', '未读')
  const inbox = f.make()
  await inbox.sync()
  inbox.action('select', f.key('friend'))
  await inbox.copyChoice(selectedReady(inbox).requestId, 0, true)
  inbox.stop()
  f.people[0].unreadCount = 0
  f.add('newer', '离线期间已回复', 1)
  f.add('fourth', '离线收到')
  const saved = f.marks.get('me')!.find(m => m.key === f.key('friend'))!
  saved.pendingAt = Date.now() - 125000
  const restored = f.make()
  await restored.sync()
  await delay(20)
  assert.deepEqual(restored.view().rows.map(r => r.name), ['third', 'fourth', 'friend'])
  assert.equal(restored.view().rows.at(-1)?.overdue, true)
  f.automatic(false)
  await restored.sync()
  f.add('fifth','暂停期间')
  await restored.scan()
  assert.equal(restored.view().rows.length, 0)
})

test('自动更新直接替换，后台更新明确切换，草稿仅复制不触发定位', async t => {
  const f = deskFixture(t, { update: 'background', draft: 'copy' })
  const inbox = f.make()
  await inbox.sync()
  f.add('friend','开始')
  await inbox.scan()
  const key = f.key('friend')
  inbox.action('select', key)
  const old = selectedReady(inbox)
  f.add('friend', '追加')
  await inbox.scan()
  await delay(0)
  assert.ok(inbox.view().replacement)
  assert.equal(selectedReady(inbox).requestId, old.requestId)
  inbox.action('adopt', key)
  assert.notEqual(selectedReady(inbox).requestId, old.requestId)
  await inbox.copyChoice(selectedReady(inbox).requestId, 0, true)
  assert.equal(f.pasted.length, 0)
  f.opts.update = 'auto'
  inbox.configure()
  f.add('friend', '又一条')
  await inbox.scan()
  assert.equal(f.jobs.length, 3)
  assert.equal(selectedReady(inbox).choices[0], 'friend3')
})

test('自动拟稿关闭时，只有手动选人才能触发模型，切换设置和对方追问不产生隐式调用', async t => {
  const f = deskFixture(t, { update: 'auto' })
  f.automatic(false)
  const inbox = f.make()
  await inbox.sync()
  f.add('friend', '手动任务')
  f.add('newer', '其他人')
  await inbox.scan()
  assert.equal(f.jobs.length, 0)
  const person = listPeople(f.people, [], 'me').find(p => p.sessionId === 'friend')!
  await inbox.manual(person)
  assert.equal(f.jobs.length, 1)
  assert.equal(f.jobs[0].manual, true)
  f.add('friend', '追加提问')
  await inbox.scan()
  assert.equal(f.jobs.length, 1)
  assert.equal(inbox.view().rows.length, 1)
  assert.equal(inbox.view().rows[0].state, '有补充')
  inbox.invalidate(person.key)
  assert.equal(f.jobs.length, 1)
})

test('同一轮扫描读到客服已发及客户新问题，旧候选失效，重新从本轮排队', async t => {
  const f = deskFixture(t)
  const inbox = f.make()
  await inbox.sync()
  f.add('friend', '此前的问题')
  await inbox.scan()
  const key = f.key('friend')
  inbox.action('select', key)
  const old = selectedReady(inbox)
  f.add('friend', '已自行回答', 1)
  f.add('friend', '另一个问题')
  await inbox.copyChoice(old.requestId, 0, true)
  assert.equal(f.copied.length, 0)
  assert.equal(f.pasted.length, 0)
  assert.equal(inbox.view().rows[0].since, f.rows.get('friend')!.at(-1)!.createTime)
  inbox.action('select', key)
  assert.notEqual(selectedReady(inbox).requestId, old.requestId)
  f.add('friend', '图片', 0, 3)
  await inbox.scan()
  assert.equal(inbox.view().rows[0].state, '有补充')
  assert.equal(f.jobs.length, 2)
})

test('重名不得自动填入，锁定后重新使用旧编号不写剪贴板', async t => {
  const f = deskFixture(t)
  const inbox = f.make()
  await inbox.sync()
  f.add('friend', '待回复')
  f.people[1].displayName = f.people[0].displayName
  await inbox.scan()
  inbox.action('select', f.key('friend'))
  const ready = selectedReady(inbox)
  await inbox.copyChoice(ready.requestId, 1, true)
  assert.equal(f.pasted.length, 0)
  assert.equal(f.copied.length, 1)
  assert.equal(inbox.view().selected, f.key('friend'))
  f.owner('')
  await inbox.copyChoice(ready.requestId, 2, true)
  assert.equal(f.copied.length, 1)
  assert.equal(inbox.view().rows.length, 0)
})

test('两个独立的模拟模型请求交错完成，选中的客户和候选一致，手动补位不重复请求', async t => {
  const http = await setup(t, (res, n) => {
    setTimeout(() => res.end(chunk('合成解答' + n + '\n询问时间\n安排沟通') + done), n === 1 ? 150 : 5)
  })
  http.settings.assistantUseChatHistory = true
  const f = deskFixture(t)
  const replies = new AssistantReplyService(http.config, f.chats, { delta() {}, status() {}, copy() {} })
  const inbox = f.make((job, signal, status, delta) => replies.draft(job, signal, status, delta))
  await inbox.sync()
  f.add('friend', '甲的问题')
  f.add('newer', '乙的需求')
  f.add('third', '丙的要求')
  await inbox.scan()
  inbox.action('select', f.key('newer'))
  for (let n = 0; n < 100 && inbox.view().rows.filter(p => p.state === '已生成').length < 2; n++) await delay(20)
  assert.equal(http.bodies.length, 2)
  const ix = http.bodies.findIndex(body => body.messages[1].content.includes('乙的需求'))
  assert.ok(ix >= 0)
  assert.ok(!http.bodies[ix].messages[1].content.includes('甲的问题'))
  const ready = selectedReady(inbox)
  assert.equal(ready.target.name, 'newer')
  assert.equal(ready.choices[0], '合成解答' + (ix + 1))
  assert.equal(f.copied.length, 0)
  inbox.action('close')
  inbox.action('select', f.key('friend'))
  assert.equal(selectedReady(inbox).target.name, 'friend')
  assert.equal(http.bodies.length, 2)
})

test('恢复文件只保存散列和状态，不持久化姓名、文字、模型候选或工作号', () => {
  const dir = mkdtempSync(join(process.cwd(), 'node_modules', '.cache', 'queue-synthetic-'))
  const store = queueStore(dir)
  const owner = 'synthetic-owner'
  const file = join(dir, accountKey(owner) + '.json')
  const row = { key: accountKey('synthetic-customer'), token: accountKey('synthetic-turn'), since: 1762567891,
    pinned: true, manual: false, preview: 'synthetic-text', person: { name: 'synthetic-name' }, choices: ['synthetic-reply'] }
  try {
    store.write(owner, [row])
    assert.equal(store.load(owner)[0].key, row.key)
    assert.equal(store.load('another').length, 0)
    assert.doesNotMatch(readFileSync(file, 'utf8'), /synthetic|preview|choices|person/)
    store.write(owner, [])
    assert.deepEqual(store.load(owner), [])
  } finally {
    store.write(owner, [])
    rmdirSync(dir)
  }
})

test('定位、搜索、换行和粘贴的管道逐步授权，取消或乱序时不会写入答案', async () => {
  for (const mode of ['normal','duplicate','wrongOrder','cancel','locateDisabled']) {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough(), exitCode: 0 })
    const commands: string[] = []
    child.stdin.on('data', part => commands.push(String(part).trim().split(' ')[0]))
    let prefixes = 0
    const signal = new AbortController()
    const request = requestChatPaste('dummy', signal.signal, () => true, () => true,
      () => child as unknown as ChildProcessWithoutNullStreams, { name: '合成对象', locate: mode !== 'locateDisabled',
        append: true, prefix: () => { prefixes++ } })
    if (mode !== 'wrongOrder') child.stdout.write('SEARCH\n')
    if (mode === 'cancel') signal.abort()
    child.stdout.write('RESULT\n')
    child.stdout.write('PREFIX\n')
    if (mode === 'duplicate') child.stdout.write('PREFIX\n')
    child.stdout.write('READY\n')
    child.emit('close', 0)
    const result = await request
    if (mode === 'normal') {
      assert.equal(result, 'requested')
      assert.deepEqual(commands, ['TARGET', 'LOOKUP', 'OPEN', 'UPDATED', 'PASTE'])
      assert.equal(prefixes, 1)
    } else {
      assert.equal(result, 'manual')
      assert.ok(!commands.includes('PASTE'))
    }
  }
})

test('左右展开固定列表位置，负坐标与空间不足时不越界', () => {
  const area = { x: -1600, y: -300, width: 1600, height: 900 }
  for (const x of [-1590, -840, -80]) {
    const anchor = { x, y: 520 }
    const closed = assistantLayout(anchor, area, true, false)
    const { bounds, side } = assistantLayout(anchor, area, true, true)
    assert.equal(side === 'left' ? bounds.x + bounds.width - closed.bounds.width : bounds.x, closed.bounds.x)
    assert.equal(bounds.y, closed.bounds.y)
    assert.ok(bounds.x >= area.x && bounds.x + bounds.width <= 0 && bounds.y + bounds.height <= 600)
  }
  assert.equal(assistantLayout({ x: 100, y: 100 }, { x: 0, y: 0, width: 480, height: 640 }, true, true).side, 'below')
})

test('自动拟稿只提交来信对应的会话，生成后不自动复制，复制前核对消息并拒绝过期候选', async t => {
  const f = await setup(t, res => res.end(chunk('直接回答\n了解需求\n跟进回复') + done))
  f.settings.assistantUseChatHistory = true
  const mock = inboxFixture()
  const statuses: AssistantStatus[] = []
  const clinic = new AssistantClinic()
  assert.equal(clinic.autoDraftEnabled('me'), false)
  await clinic.change('me', 0, { action: 'autoDraft', enabled: true }, mock.chats, () => true)
  assert.equal(clinic.autoDraftEnabled('me'), true)
  assert.equal(clinic.autoDraftEnabled('other'), false)
  const { memory } = profileStore()
  let pasted = 0
  const service = new AssistantReplyService(f.config, mock.chats, {
    copy: value => f.copied.push(value), status: value => statuses.push(value), delta: () => {},
    paste: async () => { pasted++; return 'requested' }
  }, undefined, memory, clinic)
  mock.add('friend', '合成检查问题')
  const person = listPeople(mock.people, [], 'me').find(p => p.sessionId === 'friend')!
  const draft = () => ({
    person, valid: () => true, token: lastIncoming(mock.rows.get('friend')!, 'friend')!.token
  })
  const original = draft()
  await service.generate(person.key, original)
  const ready = statuses.at(-1)
  assert.ok(ready?.state === 'ready' && ready.target.autoKey === person.key)
  assert.equal(f.bodies.length, 1)
  assert.match(f.bodies[0].messages[1].content, /合成检查问题/)
  assert.equal(f.copied.length, 0)
  mock.add('friend', '新的问题')
  await service.copyChoice(ready.requestId, 0, true)
  assert.equal(f.copied.length, 0)
  assert.equal(pasted, 0)
  await service.generate(person.key, original)
  assert.equal(f.bodies.length, 1)
  await service.generate(person.key, draft())
  assert.equal(pasted, 0)
  await Promise.all([service.copyChoice(2, 1, true), service.copyChoice(2, 1, true)])
  assert.equal(pasted, 1)
  assert.deepEqual(f.copied, ['了解需求'])
  assert.equal(f.bodies.length, 2)
})
