import { useState } from 'react'
import { Check, Copy, FilePlus2, PenLine, Search } from 'lucide-react'
import {
  consultationStages, type ClinicSettings, type KnowledgeItem
} from '../../shared/clinic'

const api = window.electronAPI.assistant

function PhraseRow({ item, data, edit, status }: {
  item: KnowledgeItem
  data: ClinicSettings
  edit?: () => void
  status: string
}) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const eligible = status === '已启用'
  const copy = async () => {
    setBusy(true)
    const ok = await api.copyPhrase(data.scope, {
      id: item.id, version: item.version, revision: data.revision
    }).catch(() => false)
    setBusy(false)
    setMessage(ok ? '已复制' : '无法复制，请核对版本、价格及风险表述。')
  }
  return <article className="phrase-row">
    <div className="clinic-row">
      <h2>{item.title}</h2>
      <small>{[item.stage || '各阶段通用', item.origin, item.topic, item.uses && item.uses + ' 段私聊', item.generatedAt && new Date(item.generatedAt).toLocaleDateString(), status].filter(Boolean).join(' · ')}</small>
    </div>
    <p>{item.body}</p>
    <div className="clinic-actions">
      <small role="status">{message}</small>
      {edit && <button onClick={edit} disabled={busy}><PenLine size={14}/>编辑</button>}
      {eligible && <button className="assistant-primary" disabled={busy} onClick={copy}>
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
  const [category, setCategory] = useState('')
  const items = data.knowledge.filter(k => k.kind === '常用话术')
  const visible = items.filter(k => (!category || (category === '待审核' ? !k.approved : k.origin === category)) && (!stage || (k.stage || '通用') === stage)
    && [k.title, k.keywords, k.body].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  return <>
    <div className="clinic-row">
      <div><h2>常用话术 · {items.length} 条</h2>
        <p>本机各工作号共用。仅已审核且有效的话术可复制，复制前请核对适用场景。</p></div>
      {data.access.canManage && <div className="clinic-tools"><button onClick={startImport}>批量导入</button>
        <button className="assistant-primary" onClick={() => edit()}><FilePlus2 size={16}/>新增话术</button></div>}
    </div>
    <div className="clinic-filter">
      <label><Search size={16}/><input type="search" aria-label="搜索话术" placeholder="搜索标题、关键词或正文" value={query} onChange={e => setQuery(e.target.value)}/></label>
      <select aria-label="筛选话术来源" value={category} onChange={e => setCategory(e.target.value)}>
        <option value="">全部话术</option><option>待审核</option><option>自动整理</option><option>会话标记</option>
      </select>
      <select aria-label="筛选话术阶段" value={stage} onChange={e => setStage(e.target.value)}>
        <option value="">所有阶段</option><option value="通用">各阶段通用</option>
        {consultationStages.map(s => <option key={s}>{s}</option>)}
      </select>
    </div>
    {!visible.length && <div className="clinic-empty"><h2>{items.length ? '没有匹配的话术' : '还没有常用话术'}</h2>
      <p>{data.access.canManage ? '录入审核过的常用回复，可按咨询阶段和关键词检索。' : '请联系本机资料管理员维护话术。'}</p></div>}
    {visible.map(item => <PhraseRow key={item.id + item.version} item={item} data={data} status={status(item)}
      edit={data.access.canManage ? () => edit(item) : undefined}/>)}
  </>
}
