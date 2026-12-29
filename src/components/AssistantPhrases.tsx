import { useState } from 'react'
import { Copy, PenLine, Plus, Search, Trash2 } from 'lucide-react'
import { consultationStages, knowledgeKinds, type ClinicChange, type ClinicSettings, type KnowledgeItem } from '../../shared/clinic'
import { Pages } from './AssistantDialog'

type Props = {
  data:ClinicSettings; phrases:boolean; busy:boolean; selected:string[]; select:(ids:string[])=>void
  open:(value:'delete'|'import'|KnowledgeItem)=>void; save:(change:ClinicChange)=>Promise<boolean>; notify:(s:string)=>void
}
export function MaterialList({data,phrases,busy,selected,select,open,save,notify}:Props) {
  const [query,search] = useState('')
  const [filter,choose] = useState('')
  const [current,setPage] = useState(1)
  const [size,setSize] = useState(10)
  const name = phrases?'话术':'知识'
  const items = data.knowledge.filter(k=>(k.kind==='常用话术')===phrases && (!filter || filter===(phrases?k.stage:k.kind))
    && [k.title,k.keywords,k.aliases,k.questions,k.body].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  const page = Math.min(current,Math.ceil(items.length/size)||1)
  const shown = items.slice((page-1)*size,page*size)
  const ids = shown.map(k=>k.id)
  const all = ids.length>0&&ids.every(id=>selected.includes(id))
  const copy = async (item:KnowledgeItem)=>{
    const ok = await window.electronAPI.assistant.copyPhrase(data.scope,{id:item.id,version:item.version,revision:data.revision})
    notify(ok?'已复制话术':'复制失败，请重新载入话术')
  }
  return <>
    <div className="clinic-row library-actions">
      <span>本机工作号共用 · 保存即生效</span>
      <div className="clinic-tools">
        {selected.length > 0 && <button className="delete-selected" disabled={busy} onClick={()=>open('delete')}>
          <Trash2 size={15}/>删除（{selected.length}）
        </button>}
        <button disabled={busy} onClick={()=>open('import')}>批量导入</button>
        <button className="assistant-primary" disabled={busy} onClick={()=>open({kind:phrases?'常用话术':'常见问答',
          id:'',version:0,keywords:'',aliases:'',questions:'',title:'',body:'',approved:true,amount:'',start:'',end:''})}><Plus size={15}/>新增{name}</button>
      </div>
    </div>
    {data.conflicts.map(c=>{
      const prior = data.knowledge.find(k=>k.id===c.target)
      return prior && <section className="quote-comparison" key={c.id}>
        <strong>报价差异 · {prior.title}</strong>
        <div><p>当前使用<br/>{prior.body}</p><p>新报价<br/>{c.proposal.body}</p></div>
        <div className="clinic-actions">
          <button disabled={busy} onClick={()=>save({action:'resolve',id:c.id,overwrite:false})}>保留原价</button>
          <button disabled={busy} className="assistant-primary" onClick={()=>save({action:'resolve',id:c.id,overwrite:true})}>用新报价覆盖</button>
        </div>
      </section>
    })}
    <div className="clinic-filter">
      <label><Search size={16}/><input type="search" placeholder={'搜索'+name+'、正文或关键词'} value={query}
        onChange={e=>{search(e.target.value);setPage(1)}}/></label>
      <select aria-label="筛选" value={filter} onChange={e=>{choose(e.target.value);setPage(1)}}>
        <option value="">{phrases?'全部阶段':'全部分类'}</option>
        {(phrases?consultationStages:knowledgeKinds.filter(k=>k!=='价格'&&k!=='常用话术')).map(k=><option key={k}>{k}</option>)}
      </select>
      <select aria-label="每页条数" value={size} onChange={e=>{setSize(Number(e.target.value));setPage(1)}}>
        {[10,20,50].map(n=><option key={n} value={n}>每页 {n} 条</option>)}
      </select>
    </div>
    <div className="library-selection"><label><input type="checkbox" checked={all} disabled={!ids.length} onChange={()=>select(all?
      selected.filter(id=>!ids.includes(id)):[...new Set([...selected,...ids])])}/> 选择本页</label>
      {!!selected.length&&<button onClick={()=>select([])}>清除选择</button>}
    </div>
    {shown.map(k=><div className="material-line" key={k.id}>
      <input type="checkbox" aria-label={'选择'+k.title} checked={selected.includes(k.id)}
        onChange={e=>select(e.target.checked?[...selected,k.id]:selected.filter(id=>id!==k.id))}/>
      <button className="clinic-entry" onClick={()=>open(k)} disabled={busy}>
        <div><span>{phrases?k.stage||'各阶段通用':k.kind}</span><strong>{k.title}</strong><p>{k.body}</p><small>{k.keywords}</small></div><PenLine size={15}/>
      </button>
      {phrases&&<button onClick={()=>copy(k)} title="复制话术"><Copy size={16}/></button>}
    </div>)}
    {!shown.length&&<p className="clinic-empty">暂无匹配的{name}</p>}
    <Pages total={items.length} page={page} size={size} setPage={setPage}/>
  </>
}
