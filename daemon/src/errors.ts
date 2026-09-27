/**
 * Wire 协议 v4.2 错误码 — PascalCase 字符串化
 *
 * v4.2 改动:
 * - 删除 BufferTruncated：buffer 截断改为内部实现事实，通过 subscribe-response.result.firstAvailableSeq 暴露。
 * - SessionDead 语义收窄：仅用于 RPC 路径（sendPrompt/interrupt 等给已 dead session）；
 *   WS 路径下，session dead 通过 SessionTerminated{reason:'dead'} 事件 + SessionNotFound 控制帧应答处理。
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
  CredentialNotFound: 'CredentialNotFound',
  CredentialExists: 'CredentialExists',
  SessionNotFound: 'SessionNotFound',
  MessageStoreNotFound: 'MessageStoreNotFound',
  OutcomeUnknown: 'OutcomeUnknown',
  SessionUnavailable: 'SessionUnavailable',
  SessionAlreadyOpened: 'SessionAlreadyOpened',
  SessionNotOpened: 'SessionNotOpened',
  SessionCompleted: 'SessionCompleted',
  SessionNotActive: 'SessionNotActive',
  SessionUpdateFailed: 'SessionUpdateFailed',
  RuntimeInterruptFailed: 'RuntimeInterruptFailed',
  DaemonInstanceSuperseded: 'DaemonInstanceSuperseded',
  DaemonRegistrationConflict: 'DaemonRegistrationConflict',
  UsageGenerationInProgress: 'UsageGenerationInProgress',
  ToolBusy: 'ToolBusy',
  ToolUnsupported: 'ToolUnsupported',
  QueryNotFound: 'QueryNotFound',
  CallbackNotFound: 'CallbackNotFound',
  StreamNotFound: 'StreamNotFound',
  InvalidFileType: 'InvalidFileType',
  WorkfileUnavailable: 'WorkfileUnavailable',
  TaskCleanupFailed: 'TaskCleanupFailed',

  // Provider
  ProviderNotFound: 'ProviderNotFound',
  ProviderExists: 'ProviderExists',

  // v4.1 长生命周期 Query
  TurnInProgress: 'TurnInProgress',
  SessionDead: 'SessionDead',

  // Session 状态
  SessionNotReady: 'SessionNotReady',

  // Task 操作
  TaskHasActiveSessions: 'TaskHasActiveSessions',
  TaskClosed: 'TaskClosed',
  MixedAgentUpdateFormat: 'MixedAgentUpdateFormat',
  ConflictingAgentChange: 'ConflictingAgentChange',
  RoleHandoffRequired: 'RoleHandoffRequired',
  RoleTargetNotMember: 'RoleTargetNotMember',
  InvalidRoleAssignment: 'InvalidRoleAssignment',
  AgentPaused: 'AgentPaused',
  MentionQueryNotSupported: 'MentionQueryNotSupported',
  WorkflowContentRequired: 'WorkflowContentRequired',
  WorkflowInvalidTransition: 'WorkflowInvalidTransition',
  WorkflowPermissionDenied: 'WorkflowPermissionDenied',
  WorkflowRoleMissing: 'WorkflowRoleMissing',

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
  AgentNotFound: 404,
  ProjectNotFound: 404,
  RepoNotFound: 404,
  TaskNotFound: 404,
  CommentNotFound: 404,
  CollectionNotFound: 404,
  StageNotFound: 404,
  CredentialNotFound: 404,
  SessionNotFound: 404,
  MessageStoreNotFound: 404,
  OutcomeUnknown: 504,
  SessionUnavailable: 409,
  QueryNotFound: 404,
  CallbackNotFound: 404,
  StreamNotFound: 404,
  ProviderNotFound: 404,
  MethodNotAllowed: 405,
  AgentExists: 409,
  ProjectExists: 409,
  RepoExists: 409,
  TaskExists: 409,
  SessionAlreadyOpened: 409,
  CollectionExists: 409,
  StageExists: 409,
  CredentialExists: 409,
  SessionCompleted: 409,
  SessionNotActive: 409,
  TurnInProgress: 409,
  ProviderExists: 409,
  SessionNotOpened: 400,
  SessionNotReady: 400,
  TaskHasActiveSessions: 409,
  TaskClosed: 409,
  MixedAgentUpdateFormat: 400,
  ConflictingAgentChange: 400,
  RoleHandoffRequired: 409,
  RoleTargetNotMember: 400,
  InvalidRoleAssignment: 400,
  AgentPaused: 409,
  MentionQueryNotSupported: 400,
  WorkflowContentRequired: 400,
  WorkflowInvalidTransition: 409,
  WorkflowPermissionDenied: 403,
  WorkflowRoleMissing: 409,
  UnsupportedPullRequestPlatform: 400,
  PullRequestViewFailed: 500,
  PullRequestMergeFailed: 500,
  PullRequestCreateFailed: 400,
  PullRequestListFailed: 500,
  PullRequestFilterUnsupported: 400,
  InvalidFileType: 400,
  WorkfileUnavailable: 404,
  TaskCleanupFailed: 500,
  SessionDead: 410,
  PayloadTooLarge: 413,
  CallbackTimeout: 504,
  PermissionDenied: 403,
  CredentialMissing: 401,
  CredentialMalformed: 400,
  CredentialAudienceMismatch: 403,
  ComputerTokenInvalid: 401,
  ComputerIdentityMismatch: 403,
  DaemonInstanceMismatch: 409,
  SessionUpdateFailed: 500,
  RuntimeInterruptFailed: 500,
  DaemonInstanceSuperseded: 409,
  DaemonRegistrationConflict: 409,
  UsageGenerationInProgress: 409,
  ToolBusy: 409,
  ToolUnsupported: 400,
  InternalError: 500,
  MessageProjectionFailed: 500,
}

export function errorCodeToHttpStatus(code: string): number {
  return ERROR_CODE_TO_HTTP_STATUS[code as ErrorCodeValue] ?? 500
}
