import { z } from 'zod'

const SelfTestErrorSchema = z
  .object({
    code: z.enum([
      'IncompleteConfig',
      'InvalidBaseUrl',
      'Timeout',
      'NetworkError',
      'UpstreamError',
      'InvalidResponse',
    ]),
    message: z.string(),
    http_status: z.number().int().optional(),
  })
  .strict()

const SelfTestResultSchema = z
  .object({
    protocol: z.enum(['anthropic', 'openai']),
    model: z.string().nullable(),
    status: z.enum(['success', 'failed', 'skipped']),
    latency_ms: z.number().int().nonnegative(),
    reply: z.string().optional(),
    error: SelfTestErrorSchema.optional(),
  })
  .strict()

export const ProviderSelfTestResponseSchema = z
  .object({ results: z.array(SelfTestResultSchema) })
  .strict()

export const AgentSelfTestResponseSchema = z
  .object({ agent_id: z.string().min(1), results: z.array(SelfTestResultSchema) })
  .strict()
