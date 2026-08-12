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

// ─── Messages (从 @anthropic-ai/claude-agent-sdk re-export) ──────────────────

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

// ─── Sessions (从 SDK re-export) ──────────────────────────────────────

export type {
  ElicitationRequest,
  ForkSessionResult,
  SDKSessionInfo,
  SessionMessage,
} from './sessions'

// ─── Agents ────────────────────────────────────────────────────────────

export type {
  AgentDefinition,
  AgentInfo,
  AgentResponse,
  CreateAgentParams,
  ModelInfo,
  UpdateAgentParams,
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

// ─── Stream Events ──────────────────────────────────────────────────

export type {
  SessionTerminatedError,
  SessionTerminatedReason,
  StreamEvent,
  StreamEventSDKMessage,
  StreamEventSessionTerminated,
} from './stream'
export {
  StreamEventSchema,
  StreamEventSDKMessageSchema,
  StreamEventSessionTerminatedSchema,
} from './stream'

// ─── Session Options (Wire*Options + ConnectionStatus) ───────────────

export type {
  ActiveSessionInfo,
  ConnectionStatus,
  WireForkSessionOptions,
  WireListSessionsOptions,
  WireSessionInfoOptions,
  WireSessionMessagesOptions,
  WireSessionMutationOptions,
} from './session-options'
export {
  ActiveSessionInfoSchema,
  WireForkSessionOptionsSchema,
  WireListSessionsOptionsSchema,
  WireSessionInfoOptionsSchema,
  WireSessionMessagesOptionsSchema,
  WireSessionMutationOptionsSchema,
} from './session-options'

// ─── Projects ──────────────────────────────────────────────────────────

export type {
  CreateProjectParams,
  ProjectResponse,
  UpdateProjectParams,
} from './projects'

// ─── Status ────────────────────────────────────────────────────────────

export type { StatusResponse } from './status'

// ─── Wire outbound (daemon 出参自校验 schema) ──────────────────────────

export {
  AckClosedSchema,
  AckDeletedSchema,
  AckOkSchema,
  AckPongSchema,
  AckReceivedSchema,
  AckRenamedSchema,
  AckTaggedSchema,
} from './wire-outbound/flags'
export type {
  AgentMemoryMutationStateOut,
  AgentMemoryOut,
  AgentMemoryStateOut,
  AgentMemoryViewOut,
} from './wire-outbound/memories'
export {
  AgentMemoryMutationStateSchema,
  AgentMemorySchema,
  AgentMemoryStateSchema,
  AgentMemoryViewSchema,
} from './wire-outbound/memories'
export { SessionMessagesEnvelopeSchema } from './wire-outbound/sessions'
export type {
  Pong,
  StreamEventEnvelope,
  SubscribedStatus,
  SubscribeResponse,
  SubscribeResult,
  UnsubscribeResponse,
  WsOutboundFrame,
  WsRpcError,
} from './wire-outbound/ws-stream'
export {
  PongSchema,
  StreamEventEnvelopeSchema,
  SubscribedStatusSchema,
  SubscribeResponseErrSchema,
  SubscribeResponseOkSchema,
  SubscribeResponseSchema,
  SubscribeResultSchema,
  UnsubscribeResponseErrSchema,
  UnsubscribeResponseOkSchema,
  UnsubscribeResponseSchema,
  WsOutboundFrameSchema,
  WsRpcErrorSchema,
} from './wire-outbound/ws-stream'
