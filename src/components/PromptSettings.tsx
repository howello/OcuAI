import { useEffect, useState } from 'react'
import { Check, RotateCcw, Search } from 'lucide-react'
import { promptLimit, type PromptEntry } from '../../shared/assistantPrompts'
import './PromptSettings.scss'

export function PromptSettings({initial='reply'}:{initial?:string}) {
  const [items,setItems]=useState<PromptEntry[]>([])
  const [selected,select]=useState(initial)
  const [drafts,setDrafts]=useState<Record<string,string>>({})
  const [query,search]=useState('')
  const [message,notify]=useState('')
  const [busy,setBusy]=useState(false)
  const [attempt,retry]=useState(0)
  const api=window.electronAPI.assistant

  useEffect(()=>{
    let active=true
    notify('')
    api.prompts().then(entries=>{
      if (!active) return
      if (entries?.length) setItems(entries)
      else notify('提示词读取失败，请检查应用锁。')
    }).catch(()=>{if (active) notify('无法读取提示词。')})
    return ()=>{active=false}
  },[api,attempt])
  const entry=items.find(p=>p.id===selected) ?? items[0]
  if (!entry) return <div role="status">{message||'正在读取提示词…'}
    {message&&<button className="btn btn-secondary" onClick={()=>retry(n=>n+1)}>重新读取</button>}</div>
  const value=drafts[entry.id]??entry.text
  const dirty=value!==entry.text
  const visible=items.filter(p=>(p.group+p.label).toLowerCase().includes(query.trim().toLowerCase()))
  const edit=(text:string)=>{
    setDrafts(old=>({...old,[entry.id]:text}))
    notify('')
  }
  async function save() {
    if (!dirty || busy || !value.trim() || value.length>promptLimit) return
    setBusy(true)
    try {
      const saved=await api.savePrompt({id:entry.id,text:value,previous:entry.text})
      if (!saved) { notify('未保存。请检查是否已锁定或提示词已被修改。'); return }
      setItems(old=>old.map(p=>p.id===saved.id?saved:p))
      setDrafts(old=>{const copy={...old};delete copy[entry.id];return copy})
      notify('已保存，下次请求生效。')
    } catch { notify('保存失败，请重试。') }
    finally {setBusy(false)}
  }

  return <div className="tab-content prompt-settings">
    <h2>提示词</h2>
    <p>本机所有工作号共用。请勿填写密钥或真实咨询者信息。切换条目会保留草稿，离开本页前请分别保存。</p>
    <div className="prompt-workspace">
      <aside>
        <label className="prompt-search"><Search size={15}/><input aria-label="搜索提示词" type="search"
          placeholder="搜索提示词" value={query} onChange={e=>search(e.target.value)}/></label>
        <nav aria-label="提示词列表">
          {!visible.length&&<p>没有匹配项</p>}
          {[...new Set(visible.map(p=>p.group))].map(group=><div key={group}>
            <h3>{group}</h3>
            {visible.filter(p=>p.group===group).map(p=>
              <button key={p.id} type="button" aria-pressed={entry.id===p.id} disabled={busy}
                onClick={()=>{select(p.id);notify('')}}>
                {p.label}
                {drafts[p.id]!==undefined&&drafts[p.id]!==p.text?<small>未保存</small>:
                  p.text!==p.defaultText?<small>已修改</small>:null}
              </button>)}
          </div>)}
        </nav>
      </aside>
      <div className="prompt-editor">
        <label htmlFor="prompt-text">{entry.label}</label>
        {entry.hint&&<p>{entry.hint}</p>}
        <textarea id="prompt-text" value={value} readOnly={busy} maxLength={promptLimit} spellCheck={false}
          onChange={e=>edit(e.target.value)} onKeyDown={e=>{
            if ((e.ctrlKey||e.metaKey)&&e.key==='s') {e.preventDefault();void save()}
          }}/>
        <div className="prompt-status">
          <span role="status">{message||(!value.trim()?'提示词不能为空':dirty?'未保存':value===entry.defaultText?'默认内容':'自定义内容')}</span>
          <span>{value.length} / {promptLimit}</span>
        </div>
        <div className="prompt-actions">
          <button type="button" className="btn btn-secondary" disabled={busy||value===entry.defaultText}
            onClick={()=>edit(entry.defaultText)}><RotateCcw size={14}/>恢复默认</button>
          {dirty&&<button type="button" className="btn btn-secondary" disabled={busy} onClick={()=>edit(entry.text)}>撤销</button>}
          <button type="button" className="btn btn-primary" disabled={!dirty||!value.trim()||busy||value.length>promptLimit}
            onClick={save}><Check size={15}/>{busy?'保存中…':'保存'}</button>
        </div>
      </div>
    </div>
  </div>
}
