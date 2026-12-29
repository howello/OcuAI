import { useEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'

export function AssistantDialog({title,children,busy,close,wide,actions}:{
  title:string; children:ReactNode; close:()=>void; busy?:boolean; wide?:boolean; actions?:ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(()=>{
    const dialog = ref.current!
    dialog.showModal()
    return ()=>dialog.close()
  },[])
  return <dialog ref={ref} className={'assistant-dialog'+(wide?' wide':'')} aria-label={title} onCancel={e=>e.preventDefault()}>
    <div className="dialog-bar">
      <h2>{title}</h2>{actions}
      <button type="button" aria-label="关闭" disabled={busy} onClick={close}><X size={18}/></button>
    </div>
    <div className="dialog-body">{children}</div>
  </dialog>
}

export function Pages({total,page,size,setPage}:{total:number;page:number;size:number;setPage:(page:number)=>void}) {
  const last = Math.max(1,Math.ceil(total/size))
  return <nav className="knowledge-pages" aria-label="分页"><small>共 {total} 条</small>
    <button disabled={page<=1} onClick={()=>setPage(page-1)}>上一页</button>
    <span>{page} / {last}</span>
    <button disabled={page>=last} onClick={()=>setPage(page+1)}>下一页</button>
  </nav>
}
