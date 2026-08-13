/**
 * schemas/ — 统一重导出所有 zod schema + z.infer<> 类型
 */

// ─── Options (子类型 + SdkOptionsSchema) ──────────────────────────────

export type {
  EffortLevel,
  Options,
  OutputFormat,
  SettingSource,
  SystemPromptPreset,
  ThinkingConfig,
} from './sdk-options'
export {
  EffortLevelSchema,
  OutputFormatSchema,
  SdkOptionsSchema,
  SettingSourceSchema,
  SystemPromptPresetSchema,
  ThinkingAdaptiveSchema,
  ThinkingConfigSchema,
  ThinkingDisabledSchema,
  ThinkingEnabledSchema,
} from './sdk-options'

// ─── Messages (32 种子类型) ────────────────────────────────────────────

export type {
  SDKAPIRetryMessage,
  SDKAssistantMessage,
  SDKAuthStatusMessage,
  SDKCompactBoundaryMessage,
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
  SDKUserMessageReplay,
} from './messages'
export {
  SDKAPIRetryMessageSchema,
  SDKAssistantMessageSchema,
  SDKAuthStatusMessageSchema,
  SDKCompactBoundaryMessageSchema,
  SDKElicitationCompleteMessageSchema,
  SDKFilesPersistedEventSchema,
  SDKHookProgressMessageSchema,
  SDKHookResponseMessageSchema,
  SDKHookStartedMessageSchema,
  SDKLocalCommandOutputMessageSchema,
  SDKMemoryRecallMessageSchema,
  SDKMessageSchema,
  SDKMirrorErrorMessageSchema,
  SDKNotificationMessageSchema,
  SDKPartialAssistantMessageSchema,
  SDKPermissionDeniedMessageSchema,
  SDKPluginInstallMessageSchema,
  SDKPromptSuggestionMessageSchema,
  SDKRateLimitEventSchema,
  SDKResultErrorSchema,
  SDKResultMessageSchema,
  SDKResultSuccessSchema,
  SDKSessionStateChangedMessageSchema,
  SDKStatusMessageSchema,
  SDKSystemMessageSchema,
  SDKTaskNotificationMessageSchema,
  SDKTaskProgressMessageSchema,
  SDKTaskStartedMessageSchema,
  SDKTaskUpdatedMessageSchema,
  SDKToolProgressMessageSchema,
  SDKToolUseSummaryMessageSchema,
  SDKUserMessageSchema,
} from './messages'

// ─── Sessions (纯数据) ─────────────────────────────────────────────────

export type {
  ElicitationRequest,
  SessionMessage,
  SessionRow,
} from './sessions'
export {
  ElicitationRequestSchema,
  SessionMessageSchema,
  SessionRowSchema,
} from './sessions'

// ─── Agents ────────────────────────────────────────────────────────────

export type {
  AgentDefinition,
  AgentInfo,
  ModelInfo,
} from './agents'
export {
  AgentDefinitionSchema,
  AgentInfoSchema,
  ModelInfoSchema,
} from './agents'

// ─── Permissions ───────────────────────────────────────────────────────

export type {
  PermissionBehavior,
  PermissionDecisionClassification,
  PermissionMode,
  PermissionResult,
  PermissionRuleValue,
  PermissionUpdate,
  PermissionUpdateDestination,
} from './permissions'
export {
  PermissionBehaviorSchema,
  PermissionDecisionClassificationSchema,
  PermissionModeSchema,
  PermissionResultSchema,
  PermissionRuleValueSchema,
  PermissionUpdateDestinationSchema,
  PermissionUpdateSchema,
} from './permissions'

// ─── MCP ───────────────────────────────────────────────────────────────

export type {
  McpServerConfig,
  McpServerStatus,
} from './mcp'
export {
  McpServerConfigSchema,
  McpServerStatusSchema,
} from './mcp'

// ─── Tools ─────────────────────────────────────────────────────────────

export type {
  SlashCommand,
  TaskBudget,
  ToolConfig,
} from './tools'
export {
  SlashCommandSchema,
  TaskBudgetSchema,
  ToolConfigSchema,
} from './tools'

// ─── Plugins ───────────────────────────────────────────────────────────

export type { SdkPluginConfig } from './plugins'
export { SdkPluginConfigSchema } from './plugins'

// ─── Beta ──────────────────────────────────────────────────────────────

export type { SdkBeta } from './beta'
export { SdkBetaSchema } from './beta'

// ─── Account ───────────────────────────────────────────────────────────

export type { AccountInfo } from './account'
export { AccountInfoSchema } from './account'

// ─── Control ───────────────────────────────────────────────────────────

export type {
  RewindFilesResult,
  SDKControlGetContextUsageResponse,
  SDKControlInitializeResponse,
  SDKControlReadFileResponse,
  SDKControlReloadPluginsResponse,
} from './control'
export {
  RewindFilesResultSchema,
  SDKControlGetContextUsageResponseSchema,
  SDKControlInitializeResponseSchema,
  SDKControlReadFileResponseSchema,
  SDKControlReloadPluginsResponseSchema,
} from './control'

// ─── Anthropic Stream Events ────────────────────────────────────────

export type { BetaRawMessageStreamEvent } from './anthropic-stream'
export { BetaRawMessageStreamEventSchema } from './anthropic-stream'

// ─── Stream Events ──────────────────────────────────────────────────

export type {
  SessionRelayEvent,
  StreamEvent,
  StreamEventSDKMessage,
  StreamEventSessionTerminated,
} from './stream'
export { SessionRelayEventSchema } from './stream'

// ─── Global Events (v4.3 三类事件模型) ──────────────────────────────

export type {
  GlobalStreamEvent,
  SessionCreatedGlobalEvent,
  SessionUpdatedGlobalEvent,
  TaskCreatedGlobalEvent,
} from './global-events'

// ─── ConnectionStatus ────────────────────────────────────────────────

export type { ConnectionStatus } from './session-options'

// ─── REST API Types ──────────────────────────────────────────────────

export type {
  AgentResponse,
  CreateAgentParams,
  GitBranch,
  GitChange,
  GitStatusResult,
  UpdateAgentParams,
} from './agents-rest'
export type {
  CollectionResponse,
  CreateCollectionParams,
  UpdateCollectionParams,
} from './collections-rest'
export type {
  CommentResponse,
  CreateCommentParams,
} from './comments-rest'
export type {
  AgentMemoryMaintainer,
  AgentMemoryMutationState,
  AgentMemoryResponse,
  AgentMemoryState,
  AgentMemoryStatus,
  AgentMemoryView,
} from './memories-rest'
export type {
  CreateRepoParams,
  RepoListResponse,
  RepoResponse,
  UpdateRepoParams,
} from './repos-rest'
export type {
  RuntimeListModelsResponse,
  RuntimeModelInfo,
} from './runtime-rest'
export type {
  CreateStageParams,
  DeleteStageParams,
  StageResponse,
  UpdateStageParams,
} from './stage-rest'
export type { StatusResponse } from './status'
export type {
  CreateTaskParams,
  TaskResponse,
  UpdateTaskParams,
} from './tasks-rest'
