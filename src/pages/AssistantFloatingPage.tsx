import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { ChevronRight, CircleCheck, Clock3, Copy, GripHorizontal, LoaderCircle, Pin, PinOff, RotateCw, Search, Settings2, X } from 'lucide-react'
import type { AssistantPoint, AssistantStatus } from '../../shared/assistant'
import { cardLeaveMs, panelIdle } from '../../shared/assistantIdle'
import { emptyQueue, queueTime, type QueueView } from '../../shared/assistantQueue'
import { splitReplies, strategies } from '../../shared/clinic'
import { AssistantMark } from '../components/AssistantMark'
import './AssistantFloatingPage.scss'

const api = window.electronAPI.assistantFloating!
const canPaste = navigator.platform.startsWith('Win')
type Mode = 'auto' | 'todo' | 'pending' | 'recent'

function contactTime(value: number) {
  const date = new Date(value > 1e12 ? value : value * 1000)
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' })
}

export default function AssistantFloatingPage() {
  const [search, setSearch] = useState('')
  const [mode, setMode] = useState<Mode>('auto')
  const [main, setMain] = useState<AssistantStatus>({ state: 'idle' })
  const [queue, setQueue] = useState<QueueView>(emptyQueue)
  const [reply, setReply] = useState('')
  const [now, setNow] = useState(Date.now)
  const drag = useRef<{ start: AssistantPoint; origin: Promise<AssistantPoint> } | null>(null)
  const moved = useRef(false)
  const idleTimer = useRef<ReturnType<typeof panelIdle> | undefined>(undefined)
  const closing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const current = queue.rows.find(person => person.key === queue.selected)
  const status = queue.detail || main
  const pasting = status.state === 'pasting'
  const stopClose = () => {
    clearTimeout(closing.current)
    closing.current = undefined
  }
  const leave = () => {
    if (!current || pasting || closing.current || drag.current) return
    closing.current = setTimeout(() => {
      closing.current = undefined
      void api.queueAction('close', current.key)
    }, cardLeaveMs)
  }
  useEffect(() => {
    let dirty = false
    const offQueue = api.onQueue(next => { dirty = true; setQueue(next) })
    void api.getQueue().then(next => { if (!dirty && next) setQueue(next) })
    const offSide = api.onSide(side => setQueue(old => ({ ...old, side })))
    const offStream = api.onStream(delta => setReply(text => text + delta))
    const offStatus = api.onStatus(next => {
      if (next.state === 'idle') { setSearch(''); setMode('auto') }
      setReply('')
      setMain(next)
    })
    return () => { dirty = true; offStream(); offStatus(); offSide(); offQueue(); stopClose() }
  }, [])
  useEffect(() => {
    stopClose()
    if (current) {
      setMode(current.pendingAt ? 'pending' : 'todo')
      setSearch('')
      document.querySelector('.reply-person.chosen')?.scrollIntoView({ block: 'nearest' })
    }
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !pasting) {
        if (current) void api.queueAction('close', current.key)
        else void api.cancel()
      }
    }
    window.addEventListener('keydown', key)
    return () => { stopClose(); window.removeEventListener('keydown', key) }
  }, [current?.key, current?.pendingAt, pasting])
  const idle = main.state === 'idle'
  useEffect(() => {
    if (idle) return
    const timer = panelIdle(() => { stopClose(); void api.cancel() })
    idleTimer.current = timer
    const events = ['pointerdown', 'pointermove', 'wheel', 'keydown', 'input'] as const
    const activity = (event: Event) => { if (event.isTrusted) timer.touch() }
    for (const name of events) window.addEventListener(name, activity, true)
    timer.touch()
    return () => {
      timer.dispose()
      idleTimer.current = undefined
      for (const name of events) window.removeEventListener(name, activity, true)
    }
  }, [idle])
  useEffect(() => { idleTimer.current?.hold('paste', pasting) }, [idle, pasting])
  useEffect(() => {
    idleTimer.current?.hold('search', !!search && document.activeElement?.tagName === 'INPUT')
  }, [search, idle])

  useEffect(() => {
    if (idle) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 5000)
    return () => clearInterval(timer)
  }, [idle])

  function startDrag(event: PointerEvent<HTMLElement>) {
    if (event.button !== 0 || !event.isPrimary) return
    event.currentTarget.setPointerCapture(event.pointerId)
    idleTimer.current?.hold('drag', true)
    moved.current = false
    drag.current = { start: { x: event.screenX, y: event.screenY }, origin: api.getFloatingBounds() }
  }

  function move(event: PointerEvent<HTMLElement>) {
    const current = drag.current
    if (!current || !event.currentTarget.hasPointerCapture(event.pointerId)) return
    const dx = event.screenX - current.start.x
    const dy = event.screenY - current.start.y
    if (!moved.current && Math.hypot(dx, dy) <= 4) return
    moved.current = true
    void current.origin.then(({ x, y }) => api.setFloatingBounds({ x: x + dx, y: y + dy }))
  }

  const dragEvents = {
    onPointerDown: startDrag, onPointerMove: move, onLostPointerCapture: () => { drag.current = null; idleTimer.current?.hold('drag', false) }
  }

  const picker = main.state === 'picker' ? main : undefined
  const openPicker = (force = false) => { setSearch(''); void api.showContacts(force) }
  const target = 'target' in status ? status.target : undefined
  const partial = splitReplies(current ? queue.partial || '' : reply)
  const pending = queue.rows.filter(p => p.pendingAt)
  const todo = queue.rows.filter(p => !p.pendingAt)
  const overdue = pending.filter(p => p.overdue).length
  const generic = !idle && !picker && main.state !== 'loading'
  const detail = !!current || generic
  const tab = mode === 'auto' ? todo.length ? 'todo' : pending.length ? 'pending' : 'recent' : mode
  const setTab = (next: Mode) => {
    if (pasting) return
    stopClose()
    void api.queueAction('close')
    setMode(next)
    setSearch('')
    if (picker?.query) api.filterContacts('')
  }
  const visible = picker?.query === search ? picker.people : []
  const mayPaste = canPaste && !!current && queue.options.autoPaste && queue.options.draft !== 'copy'
  const count = todo.length + pending.length
  const action = (op: 'pin' | 'next' | 'refresh' | 'adopt' | 'close') => {
    stopClose()
    void api.queueAction(op, current?.key)
  }
  return (
    <div className={['reply-float', idle ? 'idle' : status.state, queue.side, detail ? 'split' : ''].join(' ')}
      onPointerMove={event => {
        const el = event.target as HTMLElement
        if (el.closest('.reply-card,.chosen,.reply-bridge')) stopClose()
        else leave()
      }}
      onPointerLeave={leave}
      onContextMenu={event => {
        event.preventDefault()
        stopClose()
        const timer = idleTimer.current
        timer?.hold('menu', true)
        void api.showMenu().finally(() => timer?.hold('menu', false))
      }}>
      {idle ? (
        <button className="reply-surface" aria-label="选择咨询者" title={overdue ? overdue + ' 位待发送超时' : '查看接待队列 · 右键打开菜单 · 拖动调整位置'}
          {...dragEvents} onClick={event => { if (!event.detail || !moved.current) openPicker() }}>
          <AssistantMark size="fill" />
          {count > 0 && <span className={'reply-badge' + (overdue ? ' overdue' : '')}>{overdue ? '! ' + overdue : count}</span>}
        </button>
      ) : (<>
        <section className="reply-panel reply-rail">
          <header>
            <div className="reply-drag" {...dragEvents}>
              <AssistantMark size={23}/><strong>睛灵AI</strong><GripHorizontal size={15} className="reply-grip"/>
            </div>
            <button title="助手设置" aria-label="助手设置" disabled={pasting} onClick={() => api.openSettings()}><Settings2 size={16}/></button>
            <button className="reply-dismiss" title="收起小窗" aria-label="收起小窗" onClick={() => api.cancel()}><X size={17}/></button>
          </header>
          {main.state === 'loading' ? <div className="reply-message">正在载入最近私聊…</div>
            : picker?.history || current ? <>
              <div className="reply-tabs">
                {(['todo','pending','recent'] as const).map(id => (
                  <button type="button" key={id} disabled={pasting} aria-pressed={id === tab} onClick={() => setTab(id)}>
                    {id === 'todo' ? '待回复 ' + todo.length : id === 'pending' ? '待发送 ' + pending.length : '最近私聊'}
                  </button>
                ))}
              </div>
              {tab === 'recent' && <label className="reply-search">
                <Search size={15}/><input aria-label="搜索私聊" placeholder="搜索全部私聊" value={search} maxLength={80}
                  onCompositionStart={() => idleTimer.current?.hold('ime', true)}
                  onCompositionEnd={() => idleTimer.current?.hold('ime', false)}
                  onFocus={() => idleTimer.current?.hold('search', !!search)}
                  onBlur={() => { idleTimer.current?.hold('ime', false); idleTimer.current?.hold('search', false) }}
                  onChange={event => { setMode('recent'); setSearch(event.target.value); api.filterContacts(event.target.value) }}/>
              </label>}
              <div className="reply-people" key={tab}>
                {tab === 'recent' ? visible.map(person => (
                  <button key={person.key} className="reply-person" disabled={pasting} onClick={() => api.generate(person.key)}>
                    <span className="reply-avatar">{Array.from(person.name)[0]}</span>
                    <strong title={person.name}>{person.name}</strong>
                    {person.hint && <small>{person.hint}</small>}
                    {person.active && <em>微信当前</em>}
                    <time>{contactTime(person.last)}</time><ChevronRight size={14}/>
                  </button>
                )) : (tab === 'pending' ? pending : todo).map(person => {
                  const chosen = current?.key === person.key
                  return <button key={person.key} className={'reply-person task' + (chosen ? ' chosen' : '')}
                    aria-pressed={chosen} disabled={pasting} onPointerEnter={() => { if (chosen) stopClose() }}
                    onClick={() => { stopClose(); void api.queueAction('select', person.key) }}>
                    <span className="reply-avatar">{Array.from(person.name)[0]}</span>
                    <span className="task-info">
                      <span>{person.pinned && <Pin size={12}/>}<strong title={person.name}>{person.name}</strong>
                        {person.hint && <small>{person.hint}</small>}
                        <em className={person.overdue || person.state === '有补充' ? 'alert' : ''}>
                          {person.state === '已生成' ? <CircleCheck size={11}/> : person.state === '生成中' ? <LoaderCircle className="reply-spinner" size={11}/> : <Clock3 size={11}/>}
                          {person.overdue ? '发送超时' : person.state}
                        </em>
                        <time>{queueTime(person.pendingAt ? (now - person.pendingAt) / 1000 : now / 1000 - person.since)}</time>
                      </span>
                      <span className="task-preview">{person.preview || '点击查看'}</span>
                    </span>
                  </button>
                })}
                {(tab === 'recent' ? !visible.length && picker?.query === search : !(tab === 'pending' ? pending : todo).length) &&
                  <div className="reply-empty">{tab === 'recent' ? '暂无匹配私聊' : tab === 'pending' ? '暂无待发送的回复' : '暂无待回复的客户'}</div>}
              </div>
              <footer><span role="status" className={overdue ? 'attention' : ''}>{queue.notice || (overdue ? overdue + ' 位待发送超时，请核对微信'
                : tab === 'recent' && picker?.groupDetected ? '检测到群聊，请另选私聊' : tab === 'pending' ? '核对微信草稿后手动发送'
                : tab === 'recent' ? '选择一位咨询者' : todo.filter(p => p.state === '已生成').length + ' 人已生成 · ' + todo.filter(p => p.state === '排队中').length + ' 人排队')}</span>
                {tab === 'recent' && <button onClick={() => openPicker(true)}>刷新</button>}</footer>
            </> : <div className="reply-welcome">
              <AssistantMark size={36}/><strong>尚未启用聊天历史</strong>
              <p>开启后可选择咨询者，结合最近对话和历史摘要生成回复。</p>
              <button className="reply-setup" onClick={() => api.openSettings()}>打开助手设置</button>
              <button className="reply-generic" onClick={() => api.generate('')}>试用通用回复</button>
            </div>}
        </section>
        {detail && <>
          <div className="reply-bridge" onPointerEnter={stopClose}/>
          <section className="reply-panel reply-card" onPointerEnter={stopClose}>
            <header>
              <strong role="status">{current ? [current.name,current.hint].filter(Boolean).join(' · ') : target?.name || '回复助手'}</strong>
              {target?.stage && <em>{target.stage}{target.stageLocked && ' · 客服锁定'}</em>}
              <div style={{flex:1}}/>
              {current && !current.pendingAt && queue.options.allowPin &&
                <button title={current.pinned ? '取消置顶' : '置顶客户'} disabled={pasting} onClick={() => action('pin')}>
                  {current.pinned ? <PinOff size={16}/> : <Pin size={16}/>}</button>}
              <button className="reply-back" aria-label="收起回复卡片" disabled={pasting}
                onClick={() => current ? action('close') : openPicker()}><X size={17}/></button>
            </header>
            {current?.preview && <p className="reply-last">{current.preview}</p>}
            {current?.state === '有补充' && <div className="reply-news">
              客户补充了消息，原候选仍可用
              <button disabled={pasting} onClick={() => action(queue.replacement ? 'adopt' : 'refresh')}>{queue.replacement ? '切换新回复' : '更新回复'}</button>
            </div>}
            {pasting ? <div className="reply-message">正在核对微信和输入框，请暂时不要移动鼠标。</div>
              : status.state === 'done' ? <div className="reply-message">{current ? (current.delivery === 'requested' ? '已请求粘贴，请在微信核对并手动发送。' : '已复制，请在微信手动粘贴并发送。') : '已复制'}</div>
              : status.state === 'error' ? <div className="reply-message">{status.message}</div>
              : <>
                <div className={'reply-source ' + (target?.source || '')}>
                  {target?.warning || (target ? (target.stageLocked ? '客服锁定 · ' : '') + (target.hasMemory ? '已参考历史摘要' :
                    current ? '参考近期对话' : '未使用聊天记录') : '正在核对会话与院内资料')}
                  <span>{status.state === 'generating' ? '正在生成…' : mayPaste ? '点击粘贴' : '点击复制'}</span>
                </div>
                <div className="reply-options">
                  {strategies.map((label, index) => {
                    const line = status.state === 'ready' ? status.choices[index] : partial[index]
                    return <div key={index} className="reply-choice-row">
                      <button className="reply-choice" disabled={status.state !== 'ready'} onClick={event => {
                        if (status.state === 'ready' && event.detail < 2) void api.copyChoice(status.requestId, index, mayPaste)
                      }}>
                        <span className="reply-strategy">{label}</span>
                        {line ? <span className="reply-content">{line}</span> : <span className="reply-wait" />}
                      </button>
                      {canPaste && status.state === 'ready' && <button className="reply-copy" aria-label={'仅复制' + label}
                        onClick={() => void api.copyChoice(status.requestId, index)}><Copy size={13}/>仅复制</button>}
                    </div>
                  })}
                </div>
              </>}
            {!pasting && <footer>
              {current?.pendingAt ? <span>等待微信中实际发送</span> :
                <button className="reply-retry" onClick={() => current ? action('refresh') : picker || target ? api.generate('') : openPicker()}>
                  <RotateCw size={13}/>重新生成
                </button>}
              {current && <button onClick={()=>api.queueAction('finish',current.key,current.token)}>结束本轮</button>}
              {current && todo.some(p => p.key !== current.key) && <button onClick={() => action('next')}>下一位 <ChevronRight size={14}/></button>}
            </footer>}
          </section>
          {current?.token && !!queue.matches?.length && <section className="reply-panel reply-card phrase-hits" onPointerEnter={stopClose}>
            <header><strong>匹配话术 · {queue.matches.length}</strong></header>
            <div className="reply-options">{queue.matches.map(hit=>{
              const use = (paste: boolean) => api.copyMatched(current.key,current.token!,hit.id,hit.version,paste)
              return <div key={hit.id} className="reply-choice-row">
                <button disabled={pasting} className="reply-choice" onClick={e=>{if(e.detail<2) void use(mayPaste)}}>
                  <span className="reply-strategy">{hit.title} · {hit.hits.join('、')}</span>
                  <span className="reply-content">{hit.body}</span>
                </button>
                {mayPaste && <button disabled={pasting} className="reply-copy" onClick={()=>use(false)}><Copy size={13}/>仅复制</button>}
              </div>
            })}</div>
          </section>}
        </>}
      </>)}
    </div>
  )
}
