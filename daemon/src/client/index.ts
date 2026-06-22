/**
 * daemon-sdk — 公共入口
 *
 * 提供 createClient(config) → SdkClient 实例。
 * 零 SDK 依赖，所有类型从 daemon-spec 导入。
 */

// StreamEvent 类型
// 重导出 schemas 类型（消费者便利导入）
export type {
  AccountInfo,
  AgentDefinition,
  AgentInfo,
  ConnectionStatus,
  EffortLevel,
  ElicitationRequest,
  ForkSessionResult,
  McpServerConfig,
  McpServerStatus,
  ModelInfo,
  Options,
  OutputFormat,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  RewindFilesResult,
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
  SDKSessionInfo,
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
  SdkPluginConfig,
  SessionMessage,
  SlashCommand,
  StreamEvent,
  ThinkingConfig,
} from '../schemas/index'
// 错误类型
export { SdkTransportError } from './errors'
export { HttpTransportError } from './http-transport'
// 日志
export type { Logger } from './logger'
// 类型别名（兼容旧代码）
export type { SdkClientConfig, SdkClientImpl as SdkClient } from './sdk-client'
// 工厂函数
// 实现类
export { createClient, SdkClientImpl } from './sdk-client'
export type { SdkQuery as RemoteQuery } from './sdk-query'
export { SdkQuery } from './sdk-query'

// ─── Daemon 扩展类型 ─────────────────────────────────────────────────

/** Daemon 的 Provider 配置响应 */
export interface ProvidersConfigResponse {
  providers: Record<string, { env: Record<string, string> }>
  currentProvider: string | null
  settingsEnv: Record<string, string>
}

// ─── 实体 CRUD wire 类型 (Agent, Project, Status) ─────────────────────

export type {
  AgentResponse,
  CreateAgentParams,
  CreateProjectParams,
  ProjectResponse,
  StatusResponse,
  UpdateAgentParams,
  UpdateProjectParams,
} from '../schemas/index'
