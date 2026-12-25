import { spawn } from 'node:child_process'

export type PasteResult = 'requested' | 'manual' | 'changed' | { reason: string }

// 与 AssistantChatPaste.Result 对应，仅显示失败阶段，不记录任何窗口内容。
const failures: Record<number, string> = {
  10: '未找到唯一的微信主窗口',
  11: '微信没有保持在前台',
  12: '未识别到微信聊天输入框',
  13: '微信输入框没有获得焦点',
  14: '检测到按键或鼠标仍按下',
  15: '系统未接受输入操作',
  16: '微信输入区被遮挡，请移开浮窗',
  17: '鼠标位置已改变，已停止定位',
  18: '微信下方未检测到文本光标',
  19: '无法确定哪个控件是聊天输入框',
  20: '微信面板布局不匹配，请回到聊天页',
  21: '微信聊天区尚未显示',
  22: '微信窗口太小，请放大后重试',
  23: '无法获取微信窗口或鼠标位置'
}

// 只向固定程序授予单次操作许可。UIA 路径直接请求 READY，兼容路径须先申请悬停和聚焦。
export function requestChatPaste(file: string, signal: AbortSignal, current: () => boolean, stillCopied: () => boolean,
  launch = (path: string) => spawn(path, [], { windowsHide: true })): Promise<PasteResult> {
  return new Promise(resolve => {
    if (signal.aborted || !current()) return resolve('manual')
    const child = launch(file)
    let finished = false
    let phase: 'start' | 'hover' | 'focus' | 'paste' = 'start'
    let buffer = ''
    let cleanup: ReturnType<typeof setTimeout> | undefined
    const finish = (result: PasteResult) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      if (child.exitCode === null) {
        if (phase === 'hover' || phase === 'focus') {
          // 关闭许可管道，给辅助程序的 finally 留出时间恢复指针。
          child.stdin.end()
          cleanup = setTimeout(() => child.kill(), 650)
          cleanup.unref()
        } else child.kill()
      }
      resolve(result)
    }
    const cancel = () => finish('manual')
    const timer = setTimeout(() => finish({ reason: '定位微信输入框超时' }), 4000)
    signal.addEventListener('abort', cancel, { once: true })
    child.once('error', cancel)
    child.stdin.on('error', cancel)
    child.stdout.on('error', cancel)
    child.once('close', code => {
      clearTimeout(cleanup)
      if (code === 0 && phase === 'paste') return finish('requested')
      if (code === 2) return finish('changed')
      finish(code && failures[code] ? { reason: failures[code] } : 'manual')
    })
    child.stdout.on('data', chunk => {
      if (finished || phase === 'paste') return
      buffer += chunk.toString('ascii')
      if (buffer.length > 16) return cancel()
      if (!buffer.includes('\n')) return
      try {
        if (signal.aborted || !current()) return cancel()
        if (!stillCopied()) return finish('changed')
        const step = buffer.trim()
        buffer = ''
        if (step === 'HOVER' && phase === 'start') {
          phase = 'hover'
          child.stdin.write('CHECK\n')
        } else if (step === 'FOCUS' && phase === 'hover') {
          phase = 'focus'
          child.stdin.write('CLICK\n')
        } else if (step === 'READY' && (phase === 'start' || phase === 'focus')) {
          phase = 'paste'
          child.stdin.end('PASTE\n')
        } else cancel()
      } catch { cancel() }
    })
  })
}
