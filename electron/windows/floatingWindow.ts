import { app, BrowserWindow, screen, type Rectangle } from 'electron'
import { join } from 'node:path'
import type { AssistantPoint, AssistantStatus } from '../../shared/assistant'
import type { ConfigService } from '../services/config'

const idle = { width: 72, height: 72 }
const preview = { width: 384, height: 464 }
const extended = { width: 384, height: 548 }
const notice = { width: 320, height: 176 }

// 始终保存收起时的位置，展开时向左上延伸。坐标是虚拟桌面的 DIP，可为负数。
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
  private size = idle
  private saveTimer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly config: ConfigService,
    private readonly onHide: () => void,
    private readonly onShow: () => void,
    private readonly cancel: () => void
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
    const win = new BrowserWindow({
      ...this.anchor, ...idle,
      title: '回复助手', show: false, frame: false, transparent: true, backgroundColor: '#00000000',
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
    win.webContents.on('did-start-loading', this.cancel)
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
    const { width, height } = this.size
    this.win.setBounds(fit({
      x: this.anchor.x + idle.width - width,
      y: this.anchor.y + idle.height - height,
      width, height
    }))
  }

  resizeFor(state: AssistantStatus['state'], price: boolean) {
    const size = state === 'idle' ? idle : state === 'done' ? notice : price ? extended : state === 'error' ? notice : preview
    if (this.size === size) return
    this.size = size
    if (process.platform === 'win32') this.win?.setFocusable(size !== idle)
    this.layout()
  }

  move({ x, y }: AssistantPoint) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !this.win) return
    // 非整数缩放下 getBounds 会把 72 DIP 向上取整为 73。反复回写会使窗口随拖动变大。
    const { width, height } = this.size
    const bounds = fit({ x: Math.round(x), y: Math.round(y), width, height })
    this.anchor = { x: bounds.x + width - idle.width, y: bounds.y + height - idle.height }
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
  }
}
