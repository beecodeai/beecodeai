import { eq } from 'drizzle-orm'
import type {
  AuditDomain,
  AuditFailureInfo,
  AuditMethod,
  ExcludedMethod,
  ManualAuditAction,
} from '../audit.js'
import { accountActions, users } from '../db/schema.js'
import { sha256 } from '../hash.js'
import type { HandlerCtx } from '../rpc.js'

/** 登录失败的 actor：account 命中用户则 user，否则 anonymous；查询异常降级 anonymous，绝不抛错。 */
async function resolveLoginFailure(
  ctx: HandlerCtx,
  params: Record<string, unknown>,
): Promise<AuditFailureInfo | null> {
  const raw = params.account
  if (typeof raw !== 'string') return null
  const account = raw.trim().toLowerCase()
  if (account.length === 0) return null
  try {
    const [user] = await ctx.deps.db.orm
      .select({ id: users.id, displayName: users.displayName })
      .from(users)
      .where(eq(users.account, account))
      .limit(1)
    if (user)
      return {
        actor: { type: 'user', userId: user.id, name: user.displayName },
        targetId: account,
        targetName: user.displayName,
      }
  } catch (error) {
    console.error('[audit] auth/login failure actor lookup failed', error)
  }
  return { actor: { type: 'anonymous' }, targetId: account }
}

/** changePassword 参数没有 userId，失败 target 取当前登录人。 */
async function resolveChangePasswordFailure(ctx: HandlerCtx): Promise<AuditFailureInfo> {
  return { targetId: ctx.humanPrincipal?.userId ?? null }
}

/** 重置失败：用 resetCode 的 sha256 反查 action.userId；查不到/异常都返回 null，绝不抛错。 */
async function resolveResetFailure(
  ctx: HandlerCtx,
  params: Record<string, unknown>,
): Promise<AuditFailureInfo> {
  const raw = params.resetCode
  if (typeof raw !== 'string' || raw.length === 0)
    return { actor: { type: 'anonymous' }, targetId: null }
  try {
    const [action] = await ctx.deps.db.orm
      .select({ userId: accountActions.userId })
      .from(accountActions)
      .where(eq(accountActions.codeHash, sha256(raw)))
      .limit(1)
    return { actor: { type: 'anonymous' }, targetId: action?.userId ?? null }
  } catch (error) {
    console.error('[audit] auth/completePasswordReset failure target lookup failed', error)
    return { actor: { type: 'anonymous' }, targetId: null }
  }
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
  // S2：账号与认证治理
  { method: 'auth/bootstrap', targetType: 'user', failureAudited: true },
  {
    method: 'auth/changePassword',
    targetType: 'user',
    failureAudited: true,
    failureExtract: resolveChangePasswordFailure,
  },
  { method: 'auth/completeInvite', targetType: 'user', failureAudited: true },
  {
    method: 'auth/completePasswordReset',
    targetType: 'user',
    failureAudited: true,
    failureExtract: resolveResetFailure,
  },
  {
    method: 'user/createInvite',
    targetType: 'accountAction',
    failureAudited: true,
    targetIdParam: 'account',
  },
  {
    method: 'user/createPasswordReset',
    targetType: 'user',
    failureAudited: true,
    targetIdParam: 'userId',
  },
  { method: 'user/disable', targetType: 'user', failureAudited: true },
  { method: 'user/revokeAccountAction', targetType: 'accountAction', failureAudited: true },
  {
    method: 'user/revokeSessions',
    targetType: 'user',
    failureAudited: true,
    targetIdParam: 'userId',
  },
  { method: 'user/setReadOnly', targetType: 'user', failureAudited: true },
  { method: 'user/setSuperAdmin', targetType: 'user', failureAudited: true },
]

const excluded: readonly ExcludedMethod[] = [
  { method: 'auth/me', reason: '纯读：不改变状态' },
  { method: 'user/list', reason: '纯读：不改变状态' },
  { method: 'user/listAccountActions', reason: '纯读：不改变状态' },
]

const manual: readonly ManualAuditAction[] = [
  {
    action: 'auth/provisionOwner',
    targetType: 'user',
    reason:
      '新装预创建管理员/团队/临时目录/管理员电脑：启动初始化动作，由 provisionInitialOwner 在事务内写成功审计',
  },
  {
    action: 'auth/recoverAccount',
    targetType: 'user',
    reason: '离线口令恢复：命令行治理动作，无登录身份，由 recoverAccount 在事务内写成功审计',
  },
]

export const account: AuditDomain = { audited, excluded, manual }
