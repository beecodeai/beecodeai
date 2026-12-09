import { and, eq, gte, isNull } from 'drizzle-orm'
import { recordAudit } from './audit.js'
import type { ServerOrm } from './db/database.js'
import { authSessions, users } from './db/schema.js'
import { sha256 } from './hash.js'
import { type AuditRequestContext, accountDisabled, publicUser } from './human-auth-shared.js'
import type { HumanSessionRevocations } from './human-session-revocations.js'
import { type HumanPrincipal, RpcError } from './rpc.js'

/** Human 登录会话的绝对有效期；从 authSessions.createdAt 现算，不落库。 */
export const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000

export function sessionInvalid(): never {
  throw new RpcError('HumanSessionInvalid', '登录状态已失效，请重新登录', undefined, 401)
}

/** authSessions 行级有效性：未撤销 + 未过 90 天绝对有效期；用户 active 另判。 */
function authSessionValidCondition(now: number = Date.now()) {
  return and(isNull(authSessions.revokedAt), gte(authSessions.createdAt, now - SESSION_TTL_MS))
}

/** 按 authSessionId 取仍可用的登录会话；IdP 与文件访问共用这一判据。 */
export async function getActiveHumanSession(
  orm: ServerOrm,
  authSessionId: number,
  now: number = Date.now(),
): Promise<{ id: number; userId: number; isSuperAdmin: boolean } | null> {
  const [row] = await orm
    .select({
      id: authSessions.id,
      userId: authSessions.userId,
      userStatus: users.status,
      isSuperAdmin: users.isSuperAdmin,
    })
    .from(authSessions)
    .innerJoin(users, eq(users.id, authSessions.userId))
    .where(and(eq(authSessions.id, authSessionId), authSessionValidCondition(now)))
    .limit(1)
  if (row?.userStatus !== 'active') return null
  return { id: row.id, userId: row.userId, isSuperAdmin: row.isSuperAdmin === true }
}

export async function authenticateHumanToken(
  db: ServerOrm,
  rawToken: string,
): Promise<HumanPrincipal> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(rawToken)) sessionInvalid()
  const [row] = await db
    .select({ session: authSessions, user: users })
    .from(authSessions)
    .innerJoin(users, eq(users.id, authSessions.userId))
    .where(and(eq(authSessions.tokenHash, sha256(rawToken)), authSessionValidCondition()))
    .limit(1)
  if (!row) sessionInvalid()
  if (row.user.status === 'disabled') accountDisabled(401)
  return {
    audience: 'human',
    userId: row.user.id,
    authSessionId: row.session.id,
    isSuperAdmin: row.user.isSuperAdmin,
    isReadOnly: row.user.isReadOnly,
  }
}
export async function me(db: ServerOrm, principal: HumanPrincipal) {
  if (principal.authSessionId === undefined) return sessionInvalid()
  const [row] = await db
    .select({ session: authSessions, user: users })
    .from(authSessions)
    .innerJoin(users, eq(users.id, authSessions.userId))
    .where(
      and(
        eq(authSessions.id, principal.authSessionId),
        eq(authSessions.userId, principal.userId),
        isNull(authSessions.revokedAt),
      ),
    )
    .limit(1)
  if (!row) sessionInvalid()
  if (row.user.status === 'disabled') accountDisabled(401)
  return {
    user: publicUser(row.user),
    authSession: { id: row.session.id, createdAt: row.session.createdAt },
  }
}
export async function logout(
  db: ServerOrm,
  sessionRevocations: HumanSessionRevocations,
  rawToken: string | undefined,
  context: AuditRequestContext = {},
): Promise<{ success: true }> {
  if (!rawToken || !/^[A-Za-z0-9_-]{43}$/.test(rawToken)) return { success: true }
  const revokedAt = Date.now()
  const tokenHash = sha256(rawToken)
  const revokedIds = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        sessionId: authSessions.id,
        userId: authSessions.userId,
        displayName: users.displayName,
      })
      .from(authSessions)
      .innerJoin(users, eq(users.id, authSessions.userId))
      .where(and(eq(authSessions.tokenHash, tokenHash), isNull(authSessions.revokedAt)))
      .limit(1)
    const revoked = await tx
      .update(authSessions)
      .set({ revokedAt })
      .where(and(eq(authSessions.tokenHash, tokenHash), isNull(authSessions.revokedAt)))
      .returning({ id: authSessions.id })
    if (row && revoked.length > 0) {
      await recordAudit(tx, {
        action: 'auth/logout',
        targetType: 'user',
        targetId: String(row.userId),
        targetName: row.displayName,
        actor: { type: 'user', userId: row.userId, name: row.displayName },
        after: { authSessionId: row.sessionId },
        sourceIp: context.sourceIp ?? null,
        ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
      })
    }
    return revoked.map((item) => item.id)
  })
  // 广播必须在事务提交之后：审计失败回滚撤销时不得广播。
  sessionRevocations.publish(revokedIds)
  return { success: true }
}
