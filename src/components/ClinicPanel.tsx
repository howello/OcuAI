import { useEffect, useState } from 'react'
import { BookOpen, Check, ChevronRight, FilePlus2, PenLine, Search, Trash2, Users } from 'lucide-react'
import type { AssistantState } from '../../shared/assistant'
import { knowledgeKinds, type ClinicSettings, type ClinicChange, type KnowledgeItem, type Person } from '../../shared/clinic'
import { Customer } from './CustomerProfilePanel'
import './ClinicPanel.scss'

const api = window.electronAPI.assistant
const newItem = (): KnowledgeItem => ({
  id: '', title: '', kind: '常见问答', body: '', keywords: '', amount: '', branch: '',
  approved: false, start: '', end: '', version: 0
})

type Props = { section: 'knowledge' | 'style' | 'profile'; state: AssistantState }
type EditorProps = {
  data: ClinicSettings
  busy: boolean
  save: (change: ClinicChange) => Promise<boolean>
}

function status(item: KnowledgeItem) {
  const today = new Date().toLocaleDateString('sv-SE')
  if (!item.approved) return '草稿'
  if (item.start && item.start > today) return '未生效'
  if (item.end && item.end < today) return '已过期'
  return '已启用'
}

export function ClinicPanel({ section, state }: Props) {
  const [data, setData] = useState<ClinicSettings | null>()
  const [people, setPeople] = useState<Person[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  useEffect(() => {
    let live = true
    setData(undefined)
    setPeople([])
    setMessage('')
    if (state.unlocked) void api.getClinic().then(async next => {
      if (!live) return
      setData(next)
      if (section !== 'knowledge' && next && state.useChatHistory) {
        const list = await api.getPeople(next.scope)
        if (live) setPeople(list)
      }
    }).catch(() => { if (live) setData(null) })
    return () => { live = false }
  }, [section, state.unlocked, state.useChatHistory, state.accountScope])
  if (!state.unlocked) return <p>请先解锁应用。</p>
  if (data === null) return <p>读取本机资料失败，请检查应用数据目录。</p>
  if (!data || data.scope !== state.accountScope) return <p>正在载入…</p>

  const save = async (change: ClinicChange) => {
    setBusy(true)
    setMessage('')
    try {
      const updated = await api.changeClinic(data.scope, data.revision, change)
      if (!updated) {
        setMessage(change.action === 'learn' ? '学习未完成，请检查可用私聊和排除名单。' : '未保存，请检查输入和账号，或重新打开本栏刷新资料。')
        return false
      }
      setData(updated)
      setMessage(change.action === 'learn' ? '已更新本账号的学习结果。' : change.action === 'delete' ? '已删除。' : '已保存到本机。')
      return true
    } catch {
      setMessage('操作未完成，请重试。')
      return false
    } finally { setBusy(false) }
  }
  return (
    <div className="clinic">
      {message && <div className="clinic-message" role="status">{message}</div>}
      {section === 'knowledge' ? <Knowledge data={data} busy={busy} save={save}/> :
        !state.useChatHistory ? <p>请在「助手设置」中开启选中私聊和历史摘要，再查看当前工作账号的资料。</p> :
          section === 'style' ? <Agent data={data} busy={busy} save={save} people={people}/> :
            <Customer scope={data.scope} people={people} memoryState={state.memoryState}/>}
    </div>
  )
}

function Knowledge({ data, busy, save }: EditorProps) {
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState('')
  const [draft, edit] = useState<KnowledgeItem>()
  const [deleting, setDeleting] = useState(false)
  const filtered = data.knowledge.filter(item => (!kind || item.kind === kind) &&
    [item.title, item.keywords, item.branch, item.body].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  const enabled = data.knowledge.filter(item => status(item) === '已启用').length
  if (draft) return (
    <form className="clinic-form" onChange={event => {
      if (event.target instanceof HTMLInputElement && event.target.type === 'checkbox') return
      if (draft.approved) edit(previous => previous && { ...previous, approved: false })
    }} onSubmit={async event => {
      event.preventDefault()
      if (await save({ action: 'save', item: draft })) edit(undefined)
    }}>
      <div className="clinic-row"><h2>{draft.id ? '编辑资料' : '新增资料'}</h2><span>保存后仅已审核且在有效期内的内容参与生成</span></div>
      <div className="clinic-pair">
        <label>分类<select value={draft.kind} onChange={e => edit({ ...draft, kind: e.target.value as KnowledgeItem['kind'] })}>
          {knowledgeKinds.map(k => <option key={k}>{k}</option>)}
        </select></label>
        <label>院区<input value={draft.branch} maxLength={60} placeholder="留空表示全院通用" onChange={e => edit({ ...draft, branch: e.target.value })}/></label>
      </div>
      <label>标题<input aria-label="资料标题" required maxLength={90} value={draft.title} placeholder="例如  术前检查预约流程" onChange={e => edit({ ...draft, title: e.target.value })}/></label>
      <label>匹配关键词<input value={draft.keywords} maxLength={180} placeholder="用逗号分隔，如检查、预约、到院" onChange={e => edit({ ...draft, keywords: e.target.value })}/></label>
      {draft.kind === '价格' && <label>审核金额（元）<input type="number" required min="0" max="9999999.99" step="0.01"
        value={draft.amount} onChange={e => edit({ ...draft, amount: e.target.value })}/></label>}
      <label>{draft.kind === '价格' ? '适用条件和费用范围' : '资料正文'}
        <textarea aria-label="资料正文" value={draft.body} rows={5} maxLength={3000} required onChange={e => edit({ ...draft, body: e.target.value })}
          placeholder={draft.kind === '优秀案例' ? '填写脱敏后的沟通场景和处理策略，不粘贴真实对话。' : '输入院方确认的内容。不要包含个人身份信息。'}/>
      </label>
      <div className="clinic-pair">
        <label>生效日期<input type="date" value={draft.start} onChange={e => edit({ ...draft, start: e.target.value })}/></label>
        <label>失效日期<input type="date" min={draft.start} value={draft.end} onChange={e => edit({ ...draft, end: e.target.value })}/></label>
      </div>
      <label className="clinic-check"><input type="checkbox" checked={draft.approved} onChange={e => edit({ ...draft, approved: e.target.checked })}/>院方已审核，允许用于回复（修改后需重新确认）</label>
      <div className="clinic-actions">
        {draft.id && <button className="clinic-delete" type="button" disabled={busy} onClick={async () => {
          if (!deleting) setDeleting(true)
          else if (await save({ action: 'delete', id: draft.id })) edit(undefined)
        }}><Trash2 size={15}/>{deleting ? '再次点击确认删除' : '删除资料'}</button>}
        <button type="button" disabled={busy} onClick={() => edit(undefined)}>取消</button>
        <button className="assistant-primary" disabled={busy || !draft.title.trim() || !draft.body.trim()} type="submit">保存资料</button>
      </div>
    </form>
  )
  return (
    <>
      <div className="clinic-row">
        <p>本机共 {data.knowledge.length} 条资料，已启用 {enabled} 条。各工作账号共用。</p>
        <button className="assistant-primary" onClick={() => { setDeleting(false); edit(newItem()) }}><FilePlus2 size={16}/>新增资料</button>
      </div>
      <div className="clinic-filter">
        <label><Search size={16}/><input aria-label="搜索资料" placeholder="搜索标题、关键词或正文" value={query} onChange={e => setQuery(e.target.value)}/></label>
        <select aria-label="筛选资料" value={kind} onChange={e => setKind(e.target.value)}>
          <option value="">所有分类</option>{knowledgeKinds.map(k => <option key={k}>{k}</option>)}
        </select>
      </div>
      {!filtered.length && <div className="clinic-empty"><BookOpen size={32}/><h2>{data.knowledge.length ? '没有匹配的资料' : '添加第一条院内资料'}</h2>
        <p>可维护问答、价格、术式科普和接待流程。没有匹配的有效价格时，助手不会提供报价。</p></div>}
      {filtered.map(item => (
        <button key={item.id} className="clinic-entry" onClick={() => { setDeleting(false); edit(item) }}>
          <div><small>{item.kind}　{item.branch || '全院通用'}　·　v{item.version}</small>
            <strong>{item.title}{item.amount && '　¥' + item.amount}</strong><p>{item.body}</p></div>
          <span className={status(item) === '已启用' ? 'enabled' : ''}>{status(item)}</span><PenLine size={15}/>
        </button>
      ))}
    </>
  )
}

function Agent({ data, busy, save, people }: EditorProps & { people: Person[] }) {
  const [prefs, setPrefs] = useState(data.preferences)
  const [query, setQuery] = useState('')
  const [reset, setReset] = useState(false)
  const s = data.stats
  const stages = Object.entries(data.byStage).filter(([, row]) => row.count >= 3).sort((a, b) => b[1].count - a[1].count)
  const ratio = (n: number) => s.count ? Math.round(n * 100 / s.count) + '%' : '—'
  const dirty = JSON.stringify(prefs) !== JSON.stringify(data.preferences)
  const stats = [['平均字数', s.count ? Math.round(s.chars / s.count) : '—'], ['使用「您」', ratio(s.formal)],
    ['语气词', ratio(s.friendly)], ['使用表情', ratio(s.emoji)], ['分段表达', ratio(s.paragraph)],
    ['追问', ratio(s.question)], ['回应顾虑', ratio(s.reassure)], ['邀约', ratio(s.invite)], ['跟进', ratio(s.follow)]]
  return (
    <>
      <div className="clinic-row">
        <div><h2>本账号的表达习惯</h2><p>{data.sampled} 段私聊 · {s.count} 条本人发出的文字
          {data.learnedAt ? ' · 上次分析 ' + new Date(data.learnedAt).toLocaleDateString('zh-CN') : ''}</p></div>
        <button className="assistant-primary" disabled={dirty || busy || !people.length} onClick={() => save({ action: 'learn' })}>
          {busy ? '正在处理…' : data.learnedAt ? '重新学习' : '开始本机学习'}</button>
      </div>
      <p>分析符合条件的工作私聊，每人取最近 50 条消息。只在本机统计已发送文字的特征，排除名单和手动偏好保存后生效。首次分析后，生成时更新选中会话的统计。</p>
      <div className="clinic-metrics">{stats.map(([name, value]) => <div key={name}><small>{name}</small><strong>{value}</strong></div>)}</div>
      <div className="clinic-form">
        {!!stages.length && <details>
          <summary>不同阶段的首句回应 · {stages.length} 个阶段</summary>
          <p>各阶段至少有 3 次首句回应时才会参考。同一句可能同时包含追问和安抚。</p>
          {stages.map(([stage, row]) => <p key={stage}>
            <strong>{stage}</strong>　共 {row.count} 次，追问 {row.question} 次，安抚 {row.reassure} 次，邀约 {row.invite} 次，跟进 {row.follow} 次
          </p>)}
        </details>}
        <h2>个人偏好</h2>
        <p>手动调整优先于统计。偏好会发送给模型，请勿填写个人信息。</p>
        <label>称呼与语气<input maxLength={100} value={prefs.tone} placeholder="例如  称呼您，简洁温和，少用表情" onChange={e => setPrefs({ ...prefs, tone: e.target.value })}/></label>
        <label>沟通习惯<textarea rows={2} maxLength={400} value={prefs.habits} placeholder="例如  先回应顾虑，对方愿意时再确认时间"
          onChange={e => setPrefs({ ...prefs, habits: e.target.value })}/></label>
        <label>避免使用的表达<input maxLength={160} value={prefs.avoid} placeholder="用逗号分隔" onChange={e => setPrefs({ ...prefs, avoid: e.target.value })}/></label>
        <details>
          <summary>排除学习的联系人 · {prefs.excluded.length} 人</summary>
          <input type="search" aria-label="查找排除对象" placeholder="按名称搜索" value={query} onChange={e => setQuery(e.target.value)}/>
          <div className="clinic-exclude">{people.filter(p => p.name.includes(query.trim())).map(p =>
            <label className="clinic-check" key={p.key}><input type="checkbox" checked={prefs.excluded.includes(p.key)}
              onChange={e => setPrefs({ ...prefs, excluded: e.target.checked ? [...prefs.excluded, p.key] : prefs.excluded.filter(id => id !== p.key) })}/>
              {p.name} {p.hint}</label>)}</div>
        </details>
        <div className="clinic-actions">
          {!!data.learnedAt && <button className="clinic-delete" disabled={busy || dirty}
            onClick={() => { if (reset) void save({ action: 'resetStyle' }); setReset(!reset) }}>{reset ? '确认清除统计' : '清除学习结果'}</button>}
          <button className="assistant-primary" disabled={busy || !dirty} onClick={() => save({ action: 'style', preferences: prefs })}><Check size={15}/>保存偏好</button>
        </div>
      </div>
    </>
  )
}
