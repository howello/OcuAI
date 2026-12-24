import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { Check, CircleAlert, Copy, GripHorizontal, LoaderCircle, RotateCw, Settings2, X } from 'lucide-react'
import type { AssistantPoint, AssistantStatus } from '../../shared/assistant'
import { AssistantMark } from '../components/AssistantMark'
import './AssistantFloatingPage.scss'

const api = window.electronAPI.assistantFloating!

export default function AssistantFloatingPage() {
  const [status, setStatus] = useState<AssistantStatus>({ state: 'idle' })
  const [reply, setReply] = useState('')
  const drag = useRef<{ start: AssistantPoint; origin: Promise<AssistantPoint> } | null>(null)
  const moved = useRef(false)

  useEffect(() => {
    const offStream = api.onStream(delta => setReply(text => text + delta))
    const offStatus = api.onStatus(next => {
      setReply('')
      setStatus(next)
    })
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') void api.cancel()
    }
    window.addEventListener('keydown', key)
    return () => {
      offStream()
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
  const target = 'target' in status ? status.target : undefined
  const title = status.state === 'error' ? '暂时无法生成'
    : status.state === 'done' ? '已复制'
      : !target ? '正在识别会话…'
        : target.source === 'general' ? target.name
          : (target.source === 'recent' ? '最近私聊 · ' : '当前私聊 · ') + target.name
  const partial = reply.split(/\r?\n/).filter(line => line.trim())
  return (
    <div className={'reply-float ' + status.state} onContextMenu={event => {
      event.preventDefault()
      void api.showMenu()
    }}>
      {status.state === 'idle' ? (
        <button className="reply-surface" aria-label="生成三条回复" title="生成三条回复 · 右键打开菜单 · 拖动调整位置"
          {...dragEvents} onClick={event => { if (!event.detail || !moved.current) void api.generate() }}>
          <AssistantMark size={36} />
        </button>
      ) : (
        <section className="reply-panel">
          <header>
            <div className="reply-drag" {...dragEvents}>
              {status.state === 'error' ? <CircleAlert size={18} /> : status.state === 'done' ? <Check size={18} /> :
                generating ? <LoaderCircle className="reply-spinner" size={17} /> : <AssistantMark size={20} />}
              <strong role="status" title={title}>{title}</strong>
              <GripHorizontal size={15} className="reply-grip" />
            </div>
            <button title="助手设置" aria-label="助手设置" onClick={() => api.openSettings()}><Settings2 size={16} /></button>
            <button className="reply-dismiss" title={generating ? '取消生成' : '收起'} aria-label={generating ? '取消生成' : '收起'}
              onClick={() => api.cancel()}><X size={17} /></button>
          </header>
          {status.state === 'error' || status.state === 'done' ? (
            <div className="reply-message">{status.state === 'error' ? status.message : status.choice}</div>
          ) : (
            <>
              <div className={'reply-source ' + (target?.source || '')}>
                {!target ? '正在核对联系人' : target.source === 'recent' ? '未识别到当前私聊，请核对上方联系人' :
                  target.source === 'general' ? '未使用聊天记录，可在助手设置中开启' :
                    target.hasMemory ? '已参考近期对话和长期摘要' : '本次参考近期对话'}
              </div>
              <div className="reply-options">
                {[0, 1, 2].map(index => {
                  const line = status.state === 'ready' ? status.choices[index] : partial[index]?.trim()
                  return (
                    <button key={index} className="reply-choice" disabled={status.state !== 'ready'}
                      title={status.state === 'ready' ? '点击复制这条回复' : undefined}
                      onClick={() => { if (status.state === 'ready') void api.copyChoice(status.requestId, index) }}>
                      <span className="reply-index">{index + 1}</span>
                      {line ? <span className="reply-content">{line}</span> : <span className="reply-wait" />}
                      {status.state === 'ready' && <Copy size={14} />}
                    </button>
                  )
                })}
              </div>
            </>
          )}
          <footer>
            <span>{generating ? '正在生成三条回复…' : status.state === 'ready' ? '点击一条复制' : '不会自动发送'}</span>
            {status.state !== 'done' && (
              <button className="reply-retry" onClick={() => api.generate()}><RotateCw size={13} />重新生成</button>
            )}
          </footer>
        </section>
      )}
    </div>
  )
}
