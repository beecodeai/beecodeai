import { z } from 'zod'
import { IdSchema, parse, type Register } from './business-shared.js'
import {
  ActionCodeSchema,
  BootstrapCodeSchema,
  DisplayNameSchema,
  EmailSchema,
  PasswordSchema,
} from './human-auth.js'
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './page-cursor.js'
import { type HandlerCtx, type HumanPrincipal, RpcError, type RpcHandler } from './rpc.js'

const EmptySchema = z.object({}).strict()
const PageSchema = {
  limit: z.number().int().positive().max(MAX_PAGE_SIZE).optional(),
  cursor: z.string().min(1).optional(),
}

function principal(ctx: HandlerCtx): HumanPrincipal {
  if (!ctx.humanPrincipal)
    throw new RpcError('AuthenticationRequired', 'Human authentication is required', undefined, 401)
  return ctx.humanPrincipal
}

function parseBootstrapCode(raw: unknown): string {
  const result = BootstrapCodeSchema.safeParse(raw)
  if (!result.success)
    throw new RpcError(
      'BootstrapCodeInvalid',
      result.error.issues[0]?.message ?? 'Invalid bootstrap code',
    )
  return result.data
}

function parseActionCode(raw: unknown): string {
  const result = ActionCodeSchema.safeParse(raw)
  if (!result.success)
    throw new RpcError(
      'ActionCodeInvalid',
      result.error.issues[0]?.message ?? 'Invalid action code',
    )
  return result.data
}

const bootstrap: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      bootstrapCode: z.unknown(),
      email: EmailSchema,
      displayName: DisplayNameSchema,
      password: PasswordSchema,
    }),
    raw,
  )
  return ctx.deps.humanAuth.bootstrap({
    ...p,
    bootstrapCode: parseBootstrapCode(p.bootstrapCode),
  })
}

const login: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ email: EmailSchema, password: z.string() }), raw)
  return ctx.deps.humanAuth.login(p.email, p.password)
}

const me: RpcHandler = async (ctx, raw) => {
  parse(EmptySchema, raw)
  return ctx.deps.humanAuth.me(principal(ctx))
}

const logout: RpcHandler = async (ctx, raw) => {
  parse(EmptySchema, raw)
  return ctx.deps.humanAuth.logout(ctx.rawHumanToken)
}

const changePassword: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ currentPassword: z.string(), newPassword: PasswordSchema }), raw)
  return ctx.deps.humanAuth.changePassword(principal(ctx), p.currentPassword, p.newPassword)
}

const completeInvite: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      email: EmailSchema,
      inviteCode: z.unknown(),
      displayName: DisplayNameSchema,
      password: PasswordSchema,
    }),
    raw,
  )
  return ctx.deps.humanAuth.completeInvite({ ...p, inviteCode: parseActionCode(p.inviteCode) })
}

const completePasswordReset: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({ email: EmailSchema, resetCode: z.unknown(), password: PasswordSchema }),
    raw,
  )
  return ctx.deps.humanAuth.completePasswordReset({
    ...p,
    resetCode: parseActionCode(p.resetCode),
  })
}

const listUsers: RpcHandler = async (ctx, raw) => {
  principal(ctx)
  const p = parse(
    z.object({
      status: z.enum(['active', 'disabled']).optional(),
      ...PageSchema,
    }),
    raw,
  )
  return ctx.deps.humanAuth.listUsers({
    ...(p.status === undefined ? {} : { status: p.status }),
    ...(p.cursor === undefined ? {} : { cursor: p.cursor }),
    limit: p.limit ?? DEFAULT_PAGE_SIZE,
  })
}

const disableUser: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, disabled: z.boolean() }), raw)
  return ctx.deps.humanAuth.disableUser(principal(ctx), p.id, p.disabled)
}

const createInvite: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ email: EmailSchema }), raw)
  return ctx.deps.humanAuth.createInvite(p.email, principal(ctx).userId)
}

const createPasswordReset: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ userId: IdSchema }), raw)
  return ctx.deps.humanAuth.createPasswordReset(p.userId, principal(ctx).userId)
}

const listAccountActions: RpcHandler = async (ctx, raw) => {
  const me = principal(ctx)
  const p = parse(
    z.object({
      actionType: z.enum(['invite', 'password_reset']).optional(),
      status: z.enum(['pending', 'used', 'revoked', 'expired']).optional(),
      userId: IdSchema.optional(),
      email: EmailSchema.optional(),
      ...PageSchema,
    }),
    raw,
  )
  return ctx.deps.humanAuth.listAccountActions({
    ...(p.actionType === undefined ? {} : { actionType: p.actionType }),
    ...(p.status === undefined ? {} : { status: p.status }),
    ...(p.userId === undefined ? {} : { userId: p.userId }),
    // 非超管只允许看自己创建的账号动作。
    ...(me.isSuperAdmin ? {} : { createdByUserId: me.userId }),
    ...(p.email === undefined ? {} : { email: p.email }),
    ...(p.cursor === undefined ? {} : { cursor: p.cursor }),
    limit: p.limit ?? DEFAULT_PAGE_SIZE,
  })
}

const revokeAccountAction: RpcHandler = async (ctx, raw) => {
  const me = principal(ctx)
  const p = parse(z.object({ id: IdSchema }), raw)
  return ctx.deps.humanAuth.revokeAccountAction(me, p.id)
}

const revokeSessions: RpcHandler = async (ctx, raw) => {
  const me = principal(ctx)
  const p = parse(z.object({ userId: IdSchema }), raw)
  return ctx.deps.humanAuth.revokeSessions(me, p.userId)
}

const setSuperAdmin: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, isSuperAdmin: z.boolean() }), raw)
  return ctx.deps.humanAuth.setSuperAdmin(p.id, p.isSuperAdmin)
}

export function registerHumanAuthRoutes(register: Register): void {
  for (const [method, handler] of Object.entries({
    'auth/bootstrap': bootstrap,
    'auth/login': login,
    'auth/me': me,
    'auth/logout': logout,
    'auth/changePassword': changePassword,
    'auth/completeInvite': completeInvite,
    'auth/completePasswordReset': completePasswordReset,
    'user/list': listUsers,
    'user/disable': disableUser,
    'user/createInvite': createInvite,
    'user/createPasswordReset': createPasswordReset,
    'user/listAccountActions': listAccountActions,
    'user/revokeAccountAction': revokeAccountAction,
    'user/revokeSessions': revokeSessions,
    'user/setSuperAdmin': setSuperAdmin,
  }))
    register(method, handler)
}
