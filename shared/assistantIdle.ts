export const cardLeaveMs = 3000
export const panelIdleMs = 5000

// 仅用户输入延长计时。菜单、拖动、组字和粘贴可以同时暂停，全部结束后再开始计时。
export function panelIdle(collapse: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const holds = new Set<string>()
  let disposed = false
  function touch() {
    clearTimeout(timer)
    if (disposed || holds.size) return
    timer = setTimeout(collapse, panelIdleMs)
  }
  function hold(reason: string, active: boolean) {
    if (active) holds.add(reason)
    else holds.delete(reason)
    touch()
  }
  return { touch, hold, dispose() { disposed = true; clearTimeout(timer) } }
}
