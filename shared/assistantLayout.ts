import type { AssistantPoint } from './assistant'

type Bounds = AssistantPoint & { width: number; height: number }
export const bubble = { width: 72, height: 72 }
export const rail = { width: 308, height: 528 }
const extra = 402

// 展开和收起都从同一个列表位置计算。两侧空间都不够时上下排，避免移动列表或跨屏。
export function assistantLayout(anchor: AssistantPoint, area: Bounds, open: boolean, detail: boolean, matches = false) {
  const width = Math.min(area.width, open ? rail.width : bubble.width)
  const height = Math.min(area.height, open ? rail.height : bubble.height)
  const right = area.x + area.width
  const x = Math.max(area.x, Math.min(anchor.x + bubble.width - width, right - width))
  const y = Math.max(area.y, Math.min(anchor.y + bubble.height - height, area.y + area.height - height))
  const leftRoom = x - area.x
  const rightRoom = right - x - width
  const side = Math.max(leftRoom, rightRoom) < 302 ? 'below' : leftRoom > rightRoom ? 'left' : 'right'
  const grow = !detail || !open || side === 'below' ? 0 : Math.min(matches ? extra + 318 : extra, Math.max(leftRoom, rightRoom))
  return {
    side: side as 'left' | 'right' | 'below',
    bounds: { x: side === 'left' ? x - grow : x, y, width: width + grow, height }
  }
}

// 以列表右下角为展开锚点，侧卡在右侧时扣除其宽度。
export function draggedAnchor(bounds: Bounds, side: 'left' | 'right' | 'below', detail: boolean) {
  const width = side === 'right' && detail ? Math.min(bounds.width, rail.width) : bounds.width
  return { x: bounds.x + width - bubble.width, y: bounds.y + bounds.height - bubble.height }
}
