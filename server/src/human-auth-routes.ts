import { z } from 'zod'
import { AccountSchema, normalizeAccount } from './account.js'
import { recordAudit, requireAuditActor } from './audit.js'
import { IdSchema, parse, type Register } from './business-shared.js'
import { teams } from './db/schema.js'
import { enqueueGiteaSync } from './gitea-sync-outbox.js'
import {
  ActionCodeSchema,
  type AuditRequestContext,
  BootstrapCodeSchema,
  DisplayNameSchema,
  PasswordSchema,
} from './human-auth-shared.js'
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './page-cursor.js'
import { clearRepoVisibilityCache, manageableTeamIds } from './repo-visibility.js'
import { type HandlerCtx, type HumanPrincipal, RpcError, type RpcHandler } from './rpc.js'
import { revokeUserFromOpenTasks } from './user-revocation.js'

const EmptySchema = z.object({})
const PageSchema = {
  limit: z.number().int().positive().max(MAX_PAGE_SIZE).optional(),
  cursor: z.string().min(1).optional(),
}

function principal(ctx: HandlerCtx): HumanPrincipal {
  if (!ctx.humanPrincipal)
    throw new RpcError('AuthenticationRequired', '需要用户账号登录', undefined, 401)
  return ctx.humanPrincipal
}

/** 传给 human-auth service 的审计上下文（requestId/sourceIp）。 */
function requestContext(ctx: HandlerCtx): AuditRequestContext {
  return {
    requestId: ctx.requestId,
    ...(ctx.sourceIp === undefined ? {} : { sourceIp: ctx.sourceIp }),
  }
}

function parseBootstrapCode(raw: unknown): string {
  const result = BootstrapCodeSchema.safeParse(raw)
  if (!result.success)
    throw new RpcError('BootstrapCodeInvalid', result.error.issues[0]?.message ?? '登录码无效')
  return result.data
}

function parseActionCode(raw: unknown): string {
  const result = ActionCodeSchema.safeParse(raw)
  if (!result.success)
    throw new RpcError('ActionCodeInvalid', result.error.issues[0]?.message ?? '操作码无效')
  return result.data
}

const bootstrap: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ bootstrapCode: z.unknown(), password: PasswordSchema }), raw)
  return ctx.deps.humanAuth.bootstrap(
    { password: p.password, bootstrapCode: parseBootstrapCode(p.bootstrapCode) },
    requestContext(ctx),
  )
}

const login: RpcHandler = async (ctx, raw) => {
  // 登录标识是用户名或邮箱；规范化与格式校验在 service 里统一做。
  const p = parse(z.object({ account: AccountSchema, password: z.string() }), raw)
  return ctx.deps.humanAuth.login(p.account, p.password, {
    requestId: ctx.requestId,
    ...(ctx.sourceIp === undefined ? {} : { sourceIp: ctx.sourceIp }),
  })
}

const me: RpcHandler = async (ctx, raw) => {
  parse(EmptySchema, raw)
  return ctx.deps.humanAuth.me(principal(ctx))
}

const logout: RpcHandler = async (ctx, raw) => {
  parse(EmptySchema, raw)
  return ctx.deps.humanAuth.logout(ctx.rawHumanToken, {
    requestId: ctx.requestId,
    ...(ctx.sourceIp === undefined ? {} : { sourceIp: ctx.sourceIp }),
  })
}

const changePassword: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ currentPassword: z.string(), newPassword: PasswordSchema }), raw)
  return ctx.deps.humanAuth.changePassword(
    principal(ctx),
    p.currentPassword,
    p.newPassword,
    requestContext(ctx),
  )
}

const completeInvite: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      account: AccountSchema,
      inviteCode: z.unknown(),
      displayName: DisplayNameSchema,
      password: PasswordSchema,
    }),
    raw,
  )
  return ctx.deps.humanAuth.completeInvite(
    { ...p, inviteCode: parseActionCode(p.inviteCode) },
    requestContext(ctx),
  )
}

const completePasswordReset: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({ account: AccountSchema, resetCode: z.unknown(), password: PasswordSchema }),
    raw,
  )
  return ctx.deps.humanAuth.completePasswordReset(
    { ...p, resetCode: parseActionCode(p.resetCode) },
    requestContext(ctx),
  )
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
  const me = principal(ctx)
  const at = Date.now()
  const actor = await requireAuditActor(ctx)
  const result = await ctx.deps.committedChanges.transaction(
    ctx.deps.db.orm,
    async (tx, changes) => {
      const applied = await ctx.deps.humanAuth.applyDisableUser(tx, me, p.id, p.disabled, at)
      if (applied.previousStatus !== applied.user.status) await enqueueGiteaSync(tx, 'user', p.id)
      await recordAudit(tx, {
        action: 'user/disable',
        targetType: 'user',
        targetId: p.id,
        targetName: applied.user.displayName,
        actor,
        before: { status: applied.previousStatus },
        after: { status: applied.user.status },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      const revocation: { taskIds: number[]; sessionIds: number[] } = p.disabled
        ? await revokeUserFromOpenTasks(tx, changes, { userId: p.id, at })
        : { taskIds: [], sessionIds: [] }
      return { user: applied.user, revokedSessionIds: applied.revokedSessionIds, ...revocation }
    },
  )
  // 保持既有语义：disable 提交后广播撤销的 authSessions，关闭已建 WS。
  ctx.deps.humanSessionRevocations.publish(result.revokedSessionIds)
  clearRepoVisibilityCache(p.id)
  for (const taskId of result.taskIds) ctx.deps.coordinator.enqueueTask(taskId)
  for (const sessionId of result.sessionIds) ctx.deps.coordinator.enqueueSession(sessionId)
  return result.user
}

const createInvite: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ account: AccountSchema }), raw)
  return ctx.deps.humanAuth.createInvite(
    p.account,
    principal(ctx).userId,
    requestContext(ctx),
    ctx.requestOrigin,
  )
}

const createPasswordReset: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ userId: IdSchema }), raw)
  return ctx.deps.humanAuth.createPasswordReset(
    p.userId,
    principal(ctx).userId,
    requestContext(ctx),
    ctx.requestOrigin,
  )
}

const listAccountActions: RpcHandler = async (ctx, raw) => {
  const me = principal(ctx)
  const p = parse(
    z.object({
      actionType: z.enum(['invite', 'password_reset']).optional(),
      status: z.enum(['pending', 'used', 'revoked', 'expired']).optional(),
      userId: IdSchema.optional(),
      account: AccountSchema.optional(),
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
    ...(p.account === undefined ? {} : { account: normalizeAccount(p.account) }),
    ...(p.cursor === undefined ? {} : { cursor: p.cursor }),
    limit: p.limit ?? DEFAULT_PAGE_SIZE,
  })
}

const revokeAccountAction: RpcHandler = async (ctx, raw) => {
  const me = principal(ctx)
  const p = parse(z.object({ id: IdSchema }), raw)
  return ctx.deps.humanAuth.revokeAccountAction(me, p.id, requestContext(ctx))
}

const revokeSessions: RpcHandler = async (ctx, raw) => {
  const me = principal(ctx)
  const p = parse(z.object({ userId: IdSchema }), raw)
  return ctx.deps.humanAuth.revokeSessions(me, p.userId, requestContext(ctx))
}

const setSuperAdmin: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, isSuperAdmin: z.boolean() }), raw)
  const at = Date.now()
  const actor = await requireAuditActor(ctx)
  const result = await ctx.deps.committedChanges.transaction(
    ctx.deps.db.orm,
    async (tx, changes) => {
      const applied = await ctx.deps.humanAuth.applySetSuperAdmin(tx, p.id, p.isSuperAdmin, at)
      if (applied.changed) {
        await enqueueGiteaSync(tx, 'user', p.id)
        await recordAudit(tx, {
          action: 'user/setSuperAdmin',
          targetType: 'user',
          targetId: p.id,
          targetName: applied.user.displayName,
          actor,
          before: { isSuperAdmin: !p.isSuperAdmin },
          after: { isSuperAdmin: p.isSuperAdmin },
          sourceIp: ctx.sourceIp ?? null,
          requestId: ctx.requestId,
        })
      }
      let revocation: { taskIds: number[]; sessionIds: number[] } = { taskIds: [], sessionIds: [] }
      // 只在真实发生 true→false 降级时级联；重复/无变更调用是 no-op，不得写数据。
      if (!p.isSuperAdmin && applied.changed) {
        // 降级只清“仅超管可见团队”里的开放 Task 引用；成员团队不动。
        const accessible = await manageableTeamIds(tx, { userId: p.id, isSuperAdmin: false })
        const all = await tx.select({ id: teams.id }).from(teams)
        const revokedTeams = all.map((row) => Number(row.id)).filter((id) => !accessible.has(id))
        revocation = await revokeUserFromOpenTasks(tx, changes, {
          userId: p.id,
          at,
          teamIds: revokedTeams,
        })
      }
      return { user: applied.user, downgraded: !p.isSuperAdmin && applied.changed, ...revocation }
    },
  )
  if (result.downgraded) ctx.deps.accessChanges.publish([p.id])
  clearRepoVisibilityCache(p.id)
  for (const taskId of result.taskIds) ctx.deps.coordinator.enqueueTask(taskId)
  for (const sessionId of result.sessionIds) ctx.deps.coordinator.enqueueSession(sessionId)
  return result.user
}

const setReadOnly: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, isReadOnly: z.boolean() }), raw)
  const me = principal(ctx)
  const actor = await requireAuditActor(ctx)
  return ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx) => {
    const applied = await ctx.deps.humanAuth.applySetReadOnly(
      tx,
      me,
      p.id,
      p.isReadOnly,
      Date.now(),
    )
    // 重复/无变更调用是 no-op，不写审计（与 setSuperAdmin 一致）。
    if (applied.changed) {
      await recordAudit(tx, {
        action: 'user/setReadOnly',
        targetType: 'user',
        targetId: p.id,
        targetName: applied.user.displayName,
        actor,
        before: { isReadOnly: !p.isReadOnly },
        after: { isReadOnly: p.isReadOnly },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
    }
    return applied.user
  })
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
    'user/setReadOnly': setReadOnly,
    'user/setSuperAdmin': setSuperAdmin,
  }))
    register(method, handler)
}
