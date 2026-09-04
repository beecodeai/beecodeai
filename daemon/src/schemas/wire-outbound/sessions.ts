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
