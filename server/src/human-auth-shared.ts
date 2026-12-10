import { randomInt } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import type { AuditActor } from './audit.js'
import type { ServerOrm } from './db/database.js'
import { users } from './db/schema.js'
import { RpcError } from './rpc.js'

export interface AuditRequestContext {
  requestId?: string
  sourceIp?: string
}

// Bun.password 固定 p=1、32 字节；不暴露 parallelism/hashLength。参数与旧 argon2 对齐，旧 PHC 可直接校验。
const PASSWORD_OPTIONS = {
  algorithm: 'argon2id',
  memoryCost: 19_456,
  timeCost: 2,
} as const

const CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

const codePointLength = (value: string) => [...value].length

export const DisplayNameSchema = z
  .string()
  .trim()
  .refine((value) => codePointLength(value) >= 1 && codePointLength(value) <= 80, {
    message: 'Display name must contain 1 to 80 characters',
  })
export const PasswordSchema = z
  .string()
  .refine((value) => codePointLength(value) >= 8 && codePointLength(value) <= 128, {
    message: 'Password must contain 8 to 128 characters',
  })
export const BootstrapCodeSchema = z
  .string()
  .trim()
  .refine((value) => codePointLength(value) === 8, {
    message: 'Bootstrap code must contain exactly 8 characters',
  })
export const ActionCodeSchema = z
  .string()
  .trim()
  .refine((value) => codePointLength(value) === 12, {
    message: 'Action code must contain exactly 12 characters',
  })

export type UserStatus = 'active' | 'disabled'
export type AccountActionType = 'invite' | 'password_reset'
export type AccountActionStatus = 'pending' | 'used' | 'revoked' | 'expired'

export interface PublicUser {
  id: number
  account: string
  displayName: string
  status: UserStatus
  isSuperAdmin: boolean
  isReadOnly: boolean
  createdAt: number
  updatedAt: number
}

export interface SessionResult {
  token: string
  user: PublicUser
  authSession: { id: number; createdAt: number }
}

export type HumanAuthTransaction = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]

export function publicUser(user: typeof users.$inferSelect): PublicUser {
  return {
    id: user.id,
    account: user.account,
    displayName: user.displayName,
    status: user.status as UserStatus,
    isSuperAdmin: user.isSuperAdmin,
    isReadOnly: user.isReadOnly,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  }
}

export function randomCode(length: number): string {
  return Array.from({ length }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('')
}

export async function hashHumanPassword(password: string): Promise<string> {
  return Bun.password.hash(password, PASSWORD_OPTIONS)
}
export async function verifyHumanPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await Bun.password.verify(password, hash)
  } catch {
    return false
  }
}

export function accountDisabled(status = 409): never {
  throw new RpcError('AccountDisabled', '账号已被停用，请联系管理员', undefined, status)
}

export async function humanActor(tx: HumanAuthTransaction, userId: number): Promise<AuditActor> {
  const [row] = await tx
    .select({ displayName: users.displayName })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  if (!row) throw new RpcError('InternalError', '服务器内部错误，请稍后重试', undefined, 500)
  return { type: 'user', userId, name: row.displayName }
}
