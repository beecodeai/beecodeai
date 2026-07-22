/**
 * Wire inbound params schemas — provider CRUD + sync handlers
 */
import { z } from 'zod'

/**
 * env value schema：trim 首尾空格（API 入口层防御）。
 * 与 db 层 sanitizeEnv 形成纵深防御，避免 baseURL/key/model 带空格导致请求失败
 * （典型：baseURL 末尾空格 → 请求 URL 非法 → HTTP 000）。
 */
const envRecord = z.record(z.string(), z.string().trim())

/** id schema：先 trim 再校验非空（'   ' 会被 min(1) 拒绝） */
const idSchema = z.string().trim().min(1, '缺少 Provider ID')

export const ProviderListParamsSchema = z.object({}).strict()

export const ProviderGetParamsSchema = z.object({
  id: idSchema,
})

export const ProviderCreateParamsSchema = z.object({
  id: idSchema,
  env: envRecord.optional(),
  order: z.number().int().nullable().optional(),
})

export const ProviderUpdateParamsSchema = z.object({
  id: idSchema,
  env: envRecord,
  order: z.number().int().nullable().optional(),
})

export const ProviderDeleteParamsSchema = z.object({
  id: idSchema,
})

export const ProviderSyncParamsSchema = z.object({}).strict()

export const ProviderSelfTestParamsSchema = z.object({
  env: envRecord,
})
