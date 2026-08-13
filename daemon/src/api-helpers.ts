/**
 * Helpers — slug / zod / 工位目录
 */
import { join } from 'node:path'
import { z } from 'zod'
import { getBeecodeaiDir } from './env-config'
import { RpcError } from './rpc'

const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/

export const SlugSchema = z.string().min(1).max(64).regex(SLUG_RE, '标识符格式不正确')

export function formatZodError(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
}

export function beeDir(slug: string): string {
  return join(getBeecodeaiDir(), 'bee', slug)
}

/**
 * Wire 入参统一校验：safeParse + 失败抛 RpcError('InvalidParams')。
 *
 * @param label - wire method 路径，用于错误前缀（如 'query/open'）
 * @param schema - zod schema
 * @param raw - 原始 params（unknown）
 * @returns 校验后的强类型 params
 *
 * @example
 *   const params = parseInbound('query/open', QueryOpenParamsSchema, rawParams)
 */
export function parseInbound<T>(label: string, schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw)
  if (!result.success) {
    throw new RpcError('InvalidParams', `${label}: ${formatZodError(result.error)}`, {
      issues: result.error.issues,
    })
  }
  return result.data
}
