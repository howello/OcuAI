import { useEffect, useRef, useState, type FormEvent } from 'react'
import { LockKeyhole, X } from 'lucide-react'
import './AboutSettings.scss'

export function AboutSettings({ version, advanced }: { version: string; advanced: boolean }) {
  const taps = useRef(0)
  const dialog = useRef<HTMLDialogElement>(null)
  const password = useRef<HTMLInputElement>(null)
  const [error, setError] = useState('')
  const [checking, setChecking] = useState(false)

  useEffect(() => {
    taps.current = 0
    if (advanced) dialog.current?.close()
  }, [advanced])

  function tapLogo() {
    if (advanced || ++taps.current < 10) return
    taps.current = 0
    setError('')
    dialog.current?.showModal()
    password.current?.focus()
  }

  async function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const input = password.current
    if (checking || !input?.value) return
    const code = input.value
    input.value = ''
    setChecking(true)
    setError('')
    try {
      const ok = await window.electronAPI.assistant.advancedMenus(code)
      if (ok) dialog.current?.close()
      else setError('密码不正确，请重新输入。')
    } catch {
      setError('暂时无法验证，请稍后重试。')
    } finally {
      setChecking(false)
      if (dialog.current?.open) input.focus()
    }
  }

  return (
    <section className="tab-content about-tab">
      <div className="about-card">
        <button type="button" aria-label="睛灵AI" className="about-logo" onClick={tapLogo}>
          <img src="./logo.png" alt="" draggable={false} />
        </button>
        <h2>睛灵 AI <span>OcuAI</span></h2>
        <p className="about-role">眼科咨询接待助手</p>
        <p className="about-version">{version ? 'v' + version : '正在读取版本…'}</p>
        <p className="about-description">集中查看待回复的咨询，了解来访者的需求。<br/>
          根据对话匹配院内知识和常用话术，由客服核对后发送。
        </p>
      </div>
      <footer>© 2026 OcuAI</footer>

      <dialog ref={dialog} aria-labelledby="admin-title" className="admin-password"
        onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
        onCancel={event => { if (checking) event.preventDefault() }}
        onClose={() => { if (password.current) password.current.value = '' }}>
        <form onSubmit={verify}>
          <header>
            <LockKeyhole size={19} aria-hidden="true"/>
            <h3 id="admin-title">超管验证</h3>
            <button type="button" aria-label="关闭验证" disabled={checking} onClick={() => dialog.current?.close()}>
              <X size={18}/>
            </button>
          </header>
          <label htmlFor="admin-password">请输入超管密码</label>
          <input ref={password} id="admin-password" type="password" autoComplete="off" inputMode="numeric"
            maxLength={13} required readOnly={checking} aria-invalid={!!error}
            onChange={() => { if (error) setError('') }}/>
          {error && <p role="alert">{error}</p>}
          <div className="admin-actions">
            <button type="button" className="btn btn-secondary" disabled={checking}
              onClick={() => dialog.current?.close()}>取消</button>
            <button type="submit" className="btn btn-primary" disabled={checking}>{checking ? '验证中…' : '确认'}</button>
          </div>
        </form>
      </dialog>
    </section>
  )
}
