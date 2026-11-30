import { z } from 'zod'

export const TokenUsageSchema = z.object({
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative(),
  cacheCreationTokens: z.number().nonnegative(),
  totalTokens: z.number().nonnegative(),
  cacheHitRate: z.number().min(0).max(1).nullable(),
  reasoningTokens: z.number().nonnegative().optional(),
})

const UsageSourceSchema = z.enum([
  'claude',
  'codex',
  'opencode',
  'goose',
  'pi',
  'qwencode',
  'kimicode',
  'codebuddy',
  'mimocode',
  'deepseekharness',
])

export const UsageSourceReportSchema = z.discriminatedUnion('status', [
  z.object({
    source: UsageSourceSchema,
    status: z.literal('ok'),
    totals: TokenUsageSchema,
    daily: z.array(
      TokenUsageSchema.extend({
        date: z.string(),
        callCount: z.number().int().nonnegative().optional(),
      }),
    ),
    models: z.array(TokenUsageSchema.extend({ model: z.string() })),
    callCount: z.number().int().nonnegative().optional(),
  }),
  z.object({ source: UsageSourceSchema, status: z.literal('unavailable') }),
  z.object({ source: UsageSourceSchema, status: z.literal('error'), error: z.string() }),
])

export const UsageReportSchema = z.object({
  generatedAt: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  since: z.string(),
  until: z.string(),
  timezone: z.string(),
  ccusageVersion: z.string(),
  sources: z.array(UsageSourceReportSchema),
  taskUsage: z.array(
    TokenUsageSchema.extend({
      taskId: z.number().int().positive(),
      taskTitle: z.string(),
      agentId: z.number().int().positive().safe(),
      agentName: z.string(),
      runtimeType: z.string(),
      sessionCount: z.number().int().nonnegative(),
    }),
  ),
  attribution: z.object({
    matchedSessions: z.number().int().nonnegative(),
    totalSessions: z.number().int().nonnegative(),
    matchedTokens: z.number().nonnegative(),
    totalSessionTokens: z.number().nonnegative(),
    sessionTokenCoverage: z.number().min(0).max(1).nullable(),
  }),
  warnings: z.array(z.string()).optional(),
})

export type UsageReportOut = z.infer<typeof UsageReportSchema>

export const CcusageStatusSchema = z
  .object({
    installable: z.boolean(),
    available: z.boolean(),
    version: z.string().optional(),
    installing: z.boolean(),
    error: z.string().optional(),
  })
  .strict()
export type CcusageStatusOut = z.infer<typeof CcusageStatusSchema>
