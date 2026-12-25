import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { ChevronLeft, ChevronRight, Search, Check, CircleAlert, Copy, GripHorizontal, LoaderCircle, RotateCw, Settings2, X } from 'lucide-react'
import type { AssistantPoint, AssistantStatus } from '../../shared/assistant'
import { splitReplies, strategies } from '../../shared/clinic'
import { AssistantMark } from '../components/AssistantMark'
import './AssistantFloatingPage.scss'

const api = window.electronAPI.assistantFloating!
const canPaste = navigator.platform.startsWith('Win')

function contactTime(value: number) {
  const date = new Date(value > 1e12 ? value : value * 1000)
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' })
}

export default function AssistantFloatingPage() {
  const [search, setSearch] = useState('')
  const selected = useRef('')
  const [status, setStatus] = useState<AssistantStatus>({ state: 'idle' })
  const [reply, setReply] = useState('')
  const [waiting, setWaiting] = useState(0)
  const drag = useRef<{ start: AssistantPoint; origin: Promise<AssistantPoint> } | null>(null)
  const moved = useRef(false)
  const openedAt = useRef<number | undefined>(undefined)

  useLayoutEffect(() => {
    if (openedAt.current === undefined || status.state !== 'picker') return
    if (import.meta.env.DEV) console.debug('[Assistant] 选人面板', {
      ms: Math.round(performance.now() - openedAt.current), count: status.people.length
    })
    openedAt.current = undefined
  }, [status])

  useEffect(() => {
    const offStream = api.onStream(delta => setReply(text => text + delta))
    const offWaiting = api.onWaiting(setWaiting)
    const offStatus = api.onStatus(next => {
      if ('target' in next && next.target?.autoKey) selected.current = next.target.autoKey
      if (next.state === 'idle' || next.state === 'picker') selected.current = ''
      setReply('')
      setStatus(next)
    })
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') void api.cancel()
    }
    window.addEventListener('keydown', key)
    return () => {
      offStream()
      offWaiting()
      offStatus()
      window.removeEventListener('keydown', key)
    }
  }, [])

  function startDrag(event: PointerEvent<HTMLElement>) {
    if (event.button !== 0 || !event.isPrimary) return
    event.currentTarget.setPointerCapture(event.pointerId)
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
    onPointerDown: startDrag, onPointerMove: move, onLostPointerCapture: () => { drag.current = null }
  }
  const generating = status.state === 'generating'
  const pasting = status.state === 'pasting'
  const picking = status.state === 'picker' || status.state === 'loading'
  const target = 'target' in status ? status.target : undefined
  const title = picking ? '选择咨询者' : status.state === 'error' ? '请先核对'
    : pasting ? '正在定位微信输入框…' : status.state !== 'done' ? target?.name || '正在读取对话…'
    : status.delivery === 'requested' ? '已请求粘贴，请核对' : status.delivery === 'manual' ? '已复制，请手动粘贴'
    : status.delivery === 'changed' ? '剪贴板已变化，已停止' : '已复制'
  const partial = splitReplies(reply)
  const openPicker = (refresh = false) => {
    openedAt.current = performance.now()
    setSearch('')
    void api.showContacts(refresh)
  }
  const generate = (id: string) => {
    selected.current = id
    void api.generate(id)
  }
  const query = search.trim().toLowerCase()
  const filtering = status.state === 'picker' && status.query !== search
  const visible = status.state === 'picker' && !filtering ? status.people : []
  return (
    <div className={'reply-float ' + status.state} onContextMenu={event => {
      event.preventDefault()
      void api.showMenu()
    }}>
      {status.state === 'idle' ? (
        <button className="reply-surface" aria-label="选择咨询者" title="选择咨询者 · 右键打开菜单 · 拖动调整位置"
          {...dragEvents} onClick={event => { if (!event.detail || !moved.current) openPicker() }}>
          <AssistantMark size="fill" />
        </button>
      ) : (
        <section className="reply-panel">
          <header>
            {!picking && !pasting && status.state !== 'done' &&
              <button className="reply-back" title="重新选人" aria-label="重新选人" onClick={() => openPicker()}><ChevronLeft size={18}/></button>}
            <div className="reply-drag" {...dragEvents}>
              {status.state === 'error' ? <CircleAlert size={18} /> : status.state === 'done' ? <Check size={18} /> :
                generating || pasting || status.state === 'loading' ? <LoaderCircle className="reply-spinner" size={17} /> : <AssistantMark size={20} />}
              <strong role="status" title={title}>{title}</strong>
              <GripHorizontal size={15} className="reply-grip" />
            </div>
            <button title="助手设置" aria-label="助手设置" onClick={() => api.openSettings()}><Settings2 size={16} /></button>
            <button className="reply-dismiss" title={generating ? '取消生成' : '收起'} aria-label={generating ? '取消生成' : '收起'}
              onClick={() => api.cancel()}><X size={17} /></button>
          </header>
          {target?.price && status.state !== 'done' && !pasting && (
            <aside className="price-notice">
              <strong>{target.price.reason} · 不报价</strong>
              <div>历史　{target.price.history}</div>
              <div>院内　{target.price.current}</div>
            </aside>
          )}
          {status.state === 'loading' ? <div className="reply-message">正在载入最近私聊…</div>
            : status.state === 'picker' ? status.history ? (
              <>
                <label className="reply-search">
                  <Search size={15}/>
                  <input aria-label="搜索私聊" placeholder="搜索全部私聊" value={search} maxLength={80}
                    onChange={e => { setSearch(e.target.value); api.filterContacts(e.target.value) }} autoFocus />
                </label>
                <div className="picker-count">{query ? '匹配的联系人' : '最近联系'} · {visible.length}</div>
                <div className="reply-people" key={query}>
                  {visible.map(person => (
                    <button key={person.key} className="reply-person" onClick={() => generate(person.key)}>
                      <span className="reply-avatar">{Array.from(person.name)[0]}</span>
                      <strong title={person.name}>{person.name}</strong>
                      {person.hint && <small>{person.hint}</small>}
                      {person.active && <em>微信当前</em>}
                      <time>{contactTime(person.last)}</time>
                      <ChevronRight size={14}/>
                    </button>
                  ))}
                  {!visible.length && !filtering && <div className="reply-empty">{query ? '没有匹配的联系人' : '暂无可用私聊，请检查账号及聊天数据'}</div>}
                </div>
                <footer><span role="status">{status.groupDetected ? '检测到群聊，已停止生成。请另选私聊。' :
                  waiting ? '另有 ' + waiting + ' 位联系人等待拟稿' : '选中联系人后生成三条回复'}</span>
                  <button onClick={() => openPicker(true)}>刷新</button></footer>
              </>
            ) : (
              <div className="reply-welcome">
                <AssistantMark size={36}/>
                <strong>尚未启用聊天历史</strong>
                <p>开启后可选择咨询者，结合最近对话和历史摘要生成回复。</p>
                <button className="reply-setup" onClick={() => api.openSettings()}>打开助手设置</button>
                <button className="reply-generic" onClick={() => generate('')}>试用通用回复</button>
              </div>
            ) : pasting ? (
              <div className="reply-message">已复制，正在定位微信输入框。请暂时不要移动鼠标。</div>
            ) : (
              <>
                {status.state === 'error' || status.state === 'done' ? (
                  <div className="reply-message">{status.state === 'error' ? status.message : status.choice}</div>
                ) : (
                  <>
                    <div className={'reply-source ' + (target?.source || '')}>
                      {target?.autoKey && '新消息 · '}
                      {target?.warning || (!target ? '正在核对会话与院内资料' : target.source === 'general' ? '未使用聊天记录' :
                        target.stage + (target.stageLocked ? ' · 客服锁定' : '') + ' · ' + (target.hasMemory ? '已参考历史摘要' : '参考近期对话'))}
                    </div>
                    <div className="reply-options">
                      {strategies.map((label, index) => {
                        const line = status.state === 'ready' ? status.choices[index] : partial[index]
                        return (
                          <div key={index} className="reply-choice-row">
                            <button className="reply-choice" disabled={status.state !== 'ready'}
                              title={status.state === 'ready' ? canPaste ? '复制并粘贴到微信当前聊天，不切换联系人、不发送' : '点击复制整段' : undefined}
                              onClick={() => { if (status.state === 'ready') void api.copyChoice(status.requestId, index, canPaste) }}>
                              <span className="reply-strategy">{label}{canPaste && status.state === 'ready' && <small>粘贴到微信当前聊天</small>}</span>
                              {line ? <span className="reply-content">{line}</span> : <span className="reply-wait" />}
                            </button>
                            {canPaste && status.state === 'ready' && (
                              <button className="reply-copy" aria-label={'仅复制' + label} title="仅复制整段，不打开微信"
                                onClick={() => void api.copyChoice(status.requestId, index)}>
                                <Copy size={13} />仅复制
                              </button>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </>
                )}
                <footer>
                  {waiting > 0 && status.state !== 'done' ?
                    <button title="跳过当前内容，处理下一位联系人" onClick={() => api.cancel()}>下一位 · {waiting} 人等待</button> :
                    <span>{generating ? '正在生成…' : status.state === 'ready' ? canPaste ? '不切换联系人，请先核对微信' : '核对后点击复制整段'
                      : status.state === 'done' && status.pasteHint ? status.pasteHint
                      : status.state === 'done' && status.delivery === 'requested' ? '请核对联系人和草稿，手动发送' : '不会自动发送'}</span>}
                  {status.state !== 'done' && (
                    <button className="reply-retry" onClick={() => target ? generate(selected.current) : openPicker()}>
                      <RotateCw size={13} />{target ? '重新生成' : '重新选人'}
                    </button>
                  )}
                </footer>
              </>
            )}
        </section>
      )}
    </div>
  )
}
