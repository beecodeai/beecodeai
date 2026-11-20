import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthRateLimiter } from '../../src/auth-rate-limit.js'
import { computers, repos, teams, users } from '../../src/db/schema.js'
import type { ServerDependencies } from '../../src/dependencies.js'
import { HumanAuthService } from '../../src/human-auth.js'
import { HumanSessionRevocations } from '../../src/human-session-revocations.js'
import {
  BUILT_IN_OWNER_ACCOUNT,
  BUILT_IN_OWNER_COMPUTER_NAME,
  BUILT_IN_OWNER_REPO_NAME,
  BUILT_IN_OWNER_TEAM_NAME,
  provisionInitialOwner,
} from '../../src/owner-provisioning.js'
import { createRouter } from '../../src/router-setup.js'
import { makeHandlerCtx, RpcError } from '../../src/rpc.js'
import { createSecretBox } from '../../src/secret-box.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const BOOTSTRAP_CODE = 'Ab12-CD!'
const PASSWORD = 'password'
/** 公开入口走 IP 维度限流；测试里显式给一个来源 IP。 */
const SOURCE_IP = '203.0.113.7'

async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof RpcError) return error.code
    throw error
  }
  throw new Error('Expected RPC error')
}

function decodeInstallConfig(value: string): {
  computerId: number
  serverUrl: string
  enrollmentCode: string
} {
  const payload = value.slice('beecodeai_'.length)
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
}

describe.sequential('owner provisioning and claim', () => {
  let target: OpenTestDatabase
  let service: HumanAuthService
  let deps: ServerDependencies
  let router: ReturnType<typeof createRouter>

  beforeEach(async () => {
    target = await openTestDatabase('beecodeai_owner_bootstrap')
    service = new HumanAuthService(target.database.orm, {
      publicUrl: 'https://center.test',
      bootstrapCode: BOOTSTRAP_CODE,
      sessionRevocations: new HumanSessionRevocations(),
    })
    deps = {
      db: target.database,
      humanAuth: service,
      secretBox: createSecretBox(),
      internalUrl: 'https://center.test',
      publicUrl: 'https://center.test',
      authRateLimiter: new AuthRateLimiter(),
      search: {
        health: () => ({ state: 'unavailable', pendingDocuments: 0, oldestPendingAt: null }),
      },
      daemonTunnel: { disconnect: () => undefined },
    } as unknown as ServerDependencies
    router = createRouter()
  })

  afterEach(async () => target.cleanup())

  /** 只数本任务预创建的行：fixture 会种一个 test-default 团队。 */
  async function counts() {
    const orm = target.database.orm
    return {
      users: await orm
        .select({ id: users.id })
        .from(users)
        .where(eq(users.account, BUILT_IN_OWNER_ACCOUNT)),
      teams: await orm
        .select({ id: teams.id })
        .from(teams)
        .where(eq(teams.name, BUILT_IN_OWNER_TEAM_NAME)),
      repos: await orm
        .select({ id: repos.id })
        .from(repos)
        .where(eq(repos.name, BUILT_IN_OWNER_REPO_NAME)),
      computers: await orm
        .select({ id: computers.id })
        .from(computers)
        .where(eq(computers.name, BUILT_IN_OWNER_COMPUTER_NAME)),
    }
  }

  it('creates owner, team, empty repo and host computer once, with an audit event', async () => {
    const first = await provisionInitialOwner(target.database.orm, Date.now())
    expect(first.provisioned).toBe(true)

    const [owner] = await target.database.orm
      .select()
      .from(users)
      .where(eq(users.account, BUILT_IN_OWNER_ACCOUNT))
    expect(owner).toMatchObject({
      account: BUILT_IN_OWNER_ACCOUNT,
      displayName: '管理员',
      status: 'active',
      isSuperAdmin: true,
      isReadOnly: false,
      passwordHash: null,
    })

    const [team] = await target.database.orm
      .select()
      .from(teams)
      .where(eq(teams.name, BUILT_IN_OWNER_TEAM_NAME))
    expect(team).toMatchObject({ name: BUILT_IN_OWNER_TEAM_NAME, ownerUserId: owner!.id })

    const [repo] = await target.database.orm
      .select()
      .from(repos)
      .where(eq(repos.name, BUILT_IN_OWNER_REPO_NAME))
    expect(repo).toMatchObject({
      name: BUILT_IN_OWNER_REPO_NAME,
      repoType: 'empty',
      teamId: team!.id,
    })

    const [computer] = await target.database.orm
      .select()
      .from(computers)
      .where(eq(computers.name, BUILT_IN_OWNER_COMPUTER_NAME))
    expect(computer).toMatchObject({
      name: BUILT_IN_OWNER_COMPUTER_NAME,
      ownerUserId: owner!.id,
    })

    const audits = await target.database.orm.query.auditEvents.findMany({
      where: (auditEvents, { eq }) => eq(auditEvents.action, 'auth/provisionOwner'),
    })
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      actorType: 'user',
      targetId: String(owner!.id),
      targetName: '管理员',
      outcome: 'success',
    })

    // 幂等：再跑一次不重复建，也不再写审计。
    const second = await provisionInitialOwner(target.database.orm, Date.now())
    expect(second.provisioned).toBe(false)
    const after = await counts()
    expect([
      after.users.length,
      after.teams.length,
      after.repos.length,
      after.computers.length,
    ]).toEqual([1, 1, 1, 1])
  })

  it('does not provision when the database already has users', async () => {
    await target.database.orm.insert(users).values({
      account: 'existing@example.test',
      displayName: 'Existing',
      status: 'active',
      passwordHash: 'x',
      isSuperAdmin: true,
      createdAt: 1,
      updatedAt: 1,
    })
    const result = await provisionInitialOwner(target.database.orm, Date.now())
    expect(result.provisioned).toBe(false)
    const after = await counts()
    expect(after.users).toHaveLength(0)
    expect(after.teams).toHaveLength(0)
    expect(after.repos).toHaveLength(0)
    expect(after.computers).toHaveLength(0)
    const [existing] = await target.database.orm
      .select()
      .from(users)
      .where(eq(users.account, 'existing@example.test'))
    expect(existing).toMatchObject({ isSuperAdmin: true, passwordHash: 'x' })
  })

  it('reports initialized only once a superadmin can log in', async () => {
    expect(await service.isInitialized()).toBe(false)
    await provisionInitialOwner(target.database.orm, Date.now())
    expect(await service.isInitialized()).toBe(false)

    await service.bootstrap({ bootstrapCode: BOOTSTRAP_CODE, password: PASSWORD })
    expect(await service.isInitialized()).toBe(true)

    // 旧库（有能登录的超管、没有内置管理员）同样是已初始化。
    const legacy = await openTestDatabase('beecodeai_owner_legacy')
    try {
      await legacy.database.orm.insert(users).values({
        account: 'legacy@example.test',
        displayName: 'Legacy',
        status: 'active',
        passwordHash: 'x',
        isSuperAdmin: true,
        createdAt: 1,
        updatedAt: 1,
      })
      const legacyService = new HumanAuthService(legacy.database.orm, {
        publicUrl: 'https://center.test',
        sessionRevocations: new HumanSessionRevocations(),
      })
      expect(await legacyService.isInitialized()).toBe(true)
      await expect(
        legacyService.bootstrap({ bootstrapCode: BOOTSTRAP_CODE, password: PASSWORD }),
      ).rejects.toMatchObject({ code: 'SystemAlreadyInitialized' })
    } finally {
      await legacy.cleanup()
    }
  })

  it('claims the pre-created owner, rejects repeat and concurrent claims', async () => {
    await provisionInitialOwner(target.database.orm, Date.now())
    const competing = new HumanAuthService(target.database.orm, {
      publicUrl: 'https://center.test',
      bootstrapCode: BOOTSTRAP_CODE,
      sessionRevocations: new HumanSessionRevocations(),
    })
    const attempts = await Promise.allSettled([
      service.bootstrap({ bootstrapCode: BOOTSTRAP_CODE, password: PASSWORD }),
      competing.bootstrap({ bootstrapCode: BOOTSTRAP_CODE, password: PASSWORD }),
    ])
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1)
    const rejected = attempts.find((attempt) => attempt.status === 'rejected')
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({
      code: 'SystemAlreadyInitialized',
    })
    await expect(
      service.bootstrap({ bootstrapCode: BOOTSTRAP_CODE, password: PASSWORD }),
    ).rejects.toMatchObject({ code: 'SystemAlreadyInitialized' })

    // 认领后：admin 能登录，密码生效。
    await expect(service.login(BUILT_IN_OWNER_ACCOUNT, PASSWORD)).resolves.toBeDefined()
    await expect(service.login('admin', PASSWORD)).resolves.toBeDefined()
    expect(await errorCode(service.login('admin', 'wrong password'))).toBe('PasswordIncorrect')
  })

  it('rejects login with OwnerNotClaimed and never runs the password verifier', async () => {
    await provisionInitialOwner(target.database.orm, Date.now())
    const verify = vi.spyOn(Bun.password, 'verify')
    try {
      expect(await errorCode(service.login(BUILT_IN_OWNER_ACCOUNT, PASSWORD))).toBe(
        'OwnerNotClaimed',
      )
      expect(verify).not.toHaveBeenCalled()
    } finally {
      verify.mockRestore()
    }
  })

  it('serves a daemon install config from the bootstrap code and enrolls the host computer', async () => {
    await provisionInitialOwner(target.database.orm, Date.now())
    const ctx = makeHandlerCtx(deps, 'owner-shot', undefined, SOURCE_IP)
    const result = (await router.dispatch(ctx, 'bootstrap/daemonInstallConfig', {
      bootstrapCode: ` ${BOOTSTRAP_CODE} `,
    })) as {
      computerId: number
      serverUrl: string
      daemonInstallConfig: string
      expiresAt: number
    }
    const [computer] = await target.database.orm
      .select()
      .from(computers)
      .where(eq(computers.name, BUILT_IN_OWNER_COMPUTER_NAME))
    expect(result.computerId).toBe(computer!.id)
    expect(result.expiresAt).toBeGreaterThan(Date.now())

    const decoded = decodeInstallConfig(result.daemonInstallConfig)
    expect(decoded).toMatchObject({
      computerId: computer!.id,
      serverUrl: 'https://center.test',
    })
    expect(decoded.enrollmentCode).toMatch(/^[A-Za-z0-9_-]{12}$/)

    // 用签发的注册码完成 enroll：证明这条链路真的能配电脑。
    const enrolled = (await router.dispatch(
      makeHandlerCtx(deps, 'owner-enroll', { rawEnrollmentCode: decoded.enrollmentCode }),
      'daemon/computer/enroll',
      { computerId: decoded.computerId },
    )) as { computerToken: string }
    expect(enrolled.computerToken.startsWith(`${computer!.id}.`)).toBe(true)

    // 错码被拒；已认领后入口关闭。
    expect(
      await errorCode(
        router.dispatch(ctx, 'bootstrap/daemonInstallConfig', { bootstrapCode: 'WRONG123' }),
      ),
    ).toBe('BootstrapCodeInvalid')

    await service.bootstrap({ bootstrapCode: BOOTSTRAP_CODE, password: PASSWORD })
    expect(
      await errorCode(
        router.dispatch(
          makeHandlerCtx(deps, 'owner-after', undefined, SOURCE_IP),
          'bootstrap/daemonInstallConfig',
          {
            bootstrapCode: BOOTSTRAP_CODE,
          },
        ),
      ),
    ).toBe('SystemAlreadyInitialized')
  })

  it('writes a reachable server address into the bootstrap config code', async () => {
    await provisionInitialOwner(target.database.orm, Date.now())
    const dispatch = (requestOrigin: string) =>
      router.dispatch(
        makeHandlerCtx(deps, 'owner-address', undefined, SOURCE_IP, requestOrigin),
        'bootstrap/daemonInstallConfig',
        { bootstrapCode: BOOTSTRAP_CODE },
      ) as Promise<{ serverUrl: string; daemonInstallConfig: string }>

    // 本机访问（管理员在服务器本机打开页面）：回环地址不能进返回值和配置码。
    const local = await dispatch('http://127.0.0.1:9630')
    expect(local.serverUrl).toBe('https://center.test')
    expect(decodeInstallConfig(local.daemonInstallConfig)).toMatchObject({
      serverUrl: 'https://center.test',
    })

    // 非本机访问：仍跟随访问地址。
    const remote = await dispatch('https://ai.company.test')
    expect(remote.serverUrl).toBe('https://ai.company.test')
    expect(decodeInstallConfig(remote.daemonInstallConfig)).toMatchObject({
      serverUrl: 'https://ai.company.test',
    })
  })

  it('reports ComputerNotFound when the pre-created computer is gone', async () => {
    await provisionInitialOwner(target.database.orm, Date.now())
    await target.database.orm.update(computers).set({ deletedAt: Date.now() })
    expect(
      await errorCode(
        router.dispatch(
          makeHandlerCtx(deps, 'owner-gone', undefined, SOURCE_IP),
          'bootstrap/daemonInstallConfig',
          {
            bootstrapCode: BOOTSTRAP_CODE,
          },
        ),
      ),
    ).toBe('ComputerNotFound')
  })

  it('rolls back every pre-created row on failure and can be retried', async () => {
    await target.query('ALTER TABLE "repos" RENAME TO "repos_tmp"')
    await expect(provisionInitialOwner(target.database.orm, Date.now())).rejects.toBeDefined()
    await target.query('ALTER TABLE "repos_tmp" RENAME TO "repos"')

    const afterFailure = await counts()
    expect([
      afterFailure.users.length,
      afterFailure.teams.length,
      afterFailure.repos.length,
      afterFailure.computers.length,
    ]).toEqual([0, 0, 0, 0])

    const retried = await provisionInitialOwner(target.database.orm, Date.now())
    expect(retried.provisioned).toBe(true)
    const afterRetry = await counts()
    expect([
      afterRetry.users.length,
      afterRetry.teams.length,
      afterRetry.repos.length,
      afterRetry.computers.length,
    ]).toEqual([1, 1, 1, 1])
  })
})
