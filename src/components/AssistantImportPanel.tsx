import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, FileUp, Sparkles } from 'lucide-react'
import {
  consultationStages, importIdentity, importLimit, knowledgeKinds, type ClinicChange, type ClinicSettings,
  type ImportMode, type KnowledgeItem
} from '../../shared/clinic'
import { containsIdentifier } from '../../shared/assistantPrivacy'
import { KnowledgeQuestions } from './KnowledgeQuestions'
import { questionProblem, variablePrice, pricePattern } from '../../shared/assistantKnowledge'
import { importFormats, readImportFile } from '../utils/assistantImportFile'

const api = window.electronAPI.assistant
type Row = { item: KnowledgeItem; selected: boolean }

function problem(item: KnowledgeItem, seen: Set<string>) {
  if (!item.title.trim() || !item.body.trim()) return '请补全标题和正文'
  if (item.start && item.end && item.end < item.start) return '失效日期早于生效日期'
  const questionError = questionProblem(item)
  if (questionError) return questionError
  if (item.kind === '价格' && (!pricePattern.test(item.amount) || Number(item.amount) <= 0 || variablePrice(item.title + ' ' + item.body))) return '仅限明确的单一固定金额'
  if ([item.title, item.keywords, item.body].some(containsIdentifier)) return '请移除个人标识'
  const id = importIdentity(item)
  if (seen.has(id)) return '与已有或勾选的条目重复'
  seen.add(id)
  return ''
}

export function AssistantImportPanel({ mode, data, busy, close, save }: {
  mode: ImportMode; data: ClinicSettings; busy: boolean; close: () => void; save: (change: ClinicChange) => Promise<boolean>
}) {
  const [source, setSource] = useState('')
  const [rows, setRows] = useState<Row[]>([])
  const [skipped, setSkipped] = useState(0)
  const [reading, setReading] = useState(false)
  const [progress, setProgress] = useState('')
  const [error, setError] = useState('')
  const request = useRef(0)
  const file = useRef<HTMLInputElement>(null)
  const phrases = mode === 'phrases'
  const working = reading || !!progress || busy
  const ready = rows.length > 0
  const picked = rows.filter(r => r.selected)
  const seen = new Set(data.knowledge.map(importIdentity))
  const errors = rows.map(row => row.selected ? problem(row.item, seen) : '')
  useEffect(() => {
    const off = api.onImportProgress(({ part, total }) => setProgress(old => old ? '正在解析第 ' + part + ' / ' + total + ' 段…' : ''))
    return () => { ++request.current; off(); api.cancelImport() }
  }, [])

  async function read(files: File[]) {
    if (!files.length) return
    setReading(true)
    setError('')
    try {
      let combined = source
      for (const f of files) {
        combined = [combined, await readImportFile(f)].filter(Boolean).join('\n\n')
        if (combined.length > importLimit) throw new Error('合并后超过 60000 字，请分批导入。')
      }
      setSource(combined)
    } catch (e) { setError(e instanceof Error ? e.message : '文件读取失败，请粘贴正文。') }
    finally { setReading(false) }
  }
  async function parse() {
    const id = ++request.current
    setError('')
    setProgress('准备解析…')
    try {
      const result = await api.parseImport(data.scope, mode, source)
      if (id !== request.current) return
      if ('error' in result) return setError(result.error)
      setSkipped(result.duplicates)
      setRows(result.items.map(item => ({ item, selected: true })))
    } catch { if (id === request.current) setError('未能完成解析，请检查模型设置后重试。') }
    finally { if (id === request.current) setProgress('') }
  }
  function update(index: number, patch: Partial<KnowledgeItem>) {
    setRows(old => old.map((r, i) => i === index ? { ...r, item: { ...r.item, ...patch } } : r))
  }
  return <div className="clinic-form clinic-import">
    <div className="clinic-row">
      <button disabled={working} onClick={() => ready ? setRows([]) : close()}><ChevronLeft size={16}/>{ready ? '返回原文' : '返回列表'}</button>
      <h2>{ready ? '核对条目' : phrases ? '批量导入话术' : '批量导入知识'}</h2>
    </div>
    {!ready ? <>
      <div className="clinic-reference">
        <button disabled={working} onClick={() => file.current?.click()}><FileUp size={16}/>选择文件</button>
        <input hidden type="file" ref={file} multiple accept={importFormats} onChange={e => {
          void read(Array.from(e.target.files || []))
          e.target.value = ''
        }}/>
        <p>支持 TXT、Markdown、CSV、TSV、JSON、Word（.docx）、Excel（.xlsx）。单个文件最多 5 MB，只提取文字，多个文件会追加到下方。</p>
      </div>
      <label>原始内容 · {source.length.toLocaleString()} / 60,000 字
        <textarea rows={12} value={source} disabled={working} onChange={e => { setSource(e.target.value); setError('') }}
          placeholder={phrases ? '粘贴多段常用回复，尽量用空行分隔。' : '粘贴问答、术式说明、价格表、接待流程或医院规范。'}/>
      </label>
      <p>点击解析后，文字将分段发给已配置的模型。请先去除身份信息并核对原文。解析不会直接启用资料。</p>
      {source.length > importLimit && <p role="alert">超过 60000 字，请分批处理。</p>}
      <div className="clinic-actions">
        <span role="status">{reading ? '正在读取文件…' : progress}</span>
        {progress ? <button onClick={() => { ++request.current; api.cancelImport(); setProgress('') }}>取消解析</button> :
          <button className="assistant-primary" disabled={working || !source.trim() || source.length > importLimit} onClick={parse}>
            <Sparkles size={15}/>AI 解析</button>}
      </div>
    </> : <>
      <div className="clinic-row">
        <p>已选 {picked.length} / {rows.length} 条，跳过重复 {skipped} 条。如需补充问法，请编辑原条目。展开可编辑，保存后请逐条审核。</p>
        <button disabled={busy} onClick={() => setRows(rows.map(r => ({ ...r, selected: picked.length !== rows.length })))}>
          {picked.length === rows.length ? '全不选' : '全选'}</button>
      </div>
      <div className="import-rows">
        {rows.map(({ item, selected }, i) => <div className="import-row" key={i}>
          <input type="checkbox" aria-label={'选择第 ' + (i + 1) + ' 条'} checked={selected} disabled={busy}
            onChange={() => setRows(rows.map((r, idx) => idx === i ? { ...r, selected: !selected } : r))}/>
          <details>
            <summary><strong>{i + 1}. {item.title || '未命名'}</strong>　{phrases ? item.stage || '通用' : item.kind}
              {item.amount && ' · ¥' + item.amount}{errors[i] && <em>　{errors[i]}</em>}
              <p>{item.body}</p></summary>
            <fieldset className="clinic-form" disabled={busy}>
              <label>标题<input value={item.title} maxLength={90} onChange={e => update(i, { title: e.target.value })}/></label>
              <div className="clinic-pair">
                {phrases ? <label>阶段<select value={item.stage || ''} onChange={e => update(i, { stage: e.target.value as KnowledgeItem['stage'] })}>
                  <option value="">各阶段通用</option>{consultationStages.map(k => <option key={k}>{k}</option>)}</select></label> :
                  <label>分类<select value={item.kind} onChange={e => update(i, { kind: e.target.value as KnowledgeItem['kind'], amount: '' })}>
                    {knowledgeKinds.filter(k => k !== '常用话术' && k !== '优秀案例').map(k => <option key={k}>{k}</option>)}</select></label>}
              </div>
              <label>关键词<input value={item.keywords} maxLength={180} onChange={e => update(i, { keywords: e.target.value })}/></label>
              {!phrases && <KnowledgeQuestions item={item} update={patch => update(i, patch)}/>}
              {item.kind === '价格' && <label>金额（元）<input value={item.amount} onChange={e => update(i, { amount: e.target.value })}/></label>}
              <label>正文<textarea value={item.body} rows={4} maxLength={3000} onChange={e => update(i, { body: e.target.value })}/></label>
              <div className="clinic-pair">
                <label>生效日期<input type="date" value={item.start} onChange={e => update(i, { start: e.target.value })}/></label>
                <label>失效日期<input type="date" value={item.end} onChange={e => update(i, { end: e.target.value })}/></label>
              </div>
            </fieldset>
          </details>
        </div>)}
      </div>
      <div className="clinic-actions">
        <button disabled={busy} onClick={close}>放弃导入</button>
        <button className="assistant-primary" disabled={busy || !picked.length || errors.some(Boolean)} onClick={async () => {
          if (await save({ action: 'import', mode, items: picked.map(r => r.item) })) close()
        }}>保存 {picked.length} 条草稿</button>
      </div>
    </>}
    {error && <p role="alert">{error}</p>}
  </div>
}
