import { randomBytes } from 'node:crypto'
import { and, asc, eq, gt, isNull, ne } from 'drizzle-orm'
import { normalizeAccount } from './account.js'
import { type AuditFields, putChanged, recordAudit } from './audit.js'
import type { ServerOrm } from './db/database.js'
import { accountActions, authSessions, users } from './db/schema.js'
import { sha256 } from './hash.js'
import {
  createInvite,
  createPasswordReset,
  listAccountActions,
  revokeAccountAction,
} from './human-account-actions.js'
import { completeInvite, completePasswordReset } from './human-account-redemption.js'
import {
  type AccountActionStatus,
  type AccountActionType,
  type AuditRequestContext,
  accountDisabled,
  BootstrapCodeSchema,
  type HumanAuthTransaction,
  hashHumanPassword,
  type PublicUser,
  publicUser,
  randomCode,
  type SessionResult,
  type UserStatus,
  verifyHumanPassword,
} from './human-auth-shared.js'
import { authenticateHumanToken, logout, me, sessionInvalid } from './human-session.js'
import type { HumanSessionRevocations } from './human-session-revocations.js'
import {
  applyDisableUser,
  applySetReadOnly,
  applySetSuperAdmin,
  disableUser,
  listUsers,
  revokeSessions,
  setSuperAdmin,
} from './human-user-admin.js'
import { hasLoginableSuperAdmin } from './owner-provisioning.js'
import { mapPostgresError } from './postgres-errors.js'
import { type HumanPrincipal, RpcError } from './rpc.js'

interface HumanAuthOptions {
  publicUrl: string
  bootstrapCode?: string
  sessionRevocations: HumanSessionRevocations
  log?: (message: string) => void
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
        // 不加 advisory：并行认领由下面的行锁 + 条件更新串起来，只有一个能命中；
        // 首次预创建（owner-provisioning）仍持有自己的 advisory，那条不在这里。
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
          after: { userId: claimed.id, account: claimed.account, passwordSet: true },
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
    const account = normalizeAccount(identifier)
    const [user] = await this.db.select().from(users).where(eq(users.account, account)).limit(1)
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
        targetId: user.account,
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
            ne(authSessions.id, principal.authSessionId ?? 0),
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

  async authenticateHumanToken(rawToken: string): Promise<HumanPrincipal> {
    return authenticateHumanToken(this.db, rawToken)
  }

  async me(principal: HumanPrincipal) {
    return me(this.db, principal)
  }

  async logout(rawToken: string | undefined, context: AuditRequestContext = {}) {
    return logout(this.db, this.options.sessionRevocations, rawToken, context)
  }

  async completeInvite(
    input: { account: string; inviteCode: string; displayName: string; password: string },
    context: AuditRequestContext = {},
  ): Promise<SessionResult> {
    return completeInvite(this.db, input, context)
  }

  async completePasswordReset(
    input: { account: string; resetCode: string; password: string },
    context: AuditRequestContext = {},
  ): Promise<SessionResult> {
    return completePasswordReset(this.db, this.options.sessionRevocations, input, context)
  }

  async applySetSuperAdmin(
    tx: HumanAuthTransaction,
    id: number,
    isSuperAdmin: boolean,
    now: number,
  ) {
    return applySetSuperAdmin(tx, id, isSuperAdmin, now)
  }

  async setSuperAdmin(id: number, isSuperAdmin: boolean): Promise<PublicUser> {
    return setSuperAdmin(this.db, id, isSuperAdmin)
  }

  async applySetReadOnly(
    tx: HumanAuthTransaction,
    principal: HumanPrincipal,
    id: number,
    isReadOnly: boolean,
    now: number,
  ) {
    return applySetReadOnly(tx, principal, id, isReadOnly, now)
  }

  async listUsers(input: { status?: UserStatus; limit: number; cursor?: string }) {
    return listUsers(this.db, input)
  }

  async applyDisableUser(
    tx: HumanAuthTransaction,
    principal: HumanPrincipal,
    id: number,
    disabled: boolean,
    now: number,
  ) {
    return applyDisableUser(tx, principal, id, disabled, now)
  }

  async disableUser(principal: HumanPrincipal, id: number, disabled: boolean): Promise<PublicUser> {
    return disableUser(this.db, this.options.sessionRevocations, principal, id, disabled)
  }

  async createInvite(
    identifier: string,
    createdByUserId: number,
    context: AuditRequestContext = {},
    requestOrigin?: string,
  ) {
    return createInvite(
      this.db,
      this.options.publicUrl,
      identifier,
      createdByUserId,
      context,
      requestOrigin,
    )
  }

  async createPasswordReset(
    userId: number,
    createdByUserId: number,
    context: AuditRequestContext = {},
    requestOrigin?: string,
  ) {
    return createPasswordReset(
      this.db,
      this.options.publicUrl,
      userId,
      createdByUserId,
      context,
      requestOrigin,
    )
  }

  async listAccountActions(input: {
    actionType?: AccountActionType
    status?: AccountActionStatus
    userId?: number
    createdByUserId?: number
    account?: string
    limit: number
    cursor?: string
  }) {
    return listAccountActions(this.db, input)
  }

  async revokeAccountAction(
    principal: HumanPrincipal,
    id: number,
    context: AuditRequestContext = {},
  ) {
    return revokeAccountAction(this.db, principal, id, context)
  }

  async revokeSessions(
    principal: HumanPrincipal,
    userId: number,
    context: AuditRequestContext = {},
  ) {
    return revokeSessions(this.db, this.options.sessionRevocations, principal, userId, context)
  }

  async recoverAccount(identifier: string, password: string): Promise<void> {
    const account = normalizeAccount(identifier)
    const passwordHash = await hashHumanPassword(password)
    const now = Date.now()
    let revokedSessionIds: number[] = []
    await this.db.transaction(async (tx) => {
      // 不加行锁：这次写是「以最后一次为准」的无条件覆盖，不依赖上一次读到的值；
      // 读取只用于 404 判断与审计的 before/after。
      const [user] = await tx.select().from(users).where(eq(users.account, account)).limit(1)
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
