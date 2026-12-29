import { useEffect, useState } from 'react'
import { Sparkles } from 'lucide-react'
import type { AssistantState } from '../../shared/assistant'
import { consultationStages, knowledgeKinds, type ClinicExample, type ClinicSettings, type ClinicChange, type KnowledgeItem, type Person } from '../../shared/clinic'
import { Customer } from './CustomerProfilePanel'
import { questionProblem } from '../../shared/assistantKnowledge'
import { KnowledgeQuestions } from './KnowledgeQuestions'
import { MaterialList } from './AssistantPhrases'
import { AssistantImportPanel } from './AssistantImportPanel'
import { AssistantDialog } from './AssistantDialog'
import { containsPrivateMaterial } from '../../shared/assistantPrivacy'
import './ClinicPanel.scss'

const api = window.electronAPI.assistant
type Section = 'profile'|'phrases'|'knowledge'
type Modal = 'import'|'delete'|KnowledgeItem
type Save = (change:ClinicChange)=>Promise<boolean>

export function ClinicPanel({section,state}:{section:Section;state:AssistantState}) {
  const [data,setData] = useState<ClinicSettings|null>()
  const [people,setPeople] = useState<Person[]>([])
  const [selected,select] = useState<string[]>([])
  const [modal,open] = useState<Modal>()
  const [busy,setBusy] = useState(false)
  const [message,notify] = useState('')
  const scope = state.accountScope
  useEffect(()=>{
    let live = true
    if (section==='profile') {
      if (state.useChatHistory) void api.getPeople(scope).then(list=>{ if(live) setPeople(list) })
    } else void api.getClinic().then(next=>{ if(live) setData(next?.scope===scope?next:null) }).catch(()=>{if(live)setData(null)})
    return ()=>{live=false}
  },[scope,section,state.useChatHistory])
  if (section==='profile') return <div className="clinic">{state.useChatHistory?
    <Customer scope={scope} people={people} memoryState={state.memoryState} progress={state.memoryProgress}/>:<p>启用聊天历史后可查看咨询者画像。</p>}</div>
  if (!data) return <p>{data===null?'资料读取失败，请检查本机存储。':'正在载入…'}</p>
  const save:Save = async change=>{
    if (busy) return false
    setBusy(true)
    notify('正在核对共享资料…')
    try {
      const next = await api.changeClinic(scope,data.revision,change)
      if (next) {
        setData(next)
        select([])
        open(undefined)
        notify(change.action==='delete'?'已从共享资料中删除':next.conflicts.length?'已保存。报价有差异，沿用原价。':'已保存并生效')
        return true
      }
      const updated = await api.getClinic()
      if (updated?.scope===scope) setData(updated)
    } catch { /* 保留表单以便重试 */ }
    finally { setBusy(false) }
    notify('未保存。请核对资料是否已更新、模型连接和输入内容。')
    return false
  }
  const close = ()=>open(undefined)
  const name = section==='phrases'?'话术':'知识'
  const feedback = message && <div className="clinic-message" role="status">{message}</div>
  return <div className="clinic">
    {!modal && feedback}
    <MaterialList data={data} phrases={section==='phrases'} selected={selected} select={select} busy={busy}
      open={value=>{notify('');open(value)}} save={save} notify={notify}/>
    {modal==='import' && <AssistantDialog title={'批量导入'+name} close={close} busy={busy} wide>
      {feedback}<AssistantImportPanel mode={section} data={data} busy={busy} close={close} save={save}/>
    </AssistantDialog>}
    {modal==='delete' && <AssistantDialog title={'删除所选'+name} close={close} busy={busy}>
      {feedback}
      <p>确定删除选中的 {selected.length} 条{name}吗？删除将对所有工作号生效，且无法撤销。</p>
      <div className="clinic-actions">
        <button disabled={busy} onClick={close}>取消</button>
        <button className="confirm-delete" disabled={busy || !selected.length}
          onClick={()=>save({action:'delete',ids:selected})}>确认删除</button>
      </div>
    </AssistantDialog>}
    {modal && typeof modal==='object' && <Editor item={modal} scope={scope} close={close} busy={busy} save={save} message={message}/>}
  </div>
}

const emptyExample:ClinicExample = {stage:'',question:'',reply:'',followUp:'',invitation:'',conditions:''}
const articleKinds = knowledgeKinds.filter(k=>k!=='价格'&&k!=='常用话术')
function Editor({item,busy,save,scope,close,message}:{item:KnowledgeItem;busy:boolean;save:Save;scope:string;close:()=>void;message:string}) {
  const [draft,edit] = useState(item)
  const [deleting,setDeleting] = useState(false)
  const [updating,setUpdating] = useState(false)
  const [tip,setTip] = useState('')
  const isExample = draft.kind==='优秀案例'
  const isPhrase = draft.kind==='常用话术'
  const example = draft.example || emptyExample
  const changeExample = (value:Partial<ClinicExample>)=>edit({...draft,example:{...example,...value}})
  const invalid = questionProblem(draft) || ([draft.title,draft.body,draft.keywords].some(containsPrivateMaterial)?'请移除个人标识':'')
  const update = async ()=>{
    setUpdating(true)
    setTip('正在匹配近 30 天的回复…')
    try {
      const result = await api.work(scope,{type:'enrich',item:draft})
      if (result?.enriched) edit(result.enriched)
      setTip(result?.status || '无法更新，请核对聊天历史及模型设置。')
    } finally { setUpdating(false) }
  }
  return <AssistantDialog title={(item.id?'编辑':'新增')+(isPhrase?'话术':'知识')} close={close} busy={busy||updating}
    actions={!isPhrase&&item.id&&<button disabled={busy||updating||!draft.body.trim()} onClick={update}><Sparkles size={16}/> AI 更新</button>}>
    <form className="clinic-form" onSubmit={e=>{e.preventDefault();if(!updating&&!invalid) void save({action:'save',item:draft})}}>
      {(message||tip)&&<div role="status" className="clinic-message">{message||tip}</div>}
      <fieldset className="clinic-form" disabled={busy || updating}>
      <div className="clinic-pair">
        {isPhrase ? <label>咨询阶段<select value={draft.stage || ''} onChange={e => edit({ ...draft, stage: e.target.value as KnowledgeItem['stage'] })}>
          <option value="">各阶段通用</option>{consultationStages.map(stage => <option key={stage}>{stage}</option>)}
        </select></label> : <label>分类<select value={draft.kind} onChange={e => edit({ ...draft, kind: e.target.value as KnowledgeItem['kind'] })}>
          {articleKinds.map(k => <option key={k}>{k}</option>)}
        </select></label>}
      </div>
      {isExample && <>
        <p>本机各工作号共用，请先手动脱敏并改写，勿粘贴聊天原文。</p>
        <label>咨询阶段<select value={example.stage} onChange={e => changeExample({ stage: e.target.value as ClinicExample['stage'] })}>
          <option value="">各阶段通用</option>{consultationStages.map(stage => <option key={stage}>{stage}</option>)}
        </select></label>
      </>}
      <label>{isExample ? '咨询场景' : '标题'}<input aria-label="资料标题" required maxLength={90} value={draft.title}
        placeholder={isExample ? '例如  对方担心检查耽误上班' : '例如  术前检查预约流程'} onChange={e => edit({ ...draft, title: e.target.value })}/></label>
      <label>匹配关键词<input value={draft.keywords} maxLength={180} placeholder="用逗号分隔，如检查、预约、到院" onChange={e => edit({ ...draft, keywords: e.target.value })}/></label>
      {!isPhrase && <KnowledgeQuestions item={draft} update={patch => edit({ ...draft, ...patch })}/>}
      {isExample && <>
        <label>咨询者问题（脱敏概述）<textarea rows={2} maxLength={300} required value={example.question}
          placeholder="用于匹配相似问题" onChange={e => changeExample({ question: e.target.value })}/></label>
        <label>客服示范回复（脱敏改写）<textarea rows={3} maxLength={600} required value={example.reply}
          placeholder="保留自然口吻和分段，删去身份、个案事实和历史报价" onChange={e => changeExample({ reply: e.target.value })}/></label>
      </>}
      {isPhrase && <p>命中任一关键词时会在候选旁显示，选用时复制完整正文。</p>}
      <label>{isExample ? '回复思路' : isPhrase ? '话术正文' : '资料正文'}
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

      </fieldset>
      {invalid && <p role="alert">{invalid}</p>}
      <div className="clinic-actions">
        {item.id&&<button type="button" className="clinic-delete" disabled={busy||updating}
          onClick={()=>deleting?save({action:'delete',ids:[item.id]}):setDeleting(true)}>{deleting?'确认从所有工作号删除':'删除'}</button>}
        <button type="button" disabled={busy||updating} onClick={close}>取消</button>
        <button className="assistant-primary" type="submit" disabled={busy||updating||!!invalid}>保存</button>
      </div>
    </form>
  </AssistantDialog>
}
