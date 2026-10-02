import { eq } from 'drizzle-orm'
import type { AuditDomain, AuditFailureInfo, AuditMethod, ExcludedMethod } from '../audit.js'
import { users } from '../db/schema.js'
import type { HandlerCtx } from '../rpc.js'

/** 登录失败的 actor：email 命中用户则 human，否则 anonymous；查询异常降级 anonymous，绝不抛错。 */
async function resolveLoginFailure(
  ctx: HandlerCtx,
  params: Record<string, unknown>,
): Promise<AuditFailureInfo | null> {
  const raw = params.email
  if (typeof raw !== 'string') return null
  const email = raw.trim().toLowerCase()
  if (email.length === 0) return null
  try {
    const [user] = await ctx.deps.db.orm
      .select({ id: users.id, displayName: users.displayName })
      .from(users)
      .where(eq(users.email, email))
      .limit(1)
    if (user)
      return {
        actor: { type: 'human', userId: user.id, name: user.displayName },
        targetId: email,
        targetName: user.displayName,
      }
  } catch (error) {
    console.error('[audit] auth/login failure actor lookup failed', error)
  }
  return { actor: { type: 'anonymous' }, targetId: email }
}

const audited: readonly AuditMethod[] = [
  {
    method: 'auth/login',
    targetType: 'user',
    failureAudited: true,
    failureExtract: resolveLoginFailure,
  },
  // logout 对无效/已撤销 token 幂等成功，没有可记的“业务失败”；成功由 handler 同事务写。
  { method: 'auth/logout', targetType: 'user', failureAudited: false },
]

const excluded: readonly ExcludedMethod[] = [
  { method: 'auth/bootstrap', reason: '计划纳入 S2（账号与认证治理），本片未接入' },
  { method: 'auth/changePassword', reason: '计划纳入 S2（账号与认证治理），本片未接入' },
  { method: 'auth/completeInvite', reason: '计划纳入 S2（账号与认证治理），本片未接入' },
  { method: 'auth/completePasswordReset', reason: '计划纳入 S2（账号与认证治理），本片未接入' },
  { method: 'auth/me', reason: '纯读：不改变状态' },
  { method: 'user/createInvite', reason: '计划纳入 S2（账号与认证治理），本片未接入' },
  { method: 'user/createPasswordReset', reason: '计划纳入 S2（账号与认证治理），本片未接入' },
  { method: 'user/disable', reason: '计划纳入 S2（账号与认证治理），本片未接入' },
  { method: 'user/list', reason: '纯读：不改变状态' },
  { method: 'user/listAccountActions', reason: '纯读：不改变状态' },
  { method: 'user/revokeAccountAction', reason: '计划纳入 S2（账号与认证治理），本片未接入' },
  { method: 'user/revokeSessions', reason: '计划纳入 S2（账号与认证治理），本片未接入' },
  { method: 'user/setSuperAdmin', reason: '计划纳入 S2（账号与认证治理），本片未接入' },
]

export const account: AuditDomain = { audited, excluded }
