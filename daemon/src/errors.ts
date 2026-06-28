/**
 * Wire 协议 v4.2 错误码 — PascalCase 字符串化
 *
 * v4.2 改动:
 * - 删除 BufferTruncated：buffer 截断改为内部实现事实，通过 subscribe-response.result.firstAvailableSeq 暴露。
 * - SessionDead 语义收窄：仅用于 RPC 路径（sendPrompt/interrupt 等给已 dead session）；
 *   WS 路径下，session dead 通过 SessionTerminated{reason:'dead'} 事件 + SessionNotFound 控制帧应答处理。
 *
 * 详细映射见 docs/wire-protocol-v4.2.md。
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
  CallbackTimeout: 'CallbackTimeout',

  // 资源类
  AgentNotFound: 'AgentNotFound',
  AgentExists: 'AgentExists',
  ProjectNotFound: 'ProjectNotFound',
  ProjectExists: 'ProjectExists',
  RepoNotFound: 'RepoNotFound',
  RepoExists: 'RepoExists',
  TaskNotFound: 'TaskNotFound',
  TaskExists: 'TaskExists',
  CommentNotFound: 'CommentNotFound',
  CollectionNotFound: 'CollectionNotFound',
  CollectionExists: 'CollectionExists',
  StageNotFound: 'StageNotFound',
  StageExists: 'StageExists',
  SessionNotFound: 'SessionNotFound',
  SessionAlreadyOpened: 'SessionAlreadyOpened',
  SessionNotOpened: 'SessionNotOpened',
  SessionCompleted: 'SessionCompleted',
  SessionNotActive: 'SessionNotActive',
  SessionUpdateFailed: 'SessionUpdateFailed',
  QueryNotFound: 'QueryNotFound',
  CallbackNotFound: 'CallbackNotFound',
  StreamNotFound: 'StreamNotFound',
  InvalidFileType: 'InvalidFileType',

  // Provider
  ProviderNotFound: 'ProviderNotFound',
  ProviderExists: 'ProviderExists',
  ConfigNotFound: 'ConfigNotFound',
  ConfigInvalid: 'ConfigInvalid',

  // v4.1 长生命周期 Query
  TurnInProgress: 'TurnInProgress',
  SessionDead: 'SessionDead',

  // Session 状态
  SessionNotReady: 'SessionNotReady',

  // Task 操作
  TaskHasActiveSessions: 'TaskHasActiveSessions',

  // 权限
  PermissionDenied: 'PermissionDenied',
} as const

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode]

/** RPC 错误（v4 版）：code 为字符串，message 可读，data 可选 */
export class RpcError extends Error {
  constructor(
    public readonly code: ErrorCodeValue,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message)
    this.name = 'RpcError'
  }
}

/** ErrorCode → HTTP status 映射 */
export function errorCodeToHttpStatus(code: ErrorCodeValue): number {
  switch (code) {
    case 'ParseError':
    case 'InvalidRequest':
    case 'InvalidParams':
      return 400
    case 'MethodNotFound':
    case 'AgentNotFound':
    case 'ProjectNotFound':
    case 'RepoNotFound':
    case 'TaskNotFound':
    case 'CommentNotFound':
    case 'CollectionNotFound':
    case 'StageNotFound':
    case 'SessionNotFound':
    case 'QueryNotFound':
    case 'CallbackNotFound':
    case 'StreamNotFound':
    case 'ProviderNotFound':
      return 404
    case 'MethodNotAllowed':
      return 405
    case 'AgentExists':
    case 'ProjectExists':
    case 'RepoExists':
    case 'TaskExists':
    case 'SessionAlreadyOpened':
    case 'CollectionExists':
    case 'StageExists':
    case 'SessionCompleted':
    case 'SessionNotActive':
    case 'TurnInProgress':
    case 'ProviderExists':
      return 409
    case 'SessionNotOpened':
      return 400
    case 'SessionNotReady':
      return 400
    case 'TaskHasActiveSessions':
      return 409
    case 'InvalidFileType':
    case 'ConfigInvalid':
      return 400
    case 'ConfigNotFound':
      return 404
    case 'SessionDead':
      return 410
    case 'PayloadTooLarge':
      return 413
    case 'CallbackTimeout':
      return 504
    case 'PermissionDenied':
      return 403
    default:
      return 500
  }
}
