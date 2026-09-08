/**
 * SDK 统一错误体系
 *
 * 与 daemon wire protocol v4.2 对齐：
 * - 错误码为 PascalCase 字符串
 * - HTTP 状态码作为传输层粗分类
 * - 业务逻辑通过 code 字符串判断
 */

// ─── 错误码常量（与 daemon v4.2 协议对齐）──────────────────────────────

export const ErrorCode = {
  // 传输层
  NetworkError: 'NetworkError',
  Timeout: 'Timeout',
  // 客户端错误
  ParseError: 'ParseError',
  InvalidRequest: 'InvalidRequest',
  InvalidParams: 'InvalidParams',
  MethodNotFound: 'MethodNotFound',
  MethodNotAllowed: 'MethodNotAllowed',
  PayloadTooLarge: 'PayloadTooLarge',
  // 资源类
  AgentNotFound: 'AgentNotFound',
  AgentExists: 'AgentExists',
  ProviderNotFound: 'ProviderNotFound',
  ProviderExists: 'ProviderExists',
  ProjectNotFound: 'ProjectNotFound',
  ProjectExists: 'ProjectExists',
  SessionNotFound: 'SessionNotFound',
  SessionCompleted: 'SessionCompleted',
  TaskClosed: 'TaskClosed',
  MentionQueryNotSupported: 'MentionQueryNotSupported',
  CallbackNotFound: 'CallbackNotFound',
  CallbackTimeout: 'CallbackTimeout',
  // session 生命周期（HTTP RPC 路径仍用；WS 路径用 SessionTerminated 事件）
  TurnInProgress: 'TurnInProgress',
  SessionDead: 'SessionDead',
  // 服务端错误
  InternalError: 'InternalError',
} as const

export type SdkErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode]

// ─── 统一错误类 ────────────────────────────────────────────────────────

export class SdkError extends Error {
  readonly code: string
  readonly status: number
  readonly data?: unknown

  constructor(message: string, status: number, code: string, data?: unknown) {
    super(message)
    this.name = 'SdkError'
    this.code = code
    this.status = status
    this.data = data
  }
}

// ─── 判断函数 ──────────────────────────────────────────────────────────

export function isSdkError(e: unknown): e is SdkError {
  return e instanceof SdkError
}

export function isHumanSessionInvalidationCode(code: string): boolean {
  return code === 'HumanSessionInvalid' || code === 'AccountDisabled'
}

export function isNetworkError(e: unknown): boolean {
  return e instanceof SdkError && (e.status === 0 || e.code === ErrorCode.NetworkError)
}

export function isNotFoundError(e: unknown): boolean {
  return e instanceof SdkError && e.status === 404
}

export function isConflictError(e: unknown): boolean {
  return e instanceof SdkError && e.status === 409
}

export function isTimeoutError(e: unknown): boolean {
  return (
    e instanceof SdkError && (e.code === ErrorCode.Timeout || e.status === 408 || e.status === 504)
  )
}

export function isInvalidParams(e: unknown): boolean {
  return e instanceof SdkError && e.code === ErrorCode.InvalidParams
}

export function isTurnInProgress(e: unknown): boolean {
  return e instanceof SdkError && e.code === ErrorCode.TurnInProgress
}

export function isSessionDead(e: unknown): boolean {
  return e instanceof SdkError && e.code === ErrorCode.SessionDead
}
