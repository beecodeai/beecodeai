/**
 * daemon-sdk — 公共入口
 *
 * v4 模块化 SDK：createClient(config) → SdkClient
 */

// ─── v4.2 SDK ──────────────────────────────────────────────────────────

export type { SdkClientConfig } from './client.js'
export { createClient, SdkClient } from './client.js'

// ─── 模块类型 ──────────────────────────────────────────────────────────

export type { AgentModule, SelfTestResult } from './modules/agent.js'
export type { AuditModule } from './modules/audit.js'
export type { CodeBuddyModule } from './modules/codebuddy.js'
export type { CommentModule } from './modules/comment.js'
export type { MemoryModule } from './modules/memory.js'
export type {
  ModelPerformanceModule,
  PerformanceGroup,
  PerformanceList,
  PerformanceRecord,
  PerformanceSummary,
} from './modules/model-performance.js'
export type { ModelProviderModule } from './modules/provider.js'
export type { PullRequestModule } from './modules/pull-request.js'
export type { RepoModule } from './modules/repo.js'
export type { RuntimeModule } from './modules/runtime.js'
export type { SearchModule } from './modules/search.js'
export type { SessionModule } from './modules/session.js'
export type {
  TaskAgentChange,
  TaskModule,
} from './modules/task.js'
export type { UsageModule, UsageReport } from './modules/usage.js'

// ─── 错误类型 ──────────────────────────────────────────────────────────

export { errorText } from './error-text.js'
export type { SdkErrorCode } from './errors.js'
export {
  ErrorCode,
  isInvalidParams,
  isNetworkError,
  isSdkError,
  isSessionDead,
  isTimeoutError,
  isTurnInProgress,
  SdkError,
} from './errors.js'

// ─── StreamEvent 类型 ─────────────────────────────────────────────────

export type { StreamEvent } from '../schemas/index.js'

// ─── 日志 ──────────────────────────────────────────────────────────────

export type { Logger } from './logger.js'

// ─── Schemas 类型重导出 ───────────────────────────────────────────────

export type {
  AccountInfo,
  AgentDefinition,
  AgentInfo,
  AgentModelOptions,
  AgentResponse,
  BuiltinModels,
  CodeBuddyAuthEnvironment,
  CodeBuddyAuthStartResult,
  CodeBuddyAuthStatus,
  CodeBuddyAuthStatusResult,
  CommentResponse,
  ConnectionStatus,
  CreateAgentParams,
  CreateCommentParams,
  CreateRepoParams,
  CreateTaskParams,
  EffortLevel,
  ElicitationRequest,
  McpServerConfig,
  McpServerStatus,
  ModelInfo,
  Options,
  OutputFormat,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  RepoListResponse,
  RepoResponse,
  RewindFilesResult,
  RuntimeModelInfo,
  SDKAPIRetryMessage,
  SDKAssistantMessage,
  SDKAuthStatusMessage,
  SDKCompactBoundaryMessage,
  SDKControlGetContextUsageResponse,
  SDKControlInitializeResponse,
  SDKControlReadFileResponse,
  SDKControlReloadPluginsResponse,
  SDKElicitationCompleteMessage,
  SDKFilesPersistedEvent,
  SDKHookProgressMessage,
  SDKHookResponseMessage,
  SDKHookStartedMessage,
  SDKLocalCommandOutputMessage,
  SDKMemoryRecallMessage,
  SDKMessage,
  SDKMirrorErrorMessage,
  SDKNotificationMessage,
  SDKPartialAssistantMessage,
  SDKPermissionDeniedMessage,
  SDKPluginInstallMessage,
  SDKPromptSuggestionMessage,
  SDKRateLimitEvent,
  SDKResultError,
  SDKResultMessage,
  SDKResultSuccess,
  SDKSessionStateChangedMessage,
  SDKStatusMessage,
  SDKSystemMessage,
  SDKTaskNotificationMessage,
  SDKTaskProgressMessage,
  SDKTaskStartedMessage,
  SDKTaskUpdatedMessage,
  SDKToolProgressMessage,
  SDKToolUseSummaryMessage,
  SDKUserMessage,
  SdkPluginConfig,
  SearchRebuildOperation,
  SearchRebuildPhase,
  SearchRebuildStatus,
  SearchState,
  SearchStatusResponse,
  SessionMessage,
  SlashCommand,
  TaskResponse,
  TaskSearchItem,
  TaskSearchRequest,
  TaskSearchResponse,
  ThinkingConfig,
  UpdateAgentParams,
  UpdateRepoParams,
  UpdateTaskParams,
} from '../schemas/index.js'
export type {
  MemoryChild,
  MemoryEntry,
  MemoryEntryLite,
  MemoryGetResult,
  MemoryKind,
  MemoryListParams,
  MemoryListResult,
  MemoryParent,
  MemoryScope,
  MemorySource,
  MemoryStatus,
} from '../schemas/memories-api.js'
export type { PullRequestMergeResult, PullRequestSnapshot } from '../schemas/pull-request.js'
