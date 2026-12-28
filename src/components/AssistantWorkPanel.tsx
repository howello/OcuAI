import { useEffect, useState } from 'react'
import { CalendarClock, Check, Sparkles } from 'lucide-react'
import type { AssistantState } from '../../shared/assistant'
import type { KnowledgeItem } from '../../shared/clinic'
import { adoption, type WorkAction, type WorkPreferences, type WorkView, type TopicStats, type WorkKind } from '../../shared/assistantWork'
import './AssistantWorkPanel.scss'

const api = window.electronAPI.assistant
const when = (n?: number) => n ? new Date(n).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '暂无'
type Mode = 'settings' | 'style' | 'phrases' | 'tags'
type Dispatch = (action: WorkAction) => Promise<void>

export function AssistantWorkPanel({ state, mode, refresh }: { state: AssistantState; mode: Mode; refresh?: () => void }) {
  const [view, setView] = useState<WorkView>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const scope = state.accountScope
  const send: Dispatch = async action => {
    setBusy(true)
    setError('')
    try {
      const result = await api.work(scope, action)
      if (!result) throw new Error()
      setView(result)
      if (action.type === 'submit' || (action.type === 'run' && action.task === 'phrases')) refresh?.()
    } catch { setError('操作未完成，请核实当前工作号、聊天历史与模型设置。') }
    finally { setBusy(false) }
  }
  const running = busy || !!view?.running
  useEffect(() => {
    let active = true
    const read = () => void api.work(scope, { type: 'read' }).then(v => {
      if (v && active) setView(v)
    }).catch(() => { if (active) setError('读取任务状态失败') })
    if (state.learning) read()
    const interval = running ? setInterval(read, 1500) : undefined
    return () => { active = false; clearInterval(interval) }
  }, [scope, running, !!state.learning])
  if (!state.learning) return <p>请先连接并解锁工作账号。</p>
  if (!view) return <p>{error || '正在读取工作号设置…'}</p>
  const allowed = state.useChatHistory && state.configured
  return <section className="assistant-work">
    {mode === 'settings' && <Schedule view={view} send={send} allowed={allowed} busy={running}/>}
    {(mode === 'style' || mode === 'phrases') && <Learning view={view} task={mode} send={send} allowed={allowed} busy={running}/>}
    {mode === 'tags' && <Topics view={view} send={send} allowed={allowed} history={state.useChatHistory} busy={running}/>}
    {(error || running || view.status) && <div className="work-note" role="status">
      <span>{error || view.status || '正在处理…'}</span>
      {running && <button onClick={() => void send({ type: 'stop' })}>取消任务</button>}
    </div>}
    {(mode === 'phrases' || mode === 'tags') && view.pending.length > 0 && <details>
      <summary>个人待提交草稿 · {view.pending.length}</summary>
      {view.pending.map(k => <Preview key={k.id} item={k} send={send} busy={running}/>)}
    </details>}
    {mode === 'phrases' && !!view.near?.length && <div className="work-group">
      <strong>待合并的相近条目</strong>
      <p>以下新表达与已有话术相近，未重复建稿。请到话术列表核对后手动合并。</p>
      {view.near.map(text => <small key={text}>{text}</small>)}
    </div>}
  </section>
}

type Props = { view: WorkView; send: Dispatch; allowed: boolean; busy: boolean }
const jobNames = { style: '我的客服画像', phrases: '日常话术整理' }
const jobTypes = ['style', 'phrases'] as const

function Range({ value, change }: { value: number; change: (v: 30 | 90) => void }) {
  return <select aria-label="首次学习范围" value={value} onChange={e => change(Number(e.target.value) as 30 | 90)}>
    <option value={30}>近 30 天</option><option value={90}>近 90 天</option>
  </select>
}

function Schedule({ view, send, allowed, busy }: Props) {
  const [prefs, set] = useState<WorkPreferences>(view.preferences)
  const [confirm, setConfirm] = useState(false)
  const invalid = jobTypes.some(k => !prefs[k].time || !Number.isInteger(prefs[k].interval) || prefs[k].interval < 1 || prefs[k].interval > 365)
    || !Number.isInteger(prefs.minimum) || prefs.minimum < 2 || prefs.minimum > 50
  return <>
    <h2><CalendarClock size={18}/> 学习与整理</h2>
    <p>按工作号保存。定时任务运行时会将符合条件的本人回复经规则遮盖后发送给已配置的模型，可能产生费用。无法保证完全匿名。未启用时不会自动外发。</p>
    {jobTypes.map(k => {
      const update = (patch: Partial<WorkPreferences['style']>) => set({ ...prefs, [k]: { ...prefs[k], ...patch } })
      return <div className="work-group" key={k}>
        <div className="work-line"><strong>{jobNames[k]}</strong>
          <label><input type="checkbox" checked={prefs[k].enabled} disabled={!allowed && !prefs[k].enabled}
            onChange={e => update({ enabled: e.target.checked })}/>定时运行</label>
        </div>
        <div className="work-line">
          <label>每 <input type="number" min={1} max={365} value={prefs[k].interval || ''} onChange={e => update({ interval: Number(e.target.value) })}/> 天</label>
          <label>本地时间<input type="time" value={prefs[k].time} onChange={e => update({ time: e.target.value })}/></label>
          {k === 'style' ? <Range value={prefs.days} change={days => set({ ...prefs, days })}/> :
            <label>至少 <input type="number" min={2} max={50} value={prefs.minimum || ''} onChange={e => set({ ...prefs, minimum: Number(e.target.value) })}/> 位联系人</label>}
        </div>
        <small>上次成功 {when(view.last[k])}　 {view.errors[k] ? '已暂停 · ' + view.errors[k] : view.next[k] ? '下次 ' + when(view.next[k]) : '定时任务未开启'}</small>
        <button disabled={busy || !allowed} onClick={() => send({ type: 'run', task: k })}>按已保存设置立即运行</button>
      </div>
    })}
    <label><input type="checkbox" checked={prefs.observe} onChange={e => set({ ...prefs, observe: e.target.checked })}/>在本机统计已展示候选的采纳情况</label>
    <p>按同一私聊的实际发送结果核对，复制和填入不算采纳。关闭后停止新增记录。应用退出期间不会执行任务，重新打开并解锁后补最近一次。</p>
    {!allowed && <small>请先配置模型并启用聊天历史。统计采纳不依赖外部模型。</small>}
    <div className="work-line">
      <button className="work-primary" disabled={busy || invalid} onClick={() => send({ type: 'settings', value: prefs })}><Check size={15}/>保存设置</button>
      <button disabled={busy} onClick={() => {
        if (confirm) void send({ type: 'clear' })
        setConfirm(!confirm)
      }}>{confirm ? '确认清除本账号的标记和采纳统计' : '清除采纳统计和标记'}</button>
    </div>
  </>
}

function Learning({ task, view, send, allowed, busy }: Props & { task: WorkKind }) {
  const [days, setDays] = useState(view.preferences.days)
  const profile = view.style
  const style = task === 'style'
  return <div className="work-group">
    <div className="work-line">
      <h2><Sparkles size={16}/>{style ? 'AI 学习我的接待习惯' : '从日常接待整理话术'}</h2>
      {style && <Range value={days} change={setDays}/>}
      <button className="work-primary" disabled={busy || !allowed}
        onClick={() => send({ type: 'run', task, days })}>{style ? profile ? '更新画像' : '开始 AI 学习' : '整理新增话术'}</button>
    </div>
    <p>{style ? '自动汇总本人已发文字，手动偏好优先。请先保存下面的偏好与排除名单。' :
      '近 30 天至少 ' + view.preferences.minimum + ' 位联系人的相似表达会自动整理为待审核草稿。'}
      点击后会把经规则遮盖的本人回复发给配置的模型。定时任务在「设置 → 回复助手 → 学习与整理」调整。</p>
    {!allowed && <small>需先启用聊天历史并配置模型。</small>}
    {style && profile && <>
      <strong>{profile.habits.join(' · ')}</strong>
      <small>近 {profile.days} 天 · {profile.people} 段私聊 · {profile.count} 条本人文字 · 跳过 {profile.skipped} 条 · {when(profile.time)}</small>
      {Object.entries(profile.stages).map(([stage, tags]) => <p key={stage}>{stage}　{tags?.join(' · ')}</p>)}
      {view.previous && <button disabled={busy} onClick={() => send({ type: 'undo' })}>恢复上一版自动画像</button>}
    </>}
    {view.errors[task] && <small>{view.errors[task]}　请核对后手动重试。</small>}
  </div>
}

function Preview({ item, send, busy }: { item: KnowledgeItem; send: Dispatch; busy: boolean }) {
  const [title, setTitle] = useState(item.title)
  const [body, setBody] = useState(item.body)
  return <div className="work-group">
    <strong>{item.kind} · 待核对</strong>
    <input aria-label="草稿标题" value={title} maxLength={90} onChange={e => setTitle(e.target.value)}/>
    <textarea aria-label="草稿内容" rows={4} maxLength={500} value={body} onChange={e => setBody(e.target.value)}/>
    <div className="work-line">
      <button className="work-primary" disabled={busy || !body.trim() || !title.trim()}
        onClick={() => send({ type: 'submit', label: item.topic || '', item: { ...item, title, body } })}>
        {item.id ? '提交管理员审核' : '保存草稿'}</button>
      {item.id && <button disabled={busy} onClick={() => send({ type: 'dismiss', id: item.id })}>放弃</button>}
    </div>
  </div>
}

function Topics({ view, send, allowed, history, busy }: Props & { history: boolean }) {
  const [tab, setTab] = useState('高频问题')
  const [minRounds, setRounds] = useState(10)
  const [minPeople, setPeople] = useState(5)
  const [minRate, setRate] = useState(50)
  const [minSamples, setSamples] = useState(5)
  const [days, setDays] = useState(view.period)
  const group = (row: TopicStats) => row.ignored ? '已忽略' :
    row.rounds < minRounds || row.people < minPeople || row.accepted + row.other < minSamples ? '待观察' :
      (adoption(row) || 0) * 100 < minRate ? '低采纳' : '高频问题'
  const rows = view.topics.filter(row => group(row) === tab)
  const threshold = (name: string, n: number, set: (n: number) => void, max = 9999) =>
    <label>{name}<input type="number" min={1} max={max} value={n}
      onChange={e => set(Math.min(max, Math.max(1, Math.trunc(Number(e.target.value)))))}/></label>
  return <>
    <div className="work-line">
      <h2>私聊咨询主题</h2>
      <select value={days} aria-label="统计周期" onChange={e => setDays(Number(e.target.value))}>
        {[7, 30, 90].map(n => <option key={n} value={n}>近 {n} 天</option>)}
      </select>
      <button className="work-primary" disabled={busy || !history} onClick={() => send({ type: 'topics', days: days as 7 | 30 | 90 })}>本机统计</button>
    </div>
    <p>只统计符合条件的私聊。按轮次去重，明确采纳率只比较能核对的已发送文字。疑似改写和证据不足的轮次单列。</p>
    {!view.preferences.observe && <p>当前未记录展示情况，可在「设置 → 回复助手 → 学习与整理」开启。历史问题可先看待观察。</p>}
    <div className="work-line">{threshold('最少轮次', minRounds, setRounds)}{threshold('最少人数', minPeople, setPeople)}
      {threshold('可判定样本', minSamples, setSamples)}{threshold('采纳率 %', minRate, setRate, 100)}</div>
    <div className="work-line">
      {['高频问题','待观察','低采纳','已忽略'].map(k =>
        <button key={k} aria-pressed={k === tab} onClick={() => setTab(k)}>{k} · {view.topics.filter(row => group(row) === k).length}</button>)}
    </div>
    {view.preview && <Preview key={view.preview.title + view.preview.kind + view.preview.body} item={view.preview} send={send} busy={busy}/>}
    {!rows.length && <p>{history ? '近 ' + view.period + ' 天暂无符合条件的主题。可重新统计或切换筛选。' : '请先开启聊天历史。'}</p>}
    {rows.map(row => <article className="work-group" key={row.label}>
      <div className="work-line"><h2>{row.label}</h2><small>{row.people} 人 · {row.rounds} 轮 · {when(row.latest * 1000)}</small></div>
      {!!row.collected?.length && <small>{row.collected.join('　')}</small>}
      <p>已展示 {row.shown}　采纳 {row.accepted} / {row.accepted + row.other}　
        {adoption(row) === undefined ? '暂无可判定样本' : ((adoption(row) || 0) * 100).toFixed(1) + '%'}　
        疑似改写 {row.edited}　证据不足 {row.shown - row.accepted - row.other - row.edited}</p>
      <div className="work-line">
        {!row.ignored && (['话术','建议','资料'] as const).map((kind, i) =>
          <button key={kind} disabled={busy || !allowed} onClick={() => send({ type: 'draft', label: row.label, kind })}>
            {['生成固定回复','生成回复建议','补充知识草稿'][i]}</button>)}
        <button disabled={busy} onClick={() => send({ type: 'label', sources: row.sources, target: row.label, ignore: !row.ignored })}>
          {row.ignored ? '恢复' : '忽略'}</button>
        {row.sources.length > 1 && <button disabled={busy} onClick={() => send({ type: 'label', sources: row.sources, target: '' })}>拆分主题</button>}
        {view.topics.length > 1 && <select value="" aria-label="合并主题" disabled={busy}
          onChange={e => void send({ type: 'label', sources: row.sources, target: e.target.value })}>
          <option value="">合并到…</option>
          {view.topics.filter(t => t !== row && !t.ignored).map(t => <option key={t.label}>{t.label}</option>)}
        </select>}
      </div>
    </article>)}
  </>
}
