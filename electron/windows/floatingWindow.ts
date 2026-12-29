import { app, BrowserWindow, screen, type Rectangle } from 'electron'
import { join } from 'node:path'
import type { AssistantPoint, AssistantStatus } from '../../shared/assistant'
import type { ConfigService } from '../services/config'

import { assistantLayout, bubble as idle, draggedAnchor } from '../../shared/assistantLayout'

// 球和列表分别记位，初次展开跟随球。坐标是虚拟桌面的 DIP，可为负数。
function fit(bounds: Rectangle) {
  const { workArea } = screen.getDisplayMatching(bounds)
  return {
    ...bounds,
    x: Math.max(workArea.x, Math.min(bounds.x, workArea.x + workArea.width - bounds.width)),
    y: Math.max(workArea.y, Math.min(bounds.y, workArea.y + workArea.height - bounds.height))
  }
}

export class FloatingWindow {
  win?: BrowserWindow
  private anchor?: AssistantPoint
  private panel?: AssistantPoint
  private open = false
  private detail = false
  private matches = false
  side: 'left' | 'right' | 'below' = 'right'
  private size = idle
  private saveTimer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly config: ConfigService,
    private readonly onHide: () => void,
    private readonly onShow: () => void,
    private readonly cancel: () => void,
    private readonly icon?: string,
    private readonly onReload?: () => void
  ) {}

  show() {
    if (this.win) {
      this.layout()
      this.win.showInactive()
      return
    }
    const area = screen.getPrimaryDisplay().workArea
    this.anchor = fit({
      ...idle,
      x: this.config.get('assistantFloatingX') ?? area.x + area.width - idle.width - 24,
      y: this.config.get('assistantFloatingY') ?? area.y + area.height - idle.height - 24
    })
    const x = this.config.get('assistantPanelX'), y = this.config.get('assistantPanelY')
    if (typeof x === 'number' && typeof y === 'number') this.panel = fit({ x, y, ...idle })
    const win = new BrowserWindow({
      ...this.anchor, ...idle,
      title: '睛灵AI', icon: this.icon, show: false, frame: false, transparent: true, backgroundColor: '#00000000',
      skipTaskbar: true, alwaysOnTop: true, hasShadow: false, resizable: false, maximizable: false,
      minimizable: false, fullscreenable: false,
      focusable: process.platform !== 'win32',
      webPreferences: {
        preload: join(__dirname, 'assistantPreload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true, devTools: !app.isPackaged
      }
    })
    this.win = win
    win.setAlwaysOnTop(true, 'screen-saver')
    win.on('show', this.onShow)
    win.webContents.on('render-process-gone', () => win.destroy())
    // 页面加载只取消正在进行的生成或粘贴，不停止接待队列监听。
    // 页面首次加载发生在 show 之后，停掉 inbox 会让选人链路在无后续 sync 时失效。
    win.webContents.on('did-start-loading', this.onReload ?? this.cancel)
    win.once('ready-to-show', () => {
      if (this.config.get('assistantFloatingEnabled')) win.showInactive()
    })
    win.on('close', event => {
      event.preventDefault()
      this.onHide()
    })
    screen.on('display-removed', this.layout)
    screen.on('display-metrics-changed', this.layout)
    win.once('closed', () => {
      screen.off('display-removed', this.layout)
      screen.off('display-metrics-changed', this.layout)
      this.savePosition()
      this.win = undefined
      this.cancel()
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', event => event.preventDefault())
    const dev = process.env.VITE_DEV_SERVER_URL
    const ready = dev
      ? win.loadURL(dev + '#/assistant-floating')
      : win.loadFile(join(__dirname, '../dist/index.html'), { hash: '/assistant-floating' })
    void ready.catch(() => {
      if (!win.isDestroyed()) win.destroy()
      console.warn('[Assistant] 小窗加载失败')
    })
  }

  private layout = () => {
    if (!this.win || !this.anchor) return
    this.anchor = fit({ ...this.anchor, ...idle })
    if (this.panel) this.panel = fit({ ...this.panel, ...idle })
    const anchor = this.open && this.panel ? this.panel : this.anchor
    const area = screen.getDisplayMatching({ ...anchor, ...idle }).workArea
    const { bounds, side } = assistantLayout(anchor, area, this.open, this.detail, this.matches)
    const flip = this.side !== side
    this.side = side
    this.size = bounds
    this.win.setBounds(bounds)
    if (flip) this.win.webContents.send('assistant:side', side)
  }

  resizeFor(state: AssistantStatus['state'], detail: boolean, matches = false) {
    const open = state !== 'idle'
    if (open === this.open && this.detail === detail && this.matches === matches) return
    this.matches = matches
    if (process.platform === 'win32' && open !== this.open) this.win?.setFocusable(open)
    this.open = open
    this.detail = detail
    this.layout()
  }

  move({ x, y }: AssistantPoint) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !this.win) return
    // 非整数缩放下 getBounds 会把 72 DIP 向上取整为 73。反复回写会使窗口随拖动变大。
    const { width, height } = this.size
    const bounds = fit({ x: Math.round(x), y: Math.round(y), width, height })
    const position = draggedAnchor(bounds, this.side, this.detail)
    if (this.open) this.panel = position
    else this.anchor = position
    this.win.setBounds(bounds)
    clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => this.savePosition(), 250)
  }

  private savePosition() {
    if (!this.saveTimer || !this.anchor) return
    clearTimeout(this.saveTimer)
    this.saveTimer = undefined
    this.config.set('assistantFloatingX', this.anchor.x)
    this.config.set('assistantFloatingY', this.anchor.y)
    if (this.panel) {
      this.config.set('assistantPanelX', this.panel.x)
      this.config.set('assistantPanelY', this.panel.y)
    }
  }
}
