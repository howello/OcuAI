import { useEffect, useState } from 'react'
import { Check, ChevronRight, Circle, CircleCheck, LockKeyhole, LockKeyholeOpen, PenLine, Sparkles, Square, Users } from 'lucide-react'
import { consultationStages, fieldLabels, isStage, type CustomerProfile, type Person, type ProfileField, type SummaryFields } from '../../shared/clinic'
import type { AssistantState } from '../../shared/assistant'
import './CustomerProfilePanel.scss'

const api = window.electronAPI.assistant
const fields = Object.keys(fieldLabels) as (keyof SummaryFields)[]
const title = (field: ProfileField) => field === 'summary' ? '快速摘要' : fieldLabels[field]
const date = (milliseconds: number) => new Date(milliseconds).toLocaleString('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
})

type Props = { scope: string; people: Person[]; memoryState: AssistantState['memoryState']; progress?: AssistantState['memoryProgress'] }
export function Customer({ scope, people, memoryState, progress }: Props) {
  const [query, setQuery] = useState('')
  const [chosen, setKey] = useState('')
  const key = chosen || people[0]?.key || ''
  const [editing, setEditing] = useState(false)
  const selected = people.find(p => p.key === key)
  const visible = people.filter(p => (p.name + ' ' + (p.hint || '')).toLowerCase().includes(query.trim().toLowerCase()))
  return (
    <>
      <p>首次整理会分批读取此人全部历史文字，后续合并新增对话。资料按工作号加密保存在本机，AI 整理的内容请核实。</p>
      <div className="clinic-customer">
        <div className="clinic-contacts">
          <input type="search" placeholder="搜索咨询者" aria-label="搜索咨询者" value={query} onChange={e => setQuery(e.target.value)}/>
          <div className="clinic-persons">{visible.map(p =>
            <button key={p.key} aria-pressed={key === p.key} disabled={editing && key !== p.key} onClick={() => setKey(p.key)}>
              <span>{p.name} {p.hint}</span><ChevronRight size={15}/>
            </button>)}
            {!visible.length && <p>{people.length ? '没有匹配的咨询者' : '暂无可用联系人'}</p>}
          </div>
          {editing && <small>保存或取消后可切换咨询者</small>}
        </div>
        {!selected ? <div className="clinic-empty"><Users size={30}/>从左侧选择咨询者</div> :
          <Profile key={key} person={selected} scope={scope} memoryState={memoryState} progress={progress} setEditing={setEditing}/>}
      </div>
    </>
  )
}

type DetailProps = Omit<Props, 'people'> & { person: Person; setEditing: (value: boolean) => void }
function Profile({ person, scope, memoryState, progress, setEditing }: DetailProps) {
  const [profile, setProfile] = useState<CustomerProfile | null>()
  const [draft, setDraft] = useState<CustomerProfile>()
  const [generating,setGenerating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [timeline, showTimeline] = useState(false)
  const [reload, setReload] = useState(0)
  const editing = !!draft

  useEffect(() => {
    if (editing || saving || memoryState === 'updating' && profile !== undefined) return
    let live = true
    void api.getProfile(scope, person.key).then(next => { if (live) setProfile(next) }).catch(() => { if (live) setProfile(null) })
    return () => { live = false }
  }, [scope, person.key, memoryState, reload, editing, saving])

  const openEditor = (value?: CustomerProfile) => {
    setMessage('')
    setEditing(!!value)
    setDraft(value)
    showTimeline(false)
  }
  const save = async (next: CustomerProfile) => {
    setSaving(true)
    setMessage('')
    try {
      const { summary, fields, revision, locked, nextDone } = next
      const result = await api.saveProfile(scope, person.key, { summary, fields, revision, locked, nextDone })
      if (!result) {
        setMessage('未保存。档案可能已更新，请先保留你的修改，再取消编辑并重新载入。')
        return
      }
      openEditor()
      setProfile(result)
      setMessage('已保存到本机，下次生成回复时生效。')
    } catch { setMessage('保存失败，请核对账号和本机存储。') }
    finally { setSaving(false) }
  }
  if (!profile) return <section><h2>{person.name}</h2>
    {profile === null ? <><p>暂时无法读取档案，请检查账号和本机存储。</p>
      <button className="profile-link" onClick={() => setReload(n => n + 1)}>重新载入</button></> : <p>正在加载…</p>}</section>
  const exists = !!profile.summary
  const locked = (key: ProfileField) => profile.locked.includes(key) && <LockKeyhole size={13} aria-label="已锁定"/>
  return (
    <section className="profile-view">
      <div className="profile-head">
        <h2>{person.name}</h2>
        {!editing && <button className="profile-link profile-generate" disabled={saving && !generating}
          title={generating ? '取消生成' : exists ? '更新档案' : '生成档案'} aria-label={generating ? '取消生成' : exists ? '更新档案' : '生成档案'}
          onClick={async ()=>{
            if (generating) { await api.cancelProfile(scope); return }
            setSaving(true); setGenerating(true); setEditing(true)
            setMessage('正在分批整理对话…')
            try {
              const next = await api.generateProfile(scope,person.key)
              if (next) setProfile(next)
              setMessage(next ? next.revision === profile.revision ? '档案已是最新' : '档案已更新' : '未更新。请检查聊天记录、模型设置或稍后重试。')
            } catch { setMessage('更新失败，原档案已保留。') }
            finally { setSaving(false); setGenerating(false); setEditing(false) }
          }}>{generating ? <Square size={16}/> : <Sparkles size={17}/>}</button>}
        {person.hint && <small className="profile-hint">{person.hint}</small>}
        {!editing && <button className="profile-link profile-edit" disabled={saving} onClick={() => openEditor(profile)}>
          <PenLine size={14}/>{exists ? '编辑档案' : '手动建档'}
        </button>}
      </div>
      {message && <p className="profile-feedback" role="status">{message} {generating && progress && <span>{progress.done} / {progress.total} 条</span>}</p>}
      {draft ? <ProfileEditor value={draft} update={setDraft} busy={saving} cancel={() => openEditor()} save={() => save(draft)}/> :
        !exists ? <p>暂无档案。点击上方星光图标，按此人的历史对话生成档案。</p> :
          <>
            <div className="profile-info">
              <strong>{profile.fields.stage || '阶段待确认'} {locked('stage')}</strong>
              {profile.time > 0 && <small>对话截至 {date(profile.time * 1000)}</small>}
              {profile.editedAt && <small>人工更新于 {date(profile.editedAt)}</small>}
            </div>
            {profile.optOut && <p className="profile-feedback">对方已明确拒绝跟进。生成时优先执行暂停跟进规则。</p>}
            <div className="profile-tabs">
              <button aria-pressed={!timeline} onClick={() => showTimeline(false)}>档案详情</button>
              <button aria-pressed={timeline} onClick={() => showTimeline(true)}>时间线 · {profile.events.length}</button>
            </div>
            {timeline ? <Timeline key={profile.revision} profile={profile} scope={scope} person={person}/> :
              <>
                <p className="clinic-summary">{locked('summary')} {profile.summary}</p>
                <div className="profile-next">
                  <div><h3>跟进待办 {locked('next')}</h3>
                    <p>{profile.fields.next || '暂无待办'}</p></div>
                  {!!profile.fields.next && <button className="profile-link profile-complete" disabled={saving}
                    onClick={() => save({ ...profile, nextDone: !profile.nextDone })}>
                    {profile.nextDone ? <CircleCheck size={15}/> : <Circle size={15}/>}
                    {profile.nextDone ? '已处理 · 重开' : '标为已处理'}
                  </button>}
                </div>
                <dl>{fields.filter(k => k !== 'next' && k !== 'stage').map(k =>
                  <div key={k}><dt>{fieldLabels[k]} {locked(k)}</dt><dd>{profile.fields[k] || '未记录'}</dd></div>)}</dl>
              </>}
          </>}
    </section>
  )
}

type EditorProps = {
  value: CustomerProfile; update: (value: CustomerProfile) => void
  busy: boolean; cancel: () => void; save: () => void
}
function ProfileEditor({ value, update, busy, cancel, save }: EditorProps) {
  const toggle = (key: ProfileField) => update({ ...value, locked: value.locked.includes(key)
    ? value.locked.filter(k => k !== key) : [...value.locked, key] })
  const change = (key: ProfileField, text: string) => {
    const locked = value.locked.filter(k => k !== key)
    if (key !== 'stage' || text) locked.push(key)
    if (key === 'summary') update({ ...value, summary: text, locked })
    else update({ ...value, fields: { ...value.fields, [key]: text }, locked, nextDone: key === 'next' ? false : value.nextDone })
  }
  const render = (key: ProfileField) => {
    const label = title(key)
    const locked = value.locked.includes(key)
    const text = key === 'summary' ? value.summary : value.fields[key]
    return <div key={key} className="profile-field">
      <div><label htmlFor={'profile-' + key}>{label}</label>
        <button className="profile-link" type="button" aria-label={'锁定' + label} aria-pressed={locked}
          disabled={busy || key === 'stage' && !isStage(text)} onClick={() => toggle(key)}>
          {locked ? <LockKeyhole size={13}/> : <LockKeyholeOpen size={13}/>}{locked ? '已锁定' : '自动更新'}
        </button></div>
      {key === 'stage' ? <select id="profile-stage" value={text} disabled={busy} onChange={e => change(key, e.target.value)}>
        <option value="">待识别</option>
        {text && !isStage(text) && <option value={text}>{text}</option>}
        {consultationStages.map(stage => <option key={stage}>{stage}</option>)}
      </select> : <textarea id={'profile-' + key} rows={key === 'summary' ? 3 : 2} value={text} disabled={busy}
        required={key === 'summary'} maxLength={key === 'summary' ? 1600 : 350} onChange={e => change(key, e.target.value)}/>}
    </div>
  }
  return (
    <form className="profile-form" onSubmit={event => { event.preventDefault(); save() }}>
      <p>修改后自动锁定该项。解锁后 AI 可继续更新。资料会随下次请求发给模型，请勿填写身份信息。</p>
      <div className="profile-actions">
        <button type="button" disabled={busy} onClick={cancel}>取消</button>
        <button className="assistant-primary" type="submit" disabled={busy || !value.summary.trim()}>
          <Check size={15}/>{busy ? '正在保存…' : '保存档案'}
        </button>
      </div>
      {render('stage')}{render('summary')}{render('next')}
      {fields.filter(k => k !== 'next' && k !== 'stage').map(render)}
    </form>
  )
}

function Timeline({ profile, scope, person }: { profile: CustomerProfile; scope: string; person: Person }) {
  const [open, setOpen] = useState(-1)
  const [text, setText] = useState<string | null>()
  useEffect(() => {
    let live = true
    if (open >= 0) void api.profileSource(scope, person.key, profile.revision, open)
      .then(next => { if (live) setText(next) }).catch(() => { if (live) setText(null) })
    return () => { live = false }
  }, [open, scope, person.key, profile.revision])
  return <div className="profile-timeline">
    <p>显示最近 40 条变化。对话识别记录是阶段线索，点击核对时仅在本机查找对应文字。</p>
    {!profile.events.length && <p>旧档案暂无时间线，后续更新会在这里记录。</p>}
    {profile.events.map((event, index) => <div className="profile-event" key={index}>
      <div><small>{date(event.time * 1000)} · {event.source}</small>
        {event.hasSource && <button className="profile-link" onClick={() => {
          setText(undefined)
          setOpen(open === index ? -1 : index)
        }}>{open === index ? '收起原消息' : '核对原消息'}</button>}</div>
      <strong>{event.label}</strong>
      {open === index && <p className="profile-source">{text === undefined ? '正在核对…' :
        text ?? '在近 90 天最近 300 条文字中未找到对应消息，或档案已更新。'}</p>}
    </div>)}
  </div>
}
