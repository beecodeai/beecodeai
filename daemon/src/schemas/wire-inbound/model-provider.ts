/**
 * Wire inbound params schemas — provider CRUD + sync handlers
 */
import { z } from 'zod'

export const ProviderListParamsSchema = z.object({}).strict()

export const ProviderGetParamsSchema = z.object({
  id: z.string().min(1, '缺少 Provider ID'),
})

export const ProviderCreateParamsSchema = z.object({
  id: z.string().min(1, '缺少 Provider ID'),
  env: z.record(z.string(), z.string()).optional(),
  order: z.number().int().nullable().optional(),
})

export const ProviderUpdateParamsSchema = z.object({
  id: z.string().min(1, '缺少 Provider ID'),
  env: z.record(z.string(), z.string()),
  order: z.number().int().nullable().optional(),
})

export const ProviderDeleteParamsSchema = z.object({
  id: z.string().min(1, '缺少 Provider ID'),
})

export const ProviderSyncParamsSchema = z.object({}).strict()
