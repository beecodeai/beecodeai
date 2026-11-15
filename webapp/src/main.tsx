import { enableMapSet } from 'immer'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import 'katex/dist/katex.min.css'
import './index.css'
import { APP_ENV, hostDisplayName } from '@/constants/env'
import { hasLocalRuntime } from '@/services/local-runtime'
import { installAppDiagnostics, reportError } from '@/utils/app-diagnostics.js'
import App from './App'

// 页面标题：Web 由 Server 运行期注入 <title>；主机版启动后覆盖为「艺爪编程主机<代号>」。
if (hasLocalRuntime()) document.title = hostDisplayName(APP_ENV)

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
