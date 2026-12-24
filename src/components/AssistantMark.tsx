export function AssistantMark({ size = 30 }: { size?: number | 'fill' }) {
  if (size === 'fill') {
    // 圆形按钮铺满图案，留出原图的透明边距，不拦截拖动和点击。
    return <span aria-hidden="true" style={{
      width: '100%', height: '100%', borderRadius: 'inherit', pointerEvents: 'none',
      background: 'url("./logo.png") center / 110% no-repeat'
    }} />
  }
  return <img src="./logo.png" alt="" width={size} height={size} draggable={false} />
}
