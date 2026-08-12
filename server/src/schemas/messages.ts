/**
 * SDK Message 类型 — 从 @anthropic-ai/claude-agent-sdk 直接 re-export
 *
 * 不再手工维护 zod schema，所有类型来自 SDK 官方定义。
 * 消费者通过 daemon-sdk 拿到这些类型，无需直接依赖 claude-agent-sdk。
 */

export type {
  // API
  SDKAPIRetryMessage,
  // Assistant
  SDKAssistantMessage,
  SDKAssistantMessageError,
  // Auth
  SDKAuthStatusMessage,
  // Compact
  SDKCompactBoundaryMessage,
  // Elicitation
  SDKElicitationCompleteMessage,
  // Files
  SDKFilesPersistedEvent,
  SDKHookProgressMessage,
  SDKHookResponseMessage,
  // Hooks
  SDKHookStartedMessage,
  // Local command output
  SDKLocalCommandOutputMessage,
  // Memory
  SDKMemoryRecallMessage,
  // Union type
  SDKMessage,
  // Mirror error
  SDKMirrorErrorMessage,
  // Notification
  SDKNotificationMessage,
  // Partial (streaming)
  SDKPartialAssistantMessage,
  // Permission
  SDKPermissionDeniedMessage,
  // Plugin
  SDKPluginInstallMessage,
  // Prompt suggestion
  SDKPromptSuggestionMessage,
  // Rate limit
  SDKRateLimitEvent,
  SDKResultError,
  SDKResultMessage,
  // Result
  SDKResultSuccess,
  // Session state
  SDKSessionStateChangedMessage,
  // Status
  SDKStatusMessage,
  // System
  SDKSystemMessage,
  // Task
  SDKTaskNotificationMessage,
  SDKTaskProgressMessage,
  SDKTaskStartedMessage,
  SDKTaskUpdatedMessage,
  // Tool progress
  SDKToolProgressMessage,
  // Tool use summary
  SDKToolUseSummaryMessage,
  // User
  SDKUserMessage,
  SDKUserMessageReplay,
} from '@anthropic-ai/claude-agent-sdk'
