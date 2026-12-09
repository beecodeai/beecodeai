import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { AuthRateLimiter } from '../../src/auth-rate-limit.js'
import { runAuthRecovery } from '../../src/auth-recovery.js'
import { openDatabase } from '../../src/db/database.js'
import type { ServerDependencies } from '../../src/dependencies.js'
import { HumanAuthService } from '../../src/human-auth.js'
import { hashHumanPassword, verifyHumanPassword } from '../../src/human-auth-shared.js'
import { HumanSessionRevocations } from '../../src/human-session-revocations.js'
import { provisionInitialOwner } from '../../src/owner-provisioning.js'
import { createRouter } from '../../src/router-setup.js'
import { makeHandlerCtx, RpcError } from '../../src/rpc.js'
import {
  createTestDatabase,
  type OpenTestDatabase,
  openTestDatabase,
  type TestDatabase,
} from '../fixtures/postgres.js'

const BOOTSTRAP_CODE = 'Ab12-CD!'
const PASSWORD = 'password'
/** 预创建出来的内置管理员；认领后它就是唯一的管理员账号。 */
const OWNER_ACCOUNT = 'admin'
const OWNER_NAME = '管理员'
const LEGACY_ARGON2_PHC =
  '$argon2id$v=19$m=19456,t=2,p=1$sltSqwrLRKPSwyo9MdIKPw$Ry5cJm1NZHeg4vzPns5SfhPZCEUzFwKDtoFdQ0CVNVM'
const FIXED_BUN_PHC =
  '$argon2id$v=19$m=19456,t=2,p=1$yBzyrAJCcnCuMIX+Mk55czOFRRMEhx1iD24xZKfUapQ$F69mgWKo5AUliqQWLzEM3BQsYYIkpLQaLsKlaheQOZQ'

describe('Bun.password contract', () => {
  it('verifies a legacy native argon2 PHC', async () => {
    await expect(verifyHumanPassword(LEGACY_ARGON2_PHC, 'old-native-password')).resolves.toBe(true)
  })

  it('rejects a wrong password', async () => {
    await expect(verifyHumanPassword(LEGACY_ARGON2_PHC, 'wrong-password')).resolves.toBe(false)
  })

  it('hashes with the pinned PHC header and verifies itself', async () => {
    const hash = await hashHumanPassword('new-password')
    expect(hash.startsWith('$argon2id$v=19$m=19456,t=2,p=1$')).toBe(true)
    await expect(verifyHumanPassword(hash, 'new-password')).resolves.toBe(true)
  })

  it('matches a fixed vector', async () => {
    await expect(verifyHumanPassword(FIXED_BUN_PHC, 'fixed-vector-password')).resolves.toBe(true)
  })
})

async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof RpcError) return error.code
    throw error
  }
  throw new Error('Expected RPC error')
}

describe.sequential('Human account domain', () => {
  let target: OpenTestDatabase
  let service: HumanAuthService
  let revocations: number[][]

  beforeEach(async () => {
    target = await openTestDatabase('beecodeai_human_auth')
    revocations = []
    const publisher = new HumanSessionRevocations()
    publisher.subscribe((ids) => revocations.push([...ids]))
    service = new HumanAuthService(target.database.orm, {
      publicUrl: 'https://center.test',
      bootstrapCode: BOOTSTRAP_CODE,
      sessionRevocations: publisher,
    })
    // 新装先预创建：管理员（无密码）+ 团队 + 临时目录 + 管理员电脑。
    await provisionInitialOwner(target.database.orm, Date.now())
  })

  afterEach(async () => target.cleanup())

  it('validates configured Bootstrap Code and reports initialized for repeat and concurrent requests', async () => {
    expect(
      () =>
        new HumanAuthService(target.database.orm, {
          publicUrl: 'https://center.test',
          bootstrapCode: '',
          sessionRevocations: new HumanSessionRevocations(),
        }),
    ).toThrow('BEECODEAI_SERVER_BOOTSTRAP_CODE')
    expect(
      () =>
        new HumanAuthService(target.database.orm, {
          publicUrl: 'https://center.test',
          bootstrapCode: '        ',
          sessionRevocations: new HumanSessionRevocations(),
        }),
    ).toThrow('BEECODEAI_SERVER_BOOTSTRAP_CODE')

    const competing = new HumanAuthService(target.database.orm, {
      publicUrl: 'https://center.test',
      bootstrapCode: BOOTSTRAP_CODE,
      sessionRevocations: new HumanSessionRevocations(),
    })
    const attempts = await Promise.allSettled([
      service.bootstrap({
        bootstrapCode: BOOTSTRAP_CODE,
        password: PASSWORD,
      }),
      competing.bootstrap({
        bootstrapCode: BOOTSTRAP_CODE,
        password: PASSWORD,
      }),
    ])
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1)
    const rejected = attempts.find((attempt) => attempt.status === 'rejected')
    expect(rejected).toBeDefined()
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({
      code: 'SystemAlreadyInitialized',
    })
    await expect(
      service.bootstrap({
        bootstrapCode: 'wrong!!!',
        password: PASSWORD,
      }),
    ).rejects.toMatchObject({ code: 'SystemAlreadyInitialized' })
    expect(await service.isInitialized()).toBe(true)
  })

  it('generates one automatic Bootstrap Code only for an uninitialized database', async () => {
    const messages: string[] = []
    const automatic = new HumanAuthService(target.database.orm, {
      publicUrl: 'https://center.test',
      sessionRevocations: new HumanSessionRevocations(),
      log: (message) => messages.push(message),
    })
    await automatic.initializeBootstrap()
    await automatic.initializeBootstrap()
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatch(/^BEECODEAI_SERVER_BOOTSTRAP_CODE=[A-Z0-9]{8}$/)
  })

  it('keeps independent login sessions, logs out only the current token, and revokes other sessions on password change', async () => {
    const created = await service.bootstrap({
      bootstrapCode: BOOTSTRAP_CODE,
      password: PASSWORD,
    })
    expect(created.user).toMatchObject({ account: OWNER_ACCOUNT, displayName: OWNER_NAME })
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/)

    const second = await service.login(OWNER_ACCOUNT, PASSWORD)
    // admin 就是默认管理员的账号，不再做别名映射
    const third = await service.login('admin', PASSWORD)
    expect(
      new Set([created.authSession.id, second.authSession.id, third.authSession.id]).size,
    ).toBe(3)
    await expect(service.authenticateHumanToken(created.token)).resolves.toEqual({
      audience: 'human',
      userId: created.user.id,
      authSessionId: created.authSession.id,
      isSuperAdmin: true,
      isReadOnly: false,
    })

    await service.logout(second.token)
    expect(await errorCode(service.authenticateHumanToken(second.token))).toBe(
      'HumanSessionInvalid',
    )
    await expect(service.authenticateHumanToken(created.token)).resolves.toBeDefined()
    await expect(service.authenticateHumanToken(third.token)).resolves.toBeDefined()
    expect(revocations.flat()).toContain(second.authSession.id)

    await service.changePassword(
      {
        audience: 'human',
        userId: created.user.id,
        authSessionId: created.authSession.id,
        isSuperAdmin: true,
      },
      PASSWORD,
      'new password',
    )
    await expect(service.authenticateHumanToken(created.token)).resolves.toBeDefined()
    expect(await errorCode(service.authenticateHumanToken(third.token))).toBe('HumanSessionInvalid')
    expect(revocations.flat()).toContain(third.authSession.id)
    expect(revocations.flat()).not.toContain(created.authSession.id)
    expect(await errorCode(service.login(OWNER_ACCOUNT, PASSWORD))).toBe('PasswordIncorrect')
    await expect(service.login(OWNER_ACCOUNT, 'new password')).resolves.toBeDefined()
  })

  it('publishes the fixed RPC schemas and trims only the fields defined by the contract', async () => {
    const deps = {
      humanAuth: service,
      authRateLimiter: new AuthRateLimiter(),
    } as ServerDependencies
    const router = createRouter()
    // 只认领：多传的 account/displayName 被 schema 丢掉，不会建新用户。
    const created = (await router.dispatch(makeHandlerCtx(deps, 'bootstrap'), 'auth/bootstrap', {
      bootstrapCode: ` ${BOOTSTRAP_CODE} `,
      account: ' Boss@Example.Test ',
      displayName: ' Boss ',
      password: PASSWORD,
    })) as {
      token: string
      user: { id: number; account: string; displayName: string }
      authSession: { id: number }
    }
    expect(created.user).toMatchObject({ account: OWNER_ACCOUNT, displayName: OWNER_NAME })

    await expect(
      router.dispatch(makeHandlerCtx(deps, 'anonymous'), 'auth/me', {}),
    ).rejects.toMatchObject({
      code: 'AuthenticationRequired',
      httpStatus: 401,
    })
    const principal = await service.authenticateHumanToken(created.token)
    await expect(
      router.dispatch(
        makeHandlerCtx(deps, 'me', {
          humanPrincipal: principal,
          rawHumanToken: created.token,
        }),
        'auth/me',
        {},
      ),
    ).resolves.toMatchObject({
      user: { id: created.user.id },
      authSession: { id: created.authSession.id },
    })
    await expect(
      router.dispatch(makeHandlerCtx(deps, 'login'), 'auth/login', {
        account: 'missing@example.test',
        password: PASSWORD,
      }),
    ).rejects.toMatchObject({ code: 'AccountNotFound', httpStatus: 401 })

    // 先造出第二名 active 超管，才能停用 bootstrap 超管（末位保护见专项用例）。
    const promotedInvite = await service.createInvite('second@example.test', created.user.id)
    const promoted = await service.completeInvite({
      account: 'second@example.test',
      inviteCode: promotedInvite.inviteCode,
      displayName: 'Second',
      password: PASSWORD,
    })
    await service.setSuperAdmin(promoted.user.id, true)
    await service.disableUser(
      { audience: 'human', userId: 999, authSessionId: 999, isSuperAdmin: true },
      created.user.id,
      true,
    )
    const app = buildApp({
      deps: {
        humanAuth: service,
        search: {
          health: () => ({ state: 'unavailable', pendingDocuments: 0, oldestPendingAt: null }),
        },
        authRateLimiter: new AuthRateLimiter(),
      } as ServerDependencies,
      router,
    })
    const disabledLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: created.user.account, password: PASSWORD }),
    })
    expect(disabledLogin.status).toBe(401)
    expect(await disabledLogin.json()).toMatchObject({ code: 'AccountDisabled' })
  })

  it('uses the request origin for invite and reset links, falling back to PUBLIC_URL', async () => {
    const owner = await service.bootstrap({
      bootstrapCode: BOOTSTRAP_CODE,
      account: 'link-owner@example.test',
      displayName: 'Link Owner',
      password: PASSWORD,
    })
    const ownerPrincipal = {
      audience: 'human' as const,
      userId: owner.user.id,
      authSessionId: owner.authSession.id,
      isSuperAdmin: true,
    }
    const deps = {
      humanAuth: service,
      authRateLimiter: new AuthRateLimiter(),
    } as ServerDependencies
    const router = createRouter()
    const lanOrigin = 'http://192.0.2.15:9630'

    const invite = (await router.dispatch(
      makeHandlerCtx(deps, 'lan-invite', { humanPrincipal: ownerPrincipal }, undefined, lanOrigin),
      'user/createInvite',
      { account: 'lan-member@example.test' },
    )) as { inviteCode: string; inviteUrl: string }
    expect(invite.inviteUrl).toBe(
      `${lanOrigin}/#/invite?code=${invite.inviteCode}&account=lan-member%40example.test`,
    )

    const localInvite = (await router.dispatch(
      makeHandlerCtx(
        deps,
        'local-invite',
        { humanPrincipal: ownerPrincipal },
        undefined,
        'http://127.0.0.1:9630',
      ),
      'user/createInvite',
      { account: 'local-member@example.test' },
    )) as { inviteCode: string; inviteUrl: string }
    expect(localInvite.inviteUrl).toBe(
      `https://center.test/#/invite?code=${localInvite.inviteCode}&account=local-member%40example.test`,
    )

    const member = await service.completeInvite({
      account: 'lan-member@example.test',
      inviteCode: invite.inviteCode,
      displayName: 'Lan Member',
      password: PASSWORD,
    })
    const reset = (await router.dispatch(
      makeHandlerCtx(deps, 'lan-reset', { humanPrincipal: ownerPrincipal }, undefined, lanOrigin),
      'user/createPasswordReset',
      { userId: member.user.id },
    )) as { resetCode: string; resetUrl: string }
    expect(reset.resetUrl).toBe(
      `${lanOrigin}/#/password-reset?code=${reset.resetCode}&account=lan-member%40example.test`,
    )
  })

  it('implements invite, reset, disable, restore, action state, and recovery semantics', async () => {
    const owner = await service.bootstrap({
      bootstrapCode: BOOTSTRAP_CODE,
      password: PASSWORD,
    })
    const ownerPrincipal = {
      audience: 'human' as const,
      userId: owner.user.id,
      authSessionId: owner.authSession.id,
      isSuperAdmin: true,
    }
    await expect(service.disableUser(ownerPrincipal, owner.user.id, true)).rejects.toMatchObject({
      code: 'CannotDisableSelf',
    })

    const invite = await service.createInvite('member@example.test', owner.user.id)
    expect(invite.inviteCode).toMatch(/^[A-Z0-9]{12}$/)
    expect(invite.inviteUrl).toContain(`#/invite?code=${invite.inviteCode}`)
    await expect(
      service.completeInvite({
        account: 'wrong@example.test',
        inviteCode: invite.inviteCode,
        displayName: 'Member',
        password: PASSWORD,
      }),
    ).rejects.toMatchObject({ code: 'ActionEmailMismatch' })
    const inviteAttempts = await Promise.allSettled([
      service.completeInvite({
        account: 'member@example.test',
        inviteCode: invite.inviteCode,
        displayName: 'Member',
        password: PASSWORD,
      }),
      service.completeInvite({
        account: 'member@example.test',
        inviteCode: invite.inviteCode,
        displayName: 'Member',
        password: PASSWORD,
      }),
    ])
    const completedInvite = inviteAttempts.find(
      (
        attempt,
      ): attempt is PromiseFulfilledResult<Awaited<ReturnType<typeof service.completeInvite>>> =>
        attempt.status === 'fulfilled',
    )
    expect(completedInvite).toBeDefined()
    const member = completedInvite?.value
    if (!member) throw new Error('Expected one invite completion')
    expect(inviteAttempts.find((attempt) => attempt.status === 'rejected')).toMatchObject({
      reason: { code: 'ActionAlreadyUsed' },
    })
    await expect(
      service.revokeAccountAction(ownerPrincipal, invite.actionId),
    ).rejects.toMatchObject({
      code: 'ActionAlreadyUsed',
    })

    const memberSecond = await service.login(member.user.account, PASSWORD)
    const staleReset = await service.createPasswordReset(member.user.id, owner.user.id)
    await service.changePassword(
      {
        audience: 'human',
        userId: member.user.id,
        authSessionId: member.authSession.id,
        isSuperAdmin: false,
      },
      PASSWORD,
      'member changed password',
    )
    await expect(service.authenticateHumanToken(member.token)).resolves.toBeDefined()
    expect(await errorCode(service.authenticateHumanToken(memberSecond.token))).toBe(
      'HumanSessionInvalid',
    )
    expect(revocations.flat()).toContain(memberSecond.authSession.id)
    expect(revocations.flat()).not.toContain(member.authSession.id)
    await expect(
      service.completePasswordReset({
        account: member.user.account,
        resetCode: staleReset.resetCode,
        password: 'unused password',
      }),
    ).rejects.toMatchObject({ code: 'ActionRevoked' })

    const reset = await service.createPasswordReset(member.user.id, owner.user.id)
    expect(reset.resetCode).toMatch(/^[A-Z0-9]{12}$/)
    await expect(
      service.completePasswordReset({
        account: 'wrong@example.test',
        resetCode: reset.resetCode,
        password: 'unused password',
      }),
    ).rejects.toMatchObject({ code: 'ActionEmailMismatch' })
    await expect(
      service.completeInvite({
        account: member.user.account,
        inviteCode: reset.resetCode,
        displayName: 'Wrong type',
        password: PASSWORD,
      }),
    ).rejects.toMatchObject({ code: 'ActionCodeInvalid' })
    const postChange = await service.login(member.user.account, 'member changed password')
    const replacement = await service.completePasswordReset({
      account: member.user.account,
      resetCode: reset.resetCode,
      password: 'reset password',
    })
    expect(await errorCode(service.authenticateHumanToken(member.token))).toBe(
      'HumanSessionInvalid',
    )
    expect(await errorCode(service.authenticateHumanToken(memberSecond.token))).toBe(
      'HumanSessionInvalid',
    )
    expect(await errorCode(service.authenticateHumanToken(postChange.token))).toBe(
      'HumanSessionInvalid',
    )
    await expect(service.authenticateHumanToken(replacement.token)).resolves.toBeDefined()

    await service.disableUser(ownerPrincipal, member.user.id, true)
    expect(await errorCode(service.authenticateHumanToken(replacement.token))).toBe(
      'HumanSessionInvalid',
    )
    expect(await errorCode(service.login(member.user.account, 'reset password'))).toBe(
      'AccountDisabled',
    )
    await service.disableUser(ownerPrincipal, member.user.id, false)
    const restored = await service.login(member.user.account, 'reset password')
    await expect(service.authenticateHumanToken(restored.token)).resolves.toBeDefined()
    const restoredSecond = await service.login(member.user.account, 'reset password')
    await expect(service.revokeSessions(ownerPrincipal, member.user.id)).resolves.toEqual({
      revokedCount: 2,
    })
    await expect(service.authenticateHumanToken(restored.token)).rejects.toMatchObject({
      code: 'HumanSessionInvalid',
    })
    await expect(service.authenticateHumanToken(restoredSecond.token)).rejects.toMatchObject({
      code: 'HumanSessionInvalid',
    })

    const revokedInvite = await service.createInvite('revoked@example.test', owner.user.id)
    await service.revokeAccountAction(ownerPrincipal, revokedInvite.actionId)
    await expect(
      service.revokeAccountAction(ownerPrincipal, revokedInvite.actionId),
    ).resolves.toEqual({
      revoked: true,
    })
    await expect(
      service.completeInvite({
        account: 'revoked@example.test',
        inviteCode: revokedInvite.inviteCode,
        displayName: 'Revoked',
        password: PASSWORD,
      }),
    ).rejects.toMatchObject({ code: 'ActionRevoked' })

    const expiredInvite = await service.createInvite('expired@example.test', owner.user.id)
    await target.client.query('UPDATE "accountActions" SET "expiresAt"=$1 WHERE "id"=$2', [
      Date.now() - 1,
      expiredInvite.actionId,
    ])
    await expect(
      service.completeInvite({
        account: 'expired@example.test',
        inviteCode: expiredInvite.inviteCode,
        displayName: 'Expired',
        password: PASSWORD,
      }),
    ).rejects.toMatchObject({ code: 'ActionExpired' })
    await expect(
      service.completeInvite({
        account: 'invalid@example.test',
        inviteCode: 'INVALIDCODE00',
        displayName: 'Invalid',
        password: PASSWORD,
      }),
    ).rejects.toMatchObject({ code: 'ActionCodeInvalid' })

    const actions = await service.listAccountActions({ limit: 100 })
    expect(actions.items).toContainEqual(
      expect.objectContaining({ id: invite.actionId, status: 'used' }),
    )
    expect(JSON.stringify(actions)).not.toMatch(/inviteCode|resetCode|codeHash|passwordHash/)
  })

  it('returns the current account state when different invites race for the same account', async () => {
    const owner = await service.bootstrap({
      bootstrapCode: BOOTSTRAP_CODE,
      password: PASSWORD,
    })
    const first = await service.createInvite('member@example.test', owner.user.id)
    const second = await service.createInvite('other@example.test', owner.user.id)
    await target.client.query('UPDATE "accountActions" SET "account"=$1 WHERE "id"=$2', [
      'member@example.test',
      second.actionId,
    ])

    const attempts = await Promise.allSettled([
      service.completeInvite({
        account: 'member@example.test',
        inviteCode: first.inviteCode,
        displayName: 'First',
        password: PASSWORD,
      }),
      service.completeInvite({
        account: 'member@example.test',
        inviteCode: second.inviteCode,
        displayName: 'Second',
        password: PASSWORD,
      }),
    ])
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1)
    expect(attempts.find((attempt) => attempt.status === 'rejected')).toMatchObject({
      reason: { code: 'AccountAlreadyExists' },
    })
  })
})

describe.sequential('offline Human account recovery', () => {
  const databases: TestDatabase[] = []

  afterEach(async () => {
    for (const database of databases.splice(0).reverse()) await database.drop()
  })

  it('restores the account, revokes sessions, and keeps passwords outside argv and output', async () => {
    const target = await createTestDatabase('beecodeai_human_recovery')
    databases.push(target)
    const setupDatabase = await openDatabase(target.appUrl)
    const setup = new HumanAuthService(setupDatabase.orm, {
      publicUrl: 'https://center.test',
      bootstrapCode: BOOTSTRAP_CODE,
      sessionRevocations: new HumanSessionRevocations(),
    })
    await provisionInitialOwner(setupDatabase.orm, Date.now())
    const account = await setup.bootstrap({
      bootstrapCode: BOOTSTRAP_CODE,
      password: PASSWORD,
    })
    const pendingReset = await setup.createPasswordReset(account.user.id, account.user.id)
    // 造第二名 active 超管，使停用 bootstrap 超管不触发末位保护。
    const promotedInvite = await setup.createInvite('other@example.test', account.user.id)
    const promoted = await setup.completeInvite({
      account: 'other@example.test',
      inviteCode: promotedInvite.inviteCode,
      displayName: 'Other',
      password: PASSWORD,
    })
    await setup.setSuperAdmin(promoted.user.id, true)
    await setup.disableUser(
      { audience: 'human', userId: 999, authSessionId: 999, isSuperAdmin: true },
      account.user.id,
      true,
    )
    await setupDatabase.close()

    const output: string[] = []
    const exitCode = await runAuthRecovery(['--account', OWNER_ACCOUNT], {
      openDatabase: () => openDatabase(target.appUrl),
      io: {
        readPassword: async () => 'recovered password',
        write: (message) => output.push(message),
        writeError: (message) => output.push(message),
      },
    })
    expect(exitCode).toBe(0)
    expect(output.join('\n')).not.toContain('recovered password')

    const verifiedDatabase = await openDatabase(target.appUrl)
    try {
      const verified = new HumanAuthService(verifiedDatabase.orm, {
        publicUrl: 'https://center.test',
        sessionRevocations: new HumanSessionRevocations(),
      })
      expect(await errorCode(verified.authenticateHumanToken(account.token))).toBe(
        'HumanSessionInvalid',
      )
      const login = await verified.login(OWNER_ACCOUNT, 'recovered password')
      expect(login.user.status).toBe('active')
      await expect(
        verified.completePasswordReset({
          account: account.user.account,
          resetCode: pendingReset.resetCode,
          password: 'unused password',
        }),
      ).rejects.toMatchObject({ code: 'ActionRevoked' })
      const [row] = await verifiedDatabase.orm.query.users.findMany({
        where: (users, { eq }) => eq(users.account, OWNER_ACCOUNT),
        limit: 1,
      })
      expect(row).toBeDefined()
      expect(await verifyHumanPassword(row?.passwordHash ?? '', 'recovered password')).toBe(true)
      const auditRows = await verifiedDatabase.orm.query.auditEvents.findMany({
        where: (auditEvents, { eq }) => eq(auditEvents.action, 'auth/recoverAccount'),
      })
      expect(auditRows).toHaveLength(1)
      expect(auditRows[0]).toMatchObject({
        actorType: 'anonymous',
        actorUserId: null,
        actorAgentId: null,
        actorName: null,
        action: 'auth/recoverAccount',
        targetType: 'user',
        targetId: String(account.user.id),
        targetName: OWNER_NAME,
        outcome: 'success',
        before: { status: 'disabled' },
        after: { status: 'active' },
      })
      expect(JSON.stringify(auditRows)).not.toContain('recovered password')
    } finally {
      await verifiedDatabase.close()
    }
  })

  it('uses the documented exit codes for input, account, and database failures', async () => {
    const output: string[] = []
    const io = {
      readPassword: async () => 'new password',
      write: (message: string) => output.push(message),
      writeError: (message: string) => output.push(message),
    }
    await expect(
      runAuthRecovery([], { openDatabase: async () => Promise.reject(), io }),
    ).resolves.toBe(2)
    await expect(
      runAuthRecovery(['--account', 'bad account'], {
        openDatabase: async () => Promise.reject(),
        io,
      }),
    ).resolves.toBe(2)
    let passwordRead = 0
    await expect(
      runAuthRecovery(['--account', 'missing@example.test'], {
        openDatabase: async () => Promise.reject(),
        io: {
          ...io,
          readPassword: async () => (passwordRead++ === 0 ? 'new password' : 'different password'),
        },
      }),
    ).resolves.toBe(2)
    await expect(
      runAuthRecovery(['--account', 'missing@example.test'], {
        openDatabase: async () => {
          throw new Error('database unavailable')
        },
        io,
      }),
    ).resolves.toBe(1)

    const target = await createTestDatabase('beecodeai_human_recovery_missing')
    databases.push(target)
    await expect(
      runAuthRecovery(['--account', 'missing@example.test'], {
        openDatabase: () => openDatabase(target.appUrl),
        io,
      }),
    ).resolves.toBe(2)
    expect(output).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Usage:'),
        'Account is invalid',
        'Passwords do not match',
        'Account recovery failed because the database operation failed',
        'Account not found',
      ]),
    )
  })

  it('rolls back the password and session changes when the audit insert fails', async () => {
    const target = await openTestDatabase('beecodeai_human_recovery_audit')
    try {
      const service = new HumanAuthService(target.database.orm, {
        publicUrl: 'https://center.test',
        bootstrapCode: BOOTSTRAP_CODE,
        sessionRevocations: new HumanSessionRevocations(),
      })
      await provisionInitialOwner(target.database.orm, Date.now())
      const account = await service.bootstrap({
        bootstrapCode: BOOTSTRAP_CODE,
        password: PASSWORD,
      })

      const output: string[] = []
      await target.query('ALTER TABLE "auditEvents" RENAME TO "auditEvents_tmp"')
      let exitCode: number
      try {
        exitCode = await runAuthRecovery(['--account', OWNER_ACCOUNT], {
          openDatabase: () => openDatabase(target.appUrl),
          io: {
            readPassword: async () => 'recovered password',
            write: (message) => output.push(message),
            writeError: (message) => output.push(message),
          },
        })
      } finally {
        await target.query('ALTER TABLE "auditEvents_tmp" RENAME TO "auditEvents"')
      }

      expect(exitCode).toBe(1)
      expect(output.join('\n')).toContain(
        'Account recovery failed because the database operation failed',
      )
      // 会话未被撤销：原 token 仍然可用。
      await expect(service.authenticateHumanToken(account.token)).resolves.toMatchObject({
        userId: account.user.id,
      })
      const [row] = await target.query<{ status: string; passwordHash: string }>(
        'SELECT "status", "passwordHash" FROM users WHERE id = $1',
        [account.user.id],
      )
      expect(row?.status).toBe('active')
      expect(await verifyHumanPassword(row?.passwordHash ?? '', PASSWORD)).toBe(true)
      expect(await verifyHumanPassword(row?.passwordHash ?? '', 'recovered password')).toBe(false)
      const audits = await target.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM "auditEvents" WHERE action = $1',
        ['auth/recoverAccount'],
      )
      expect(audits[0]?.count).toBe(0)
    } finally {
      await target.cleanup()
    }
  })
})
