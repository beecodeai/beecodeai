import { and, desc, eq, isNull, lt, or, sql } from 'drizzle-orm'
import { recordAudit } from './audit.js'
import type { ServerOrm } from './db/database.js'
import { authSessions, users } from './db/schema.js'
import {
  type AuditRequestContext,
  type HumanAuthTransaction,
  humanActor,
  type PublicUser,
  publicUser,
  type UserStatus,
} from './human-auth-shared.js'
import type { HumanSessionRevocations } from './human-session-revocations.js'
import { decodePageCursor, encodePageCursor } from './page-cursor.js'
import { type HumanPrincipal, RpcError } from './rpc.js'

// 末位 active 超管保护与角色授予共用的事务级 advisory lock，串行化会改变超管集合的操作。
const SUPERADMIN_LOCK_ID = 43_162_002

/** 事务内超管升降级；供路由把“状态写入 + 撤权级联”组合进同一事务。 */
export async function applySetSuperAdmin(
  tx: HumanAuthTransaction,
  id: number,
  isSuperAdmin: boolean,
  now: number,
): Promise<{ user: PublicUser; changed: boolean }> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${SUPERADMIN_LOCK_ID})`)
  const [current] = await tx.select().from(users).where(eq(users.id, id)).for('update').limit(1)
  if (!current) throw new RpcError('AccountNotFound', '账号不存在', undefined, 404)
  if (current.isSuperAdmin === isSuperAdmin) return { user: publicUser(current), changed: false }
  if (!isSuperAdmin && current.status === 'active') {
    const [superAdminCount] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(users)
      .where(and(eq(users.isSuperAdmin, true), eq(users.status, 'active')))
    if ((superAdminCount?.count ?? 0) <= 1)
      throw new RpcError('LastSuperAdmin', '至少需要保留一名启用状态的超级管理员', undefined, 409)
  }
  const [updated] = await tx
    .update(users)
    .set({ isSuperAdmin, updatedAt: now })
    .where(eq(users.id, id))
    .returning()
  if (!updated) throw new Error('User update returned no row')
  return { user: publicUser(updated), changed: true }
}
export async function setSuperAdmin(
  db: ServerOrm,
  id: number,
  isSuperAdmin: boolean,
): Promise<PublicUser> {
  const result = await db.transaction((tx) => applySetSuperAdmin(tx, id, isSuperAdmin, Date.now()))
  return result.user
}
/**
 * 事务内只读开关；供路由把「状态写入 + 审计」组合进同一事务（与 applySetSuperAdmin 一致）。
 * 不能把自己设为只读：只读后连本接口也写不了，无法自助恢复。
 */
export async function applySetReadOnly(
  tx: HumanAuthTransaction,
  principal: HumanPrincipal,
  id: number,
  isReadOnly: boolean,
  now: number,
): Promise<{ user: PublicUser; changed: boolean }> {
  if (isReadOnly && id === principal.userId)
    throw new RpcError('CannotSetSelfReadOnly', '不能把当前登录账号设为只读')
  const [current] = await tx.select().from(users).where(eq(users.id, id)).limit(1)
  if (!current) throw new RpcError('AccountNotFound', '账号不存在', undefined, 404)
  if (current.isReadOnly === isReadOnly) return { user: publicUser(current), changed: false }
  const [updated] = await tx
    .update(users)
    .set({ isReadOnly, updatedAt: now })
    .where(eq(users.id, id))
    .returning()
  if (!updated) throw new Error('User update returned no row')
  return { user: publicUser(updated), changed: true }
}
export async function listUsers(
  db: ServerOrm,
  input: { status?: UserStatus; limit: number; cursor?: string },
) {
  const filter = input.status ?? 'all'
  const cursor = decodePageCursor(input.cursor, { kind: 'users', filter })
  const rows = await db
    .select()
    .from(users)
    .where(
      and(
        input.status ? eq(users.status, input.status) : undefined,
        cursor
          ? or(
              lt(users.createdAt, cursor.value),
              and(eq(users.createdAt, cursor.value), lt(users.id, cursor.id)),
            )
          : undefined,
      ),
    )
    .orderBy(desc(users.createdAt), desc(users.id))
    .limit(input.limit + 1)
  const items = rows.slice(0, input.limit).map(publicUser)
  const last = items.at(-1)
  return {
    items,
    nextCursor:
      rows.length > input.limit && last
        ? encodePageCursor({ kind: 'users', filter, value: last.createdAt, id: last.id })
        : null,
  }
}
/** 事务内停用/启用 + 撤销 authSessions；返回 revokedSessionIds 供提交后广播。 */
export async function applyDisableUser(
  tx: HumanAuthTransaction,
  principal: HumanPrincipal,
  id: number,
  disabled: boolean,
  now: number,
): Promise<{ user: PublicUser; revokedSessionIds: number[]; previousStatus: UserStatus }> {
  if (disabled && id === principal.userId)
    throw new RpcError('CannotDisableSelf', '不能停用当前登录的账号')
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${SUPERADMIN_LOCK_ID})`)
  const [current] = await tx.select().from(users).where(eq(users.id, id)).for('update').limit(1)
  if (!current) throw new RpcError('AccountNotFound', '账号不存在', undefined, 404)
  if (disabled && current.status === 'active' && current.isSuperAdmin) {
    const [superAdminCount] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(users)
      .where(and(eq(users.isSuperAdmin, true), eq(users.status, 'active')))
    if ((superAdminCount?.count ?? 0) <= 1)
      throw new RpcError('LastSuperAdmin', '至少需要保留一名启用状态的超级管理员', undefined, 409)
  }
  const [updated] = await tx
    .update(users)
    .set({ status: disabled ? 'disabled' : 'active', updatedAt: now })
    .where(eq(users.id, id))
    .returning()
  if (!updated) throw new Error('User update returned no row')
  let revokedSessionIds: number[] = []
  if (disabled) {
    const revoked = await tx
      .update(authSessions)
      .set({ revokedAt: now })
      .where(and(eq(authSessions.userId, id), isNull(authSessions.revokedAt)))
      .returning({ id: authSessions.id })
    revokedSessionIds = revoked.map((row) => row.id)
  }
  return {
    user: publicUser(updated),
    revokedSessionIds,
    previousStatus: current.status as UserStatus,
  }
}
export async function disableUser(
  db: ServerOrm,
  sessionRevocations: HumanSessionRevocations,
  principal: HumanPrincipal,
  id: number,
  disabled: boolean,
): Promise<PublicUser> {
  const now = Date.now()
  const result = await db.transaction((tx) => applyDisableUser(tx, principal, id, disabled, now))
  sessionRevocations.publish(result.revokedSessionIds)
  return result.user
}
export async function revokeSessions(
  db: ServerOrm,
  sessionRevocations: HumanSessionRevocations,
  principal: HumanPrincipal,
  userId: number,
  context: AuditRequestContext = {},
): Promise<{ revokedCount: number }> {
  if (!principal.isSuperAdmin && userId !== principal.userId)
    throw new RpcError('PermissionDenied', '不能撤销其他用户的登录会话', undefined, 403)
  const revoked = await db.transaction(async (tx) => {
    const [user] = await tx
      .select({ id: users.id, displayName: users.displayName })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
    if (!user) throw new RpcError('AccountNotFound', '账号不存在', undefined, 404)
    const rows = await tx
      .update(authSessions)
      .set({ revokedAt: Date.now() })
      .where(and(eq(authSessions.userId, userId), isNull(authSessions.revokedAt)))
      .returning({ id: authSessions.id })
    await recordAudit(tx, {
      action: 'user/revokeSessions',
      targetType: 'user',
      targetId: userId,
      targetName: user.displayName,
      actor: await humanActor(tx, principal.userId),
      after: {},
      sourceIp: context.sourceIp ?? null,
      ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
    })
    return rows
  })
  // publish 必须在事务提交之后：审计写失败回滚时不得广播假下线。
  sessionRevocations.publish(revoked.map((row) => row.id))
  return { revokedCount: revoked.length }
}
