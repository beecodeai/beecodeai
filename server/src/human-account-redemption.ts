import { randomBytes } from 'node:crypto'
import { and, eq, gt, isNull } from 'drizzle-orm'
import { normalizeAccount } from './account.js'
import { recordAudit } from './audit.js'
import type { ServerOrm } from './db/database.js'
import { accountActions, authSessions, users } from './db/schema.js'
import { sha256 } from './hash.js'
import {
  type AccountActionStatus,
  type AuditRequestContext,
  accountDisabled,
  hashHumanPassword,
  publicUser,
  type SessionResult,
} from './human-auth-shared.js'
import type { HumanSessionRevocations } from './human-session-revocations.js'
import { mapPostgresError } from './postgres-errors.js'
import { RpcError } from './rpc.js'

function postgresErrorFact(error: unknown): { code: string; constraint?: string } | null {
  let current = error
  const seen = new Set<unknown>()
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current)
    if ('code' in current && typeof current.code === 'string')
      return {
        code: current.code,
        ...('constraint' in current && typeof current.constraint === 'string'
          ? { constraint: current.constraint }
          : {}),
      }
    current = 'cause' in current ? current.cause : undefined
  }
  return null
}

function actionState(action: typeof accountActions.$inferSelect, now: number): AccountActionStatus {
  if (action.consumedAt !== null) return 'used'
  if (action.revokedAt !== null) return 'revoked'
  if (action.expiresAt <= now) return 'expired'
  return 'pending'
}

function assertActionPending(action: typeof accountActions.$inferSelect, now: number): void {
  switch (actionState(action, now)) {
    case 'used':
      throw new RpcError('ActionAlreadyUsed', '该账号操作已被使用')
    case 'revoked':
      throw new RpcError('ActionRevoked', '该账号操作已被撤销')
    case 'expired':
      throw new RpcError('ActionExpired', '该账号操作已过期')
    case 'pending':
      return
  }
}

export async function completeInvite(
  db: ServerOrm,
  input: {
    account: string
    inviteCode: string
    displayName: string
    password: string
  },
  context: AuditRequestContext = {},
): Promise<SessionResult> {
  const account = normalizeAccount(input.account)
  const codeHash = sha256(input.inviteCode)
  const passwordHash = await hashHumanPassword(input.password)
  const token = randomBytes(32).toString('base64url')
  const tokenHash = sha256(token)
  const now = Date.now()
  try {
    return await db.transaction(async (tx) => {
      const [action] = await tx
        .select()
        .from(accountActions)
        .where(and(eq(accountActions.codeHash, codeHash), eq(accountActions.actionType, 'invite')))
        .for('update')
        .limit(1)
      if (!action) throw new RpcError('ActionCodeInvalid', '邀请码无效')
      assertActionPending(action, now)
      if (action.account !== account)
        throw new RpcError('ActionEmailMismatch', '账号与邀请码不匹配')
      const [existing] = await tx.select().from(users).where(eq(users.account, account)).limit(1)
      if (existing) {
        if (existing.status === 'disabled') accountDisabled()
        throw new RpcError('AccountAlreadyExists', '账号已存在')
      }
      const [user] = await tx
        .insert(users)
        .values({
          account,
          displayName: input.displayName,
          status: 'active',
          passwordHash,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
      if (!user) throw new Error('User insert returned no row')
      const [consumed] = await tx
        .update(accountActions)
        .set({ consumedAt: now })
        .where(and(eq(accountActions.id, action.id), isNull(accountActions.consumedAt)))
        .returning({ id: accountActions.id })
      if (!consumed) throw new RpcError('ActionAlreadyUsed', '邀请码已被使用')
      const [session] = await tx
        .insert(authSessions)
        .values({ userId: user.id, tokenHash, createdAt: now })
        .returning()
      if (!session) throw new Error('Human session insert returned no row')
      await recordAudit(tx, {
        action: 'auth/completeInvite',
        targetType: 'user',
        targetId: user.id,
        targetName: user.displayName,
        actor: { type: 'anonymous' },
        after: { account: user.account, displayName: user.displayName },
        sourceIp: context.sourceIp ?? null,
        ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
      })
      return { token, user: publicUser(user), authSession: { id: session.id, createdAt: now } }
    })
  } catch (error) {
    const fact = postgresErrorFact(error)
    if (fact?.code === '23505' && fact.constraint === 'idx_users_account') {
      const [existing] = await db
        .select({ status: users.status })
        .from(users)
        .where(eq(users.account, account))
        .limit(1)
      if (existing?.status === 'disabled') accountDisabled()
      throw new RpcError('AccountAlreadyExists', '账号已存在')
    }
    throw mapPostgresError(error)
  }
}
export async function completePasswordReset(
  db: ServerOrm,
  sessionRevocations: HumanSessionRevocations,
  input: {
    account: string
    resetCode: string
    password: string
  },
  context: AuditRequestContext = {},
): Promise<SessionResult> {
  const account = normalizeAccount(input.account)
  const codeHash = sha256(input.resetCode)
  const passwordHash = await hashHumanPassword(input.password)
  const token = randomBytes(32).toString('base64url')
  const tokenHash = sha256(token)
  const now = Date.now()
  let revokedSessionIds: number[] = []
  const result = await db.transaction(async (tx) => {
    // 不加行锁：把并发胜负交给下面的条件 UPDATE。这里的读只用于「重置码无效 / 账号不匹配」这类
    // 与并发无关的判断，状态判断只是提前失败，最终以 UPDATE 是否命中为准。
    const [action] = await tx
      .select()
      .from(accountActions)
      .where(
        and(eq(accountActions.codeHash, codeHash), eq(accountActions.actionType, 'password_reset')),
      )
      .limit(1)
    if (!action) throw new RpcError('ActionCodeInvalid', '重置码无效')
    assertActionPending(action, now)
    if (action.account !== account) throw new RpcError('ActionEmailMismatch', '账号与重置码不匹配')
    const [user] = await tx
      .select()
      .from(users)
      .where(eq(users.id, action.userId as number))
      .limit(1)
    if (!user) throw new RpcError('AccountNotFound', '账号不存在', undefined, 404)
    if (user.status === 'disabled') accountDisabled()
    // 谓词必须同时判「未使用 / 未撤销 / 未过期」：删掉行锁后，撤销可能比兑换先提交，
    // 只判 consumedAt 会让被撤销的码仍然改掉密码。
    const [consumed] = await tx
      .update(accountActions)
      .set({ consumedAt: now })
      .where(
        and(
          eq(accountActions.id, action.id),
          isNull(accountActions.consumedAt),
          isNull(accountActions.revokedAt),
          gt(accountActions.expiresAt, now),
        ),
      )
      .returning({ id: accountActions.id })
    if (!consumed) {
      // 未命中：读回真实状态，给出与串行时一致的错误。
      const [fresh] = await tx
        .select()
        .from(accountActions)
        .where(eq(accountActions.id, action.id))
        .limit(1)
      if (!fresh) throw new RpcError('ActionCodeInvalid', '重置码无效')
      assertActionPending(fresh, now)
      throw new RpcError('ActionAlreadyUsed', '重置码已被使用')
    }
    await tx.update(users).set({ passwordHash, updatedAt: now }).where(eq(users.id, user.id))
    await tx
      .update(accountActions)
      .set({ revokedAt: now })
      .where(
        and(
          eq(accountActions.actionType, 'password_reset'),
          eq(accountActions.userId, user.id),
          isNull(accountActions.consumedAt),
          isNull(accountActions.revokedAt),
          gt(accountActions.expiresAt, now),
        ),
      )
    const revoked = await tx
      .update(authSessions)
      .set({ revokedAt: now })
      .where(and(eq(authSessions.userId, user.id), isNull(authSessions.revokedAt)))
      .returning({ id: authSessions.id })
    revokedSessionIds = revoked.map((row) => row.id)
    const [session] = await tx
      .insert(authSessions)
      .values({ userId: user.id, tokenHash, createdAt: now })
      .returning()
    if (!session) throw new Error('Human session insert returned no row')
    await recordAudit(tx, {
      action: 'auth/completePasswordReset',
      targetType: 'user',
      targetId: user.id,
      targetName: user.displayName,
      actor: { type: 'anonymous' },
      after: {},
      sourceIp: context.sourceIp ?? null,
      ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
    })
    return { token, user: publicUser(user), authSession: { id: session.id, createdAt: now } }
  })
  sessionRevocations.publish(revokedSessionIds)
  return result
}
