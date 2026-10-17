/**
 * Wire 协议 v4.2 错误码 — PascalCase 字符串化
 *
 * daemon 只保留本机执行层实际会产生/透传的错误码。Task 流程与成员/职责等业务校验的
 * 归属是 Server（见任务 44110）：daemon 不再保留重复业务校验产生的码。
 *
 * HTTP/SSE transport maps these stable RPC codes to status-specific responses.
 */

/** 通用错误 */
export const ErrorCode = {
  // 通用
  ParseError: 'ParseError',
  InvalidRequest: 'InvalidRequest',
  InvalidParams: 'InvalidParams',
  MethodNotFound: 'MethodNotFound',
  MethodNotAllowed: 'MethodNotAllowed',
  PayloadTooLarge: 'PayloadTooLarge',
  InternalError: 'InternalError',
  MessageProjectionFailed: 'MessageProjectionFailed',

  // 资源/执行态
  SessionNotFound: 'SessionNotFound',
  MessageStoreNotFound: 'MessageStoreNotFound',
  OutcomeUnknown: 'OutcomeUnknown',
  SessionUnavailable: 'SessionUnavailable',
  SessionNotReady: 'SessionNotReady',
  RuntimeInterruptFailed: 'RuntimeInterruptFailed',
  DaemonInstanceSuperseded: 'DaemonInstanceSuperseded',
  UsageGenerationInProgress: 'UsageGenerationInProgress',
  ToolUnsupported: 'ToolUnsupported',
  WorkfileUnavailable: 'WorkfileUnavailable',
  TaskCleanupFailed: 'TaskCleanupFailed',
  RepoUseFailed: 'RepoUseFailed',

  // Pull requests
  UnsupportedPullRequestPlatform: 'UnsupportedPullRequestPlatform',
  PullRequestViewFailed: 'PullRequestViewFailed',
  PullRequestMergeFailed: 'PullRequestMergeFailed',
  PullRequestCreateFailed: 'PullRequestCreateFailed',
  PullRequestListFailed: 'PullRequestListFailed',
  PullRequestFilterUnsupported: 'PullRequestFilterUnsupported',

  // 权限
  PermissionDenied: 'PermissionDenied',
  CredentialMissing: 'CredentialMissing',
  CredentialMalformed: 'CredentialMalformed',
  CredentialAudienceMismatch: 'CredentialAudienceMismatch',
  ComputerTokenInvalid: 'ComputerTokenInvalid',
  ComputerIdentityMismatch: 'ComputerIdentityMismatch',
  DaemonInstanceMismatch: 'DaemonInstanceMismatch',
} as const

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode]

/** RPC 错误（v4 版）：code 为字符串，message 可读，data 可选 */
export class RpcError extends Error {
  constructor(
    public readonly code: ErrorCodeValue | (string & {}),
    message: string,
    public readonly data?: unknown,
  ) {
    super(message)
    this.name = 'RpcError'
  }
}

/** ErrorCode → HTTP status 映射 */
const ERROR_CODE_TO_HTTP_STATUS: Record<ErrorCodeValue, number> = {
  ParseError: 400,
  InvalidRequest: 400,
  InvalidParams: 400,
  MethodNotFound: 404,
  MethodNotAllowed: 405,
  PayloadTooLarge: 413,
  InternalError: 500,
  MessageProjectionFailed: 500,
  SessionNotFound: 404,
  MessageStoreNotFound: 404,
  OutcomeUnknown: 504,
  SessionUnavailable: 409,
  SessionNotReady: 400,
  RuntimeInterruptFailed: 500,
  DaemonInstanceSuperseded: 409,
  UsageGenerationInProgress: 409,
  ToolUnsupported: 400,
  WorkfileUnavailable: 404,
  TaskCleanupFailed: 500,
  RepoUseFailed: 500,
  UnsupportedPullRequestPlatform: 400,
  PullRequestViewFailed: 500,
  PullRequestMergeFailed: 500,
  PullRequestCreateFailed: 400,
  PullRequestListFailed: 500,
  PullRequestFilterUnsupported: 400,
  PermissionDenied: 403,
  CredentialMissing: 401,
  CredentialMalformed: 400,
  CredentialAudienceMismatch: 403,
  ComputerTokenInvalid: 401,
  ComputerIdentityMismatch: 403,
  DaemonInstanceMismatch: 409,
}

export function errorCodeToHttpStatus(code: string): number {
  return ERROR_CODE_TO_HTTP_STATUS[code as ErrorCodeValue] ?? 500
}
