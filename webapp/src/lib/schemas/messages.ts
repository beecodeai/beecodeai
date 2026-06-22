/**
 * SDKMessage zod schema — 29 种子类型的 discriminatedUnion
 *
 * 注意：所有消息类型中 uuid 和 session_id 来自 SDK，但其类型在 SDK 中为 import('crypto').UUID 和 string。
 * 由于 UUID 类型在运行时就是 string，schema 中用 z.string() 表示。
 */

import { z } from 'zod'
import { BetaRawMessageStreamEventSchema } from './anthropic-stream'

// ─── 辅助类型 ────────────────────────────────────────────────────────────

const UUIDSchema = z.string().describe('UUID string')

const ApiKeySourceSchema = z.enum(['user', 'project', 'org', 'temporary', 'oauth'])

const FastModeStateSchema = z.enum(['off', 'cooldown', 'on'])

const SDKStatusSchema = z.enum(['compacting', 'requesting']).nullable()

const SDKMessageOriginSchema = z.union([
  z.object({ kind: z.literal('human') }),
  z.object({
    kind: z.literal('channel'),
    server: z.string(),
  }),
  z.object({
    kind: z.literal('peer'),
    from: z.string(),
    name: z.string().optional(),
  }),
  z.object({ kind: z.literal('task-notification') }),
  z.object({ kind: z.literal('coordinator') }),
])

const SDKAssistantMessageErrorSchema = z.enum([
  'authentication_failed',
  'oauth_org_not_allowed',
  'billing_error',
  'rate_limit',
  'invalid_request',
  'server_error',
  'unknown',
  'max_output_tokens',
])

const SDKPermissionDenialSchema = z.object({
  tool_name: z.string(),
  tool_use_id: z.string(),
  tool_input: z.record(z.string(), z.unknown()),
})

const SDKRateLimitInfoSchema = z.object({
  status: z.enum(['allowed', 'allowed_warning', 'rejected']),
  resetsAt: z.number().optional(),
  rateLimitType: z
    .enum(['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'overage'])
    .optional(),
  utilization: z.number().optional(),
  overageStatus: z.enum(['allowed', 'allowed_warning', 'rejected']).optional(),
  overageResetsAt: z.number().optional(),
  overageDisabledReason: z
    .enum([
      'overage_not_provisioned',
      'org_level_disabled',
      'org_level_disabled_until',
      'out_of_credits',
      'seat_tier_level_disabled',
      'member_level_disabled',
      'seat_tier_zero_credit_limit',
      'group_zero_credit_limit',
      'member_zero_credit_limit',
      'org_service_level_disabled',
      'no_limits_configured',
      'fetch_error',
      'unknown',
    ])
    .optional(),
  isUsingOverage: z.boolean().optional(),
  surpassedThreshold: z.number().optional(),
})

const TerminalReasonSchema = z
  .enum(['clear', 'resume', 'logout', 'prompt_input_exit', 'other', 'bypass_permissions_disabled'])
  .optional()

const ModelUsageSchema = z
  .object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheCreationInputTokens: z.number().optional(),
    cacheReadInputTokens: z.number().optional(),
    serverToolUse: z
      .object({
        requests: z.number(),
        violations: z.number(),
      })
      .optional(),
  })
  .loose()

// ─── 29 种子消息类型 ─────────────────────────────────────────────────────

// 1. SDKAssistantMessage
export const SDKAssistantMessageSchema = z.object({
  type: z.literal('assistant'),
  message: z.unknown(), // BetaMessage - 保持 opaque
  parent_tool_use_id: z.string().nullable(),
  error: SDKAssistantMessageErrorSchema.optional(),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKAssistantMessage = z.infer<typeof SDKAssistantMessageSchema>

// 2. SDKUserMessage（合并原 SDKUserMessageReplay：isReplay=true 时为回放消息）
export const SDKUserMessageSchema = z.object({
  type: z.literal('user'),
  message: z.unknown(), // MessageParam - 保持 opaque
  parent_tool_use_id: z.null(),
  uuid: UUIDSchema,
  session_id: z.string(),
  timestamp: z.string().optional(),
  isReplay: z.literal(true).optional(),
  origin: SDKMessageOriginSchema.optional(),
})
export type SDKUserMessage = z.infer<typeof SDKUserMessageSchema>

/** @deprecated 合并到 SDKUserMessage，保留类型别名以兼容已有导入 */
export type SDKUserMessageReplay = SDKUserMessage

// 4. SDKResultSuccess
export const SDKResultSuccessSchema = z.object({
  type: z.literal('result'),
  subtype: z.literal('success'),
  duration_ms: z.number(),
  duration_api_ms: z.number(),
  is_error: z.literal(false),
  api_error_status: z.number().nullable().optional(),
  num_turns: z.number(),
  result: z.string(),
  stop_reason: z.string().nullable(),
  total_cost_usd: z.number(),
  usage: z.record(z.string(), z.unknown()),
  modelUsage: z.record(z.string(), ModelUsageSchema),
  permission_denials: z.array(SDKPermissionDenialSchema),
  structured_output: z.unknown().optional(),
  deferred_tool_use: z.unknown().optional(),
  terminal_reason: TerminalReasonSchema,
  fast_mode_state: FastModeStateSchema.optional(),
  origin: SDKMessageOriginSchema.optional(),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKResultSuccess = z.infer<typeof SDKResultSuccessSchema>

// 5. SDKResultError
export const SDKResultErrorSchema = z.object({
  type: z.literal('result'),
  subtype: z.enum([
    'error_during_execution',
    'error_max_turns',
    'error_max_budget_usd',
    'error_max_structured_output_retries',
  ]),
  duration_ms: z.number(),
  duration_api_ms: z.number(),
  is_error: z.literal(true),
  num_turns: z.number(),
  stop_reason: z.string().nullable(),
  total_cost_usd: z.number(),
  usage: z.record(z.string(), z.unknown()),
  modelUsage: z.record(z.string(), ModelUsageSchema),
  permission_denials: z.array(SDKPermissionDenialSchema),
  errors: z.array(z.string()),
  terminal_reason: TerminalReasonSchema,
  fast_mode_state: FastModeStateSchema.optional(),
  origin: SDKMessageOriginSchema.optional(),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKResultError = z.infer<typeof SDKResultErrorSchema>

// 6. SDKResultMessage = SDKResultSuccess | SDKResultError
export const SDKResultMessageSchema = z.union([SDKResultSuccessSchema, SDKResultErrorSchema])
export type SDKResultMessage = z.infer<typeof SDKResultMessageSchema>

// 7. SDKSystemMessage
export const SDKSystemMessageSchema = z
  .object({
    type: z.literal('system'),
    subtype: z.literal('init'),
    agents: z.array(z.string()).optional(),
    apiKeySource: ApiKeySourceSchema,
    betas: z.array(z.string()).optional(),
    claude_code_version: z.string(),
    cwd: z.string(),
    tools: z.array(z.string()),
    mcp_servers: z.array(
      z.object({
        name: z.string(),
        status: z.string(),
      }),
    ),
    model: z.string(),
    permissionMode: z.enum(['default', 'acceptEdits', 'plan', 'dontAsk', 'auto']),
    slash_commands: z.array(z.string()),
    output_style: z.string(),
    skills: z.array(z.string()),
    plugins: z.array(
      z.object({
        name: z.string(),
        path: z.string(),
      }),
    ),
    fast_mode_state: FastModeStateSchema.optional(),
    uuid: UUIDSchema,
    session_id: z.string(),
  })
  .loose()
export type SDKSystemMessage = z.infer<typeof SDKSystemMessageSchema>

// 8. SDKPartialAssistantMessage
export const SDKPartialAssistantMessageSchema = z.object({
  type: z.literal('stream_event'),
  event: BetaRawMessageStreamEventSchema,
  parent_tool_use_id: z.string().nullable(),
  uuid: UUIDSchema,
  session_id: z.string(),
  ttft_ms: z.number().optional(),
})
export type SDKPartialAssistantMessage = z.infer<typeof SDKPartialAssistantMessageSchema>

// 9. SDKCompactBoundaryMessage
export const SDKCompactBoundaryMessageSchema = z
  .object({
    type: z.literal('system'),
    subtype: z.literal('compact_boundary'),
    uuid: UUIDSchema,
    session_id: z.string(),
  })
  .loose()
export type SDKCompactBoundaryMessage = z.infer<typeof SDKCompactBoundaryMessageSchema>

// 10. SDKStatusMessage
export const SDKStatusMessageSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('status'),
  status: SDKStatusSchema,
  permissionMode: z.enum(['default', 'acceptEdits', 'plan', 'dontAsk', 'auto']).optional(),
  compact_result: z.enum(['success', 'failed']).optional(),
  compact_error: z.string().optional(),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKStatusMessage = z.infer<typeof SDKStatusMessageSchema>

// 11. SDKAPIRetryMessage
export const SDKAPIRetryMessageSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('api_retry'),
  attempt: z.number(),
  max_retries: z.number(),
  retry_delay_ms: z.number(),
  error_status: z.number().nullable(),
  error: SDKAssistantMessageErrorSchema,
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKAPIRetryMessage = z.infer<typeof SDKAPIRetryMessageSchema>

// 12. SDKLocalCommandOutputMessage
export const SDKLocalCommandOutputMessageSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('local_command_output'),
  content: z.string(),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKLocalCommandOutputMessage = z.infer<typeof SDKLocalCommandOutputMessageSchema>

// 13. SDKHookStartedMessage
export const SDKHookStartedMessageSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('hook_started'),
  hook_id: z.string(),
  hook_name: z.string(),
  hook_event: z.string(),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKHookStartedMessage = z.infer<typeof SDKHookStartedMessageSchema>

// 14. SDKHookProgressMessage
export const SDKHookProgressMessageSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('hook_progress'),
  hook_id: z.string(),
  hook_name: z.string(),
  hook_event: z.string(),
  stdout: z.string(),
  stderr: z.string(),
  output: z.string(),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKHookProgressMessage = z.infer<typeof SDKHookProgressMessageSchema>

// 15. SDKHookResponseMessage
export const SDKHookResponseMessageSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('hook_response'),
  hook_id: z.string(),
  hook_name: z.string(),
  hook_event: z.string(),
  output: z.string(),
  stdout: z.string(),
  stderr: z.string(),
  exit_code: z.number().optional(),
  outcome: z.enum(['success', 'error', 'cancelled']),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKHookResponseMessage = z.infer<typeof SDKHookResponseMessageSchema>

// 16. SDKPluginInstallMessage
export const SDKPluginInstallMessageSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('plugin_install'),
  status: z.enum(['started', 'installed', 'failed', 'completed']),
  name: z.string().optional(),
  error: z.string().optional(),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKPluginInstallMessage = z.infer<typeof SDKPluginInstallMessageSchema>

// 17. SDKToolProgressMessage
export const SDKToolProgressMessageSchema = z.object({
  type: z.literal('tool_progress'),
  tool_use_id: z.string(),
  tool_name: z.string(),
  parent_tool_use_id: z.string().nullable(),
  elapsed_time_seconds: z.number(),
  task_id: z.string().optional(),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKToolProgressMessage = z.infer<typeof SDKToolProgressMessageSchema>

// 18. SDKAuthStatusMessage
export const SDKAuthStatusMessageSchema = z
  .object({
    type: z.literal('system'),
    subtype: z.literal('auth_status'),
    uuid: UUIDSchema,
    session_id: z.string(),
  })
  .loose()
export type SDKAuthStatusMessage = z.infer<typeof SDKAuthStatusMessageSchema>

// 19. SDKTaskNotificationMessage
export const SDKTaskNotificationMessageSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('task_notification'),
  task_id: z.string(),
  tool_use_id: z.string().optional(),
  status: z.enum(['completed', 'failed', 'stopped']),
  output_file: z.string(),
  summary: z.string(),
  usage: z
    .object({
      total_tokens: z.number(),
      tool_uses: z.number(),
      duration_ms: z.number(),
    })
    .optional(),
  skip_transcript: z.boolean().optional(),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKTaskNotificationMessage = z.infer<typeof SDKTaskNotificationMessageSchema>

// 20. SDKTaskStartedMessage
export const SDKTaskStartedMessageSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('task_started'),
  task_id: z.string(),
  tool_use_id: z.string().optional(),
  description: z.string(),
  task_type: z.string().optional(),
  workflow_name: z.string().optional(),
  prompt: z.string().optional(),
  skip_transcript: z.boolean().optional(),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKTaskStartedMessage = z.infer<typeof SDKTaskStartedMessageSchema>

// 21. SDKTaskUpdatedMessage
export const SDKTaskUpdatedMessageSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('task_updated'),
  task_id: z.string(),
  patch: z.object({
    status: z.enum(['pending', 'running', 'completed', 'failed', 'killed']).optional(),
    description: z.string().optional(),
    end_time: z.number().optional(),
    total_paused_ms: z.number().optional(),
    error: z.string().optional(),
    is_backgrounded: z.boolean().optional(),
  }),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKTaskUpdatedMessage = z.infer<typeof SDKTaskUpdatedMessageSchema>

// 22. SDKTaskProgressMessage
export const SDKTaskProgressMessageSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('task_progress'),
  task_id: z.string(),
  tool_use_id: z.string().optional(),
  description: z.string(),
  usage: z.object({
    total_tokens: z.number(),
    tool_uses: z.number(),
    duration_ms: z.number(),
  }),
  last_tool_name: z.string().optional(),
  summary: z.string().optional(),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKTaskProgressMessage = z.infer<typeof SDKTaskProgressMessageSchema>

// 23. SDKSessionStateChangedMessage
export const SDKSessionStateChangedMessageSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('session_state_changed'),
  state: z.enum(['idle', 'running', 'requires_action']),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKSessionStateChangedMessage = z.infer<typeof SDKSessionStateChangedMessageSchema>

// 24. SDKNotificationMessage
export const SDKNotificationMessageSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('notification'),
  key: z.string(),
  text: z.string(),
  priority: z.enum(['low', 'medium', 'high', 'immediate']),
  color: z.string().optional(),
  timeout_ms: z.number().optional(),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKNotificationMessage = z.infer<typeof SDKNotificationMessageSchema>

// 25. SDKFilesPersistedEvent
export const SDKFilesPersistedEventSchema = z
  .object({
    type: z.literal('system'),
    subtype: z.literal('files_persisted'),
    uuid: UUIDSchema,
    session_id: z.string(),
  })
  .loose()
export type SDKFilesPersistedEvent = z.infer<typeof SDKFilesPersistedEventSchema>

// 26. SDKToolUseSummaryMessage
export const SDKToolUseSummaryMessageSchema = z
  .object({
    type: z.literal('system'),
    subtype: z.literal('tool_use_summary'),
    tool_use_count: z.number(),
    uuid: UUIDSchema,
    session_id: z.string(),
  })
  .loose()
export type SDKToolUseSummaryMessage = z.infer<typeof SDKToolUseSummaryMessageSchema>

// 27. SDKMemoryRecallMessage
export const SDKMemoryRecallMessageSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('memory_recall'),
  mode: z.enum(['select', 'synthesize']),
  memories: z.array(
    z.object({
      path: z.string(),
      scope: z.enum(['personal', 'team']),
      content: z.string().optional(),
    }),
  ),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKMemoryRecallMessage = z.infer<typeof SDKMemoryRecallMessageSchema>

// 28. SDKRateLimitEvent
export const SDKRateLimitEventSchema = z.object({
  type: z.literal('rate_limit_event'),
  rate_limit_info: SDKRateLimitInfoSchema,
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKRateLimitEvent = z.infer<typeof SDKRateLimitEventSchema>

// 29. SDKElicitationCompleteMessage
export const SDKElicitationCompleteMessageSchema = z
  .object({
    type: z.literal('system'),
    subtype: z.literal('elicitation_complete'),
    uuid: UUIDSchema,
    session_id: z.string(),
  })
  .loose()
export type SDKElicitationCompleteMessage = z.infer<typeof SDKElicitationCompleteMessageSchema>

// 30. SDKPermissionDeniedMessage
export const SDKPermissionDeniedMessageSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('permission_denied'),
  tool_name: z.string(),
  tool_use_id: z.string(),
  agent_id: z.string().optional(),
  decision_reason_type: z.string().optional(),
  decision_reason: z.string().optional(),
  message: z.string(),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKPermissionDeniedMessage = z.infer<typeof SDKPermissionDeniedMessageSchema>

// 31. SDKPromptSuggestionMessage
export const SDKPromptSuggestionMessageSchema = z.object({
  type: z.literal('prompt_suggestion'),
  suggestion: z.string(),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKPromptSuggestionMessage = z.infer<typeof SDKPromptSuggestionMessageSchema>

// 32. SDKMirrorErrorMessage
export const SDKMirrorErrorMessageSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('mirror_error'),
  error: z.string(),
  key: z.object({
    projectKey: z.string(),
    sessionId: z.string(),
    subpath: z.string().optional(),
  }),
  uuid: UUIDSchema,
  session_id: z.string(),
})
export type SDKMirrorErrorMessage = z.infer<typeof SDKMirrorErrorMessageSchema>

// ─── SDKMessage 联合类型 ─────────────────────────────────────────────────

export const SDKMessageSchema = z.discriminatedUnion('type', [
  // type: 'assistant'
  SDKAssistantMessageSchema,
  // type: 'user'（含 isReplay 回放消息）
  SDKUserMessageSchema,
  // type: 'result'
  SDKResultSuccessSchema,
  SDKResultErrorSchema,
  // type: 'system' - 需要 subtype 区分
  SDKSystemMessageSchema,
  SDKCompactBoundaryMessageSchema,
  SDKStatusMessageSchema,
  SDKAPIRetryMessageSchema,
  SDKLocalCommandOutputMessageSchema,
  SDKHookStartedMessageSchema,
  SDKHookProgressMessageSchema,
  SDKHookResponseMessageSchema,
  SDKPluginInstallMessageSchema,
  SDKAuthStatusMessageSchema,
  SDKTaskNotificationMessageSchema,
  SDKTaskStartedMessageSchema,
  SDKTaskUpdatedMessageSchema,
  SDKTaskProgressMessageSchema,
  SDKSessionStateChangedMessageSchema,
  SDKNotificationMessageSchema,
  SDKFilesPersistedEventSchema,
  SDKToolUseSummaryMessageSchema,
  SDKMemoryRecallMessageSchema,
  SDKElicitationCompleteMessageSchema,
  SDKPermissionDeniedMessageSchema,
  SDKMirrorErrorMessageSchema,
  // type: 'stream_event'
  SDKPartialAssistantMessageSchema,
  // type: 'tool_progress'
  SDKToolProgressMessageSchema,
  // type: 'rate_limit_event'
  SDKRateLimitEventSchema,
  // type: 'prompt_suggestion'
  SDKPromptSuggestionMessageSchema,
])

export type SDKMessage = z.infer<typeof SDKMessageSchema>
