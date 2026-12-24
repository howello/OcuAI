import { useEffect, useState } from 'react'
import { Check, Copy, FilePlus2, PenLine, Search } from 'lucide-react'
import {
  consultationStages, type ClinicSettings, type KnowledgeItem, type Person, type PhraseChoice, type PhraseResult
} from '../../shared/clinic'

const api = window.electronAPI.assistant

function PhraseRow({ item, data, result, contact, edit, status }: {
  item: KnowledgeItem | PhraseChoice
  data: ClinicSettings
  result?: PhraseResult
  contact?: string
  edit?: () => void
  status: string
}) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const eligible = !!result || status === '已启用'
  const branchOnly = !result && 'branch' in item && !!item.branch
  const copy = async () => {
    setBusy(true)
    const ok = await api.copyPhrase(data.scope, {
      id: item.id, version: item.version, revision: data.revision, key: contact, fingerprint: result?.fingerprint
    }).catch(() => false)
    setBusy(false)
    setMessage(ok ? '已复制' : result ? '会话或资料已变化，请刷新后重试。' : '无法复制，请核对版本、价格及风险表述。')
  }
  return <article className="phrase-row">
    <div className="clinic-row">
      <h2>{item.title}</h2>
      <small>{'reason' in item ? item.reason : [item.stage || '各阶段通用', item.branch, status].filter(Boolean).join(' · ')}</small>
    </div>
    <p>{item.body}</p>
    <div className="clinic-actions">
      <small role="status">{message || (branchOnly ? '请在推荐话术中核对适用院区。' : '')}</small>
      {edit && <button onClick={edit} disabled={busy}><PenLine size={14}/>编辑</button>}
      {eligible && !branchOnly && <button className="assistant-primary" disabled={busy} onClick={copy}>
        {message === '已复制' ? <Check size={14}/> : <Copy size={14}/>}复制整段
      </button>}
    </div>
  </article>
}

export function PhraseLibrary({ data, edit, status, startImport }: {
  startImport: () => void
  data: ClinicSettings; edit: (item?: KnowledgeItem) => void; status: (item: KnowledgeItem) => string
}) {
  const [query, setQuery] = useState('')
  const [stage, setStage] = useState('')
  const items = data.knowledge.filter(k => k.kind === '常用话术')
  const visible = items.filter(k => (!stage || (k.stage || '通用') === stage)
    && [k.title, k.keywords, k.body, k.branch].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  return <>
    <div className="clinic-row">
      <div><h2>常用话术 · {items.length} 条</h2>
        <p>本机各工作号共用。仅已审核且有效的话术可复制，复制前请核对适用场景。</p></div>
      {data.access.canManage && <div className="clinic-tools"><button onClick={startImport}>批量导入</button>
        <button className="assistant-primary" onClick={() => edit()}><FilePlus2 size={16}/>新增话术</button></div>}
    </div>
    <div className="clinic-filter">
      <label><Search size={16}/><input type="search" aria-label="搜索话术" placeholder="搜索标题、关键词或正文" value={query} onChange={e => setQuery(e.target.value)}/></label>
      <select aria-label="筛选话术阶段" value={stage} onChange={e => setStage(e.target.value)}>
        <option value="">所有阶段</option><option value="通用">各阶段通用</option>
        {consultationStages.map(s => <option key={s}>{s}</option>)}
      </select>
    </div>
    {!visible.length && <div className="clinic-empty"><h2>{items.length ? '没有匹配的话术' : '还没有常用话术'}</h2>
      <p>{data.access.canManage ? '录入审核过的常用回复，设置咨询阶段或关键词后即可参与推荐。' : '请联系本机资料管理员维护话术。'}</p></div>}
    {visible.map(item => <PhraseRow key={item.id + item.version} item={item} data={data} status={status(item)}
      edit={data.access.canManage ? () => edit(item) : undefined}/>)}
  </>
}

export function PhraseRecommendations({ data, people }: { data: ClinicSettings; people: Person[] }) {
  const [key, select] = useState('')
  const [query, setQuery] = useState('')
  const [version, reload] = useState(0)
  const current = people.find(p => p.key === key)
  const list = people.filter(p => p.key === key || p.name.toLowerCase().includes(query.trim().toLowerCase()))
  return <div className="clinic-form">
    <p>选中咨询者后，在本机根据近期问题、咨询阶段和院区匹配最多 5 条已审核话术。不会调用模型或自动发送。</p>
    <div className="clinic-pair">
      <label>搜索联系人<input type="search" placeholder="输入名称筛选" value={query}
        onChange={e => { setQuery(e.target.value); select('') }}/></label>
      <label>选择私聊<select value={key} onChange={e => select(e.target.value)}>
        <option value="">请选择咨询者</option>
        {list.map(p => <option key={p.key} value={p.key}>{p.name} {p.hint}</option>)}
      </select></label>
    </div>
    {current && <>
      <div className="clinic-row">
        <h2>{current.name} {current.hint}</h2>
        <button onClick={() => reload(n => n + 1)}>重新匹配</button>
      </div>
      <Matches key={key + version} data={data} contact={key}/>
    </>}
  </div>
}

function Matches({ data, contact }: { data: ClinicSettings; contact: string }) {
  const [result, setResult] = useState<PhraseResult | null>()
  useEffect(() => {
    let live = true
    void api.recommendPhrases(data.scope, contact).then(next => {
      if (live) setResult(next)
    }).catch(() => { if (live) setResult(null) })
    return () => { live = false; api.cancelPhrases() }
  }, [data.scope, contact])
  if (result === undefined) return <p role="status">正在核对本机话术…</p>
  if (result === null) return <p role="status">暂时无法核对，请检查账号、档案及最近的文字消息。若最后一条是语音或图片，请先在微信中查看。</p>
  return <div>
    <div className="clinic-message" role="status">{result.stage}　{result.notice || (result.choices.length
      ? '找到 ' + result.choices.length + ' 条可参考的话术' : '暂无匹配的有效话术。请检查话术阶段、关键词和院区。')}</div>
    {result.choices.map(item => <PhraseRow key={item.id} item={item} status="已启用" data={data} contact={contact} result={result}/>)}
  </div>
}
