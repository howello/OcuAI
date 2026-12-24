import React from 'react'
import ReactDOM from 'react-dom/client'
import { HashRouter } from 'react-router-dom'
import './styles/main.scss'

// 只有小浮窗使用专用 preload，助手管理功能随主窗口加载。
const App = React.lazy(() => window.electronAPI?.assistantFloating
  ? import('./pages/AssistantFloatingPage')
  : import('./App'))

ReactDOM.createRoot(document.getElementById('app')!).render(
  <React.StrictMode>
    <HashRouter>
      <React.Suspense fallback={null}>
        <App />
      </React.Suspense>
    </HashRouter>
  </React.StrictMode>
)
