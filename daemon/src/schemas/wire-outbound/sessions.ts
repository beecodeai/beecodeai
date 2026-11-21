/** Wire outbound — session/gitStatus response schemas. */

import { z } from 'zod'

export const GitChangeSchema = z.object({
  code: z.string(),
  path: z.string(),
  oldPath: z.string().optional(),
})
export const GitStatusResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('git'),
    branch: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('branch'), name: z.string() }),
      z.object({ kind: z.literal('detached'), oid: z.string() }),
      z.object({ kind: z.literal('unborn'), name: z.string() }),
    ]),
    isClean: z.boolean(),
    changes: z.array(GitChangeSchema),
  }),
  z.object({ status: z.literal('not_git') }),
  z.object({
    status: z.literal('error'),
    reason: z.enum(['timeout', 'output_limit', 'git_not_found', 'command_failed']),
    message: z.string(),
  }),
])
export type GitStatusResponseOut = z.infer<typeof GitStatusResponseSchema>

const RuntimeFactSchema = <T extends z.ZodType>(value: T) =>
  z.discriminatedUnion('status', [
    z.object({
      status: z.literal('available'),
      value,
      source: z.string(),
      observedAt: z.number(),
    }),
    z.object({
      status: z.literal('unavailable'),
      reason: z.enum(['sdk_not_supported', 'no_data']),
      message: z.string(),
    }),
  ])

const RuntimeContextInfoSchema = z.object({
  contextWindow: z.number().nonnegative(),
  tokensUsed: z.number().nonnegative(),
  tokensLeft: z.number().nonnegative(),
  usagePercent: z.number().min(0).max(100),
})

export const SessionRuntimeInfoResponseSchema = z.object({
  runtime: z.string(),
  context: RuntimeFactSchema(RuntimeContextInfoSchema),
  model: RuntimeFactSchema(z.string()),
  reasoningEffort: RuntimeFactSchema(z.string()),
})

export const SessionContextUsageResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('available'),
    level: z.enum(['full', 'basic']),
    usage: RuntimeContextInfoSchema.extend({
      model: z.string().optional(),
      source: z.string().optional(),
    }),
    runtime: z.string(),
  }),
  z.object({
    status: z.literal('unavailable'),
    reason: z.enum(['sdk_not_supported', 'no_data']),
    message: z.string(),
    detail: z.string().optional(),
    runtime: z.string(),
  }),
])
const SessionCheckpointOutSchema = z
  .object({
    taskId: z.number().int().positive().nullable(),
    agentId: z.number().int().positive().nullable(),
    runtimeType: z.string().nullable(),
    runtimeSessionId: z.string().nullable(),
    lastConsumedEventId: z.number().int().nonnegative(),
  })
  .nullable()

export const EnsureSessionResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('accepted'),
    lastStatus: z.enum(['preparing', 'idle']),
    // started = 已开始 prepare；noop = 无工作，未物化 runtime（任务 43964）。
    disposition: z.enum(['started', 'noop']),
  }),
  z.object({
    status: z.literal('already_exists'),
    lastStatus: z.enum(['idle', 'turn_running', 'turn_error', 'background_running']),
    disposition: z.enum(['started']),
  }),
])

export const StopSessionResponseSchema = z.object({
  status: z.enum(['stopped', 'already_stopped']),
})

export const InterruptSessionResponseSchema = z.object({ interrupted: z.literal(true) })

export const EventsAvailableResponseSchema = z.object({ status: z.literal('accepted') })

export const SessionMessagesResponseSchema = z.object({
  events: z.array(z.unknown()),
  nextCursor: z.number().int().nonnegative(),
  hasMore: z.boolean(),
})

export const SessionStatusResponseSchema = z.object({
  sessions: z.array(
    z.discriminatedUnion('runtimePresent', [
      z.object({
        sessionId: z.number().int().positive().safe(),
        runtimePresent: z.literal(true),
        lastStatus: z.enum(['idle', 'turn_running', 'turn_error', 'background_running']),
        workdir: z.string().min(1),
        checkpoint: SessionCheckpointOutSchema,
      }),
      z.object({
        sessionId: z.number().int().positive().safe(),
        runtimePresent: z.literal(false),
        lastStatus: z.enum(['not_running', 'preparing', 'ended', 'failed']),
        endedAt: z.number().optional(),
        endedReason: z.string().optional(),
        checkpoint: SessionCheckpointOutSchema,
      }),
    ]),
  ),
})

export const SessionUnreadResponseSchema = z.object({
  text: z.string(),
  count: z.number().int().nonnegative(),
  injectedCount: z.number().int().nonnegative(),
  throughEventId: z.number().int().nonnegative(),
})

export const SessionCredentialUseResponseSchema = z.object({
  credentialId: z.number().int().positive(),
  name: z.string(),
  instructions: z.string(),
  envKeys: z.array(z.string()),
  envFile: z.string().nullable(),
  files: z.array(z.object({ name: z.string(), path: z.string() })),
})

export const SessionRepoUseResponseSchema = z.object({
  repoId: z.number().int().positive(),
  name: z.string(),
  path: z.string().min(1),
})
