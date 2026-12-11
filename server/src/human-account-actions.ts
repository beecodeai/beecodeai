import { and, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm'
import { normalizeAccount } from './account.js'
import { recordAudit } from './audit.js'
import type { ServerOrm } from './db/database.js'
import { accountActions, users } from './db/schema.js'
import { sha256 } from './hash.js'
import {
  type AccountActionStatus,
  type AccountActionType,
  type AuditRequestContext,
  accountDisabled,
  humanActor,
  randomCode,
} from './human-auth-shared.js'
import { decodePageCursor, encodePageCursor } from './page-cursor.js'
import { resolveReachableOrigin } from './request-origin.js'
import { type HumanPrincipal, RpcError } from './rpc.js'

const ACTION_TTL_MS = 7 * 24 * 60 * 60 * 1000

export async function createInvite(
  db: ServerOrm,
  publicUrl: string,
  identifier: string,
  createdByUserId: number,
  context: AuditRequestContext = {},
  requestOrigin?: string,
) {
  const account = normalizeAccount(identifier)
  const now = Date.now()
  const code = randomCode(12)
  const expiresAt = now + ACTION_TTL_MS
  const action = await db.transaction(async (tx) => {
    const [existing] = await tx.select().from(users).where(eq(users.account, account)).limit(1)
    if (existing) {
      if (existing.status === 'disabled') accountDisabled()
      throw new RpcError('AccountAlreadyExists', '账号已存在')
    }
    await tx
      .update(accountActions)
      .set({ revokedAt: now })
      .where(
        and(
          eq(accountActions.actionType, 'invite'),
          eq(accountActions.account, account),
          isNull(accountActions.consumedAt),
          isNull(accountActions.revokedAt),
          gt(accountActions.expiresAt, now),
        ),
      )
    const [created] = await tx
      .insert(accountActions)
      .values({
        actionType: 'invite',
        account,
        userId: null,
        codeHash: sha256(code),
        expiresAt,
        consumedAt: null,
        revokedAt: null,
        createdByUserId,
        createdAt: now,
      })
      .returning()
    if (!created) throw new Error('Invite action insert returned no row')
    await recordAudit(tx, {
      action: 'user/createInvite',
      targetType: 'accountAction',
      targetId: account,
      targetName: account,
      actor: await humanActor(tx, createdByUserId),
      after: { account },
      sourceIp: context.sourceIp ?? null,
      ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
    })
    return created
  })
  const baseUrl = resolveReachableOrigin(requestOrigin, publicUrl)
  return {
    actionId: action.id,
    inviteCode: code,
    inviteUrl: `${baseUrl}/#/invite?code=${encodeURIComponent(code)}&account=${encodeURIComponent(account)}`,
    expiresAt,
  }
}
export async function createPasswordReset(
  db: ServerOrm,
  publicUrl: string,
  userId: number,
  createdByUserId: number,
  context: AuditRequestContext = {},
  requestOrigin?: string,
) {
  const now = Date.now()
  const code = randomCode(12)
  const expiresAt = now + ACTION_TTL_MS
  const action = await db.transaction(async (tx) => {
    const [user] = await tx.select().from(users).where(eq(users.id, userId)).limit(1)
    if (!user) throw new RpcError('AccountNotFound', '账号不存在', undefined, 404)
    if (user.status === 'disabled') accountDisabled()
    await tx
      .update(accountActions)
      .set({ revokedAt: now })
      .where(
        and(
          eq(accountActions.actionType, 'password_reset'),
          eq(accountActions.userId, userId),
          isNull(accountActions.consumedAt),
          isNull(accountActions.revokedAt),
          gt(accountActions.expiresAt, now),
        ),
      )
    const [created] = await tx
      .insert(accountActions)
      .values({
        actionType: 'password_reset',
        account: user.account,
        userId,
        codeHash: sha256(code),
        expiresAt,
        consumedAt: null,
        revokedAt: null,
        createdByUserId,
        createdAt: now,
      })
      .returning()
    if (!created) throw new Error('Password reset action insert returned no row')
    await recordAudit(tx, {
      action: 'user/createPasswordReset',
      targetType: 'user',
      targetId: userId,
      targetName: user.displayName,
      actor: await humanActor(tx, createdByUserId),
      after: {},
      sourceIp: context.sourceIp ?? null,
      ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
    })
    return created
  })
  const baseUrl = resolveReachableOrigin(requestOrigin, publicUrl)
  return {
    actionId: action.id,
    resetCode: code,
    resetUrl: `${baseUrl}/#/password-reset?code=${encodeURIComponent(code)}&account=${encodeURIComponent(action.account)}`,
    expiresAt,
  }
}
export async function listAccountActions(
  db: ServerOrm,
  input: {
    actionType?: AccountActionType
    status?: AccountActionStatus
    userId?: number
    createdByUserId?: number
    account?: string
    limit: number
    cursor?: string
  },
) {
  const filter = JSON.stringify({
    actionType: input.actionType ?? null,
    status: input.status ?? null,
    userId: input.userId ?? null,
    createdByUserId: input.createdByUserId ?? null,
    account: input.account ?? null,
  })
  const cursor = decodePageCursor(input.cursor, { kind: 'accountActions', filter })
  const now = Date.now()
  const statusSql = sql<AccountActionStatus>`CASE
      WHEN ${accountActions.consumedAt} IS NOT NULL THEN 'used'
      WHEN ${accountActions.revokedAt} IS NOT NULL THEN 'revoked'
      WHEN ${accountActions.expiresAt} <= ${now} THEN 'expired'
      ELSE 'pending'
    END`
  const rows = await db
    .select({ action: accountActions, status: statusSql })
    .from(accountActions)
    .where(
      and(
        input.actionType ? eq(accountActions.actionType, input.actionType) : undefined,
        input.status ? sql`${statusSql} = ${input.status}` : undefined,
        input.userId ? eq(accountActions.userId, input.userId) : undefined,
        input.createdByUserId
          ? eq(accountActions.createdByUserId, input.createdByUserId)
          : undefined,
        input.account ? eq(accountActions.account, input.account) : undefined,
        cursor
          ? or(
              lt(accountActions.createdAt, cursor.value),
              and(eq(accountActions.createdAt, cursor.value), lt(accountActions.id, cursor.id)),
            )
          : undefined,
      ),
    )
    .orderBy(desc(accountActions.createdAt), desc(accountActions.id))
    .limit(input.limit + 1)
  const page = rows.slice(0, input.limit)
  const items = page.map(({ action, status }) => ({
    id: action.id,
    actionType: action.actionType as AccountActionType,
    status,
    account: action.account,
    userId: action.userId,
    expiresAt: action.expiresAt,
    consumedAt: action.consumedAt,
    revokedAt: action.revokedAt,
    createdByUserId: action.createdByUserId,
    createdAt: action.createdAt,
  }))
  const last = items.at(-1)
  return {
    items,
    nextCursor:
      rows.length > input.limit && last
        ? encodePageCursor({ kind: 'accountActions', filter, value: last.createdAt, id: last.id })
        : null,
  }
}
export async function revokeAccountAction(
  db: ServerOrm,
  principal: HumanPrincipal,
  id: number,
  context: AuditRequestContext = {},
): Promise<{ revoked: true }> {
  const now = Date.now()
  await db.transaction(async (tx) => {
    // 不加行锁：普通读只用于权限判断，成败由下面的条件 UPDATE 决定。
    const [action] = await tx
      .select()
      .from(accountActions)
      .where(eq(accountActions.id, id))
      .limit(1)
    if (!action) throw new RpcError('ActionCodeInvalid', '账号操作不存在')
    if (!principal.isSuperAdmin && action.createdByUserId !== principal.userId)
      throw new RpcError('PermissionDenied', '不能撤销其他用户创建的账号操作', undefined, 403)
    const [revokedRow] = await tx
      .update(accountActions)
      .set({ revokedAt: now })
      .where(
        and(
          eq(accountActions.id, id),
          isNull(accountActions.consumedAt),
          isNull(accountActions.revokedAt),
          gt(accountActions.expiresAt, now),
        ),
      )
      .returning({ id: accountActions.id })
    if (!revokedRow) {
      // 未命中：读回真实状态。已撤销 → 幂等成功；已使用 / 已过期 → 与串行时一致的错误。
      const [fresh] = await tx
        .select()
        .from(accountActions)
        .where(eq(accountActions.id, id))
        .limit(1)
      if (!fresh) throw new RpcError('ActionCodeInvalid', '账号操作不存在')
      if (fresh.consumedAt !== null) throw new RpcError('ActionAlreadyUsed', '该账号操作已被使用')
      if (fresh.revokedAt !== null) return
      throw new RpcError('ActionExpired', '该账号操作已过期')
    }
    await recordAudit(tx, {
      action: 'user/revokeAccountAction',
      targetType: 'accountAction',
      targetId: action.id,
      targetName: action.account,
      actor: await humanActor(tx, principal.userId),
      before: { actionType: action.actionType, account: action.account },
      sourceIp: context.sourceIp ?? null,
      ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
    })
  })
  return { revoked: true }
}
