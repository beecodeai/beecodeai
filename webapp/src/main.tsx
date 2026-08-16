import { enableMapSet } from 'immer'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import 'katex/dist/katex.min.css'
import './index.css'
import { APP_ENV } from '@/constants/env'
import { installAppDiagnostics, reportError } from '@/utils/app-diagnostics.js'
import App from './App'

// 动态设置页面标题
document.title = APP_ENV === 'prod' ? '艺爪编程' : `艺爪编程${APP_ENV.toUpperCase()}`

// 启用 Immer 的 Map/Set 支持（AgentCoreData 使用 Map/Set 存储状态机上下文）
enableMapSet()

// 安装全局错误捕获器（window.onerror / unhandledrejection / console.error 拦截）
// 必须在 createRoot 之前调用，确保能捕获 React 启动阶段的错误
installAppDiagnostics()

const root = createRoot(document.getElementById('root')!, {
  onCaughtError(error, errorInfo) {
    // ErrorBoundary 已捕获的渲染错误 — 带 componentStack
    reportError('caught', error, errorInfo.componentStack ?? undefined)
  },
  onUncaughtError(error, errorInfo) {
    // 未被任何 ErrorBoundary 兜住的错误 — 带 componentStack
    reportError('uncaught', error, errorInfo.componentStack ?? undefined)
  },
  onRecoverableError(error, errorInfo) {
    // React 自动恢复的错误（hydration mismatch 等）
    reportError('recovery', error, errorInfo.componentStack ?? undefined)
  },
})

root.render(
  <StrictMode>
    <App />
  </StrictMode>,
)
