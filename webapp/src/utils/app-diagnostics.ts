/**
 * 全局应用诊断系统
 *
 * 聚合三层错误捕获（React createRoot 回调 / window.onerror / unhandledrejection），
 * 将错误追加到环形缓冲区并暴露到 window.__APP_DIAGNOSTICS__，供 DevTools 和 Playwright 读取。
 *
 * 同时桥接到现有的 eventLog（SDKMessage 环形缓冲），用于排查 SDK 协议层问题。
 *
 * 调用时机：main.tsx 中 createRoot 之前调用 installAppDiagnostics()。
 */

import type { SDKMessage } from '@/lib/schemas/messages.js'
import {
  type ConsoleLevel,
  formatErrorLine,
  formatLogLine,
  recordLine,
} from '@/services/diagnostic-log.js'
import type { AppDiagnostics, ErrorReport } from '@/types/diagnostics.js'

// ─── 常量 ────────────────────────────────────────────────────────────────

const ERRORS_CAP = 1_000

// ─── 内部状态 ─────────────────────────────────────────────────────────────

const errors: ErrorReport[] = []

/**
 * 递归保护标志：reportError 内部调用 console.error 时，
 * 防止拦截器再次调用 reportError 导致无限递归。
 */
let _reporting = false

/**
 * Event Log 提供函数，由 registerEventLogProvider() 注册。
 * 延迟绑定避免循环依赖（chat-refs → chat-dispatch → ...）。
 */
let _eventLogProvider: (() => SDKMessage[]) | null = null

/** console hook 只安装一次；重复 installAppDiagnostics 不重复包裹。 */
let _consoleHooked = false

/** window 级错误监听只安装一次；重复 install（HMR / 测试）不重复挂载，避免同一事件被多次上报。 */
let _windowListenersInstalled = false

/** console hook 递归保护：hook 内部同步调用 console 时直接跳过。 */
let _inHook = false

/** console.debug 默认不落盘，仅在显式开启时记录。 */
let _captureDebug = false

/** 开启/关闭 console.debug 落盘（默认关闭）。 */
export function setCaptureDebug(enabled: boolean): void {
  _captureDebug = enabled
}

const CAPTURED_LEVELS: ConsoleLevel[] = ['debug', 'info', 'warn', 'error']

/**
 * 浏览器布局告警前缀：这类通知由 react-virtuoso 的 skipAnimationFrameInResizeObserver
 * 等测量行为产生，浏览器明确约定为良性，不作为应用错误上报。
 */
const BENIGN_BROWSER_ERROR_PREFIXES = [
  'ResizeObserver loop completed with undelivered notifications',
  'ResizeObserver loop limit exceeded',
]

function isBenignBrowserError(message: string | undefined): boolean {
  if (!message) return false
  return BENIGN_BROWSER_ERROR_PREFIXES.some((prefix) => message.startsWith(prefix))
}

// ─── Event Log 注册 ──────────────────────────────────────────────────────

/**
 * 注册 Event Log 数据源。在 chat 模块初始化时调用，
 * 将 refs.eventLog 桥接到诊断系统。
 *
 * @example
 * // 在 chat-store-lifecycle.ts init 完成后：
 * import { registerEventLogProvider } from '@/utils/app-diagnostics'
 * registerEventLogProvider(() => getChatRefs().eventLog)
 */
export function registerEventLogProvider(provider: () => SDKMessage[]): void {
  _eventLogProvider = provider
}

// ─── 核心 API ─────────────────────────────────────────────────────────────

/**
 * 统一错误上报入口。被 createRoot 回调、ErrorBoundary、
 * window.onerror、unhandledrejection 调用。
 */
export function reportError(
  type: ErrorReport['type'],
  error: unknown,
  componentStack?: string,
): void {
  if (_reporting) return
  _reporting = true
  try {
    const err = error instanceof Error ? error : new Error(String(error))
    const report: ErrorReport = {
      type,
      message: err.message,
      stack: err.stack,
      componentStack,
      timestamp: Date.now(),
    }
    errors.push(report)
    if (errors.length > ERRORS_CAP) {
      errors.splice(0, errors.length - ERRORS_CAP)
    }
    // console.error 已由 console hook 记录原始行，避免重复；其余来源补一行诊断日志。
    if (type !== 'console.error') {
      recordLine(formatErrorLine(type, err, componentStack))
    }
  } catch {
    // 防御性：序列化失败时静默吞掉，不影响应用运行
  } finally {
    _reporting = false
  }
}

/** 获取 Event Log。如果未注册 provider，返回空数组。 */
function getEventLog(): SDKMessage[] {
  return _eventLogProvider?.() ?? []
}

/** 把 console.error 的参数提取为 ErrorReport（保持既有行为）。 */
function reportConsoleError(args: unknown[]): void {
  const first = args[0]
  if (first instanceof Error) {
    reportError('console.error', first)
    return
  }
  const msg = args
    .map((a) => {
      if (typeof a === 'string') return a
      try {
        return JSON.stringify(a)
      } catch {
        return String(a)
      }
    })
    .join(' ')
  if (msg) reportError('console.error', new Error(msg))
}

/** console hook 的统一入口：写诊断行；error 额外进入错误缓冲。 */
function handleConsole(level: ConsoleLevel, args: unknown[]): void {
  if (_inHook) return
  _inHook = true
  try {
    if (level === 'debug' && !_captureDebug) return
    recordLine(formatLogLine(level, args))
    if (level === 'error') reportConsoleError(args)
  } finally {
    _inHook = false
  }
}

/**
 * 包裹 console.debug/info/warn/error。
 * 使用捕获的原始方法转发，保证控制台输出行为不变；
 * sink 内部使用模块加载时捕获的原始方法，不会再次进入 hook。
 */
function installConsoleHooks(): void {
  const originals: Record<ConsoleLevel, (...args: unknown[]) => void> = {
    debug: console.debug.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  }
  for (const level of CAPTURED_LEVELS) {
    console[level] = (...args: unknown[]) => {
      originals[level](...args)
      handleConsole(level, args)
    }
  }
}

// ─── 安装函数 ─────────────────────────────────────────────────────────────

/**
 * 安装全局错误捕获器并暴露 window.__APP_DIAGNOSTICS__。
 * 应在 main.tsx 中 createRoot 之前调用，仅调用一次。
 */
export function installAppDiagnostics(): void {
  if (typeof window === 'undefined') return
  if (window.__APP_DIAGNOSTICS__) return // 防止重复安装

  // 1. 拦截 console.debug/info/warn/error — 捕获 React 19 内部 console.error、第三方库错误
  if (!_consoleHooked) {
    _consoleHooked = true
    installConsoleHooks()
  }

  // 2/3. window 级错误监听只安装一次，重复 install 不重复挂载。
  if (!_windowListenersInstalled) {
    _windowListenersInstalled = true

    // window.onerror — 捕获事件处理器、setTimeout、第三方脚本等非 React 错误
    window.addEventListener('error', (event: ErrorEvent) => {
      // 良性浏览器布局告警不记录：不忽略会让高频告警顶掉 errors 缓冲里的真实错误。
      if (isBenignBrowserError(event.message)) return
      reportError('uncaught', event.error ?? new Error(event.message))
      // 不阻止默认行为，让浏览器继续处理
    })

    // unhandledrejection — 捕获未处理的 Promise rejection
    window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
      const reason = event.reason
      reportError('uncaught', reason instanceof Error ? reason : new Error(String(reason)))
    })
  }

  // 4. 暴露诊断接口到 window
  const diagnostics: AppDiagnostics = {
    errors,
    getErrors: () => [...errors],
    getEventLog,
    setCaptureDebug,
    clear: () => {
      errors.length = 0
    },
  }
  window.__APP_DIAGNOSTICS__ = diagnostics
}
