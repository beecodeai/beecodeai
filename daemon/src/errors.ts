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
