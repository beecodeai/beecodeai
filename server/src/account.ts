import { z } from 'zod'
import { RpcError } from './errors.js'

/** 完整邮箱：登录账号里带 @ 的形态。 */
export const EmailSchema = z
  .string()
  .trim()
  .max(254)
  .email()
  .transform((value) => value.toLowerCase())

/** 登录账号输入：用户名或邮箱；规范化在 service 边界统一做。 */
export const AccountSchema = z
  .string()
  .trim()
  .min(1, '请输入用户名或邮箱')
  .max(254, '用户名或邮箱过长')

/**
 * 用户名按邮箱 local-part 的常用规则：ASCII，字母/数字开头和结尾，中间允许 . _ -，最长 64。
 * 不带 @ 的是用户名，带 @ 的按邮箱校验；不补任何内部域名。
 */
const USERNAME_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/

export function normalizeAccount(input: string): string {
  const value = input.trim().toLowerCase()
  if (value.length === 0) throw new RpcError('InvalidParams', '请输入用户名或邮箱')
  if (value.includes('@')) {
    const parsed = EmailSchema.safeParse(value)
    if (!parsed.success) throw new RpcError('InvalidParams', '邮箱格式不正确')
    return parsed.data
  }
  if (value.length > 64) throw new RpcError('InvalidParams', '用户名最多 64 个字符')
  if (!USERNAME_PATTERN.test(value)) {
    throw new RpcError('InvalidParams', '用户名只能包含字母、数字和 . _ -')
  }
  return value
}

/** 限流等只做比较、不应因为格式错误抛错的入口：与 normalizeAccount 的 trim/小写一致，不做校验。 */
export function accountKey(input: string): string | undefined {
  const value = input.trim().toLowerCase()
  return value.length > 0 ? value : undefined
}
