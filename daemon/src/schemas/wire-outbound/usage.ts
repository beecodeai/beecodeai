import { z } from 'zod'

export const TokenUsageSchema = z.object({
  input_tokens: z.number().nonnegative(),
  output_tokens: z.number().nonnegative(),
  cache_read_tokens: z.number().nonnegative(),
  cache_creation_tokens: z.number().nonnegative(),
  total_tokens: z.number().nonnegative(),
  cache_hit_rate: z.number().min(0).max(1).nullable(),
})

const UsageSourceSchema = z.enum(['claude', 'codex'])

export const UsageSourceReportSchema = z.discriminatedUnion('status', [
  z.object({
    source: UsageSourceSchema,
    status: z.literal('ok'),
    totals: TokenUsageSchema,
    daily: z.array(TokenUsageSchema.extend({ date: z.string() })),
    models: z.array(TokenUsageSchema.extend({ model: z.string() })),
  }),
  z.object({ source: UsageSourceSchema, status: z.literal('error'), error: z.string() }),
])

export const UsageReportSchema = z.object({
  generated_at: z.number().int().nonnegative(),
  duration_ms: z.number().int().nonnegative(),
  since: z.string(),
  until: z.string(),
  timezone: z.string(),
  ccusage_version: z.string(),
  sources: z.array(UsageSourceReportSchema),
  task_usage: z.array(
    TokenUsageSchema.extend({
      taskId: z.string(),
      task_title: z.string(),
      agentId: z.string(),
      agent_displayName: z.string(),
      runtimeType: z.string(),
      session_count: z.number().int().nonnegative(),
    }),
  ),
  attribution: z.object({
    matchedSessions: z.number().int().nonnegative(),
    totalSessions: z.number().int().nonnegative(),
    matched_tokens: z.number().nonnegative(),
    total_session_tokens: z.number().nonnegative(),
    session_token_coverage: z.number().min(0).max(1).nullable(),
  }),
})

export type UsageReportOut = z.infer<typeof UsageReportSchema>
