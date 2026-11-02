import { randomBytes, randomInt } from 'node:crypto'
import { and, asc, desc, eq, gt, gte, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { type AuditActor, type AuditFields, putChanged, recordAudit } from './audit.js'
import type { ServerOrm } from './db/database.js'
import { accountActions, authSessions, users } from './db/schema.js'
import { sha256 } from './hash.js'
import type { HumanSessionRevocations } from './human-session-revocations.js'
import {
  BUILT_IN_OWNER_EMAIL,
  hasLoginableSuperAdmin,
  OWNER_BOOTSTRAP_LOCK_ID,
} from './owner-provisioning.js'
import { decodePageCursor, encodePageCursor } from './page-cursor.js'
import { mapPostgresError } from './postgres-errors.js'
import { resolveShareLinkBaseUrl } from './request-origin.js'
import { type HumanPrincipal, RpcError } from './rpc.js'

type HumanAuthTransaction = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]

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
// 末位 active 超管保护与角色授予共用的事务级 advisory lock，串行化会改变超管集合的操作。
const SUPERADMIN_LOCK_ID = 43_162_002
const ACTION_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** Human 登录会话的绝对有效期；从 authSessions.createdAt 现算，不落库。 */
export const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000
const CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

const codePointLength = (value: string) => [...value].length

export const EmailSchema = z
  .string()
  .trim()
  .max(254)
  .email()
  .transform((value) => value.toLowerCase())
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
/** 登录标识：邮箱，或内置管理员的简写 admin。 */
export const LoginIdentifierSchema = z.string().trim().min(1).max(254)

/** admin（任意大小写）映射到内置管理员邮箱；其余按邮箱规范化。 */
export function normalizeLoginIdentifier(identifier: string): string {
  const normalized = identifier.trim().toLowerCase()
  if (normalized === 'admin') return BUILT_IN_OWNER_EMAIL
  const parsed = EmailSchema.safeParse(normalized)
  if (!parsed.success) throw new RpcError('InvalidParams', '邮箱格式不正确')
  return parsed.data
}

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
  email: string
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

interface HumanAuthOptions {
  publicUrl: string
  bootstrapCode?: string
  sessionRevocations: HumanSessionRevocations
  log?: (message: string) => void
}

function publicUser(user: typeof users.$inferSelect): PublicUser {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    status: user.status as UserStatus,
    isSuperAdmin: user.isSuperAdmin,
    isReadOnly: user.isReadOnly,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  }
}

function randomCode(length: number): string {
  return Array.from({ length }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('')
}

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

function sessionInvalid(): never {
  throw new RpcError('HumanSessionInvalid', '登录状态已失效，请重新登录', undefined, 401)
}

/** authSessions 行级有效性：未撤销 + 未过 90 天绝对有效期；用户 active 另判。 */
export function authSessionValidCondition(now: number = Date.now()) {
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

function accountDisabled(status = 409): never {
  throw new RpcError('AccountDisabled', '账号已被停用，请联系管理员', undefined, status)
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

export class HumanAuthService {
  private bootstrapCode: string | null
  private bootstrapInitialization: Promise<string | null> | null = null
  private readonly log: (message: string) => void

  constructor(
    private readonly db: ServerOrm,
    private readonly options: HumanAuthOptions,
  ) {
    const configured = options.bootstrapCode
    if (configured === undefined) this.bootstrapCode = null
    else {
      const parsed = BootstrapCodeSchema.safeParse(configured)
      if (!parsed.success)
        throw new Error('BEECODEAI_SERVER_BOOTSTRAP_CODE must contain exactly 8 characters')
      this.bootstrapCode = parsed.data
    }
    this.log = options.log ?? console.log
  }

  async initializeBootstrap(): Promise<string | null> {
    if (!this.bootstrapInitialization)
      this.bootstrapInitialization = this.initializeBootstrapInternal().catch((error) => {
        this.bootstrapInitialization = null
        throw error
      })
    return this.bootstrapInitialization
  }

  /** 未认领时给公开引导入口用的登录码；已初始化返回 null。 */
  async activeBootstrapCode(): Promise<string | null> {
    return this.initializeBootstrap()
  }

  /** 返回当前有效的登录码；已初始化时返回 null（不再需要认领）。 */
  private async initializeBootstrapInternal(): Promise<string | null> {
    if (await this.isInitialized()) return null
    if (this.bootstrapCode === null) {
      this.bootstrapCode = randomCode(8)
      this.log(`BEECODEAI_SERVER_BOOTSTRAP_CODE=${this.bootstrapCode}`)
    }
    return this.bootstrapCode
  }

  /**
   * health.initialized：只回答"能不能登录"——存在启用中、且已设密码的超管。
   * 可认领状态是同表的互补条件（启用的超管且 passwordHash IS NULL），
   * 所以 initialized=false 时必然有人可认领，不会给出走不通的认领入口。
   */
  async isInitialized(): Promise<boolean> {
    return hasLoginableSuperAdmin(this.db)
  }

  /** 审计用的人 actor：按 userId 取 displayName 快照；查不到 fail-closed。 */
  private async humanActor(tx: HumanAuthTransaction, userId: number): Promise<AuditActor> {
    const [row] = await tx
      .select({ displayName: users.displayName })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
    if (!row) throw new RpcError('InternalError', '服务器内部错误，请稍后重试', undefined, 500)
    return { type: 'user', userId, name: row.displayName }
  }

  /**
   * 认领：登录码只用来设置密码，不创建账号、不建默认数据。
   * 目标按状态找（启用的超管、还没有密码），与 health 的判据互补，
   * 所以不会出现"有超管却认领不到"。
   */
  async bootstrap(
    input: { bootstrapCode: string; password: string },
    context: AuditRequestContext = {},
  ): Promise<SessionResult> {
    await this.initializeBootstrap()
    if (await this.isInitialized())
      throw new RpcError('SystemAlreadyInitialized', '系统已完成初始化')
    if (input.bootstrapCode !== this.bootstrapCode)
      throw new RpcError('BootstrapCodeInvalid', '登录码无效')
    const passwordHash = await hashHumanPassword(input.password)
    const token = randomBytes(32).toString('base64url')
    const tokenHash = sha256(token)
    const createdAt = Date.now()
    try {
      const result = await this.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${OWNER_BOOTSTRAP_LOCK_ID})`)
        const [owner] = await tx
          .select()
          .from(users)
          .where(
            and(
              eq(users.isSuperAdmin, true),
              eq(users.status, 'active'),
              isNull(users.passwordHash),
            ),
          )
          .orderBy(asc(users.id))
          .for('update')
          .limit(1)
        if (!owner) throw new RpcError('SystemAlreadyInitialized', '系统已完成初始化')
        const [claimed] = await tx
          .update(users)
          .set({ passwordHash, updatedAt: createdAt })
          .where(and(eq(users.id, owner.id), isNull(users.passwordHash)))
          .returning()
        if (!claimed) throw new RpcError('SystemAlreadyInitialized', '系统已完成初始化')
        const [session] = await tx
          .insert(authSessions)
          .values({ userId: claimed.id, tokenHash, createdAt })
          .returning()
        if (!session) throw new Error('Human session insert returned no row')
        await recordAudit(tx, {
          action: 'auth/bootstrap',
          targetType: 'user',
          targetId: claimed.id,
          targetName: claimed.displayName,
          actor: { type: 'anonymous' },
          after: { userId: claimed.id, email: claimed.email, passwordSet: true },
          sourceIp: context.sourceIp ?? null,
          ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
        })
        return {
          token,
          user: publicUser(claimed),
          authSession: { id: session.id, createdAt },
        }
      })
      this.bootstrapCode = null
      return result
    } catch (error) {
      throw mapPostgresError(error)
    }
  }

  async login(
    identifier: string,
    password: string,
    context: AuditRequestContext = {},
  ): Promise<SessionResult> {
    const email = normalizeLoginIdentifier(identifier)
    const [user] = await this.db.select().from(users).where(eq(users.email, email)).limit(1)
    if (!user) throw new RpcError('AccountNotFound', '账号不存在', undefined, 401)
    if (user.status === 'disabled') accountDisabled(401)
    // 没有密码就不做密码校验（fail closed）：预创建的管理员还没认领。
    if (user.passwordHash === null)
      throw new RpcError(
        'OwnerNotClaimed',
        '管理员还没有设置密码，请先用登录码设置管理员密码',
        undefined,
        409,
      )
    if (!(await verifyHumanPassword(user.passwordHash, password)))
      throw new RpcError('PasswordIncorrect', '密码错误', undefined, 401)
    return this.createSession(user, context)
  }

  /** 登录成功：authSessions 创建与审计在同一事务（A 类 fail-closed）。 */
  private async createSession(
    user: typeof users.$inferSelect,
    context: AuditRequestContext,
  ): Promise<SessionResult> {
    const token = randomBytes(32).toString('base64url')
    const createdAt = Date.now()
    const session = await this.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(authSessions)
        .values({ userId: user.id, tokenHash: sha256(token), createdAt })
        .returning()
      if (!created) throw new Error('Human session insert returned no row')
      await recordAudit(tx, {
        action: 'auth/login',
        targetType: 'user',
        targetId: user.email,
        targetName: user.displayName,
        actor: { type: 'user', userId: user.id, name: user.displayName },
        after: { sessionId: created.id },
        sourceIp: context.sourceIp ?? null,
        ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
      })
      return created
    })
    return { token, user: publicUser(user), authSession: { id: session.id, createdAt } }
  }

  async authenticateHumanToken(rawToken: string): Promise<HumanPrincipal> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(rawToken)) sessionInvalid()
    const [row] = await this.db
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

  async me(principal: HumanPrincipal) {
    const [row] = await this.db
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

  async logout(
    rawToken: string | undefined,
    context: AuditRequestContext = {},
  ): Promise<{ success: true }> {
    if (!rawToken || !/^[A-Za-z0-9_-]{43}$/.test(rawToken)) return { success: true }
    const revokedAt = Date.now()
    const tokenHash = sha256(rawToken)
    const revokedIds = await this.db.transaction(async (tx) => {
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
    this.options.sessionRevocations.publish(revokedIds)
    return { success: true }
  }

  async changePassword(
    principal: HumanPrincipal,
    currentPassword: string,
    newPassword: string,
    context: AuditRequestContext = {},
  ): Promise<{ success: true }> {
    const [user] = await this.db.select().from(users).where(eq(users.id, principal.userId)).limit(1)
    if (!user) sessionInvalid()
    if (user.status === 'disabled') accountDisabled(401)
    // 类型收窄 + fail-closed：能建会话的路径都写过密码，所以「已登录但密码为空」不可达；
    // 真遇到就按未认领拒绝，不做静默兜底，也不额外加防御逻辑。
    if (user.passwordHash === null)
      throw new RpcError(
        'OwnerNotClaimed',
        '管理员还没有设置密码，请先用登录码设置管理员密码',
        undefined,
        409,
      )
    if (!(await verifyHumanPassword(user.passwordHash, currentPassword)))
      throw new RpcError('CurrentPasswordIncorrect', '当前密码错误', undefined, 401)
    const passwordHash = await hashHumanPassword(newPassword)
    const now = Date.now()
    let revokedSessionIds: number[] = []
    await this.db.transaction(async (tx) => {
      await tx.update(users).set({ passwordHash, updatedAt: now }).where(eq(users.id, user.id))
      // 改密后撤销本人在其它设备上的会话；保留当前会话（调用方已用当前密码证明身份）。
      const revoked = await tx
        .update(authSessions)
        .set({ revokedAt: now })
        .where(
          and(
            eq(authSessions.userId, user.id),
            ne(authSessions.id, principal.authSessionId),
            isNull(authSessions.revokedAt),
          ),
        )
        .returning({ id: authSessions.id })
      revokedSessionIds = revoked.map((row) => row.id)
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
      await recordAudit(tx, {
        action: 'auth/changePassword',
        targetType: 'user',
        targetId: user.id,
        targetName: user.displayName,
        actor: { type: 'user', userId: user.id, name: user.displayName },
        after: {},
        sourceIp: context.sourceIp ?? null,
        ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
      })
    })
    // 广播必须在事务提交之后：审计失败回滚撤销时不得广播。
    this.options.sessionRevocations.publish(revokedSessionIds)
    return { success: true }
  }

  async completeInvite(
    input: {
      email: string
      inviteCode: string
      displayName: string
      password: string
    },
    context: AuditRequestContext = {},
  ): Promise<SessionResult> {
    const codeHash = sha256(input.inviteCode)
    const passwordHash = await hashHumanPassword(input.password)
    const token = randomBytes(32).toString('base64url')
    const tokenHash = sha256(token)
    const now = Date.now()
    try {
      return await this.db.transaction(async (tx) => {
        const [action] = await tx
          .select()
          .from(accountActions)
          .where(
            and(eq(accountActions.codeHash, codeHash), eq(accountActions.actionType, 'invite')),
          )
          .for('update')
          .limit(1)
        if (!action) throw new RpcError('ActionCodeInvalid', '邀请码无效')
        assertActionPending(action, now)
        if (action.email !== input.email)
          throw new RpcError('ActionEmailMismatch', '邮箱与邀请码不匹配')
        const [existing] = await tx
          .select()
          .from(users)
          .where(eq(users.email, input.email))
          .limit(1)
        if (existing) {
          if (existing.status === 'disabled') accountDisabled()
          throw new RpcError('AccountAlreadyExists', '账号已存在')
        }
        const [user] = await tx
          .insert(users)
          .values({
            email: input.email,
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
          after: { email: user.email, displayName: user.displayName },
          sourceIp: context.sourceIp ?? null,
          ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
        })
        return { token, user: publicUser(user), authSession: { id: session.id, createdAt: now } }
      })
    } catch (error) {
      const fact = postgresErrorFact(error)
      if (fact?.code === '23505' && fact.constraint === 'idx_users_email') {
        const [existing] = await this.db
          .select({ status: users.status })
          .from(users)
          .where(eq(users.email, input.email))
          .limit(1)
        if (existing?.status === 'disabled') accountDisabled()
        throw new RpcError('AccountAlreadyExists', '账号已存在')
      }
      throw mapPostgresError(error)
    }
  }

  async completePasswordReset(
    input: {
      email: string
      resetCode: string
      password: string
    },
    context: AuditRequestContext = {},
  ): Promise<SessionResult> {
    const codeHash = sha256(input.resetCode)
    const passwordHash = await hashHumanPassword(input.password)
    const token = randomBytes(32).toString('base64url')
    const tokenHash = sha256(token)
    const now = Date.now()
    let revokedSessionIds: number[] = []
    const result = await this.db.transaction(async (tx) => {
      const [action] = await tx
        .select()
        .from(accountActions)
        .where(
          and(
            eq(accountActions.codeHash, codeHash),
            eq(accountActions.actionType, 'password_reset'),
          ),
        )
        .for('update')
        .limit(1)
      if (!action) throw new RpcError('ActionCodeInvalid', '重置码无效')
      assertActionPending(action, now)
      if (action.email !== input.email)
        throw new RpcError('ActionEmailMismatch', '邮箱与重置码不匹配')
      const [user] = await tx
        .select()
        .from(users)
        .where(eq(users.id, action.userId as number))
        .limit(1)
      if (!user) throw new RpcError('AccountNotFound', '账号不存在', undefined, 404)
      if (user.status === 'disabled') accountDisabled()
      const [consumed] = await tx
        .update(accountActions)
        .set({ consumedAt: now })
        .where(and(eq(accountActions.id, action.id), isNull(accountActions.consumedAt)))
        .returning({ id: accountActions.id })
      if (!consumed) throw new RpcError('ActionAlreadyUsed', '重置码已被使用')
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
    this.options.sessionRevocations.publish(revokedSessionIds)
    return result
  }

  /** 事务内超管升降级；供路由把“状态写入 + 撤权级联”组合进同一事务。 */
  async applySetSuperAdmin(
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

  async setSuperAdmin(id: number, isSuperAdmin: boolean): Promise<PublicUser> {
    const result = await this.db.transaction((tx) =>
      this.applySetSuperAdmin(tx, id, isSuperAdmin, Date.now()),
    )
    return result.user
  }

  /**
   * 事务内只读开关；供路由把「状态写入 + 审计」组合进同一事务（与 applySetSuperAdmin 一致）。
   * 不能把自己设为只读：只读后连本接口也写不了，无法自助恢复。
   */
  async applySetReadOnly(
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

  async listUsers(input: { status?: UserStatus; limit: number; cursor?: string }) {
    const filter = input.status ?? 'all'
    const cursor = decodePageCursor(input.cursor, { kind: 'users', filter })
    const rows = await this.db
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
  async applyDisableUser(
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

  async disableUser(principal: HumanPrincipal, id: number, disabled: boolean): Promise<PublicUser> {
    const now = Date.now()
    const result = await this.db.transaction((tx) =>
      this.applyDisableUser(tx, principal, id, disabled, now),
    )
    this.options.sessionRevocations.publish(result.revokedSessionIds)
    return result.user
  }

  async createInvite(
    email: string,
    createdByUserId: number,
    context: AuditRequestContext = {},
    requestOrigin?: string,
  ) {
    const now = Date.now()
    const code = randomCode(12)
    const expiresAt = now + ACTION_TTL_MS
    const action = await this.db.transaction(async (tx) => {
      const [existing] = await tx.select().from(users).where(eq(users.email, email)).limit(1)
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
            eq(accountActions.email, email),
            isNull(accountActions.consumedAt),
            isNull(accountActions.revokedAt),
            gt(accountActions.expiresAt, now),
          ),
        )
      const [created] = await tx
        .insert(accountActions)
        .values({
          actionType: 'invite',
          email,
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
        targetId: email,
        targetName: email,
        actor: await this.humanActor(tx, createdByUserId),
        after: { email },
        sourceIp: context.sourceIp ?? null,
        ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
      })
      return created
    })
    const baseUrl = resolveShareLinkBaseUrl(requestOrigin, this.options.publicUrl)
    return {
      actionId: action.id,
      inviteCode: code,
      inviteUrl: `${baseUrl}/#/invite?code=${encodeURIComponent(code)}`,
      expiresAt,
    }
  }

  async createPasswordReset(
    userId: number,
    createdByUserId: number,
    context: AuditRequestContext = {},
    requestOrigin?: string,
  ) {
    const now = Date.now()
    const code = randomCode(12)
    const expiresAt = now + ACTION_TTL_MS
    const action = await this.db.transaction(async (tx) => {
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
          email: user.email,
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
        actor: await this.humanActor(tx, createdByUserId),
        after: {},
        sourceIp: context.sourceIp ?? null,
        ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
      })
      return created
    })
    const baseUrl = resolveShareLinkBaseUrl(requestOrigin, this.options.publicUrl)
    return {
      actionId: action.id,
      resetCode: code,
      resetUrl: `${baseUrl}/#/password-reset?code=${encodeURIComponent(code)}`,
      expiresAt,
    }
  }

  async listAccountActions(input: {
    actionType?: AccountActionType
    status?: AccountActionStatus
    userId?: number
    createdByUserId?: number
    email?: string
    limit: number
    cursor?: string
  }) {
    const filter = JSON.stringify({
      actionType: input.actionType ?? null,
      status: input.status ?? null,
      userId: input.userId ?? null,
      createdByUserId: input.createdByUserId ?? null,
      email: input.email ?? null,
    })
    const cursor = decodePageCursor(input.cursor, { kind: 'accountActions', filter })
    const now = Date.now()
    const statusSql = sql<AccountActionStatus>`CASE
      WHEN ${accountActions.consumedAt} IS NOT NULL THEN 'used'
      WHEN ${accountActions.revokedAt} IS NOT NULL THEN 'revoked'
      WHEN ${accountActions.expiresAt} <= ${now} THEN 'expired'
      ELSE 'pending'
    END`
    const rows = await this.db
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
          input.email ? eq(accountActions.email, input.email) : undefined,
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
      email: action.email,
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

  async revokeAccountAction(
    principal: HumanPrincipal,
    id: number,
    context: AuditRequestContext = {},
  ): Promise<{ revoked: true }> {
    const now = Date.now()
    await this.db.transaction(async (tx) => {
      const [action] = await tx
        .select()
        .from(accountActions)
        .where(eq(accountActions.id, id))
        .for('update')
        .limit(1)
      if (!action) throw new RpcError('ActionCodeInvalid', '账号操作不存在')
      if (!principal.isSuperAdmin && action.createdByUserId !== principal.userId)
        throw new RpcError('PermissionDenied', '不能撤销其他用户创建的账号操作', undefined, 403)
      if (action.consumedAt !== null) throw new RpcError('ActionAlreadyUsed', '该账号操作已被使用')
      if (action.revokedAt !== null) return
      if (action.expiresAt <= now) throw new RpcError('ActionExpired', '该账号操作已过期')
      await tx.update(accountActions).set({ revokedAt: now }).where(eq(accountActions.id, id))
      await recordAudit(tx, {
        action: 'user/revokeAccountAction',
        targetType: 'accountAction',
        targetId: action.id,
        targetName: action.email,
        actor: await this.humanActor(tx, principal.userId),
        before: { actionType: action.actionType, email: action.email },
        sourceIp: context.sourceIp ?? null,
        ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
      })
    })
    return { revoked: true }
  }

  async revokeSessions(
    principal: HumanPrincipal,
    userId: number,
    context: AuditRequestContext = {},
  ): Promise<{ revokedCount: number }> {
    if (!principal.isSuperAdmin && userId !== principal.userId)
      throw new RpcError('PermissionDenied', '不能撤销其他用户的登录会话', undefined, 403)
    const revoked = await this.db.transaction(async (tx) => {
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
        actor: await this.humanActor(tx, principal.userId),
        after: {},
        sourceIp: context.sourceIp ?? null,
        ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
      })
      return rows
    })
    // publish 必须在事务提交之后：审计写失败回滚时不得广播假下线。
    this.options.sessionRevocations.publish(revoked.map((row) => row.id))
    return { revokedCount: revoked.length }
  }

  async recoverAccount(email: string, password: string): Promise<void> {
    const passwordHash = await hashHumanPassword(password)
    const now = Date.now()
    let revokedSessionIds: number[] = []
    await this.db.transaction(async (tx) => {
      const [user] = await tx
        .select()
        .from(users)
        .where(eq(users.email, email))
        .for('update')
        .limit(1)
      if (!user) throw new RpcError('AccountNotFound', '账号不存在', undefined, 404)
      // 离线恢复无登录身份：按既有 anonymous actor 记录；before/after 只留状态变化。
      const before: AuditFields = {}
      const after: AuditFields = {}
      putChanged(before, after, 'status', user.status, 'active')
      await tx
        .update(users)
        .set({ status: 'active', passwordHash, updatedAt: now })
        .where(eq(users.id, user.id))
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
      // 审计与口令重置同事务：审计写失败则整体回滚（fail-closed）。
      await recordAudit(tx, {
        action: 'auth/recoverAccount',
        targetType: 'user',
        targetId: user.id,
        targetName: user.displayName,
        actor: { type: 'anonymous' },
        before,
        after,
      })
    })
    this.options.sessionRevocations.publish(revokedSessionIds)
  }
}
