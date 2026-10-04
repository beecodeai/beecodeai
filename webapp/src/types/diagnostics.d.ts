/**
 * Window 全局扩展 — 诊断系统暴露给 DevTools / Playwright 的数据接口。
 *
 * 仅在 installAppDiagnostics() 调用后生效。
 */

import type { SDKMessage } from '@/lib/schemas/messages.js'

/** 单条错误报告 */
export interface ErrorReport {
  /** 错误来源 */
  type: 'caught' | 'uncaught' | 'recovery' | 'error-boundary' | 'console.error'
  /** 错误消息 */
  message: string
  /** JS 调用栈 */
  stack?: string
  /** React 组件栈（来自 errorInfo.componentStack） */
  componentStack?: string
  /** 毫秒时间戳 */
  timestamp: number
}

/** 应用诊断数据接口 */
export interface AppDiagnostics {
  /** 错误缓冲（FIFO，cap 1000） */
  errors: ErrorReport[]
  /** 获取当前错误列表的副本 */
  getErrors(): ErrorReport[]
  /** 获取全部 Event Log（桥接到 refs.eventLog） */
  getEventLog(): SDKMessage[]
  /** 开启/关闭 console.debug 落盘（默认关闭） */
  setCaptureDebug(enabled: boolean): void
  /** 清空错误缓冲 */
  clear(): void
}

declare global {
  interface Window {
    /** 应用诊断数据 — DevTools / Playwright 通过此变量读取错误和事件日志 */
    __APP_DIAGNOSTICS__?: AppDiagnostics
  }
}
