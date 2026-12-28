import { useEffect, useState } from 'react'
import { BookOpen, Check, FilePlus2, PenLine, Search, Trash2 } from 'lucide-react'
import type { AssistantState } from '../../shared/assistant'
import {
  consultationStages, knowledgeKinds, type ClinicExample, type LearningSample, type LearningChoice,
  type ClinicSettings, type ClinicChange, type KnowledgeItem, type Person
} from '../../shared/clinic'
import { Customer } from './CustomerProfilePanel'
import { knowledgePage, questionProblem, variablePrice } from '../../shared/assistantKnowledge'
import { KnowledgeQuestions } from './KnowledgeQuestions'
import { PhraseLibrary } from './AssistantPhrases'
import { AssistantImportPanel } from './AssistantImportPanel'
import { containsIdentifier } from '../../shared/assistantPrivacy'
import './ClinicPanel.scss'

const api = window.electronAPI.assistant
const newItem = (): KnowledgeItem => ({
  id: '', title: '', kind: '常见问答', body: '', keywords: '', amount: '', aliases: '', questions: '',
  approved: false, start: '', end: '', version: 0
})

type Props = { section: 'knowledge' | 'style' | 'profile' | 'phrases'; state: AssistantState }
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
      if (section !== 'knowledge' && section !== 'phrases' && next && state.useChatHistory) {
        const list = await api.getPeople(next.scope)
        if (live) setPeople(list)
      }
    }).catch(() => { if (live) setData(null) })
    return () => { live = false }
  }, [section, state.unlocked, state.useChatHistory, state.accountScope])
  const lastRun = state.learning?.learnedAt
  const lastShown = data?.learnedAt
  useEffect(() => {
    if (section !== 'style' || !state.unlocked || !state.useChatHistory || !lastRun || !lastShown || lastShown >= lastRun) return
    let live = true
    void api.getClinic().then(next => {
      if (live && next?.scope === state.accountScope) setData(old => old && old.revision === next.revision ? next : old)
    }).catch(() => {})
    return () => { live = false }
  }, [section, lastRun, lastShown, state.unlocked, state.useChatHistory, state.accountScope])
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
      setMessage(change.action === 'import' ? '已保存 ' + change.items.length + ' 条草稿，审核后才能使用。' :
        change.action === 'learn' ? '已更新本账号的学习结果。' : change.action === 'delete' ? '已删除。' :
        change.action === 'save' && change.item.kind === '优秀案例' ? (updated.access.canManage
          ? '已保存到「医院知识库 → 优秀案例」。' : '案例已提交本机资料管理员审核。') : '已保存到本机。')
      return true
    } catch {
      setMessage('操作未完成，请重试。')
      return false
    } finally { setBusy(false) }
  }
  return (
    <div className="clinic">
      {message && <div className="clinic-message" role="status">{message}</div>}
      {section === 'knowledge' || section === 'phrases' ? <Knowledge phrases={section === 'phrases'} data={data} busy={busy} save={save}/> :
        !state.useChatHistory ? <p>请到「设置 → 回复助手 → 基础设置」开启「使用选中私聊和历史摘要」，再查看当前工作账号的资料。</p> :
          section === 'style' ? <Agent data={data} busy={busy} save={save} people={people}/> :
            <Customer scope={data.scope} people={people} memoryState={state.memoryState}/>}
    </div>
  )
}

const emptyExample: ClinicExample = { stage: '', question: '', reply: '', followUp: '', invitation: '', conditions: '' }
const articleKinds = knowledgeKinds.filter(k => k !== '常用话术')

function KnowledgeEditor({ item, busy, save, close, reference, canManage }: Pick<EditorProps, 'busy' | 'save'> & {
  item: KnowledgeItem; close: () => void; reference?: string; canManage: boolean
}) {
  const [draft, edit] = useState(item)
  const [deleting, setDeleting] = useState(false)
  const isExample = draft.kind === '优秀案例'
  const isPhrase = draft.kind === '常用话术'
  const readOnly = !canManage && !reference
  const example = draft.example || emptyExample
  const changeExample = (value: Partial<ClinicExample>) => edit({ ...draft, example: { ...example, ...value } })
  const privateText = [draft.title, draft.keywords, draft.body,
    ...(isExample ? Object.values(example) : [])].some(containsIdentifier)
  const inputError = questionProblem(draft) || (draft.kind === '价格' && (variablePrice(draft.title + ' ' + draft.body) || draft.amount && Number(draft.amount) <= 0)
    ? '价格资料只允许一个明确的固定金额。区间或活动价请改为常见问答。' : '')
  const incomplete = inputError || privateText || (isExample && (!example.question.trim() || !example.reply.trim()))
  return (
    <form className="clinic-form" onChange={event => {
      if (event.target instanceof HTMLInputElement && event.target.type === 'checkbox') return
      if (draft.approved) edit(previous => ({ ...previous, approved: false }))
    }} onSubmit={async event => {
      event.preventDefault()
      if (busy || incomplete || readOnly) return
      if (await save({ action: 'save', item: draft })) close()
    }}>
      <div className="clinic-row"><h2>{reference ? '收藏为优秀案例' : (readOnly ? '查看' : draft.id ? '编辑' : '新增') + (isPhrase ? '话术' : '资料')}</h2>
        <span>{readOnly ? '当前工作号只读' : '仅启用已审核且在有效期内的内容'}</span></div>
      {reference && <div className="clinic-reference"><small>我的已发回复 · 仅供本机参考，不自动填入资料</small><p>{reference}</p></div>}
      <fieldset className="clinic-form" disabled={busy || readOnly}>
      <div className="clinic-pair">
        {isPhrase ? <label>咨询阶段<select value={draft.stage || ''} onChange={e => edit({ ...draft, stage: e.target.value as KnowledgeItem['stage'] })}>
          <option value="">各阶段通用</option>{consultationStages.map(stage => <option key={stage}>{stage}</option>)}
        </select></label> : <label>分类<select value={draft.kind} disabled={!!reference} onChange={e => edit({ ...draft, kind: e.target.value as KnowledgeItem['kind'] })}>
          {articleKinds.map(k => <option key={k}>{k}</option>)}
        </select></label>}
      </div>
      {isExample && <>
        <p>本机各工作号共用，请先手动脱敏并改写，勿粘贴聊天原文。问题和示范回复留在本机，场景、思路、追问、邀约和适用条件可能发给模型。</p>
        <label>咨询阶段<select value={example.stage} onChange={e => changeExample({ stage: e.target.value as ClinicExample['stage'] })}>
          <option value="">各阶段通用</option>{consultationStages.map(stage => <option key={stage}>{stage}</option>)}
        </select></label>
      </>}
      <label>{isExample ? '咨询场景' : '标题'}<input aria-label="资料标题" required maxLength={90} value={draft.title}
        placeholder={isExample ? '例如  对方担心检查耽误上班' : '例如  术前检查预约流程'} onChange={e => edit({ ...draft, title: e.target.value })}/></label>
      <label>匹配关键词<input value={draft.keywords} maxLength={180} placeholder="用逗号分隔，如检查、预约、到院" onChange={e => edit({ ...draft, keywords: e.target.value })}/></label>
      {!isPhrase && !isExample && <KnowledgeQuestions item={draft} update={patch => edit({ ...draft, ...patch })}/>}
      {draft.kind === '价格' && <label>审核金额（元）<input type="number" required min="0.01" max="9999999.99" step="0.01"
        value={draft.amount} onChange={e => edit({ ...draft, amount: e.target.value })}/></label>}
      {isExample && <>
        <label>咨询者问题（脱敏概述）<textarea rows={2} maxLength={300} required value={example.question}
          placeholder="用于匹配相似问题" onChange={e => changeExample({ question: e.target.value })}/></label>
        <label>客服示范回复（脱敏改写）<textarea rows={3} maxLength={600} required value={example.reply}
          placeholder="保留自然口吻和分段，删去身份、个案事实和历史报价" onChange={e => changeExample({ reply: e.target.value })}/></label>
      </>}
      {isPhrase && <p>请填写可直接复制的脱敏回复，避免写死价格。可填写咨询阶段和关键词，方便查找。</p>}
      <label>{isExample ? '回复思路' : isPhrase ? '话术正文' : draft.kind === '价格' ? '适用条件和费用范围' : '资料正文'}
        <textarea aria-label="资料正文" value={draft.body} rows={isExample ? 3 : 5} maxLength={3000} required onChange={e => edit({ ...draft, body: e.target.value })}
          placeholder={isExample ? '说明如何回应顾虑、解释流程或确认需求' : '输入院方确认的内容。不要包含个人身份信息。'}/>
      </label>
      {isExample && <>
        <div className="clinic-pair">
          <label>追问方式<textarea rows={2} maxLength={200} value={example.followUp} onChange={e => changeExample({ followUp: e.target.value })}/></label>
          <label>邀约时机<textarea rows={2} maxLength={200} value={example.invitation} onChange={e => changeExample({ invitation: e.target.value })}/></label>
        </div>
        <label>适用条件<textarea rows={2} maxLength={300} value={example.conditions}
          placeholder="说明何时适用，何时应跳过" onChange={e => changeExample({ conditions: e.target.value })}/></label>
      </>}
      <div className="clinic-pair">
        <label>生效日期<input type="date" value={draft.start} onChange={e => edit({ ...draft, start: e.target.value })}/></label>
        <label>失效日期<input type="date" min={draft.start} value={draft.end} onChange={e => edit({ ...draft, end: e.target.value })}/></label>
      </div>
      {canManage && <label className="clinic-check"><input type="checkbox" checked={draft.approved} onChange={e => edit({ ...draft, approved: e.target.checked })}/>
        {isExample ? '已手动脱敏并经院方审核，允许参考沟通思路' : '院方已审核，允许用于回复'}（修改后需重新确认）</label>}
      </fieldset>
      {inputError && !readOnly && <p role="alert">{inputError}</p>}
      {privateText && !readOnly && <p role="alert">检测到疑似个人标识、链接或隐藏标记，请手动改写后再保存。</p>}
      <div className="clinic-actions">
        {draft.id && canManage && <button className="clinic-delete" type="button" disabled={busy} onClick={async () => {
          if (!deleting) setDeleting(true)
          else if (await save({ action: 'delete', id: draft.id })) close()
        }}><Trash2 size={15}/>{deleting ? '再次点击确认删除' : '删除资料'}</button>}
        <button type="button" disabled={busy} onClick={close}>{readOnly ? '返回' : '取消'}</button>
        {!readOnly && <button className="assistant-primary" disabled={busy || !!incomplete || !draft.title.trim() || !draft.body.trim()} type="submit">
          {!canManage ? '提交案例审核' : isExample && !draft.approved ? '保存案例草稿' : isPhrase ? '保存话术' : '保存资料'}
        </button>}
      </div>
    </form>
  )
}

function Knowledge({ data, busy, save, phrases }: EditorProps & { phrases?: boolean }) {
  const [importing, setImporting] = useState(false)
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState('')
  const [stage, setStage] = useState('')
  const [draft, edit] = useState<KnowledgeItem>()
  const articles = data.knowledge.filter(item => item.kind !== '常用话术')
  const [stateFilter, setStateFilter] = useState('')
  const [page, setPage] = useState(1)
  const [size, setSize] = useState(() => {
    const stored = Number(localStorage.getItem('assistant.knowledge.pageSize'))
    return [10, 20, 50].includes(stored) ? stored : 20
  })
  const result = knowledgePage(articles, { query, kind, stage, status: stateFilter, page, size }, status)
  useEffect(() => { if (result.page !== page) setPage(result.page) }, [page, result.page])
  const review = data.review
  const flags = (item: KnowledgeItem) => [
    review?.legacy.includes(item.id) && '旧版受限资料，请核对适用范围',
    review?.duplicates.includes(item.id) && '内容重复',
    review?.priceConflicts.includes(item.id) && '同名异价'
  ].filter(Boolean).join(' · ')
  const flagged = data.access.canManage && review ? data.knowledge.filter(item => !!flags(item)) : []
  const enabled = articles.filter(item => status(item) === '已启用').length
  const startImport = () => { setQuery(''); setKind(''); setStage(''); setStateFilter(''); setPage(1); setImporting(true) }
  if (importing && data.access.canManage) return <AssistantImportPanel mode={phrases ? 'phrases' : 'knowledge'}
    data={data} busy={busy} save={save} close={() => setImporting(false)}/>
  if (draft) return <KnowledgeEditor item={draft} busy={busy} save={save} canManage={data.access.canManage} close={() => edit(undefined)}/>
  if (phrases) return <PhraseLibrary data={data} status={status} startImport={startImport} edit={item => edit(item || { ...newItem(), kind: '常用话术' })}/>
  return (
    <>
      <div className="clinic-row">
        <p>共 {articles.length} 条资料，已启用 {enabled} 条。{data.access.canManage ? '各工作账号共用。' : '当前工作号只可查看已审核资料。'}</p>
        {data.access.canManage && <div className="clinic-tools"><button onClick={startImport}>批量导入</button>
        <button className="assistant-primary" onClick={() => edit({
          ...newItem(), kind: (kind || '常见问答') as KnowledgeItem['kind'],
          example: kind === '优秀案例' ? { ...emptyExample, stage: stage === '通用' ? '' : stage as ClinicExample['stage'] } : undefined
        })}><FilePlus2 size={16}/>新增资料</button></div>}
      </div>
      {flagged.length > 0 && <details className="clinic-review">
        <summary>待核对的旧资料与重复项 · {flagged.length} 条</summary>
        <p>资料现为全院通用。请核实下列内容，尤其是同一项目的不同价格。保存时只更新所编辑的条目。</p>
        {flagged.map(k => <p key={k.id}>{k.title}{k.amount && ' · ¥' + k.amount} · {flags(k)}</p>)}
      </details>}
      <div className="clinic-filter" onChange={() => setPage(1)}>
        <label><Search size={16}/><input aria-label="搜索资料" placeholder="搜索标题、问法、关键词或正文" value={query} onChange={e => setQuery(e.target.value)}/></label>
        <select aria-label="筛选资料" value={kind} onChange={e => { setKind(e.target.value); setStage('') }}>
          <option value="">所有分类</option>{articleKinds.map(k => <option key={k}>{k}</option>)}
        </select>
        <select aria-label="筛选资料状态" value={stateFilter} onChange={e => setStateFilter(e.target.value)}>
          <option value="">全部状态</option>
          {['已启用', '草稿', '未生效', '已过期'].map(value => <option key={value}>{value}</option>)}
        </select>
        {kind === '优秀案例' && <select aria-label="筛选案例阶段" value={stage} onChange={e => setStage(e.target.value)}>
          <option value="">全部阶段</option><option value="通用">各阶段通用</option>
          {consultationStages.map(value => <option key={value}>{value}</option>)}
        </select>}
      </div>
      {!result.total && <div className="clinic-empty"><BookOpen size={32}/><h2>{articles.length || !data.access.canManage ? '没有匹配的资料' : '添加第一条院内资料'}</h2>
        <p>可维护问答、价格、术式科普和接待流程。没有匹配的有效价格时，助手不会提供报价。</p></div>}
      {result.items.map(item => (
        <button key={item.id} className="clinic-entry" onClick={() => edit(item)}>
          <div><small>{item.kind}{item.origin && ' · ' + item.origin}{item.topic && ' · ' + item.topic}{item.kind === '优秀案例' && ' · ' + (item.example?.stage || '各阶段通用')}　·　v{item.version}</small>
            {flags(item) && <small className="knowledge-warning">{flags(item)}</small>}
            <strong>{item.title}{item.amount && '　¥' + item.amount}</strong><p>{item.body}</p></div>
          <span className={status(item) === '已启用' ? 'enabled' : ''}>{status(item)}</span>{data.access.canManage && <PenLine size={15}/>}
        </button>
      ))}
      <nav className="knowledge-pages" aria-label="知识库分页">
        <small>共 {result.total} 条</small>
        <select aria-label="每页条数" value={size} onChange={e => {
          setSize(Number(e.target.value))
          setPage(1)
          localStorage.setItem('assistant.knowledge.pageSize', e.target.value)
        }}>
          {[10, 20, 50].map(n => <option key={n} value={n}>每页 {n} 条</option>)}
        </select>
        <button disabled={result.page <= 1} onClick={() => setPage(result.page - 1)}>上一页</button>
        <span aria-live="polite">{result.page} / {result.pages}</span>
        <button disabled={result.page >= result.pages} onClick={() => setPage(result.page + 1)}>下一页</button>
      </nav>
    </>
  )
}

function LearningReview({ data, people, busy, save }: EditorProps & { people: Person[] }) {
  const [selected, setSelected] = useState('')
  const available = people.filter(p => !data.preferences.excluded.includes(p.key))
  const person = available.find(p => p.key === selected)
  return <details className="clinic-review" onToggle={event => { if (!event.currentTarget.open) setSelected('') }}>
    <summary>管理已发回复 · 精选 {data.preferred.count} 条</summary>
    <p>选人后在本机查看最近 50 条消息中符合条件的本人回复，每条最多 300 字。自动遮盖部分身份信息。精选会单独统计表达特征，排除的消息不再计入。标记只在当前采样范围内保留。</p>
    <label>选择私聊
      <select disabled={busy} value={person?.key || ''} onChange={e => setSelected(e.target.value)}>
        <option value="">请选择联系人</option>
        {available.map(p => <option key={p.key} value={p.key}>{p.name} {p.hint}</option>)}
      </select>
    </label>
    {person && <SentReplies key={person.key} person={person} data={data} busy={busy} save={save}/>}
  </details>
}

function SentReplies({ data, person, busy, save }: EditorProps & { person: Person }) {
  const { scope } = data
  const [filter, setFilter] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [samples, setSamples] = useState<LearningSample[] | null>()
  const [reference, setReference] = useState<LearningSample>()
  const [request, reload] = useState(0)
  useEffect(() => {
    let live = true
    setSamples(undefined)
    void api.getLearningSamples(scope, person.key).then(rows => {
      if (live) setSamples(rows)
    }).catch(() => { if (live) setSamples(null) })
    return () => { live = false }
  }, [scope, person.key, request])
  const mark = async (token: string, choice: LearningChoice) => {
    if (await save({ action: 'feedback', key: person.key, token, choice })) {
      setSamples(rows => rows?.map(row => row.token === token ? { ...row, choice } : row))
    } else reload(n => n + 1)
  }
  if (reference) return <KnowledgeEditor
    item={{ ...newItem(), kind: '优秀案例', example: { ...emptyExample, stage: reference.stage || '' } }}
    reference={reference.text} close={() => setReference(undefined)} save={save} busy={busy} canManage={data.access.canManage}/>
  if (samples === undefined) return <p role="status">正在核对已发消息…</p>
  const visible = samples?.filter(row => !filter || row.choice === filter)
  return <>
    <div className="clinic-row">
      <p>{samples === null ? '无法读取，请核对账号和排除名单。' : samples.length ? '最近的已发回复 · ' + samples.length + ' 条' : '近期没有符合条件的已发回复。'}</p>
      <button disabled={busy} onClick={() => reload(n => n + 1)}>刷新</button>
    </div>
    {samples && samples.length > 0 && <div className="clinic-row clinic-filter">
      <select aria-label="学习状态" value={filter} onChange={e => { setFilter(e.target.value); setConfirm(false) }}>
        <option value="">全部回复</option><option value="prefer">已精选</option><option value="ignore">已排除</option><option value="auto">自动</option>
      </select>
      {samples.some(row => row.choice !== 'auto') && <button disabled={busy} onClick={async () => {
        if (!confirm) return setConfirm(true)
        if (await save({ action: 'clearFeedback', key: person.key })) { setFilter(''); reload(n => n + 1) }
        setConfirm(false)
      }}>{confirm ? '确认移除该联系人所有精选和排除标记' : '该联系人全部恢复自动'}</button>}
      {confirm && <button onClick={() => setConfirm(false)}>取消</button>}
    </div>}
    {filter && !visible?.length && <p>暂无符合筛选条件的样本。</p>}
    <div className="clinic-samples">{visible?.map(row => <article key={row.token}>
      <small>{new Date(row.time * 1000).toLocaleString('zh-CN')}　{row.stage}　{row.choice === 'ignore' ? '已排除' : row.choice === 'prefer' ? '已精选' : '自动'}</small>
      <p>{row.text}</p>
      <div>
        {row.choice !== 'prefer' && <button disabled={busy} onClick={() => mark(row.token, 'prefer')}>学习这条回复</button>}
        {row.choice !== 'ignore' && <button disabled={busy} onClick={() => mark(row.token, 'ignore')}>不要学习这条回复</button>}
        {row.choice !== 'auto' && <button disabled={busy} onClick={() => mark(row.token, 'auto')}>恢复自动</button>}
        <button disabled={busy} onClick={() => setReference(row)}>收藏为案例</button>
      </div>
    </article>)}</div>
  </>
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
        {!!data.learnedAt && <>
          <p>{data.schedule.enabled
            ? '已开启定时学习，每 ' + data.schedule.expressionDays + ' 天更新表达，每 ' + data.schedule.strategyDays + ' 天更新策略，每 ' + data.schedule.rebuildDays + ' 天重新整理。'
            : '定时学习已关闭。'}可在「设置 → 回复助手 → 基础设置」调整。</p>
          <LearningReview data={data} people={people} busy={busy || dirty} save={save}/>
        </>}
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
            onClick={() => { if (reset) void save({ action: 'resetStyle' }); setReset(!reset) }}>{reset ? '确认清除统计和标记，关闭定时学习' : '清除学习结果'}</button>}
          <button className="assistant-primary" disabled={busy || !dirty} onClick={() => save({ action: 'style', preferences: prefs })}><Check size={15}/>保存偏好</button>
        </div>
      </div>
    </>
  )
}
