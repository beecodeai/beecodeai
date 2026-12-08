/**
 * Wire 协议 v4.2 错误码 — PascalCase 字符串化
 *
 * daemon 只保留本机执行层实际会产生/透传的错误码。Task 流程与成员/职责等业务校验的
 * 归属是 Server（见任务 44110）：daemon 不再保留重复业务校验产生的码。
 *
 * HTTP/SSE transport maps these stable RPC codes to status-specific responses.
 */

import { ZodError } from 'zod'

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
  /** 出站数据不符合 wire 协议（电脑端产出的数据异常，不是 Server 故障） */
  InvalidDaemonResponse: 'InvalidDaemonResponse',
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
  /** 大文件上传（任务 45208）：文件不存在 / 名字冲突 / 偏移不一致 / 空间不足 / 写盘失败 */
  ObjectNotFound: 'ObjectNotFound',
  UploadNameConflict: 'UploadNameConflict',
  UploadOffsetMismatch: 'UploadOffsetMismatch',
  InsufficientStorage: 'InsufficientStorage',
  StorageWriteFailed: 'StorageWriteFailed',
  TaskCleanupFailed: 'TaskCleanupFailed',
  RepoUseFailed: 'RepoUseFailed',

  // Pull requests
  UnsupportedPullRequestPlatform: 'UnsupportedPullRequestPlatform',
  PullRequestViewFailed: 'PullRequestViewFailed',
  PullRequestMergeFailed: 'PullRequestMergeFailed',
  PullRequestCreateFailed: 'PullRequestCreateFailed',
  PullRequestListFailed: 'PullRequestListFailed',
  /** 平台明确回答"变更不存在"（HTTP 404 / 平台报错）：不是电脑端故障，也不再是服务器错误 */
  PullRequestNotFound: 'PullRequestNotFound',
  /** 平台明确回答"仓库不存在或不可见"（pr list / pr create 的 404） */
  RepoNotFound: 'RepoNotFound',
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
  InvalidDaemonResponse: 502,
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
  ObjectNotFound: 404,
  UploadNameConflict: 409,
  UploadOffsetMismatch: 409,
  InsufficientStorage: 507,
  StorageWriteFailed: 500,
  TaskCleanupFailed: 500,
  RepoUseFailed: 500,
  UnsupportedPullRequestPlatform: 400,
  PullRequestViewFailed: 500,
  PullRequestMergeFailed: 500,
  PullRequestCreateFailed: 400,
  PullRequestListFailed: 500,
  PullRequestNotFound: 404,
  RepoNotFound: 404,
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

/**
 * handler 抛出非 RpcError 时的唯一归类入口。
 *
 * 出站 schema 校验失败说明电脑端产出的数据与协议不符：这是电脑端数据异常，
 * 不是 Server 故障，也不该让用户按"服务器内部错误"重试；给稳定的
 * InvalidDaemonResponse(502)，让界面提示升级电脑端、让管理员拿到可定位的码。
 * 内部超时（DOMException: TimeoutError）不是"服务器内部错误"：操作可能已经执行，
 * 只是结果未知，归 OutcomeUnknown(504) 让调用方按"结果未知"处理。
 * 其余异常才是真正未预期，保持 InternalError(500)。
 */
export function classifyHandlerError(error: unknown): RpcError {
  if (error instanceof ZodError) {
    return new RpcError(
      'InvalidDaemonResponse',
      '电脑端返回的数据异常，请升级电脑端后重试；仍然失败请联系管理员',
    )
  }
  // 不看构造器：AbortSignal.timeout 给 DOMException，其他库也可能自定义同名的 TimeoutError。
  if ((error as { name?: unknown } | null)?.name === 'TimeoutError')
    return new RpcError('OutcomeUnknown', '操作超时，结果未知')
  return new RpcError('InternalError', 'Internal error')
}
