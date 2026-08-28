import { z } from 'zod'

export const TokenFieldsSchema = z.object({
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative(),
  cacheCreationTokens: z.number().nonnegative(),
  totalTokens: z.number().nonnegative(),
})

const ClaudeModelSchema = z.object({
  modelName: z.string().min(1),
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative(),
  cacheCreationTokens: z.number().nonnegative(),
})

export const ClaudeDailySchema = z.object({
  daily: z.array(
    TokenFieldsSchema.extend({
      date: z.string().min(1),
      modelBreakdowns: z.array(ClaudeModelSchema).default([]),
      models: z.record(z.string(), TokenFieldsSchema).default({}),
    }),
  ),
  totals: TokenFieldsSchema.nullable(),
})

const CodexModelSchema = TokenFieldsSchema.extend({
  reasoningOutputTokens: z.number().nonnegative().optional(),
  isFallback: z.boolean().optional(),
})

export const CodexDailySchema = z.object({
  daily: z.array(
    TokenFieldsSchema.extend({
      date: z.string().min(1),
      models: z.record(z.string(), CodexModelSchema).default({}),
      modelBreakdowns: z.array(ClaudeModelSchema).default([]),
    }),
  ),
  totals: TokenFieldsSchema.extend({
    reasoningOutputTokens: z.number().nonnegative().optional(),
  }).nullable(),
})

const SessionRowSchema = TokenFieldsSchema.extend({
  sessionId: z.string().min(1),
})

export const SessionReportSchema = z.object({
  sessions: z.array(SessionRowSchema),
  totals: TokenFieldsSchema.nullable(),
})

export type TokenFieldsInput = z.infer<typeof TokenFieldsSchema>
