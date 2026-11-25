import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { HumanAuthService } from '../../src/human-auth.js'
import { HumanSessionRevocations } from '../../src/human-session-revocations.js'
import { METHOD_POLICY } from '../../src/method-policy.js'
import { provisionInitialOwner } from '../../src/owner-provisioning.js'
import { createRouter } from '../../src/router-setup.js'
import type { SearchSystem } from '../../src/search/search-service.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const BOOTSTRAP_CODE = 'TESTCODE'
const PASSWORD = 'password'

// 授权合同不依赖真实 Meilisearch：search 面放行与否由 METHOD_POLICY 决定，这里给一个可观测的桩。
const searchStub = {
  configured: true,
  reloadConfig: async () => undefined,
  start: async () => undefined,
  stop: async () => undefined,
  search: async () => {
    throw new Error('search not used in authorization tests')
  },
  status: async () => ({
    state: 'normal',
    meilisearch: {
      available: true,
      version: 'test',
      activeIndex: true,
      documentCount: 0,
      indexName: 'tasks',
      configError: null,
    },
    outbox: { pendingDocuments: 0, oldestPendingAt: null, failedDocuments: 0, lastError: null },
    rebuild: null,
    rebuildProgress: null,
  }),
  requestRebuild: async () => ({
    id: 1,
    status: 'queued',
    indexName: 'tasks',
    phase: null,
    totalTasks: 0,
    processedTasks: 0,
    indexedDocuments: 0,
    createdAt: 1,
    updatedAt: 1,
    startedAt: null,
    finishedAt: null,
    lastError: null,
  }),
  health: () => ({ state: 'normal', pendingDocuments: 0, oldestPendingAt: null }),
} as unknown as SearchSystem

const SUPERADMIN_METHODS = [
  'gitea/ensureOrg',
  'gitea/orgStatus',
  'gitea/syncAll',
  'gitea/syncStatus',
  'serverConfig/list',
  'serverConfig/update',
  'serverSettings/get',
  'serverSettings/update',
  'gitea/testConnection',
  'user/createPasswordReset',
  'user/disable',
  'user/setReadOnly',
  'user/setSuperAdmin',
  'search/status',
  'search/rebuild',
]

it('classifies exactly the fifteen superadmin methods and leaves the rest open', () => {
  const entries = new Map(
    Object.entries(METHOD_POLICY).map(([method, policy]) => [method, policy.audience] as const),
  )
  const classified = [...entries.entries()]
    .filter(([, audience]) => audience === 'superadmin')
    .map(([method]) => method)
    .sort()
  expect(classified).toEqual([...SUPERADMIN_METHODS].sort())
  for (const method of SUPERADMIN_METHODS) expect(entries.get(method)).toBe('superadmin')
  for (const method of [
    'user/list',
    'user/createInvite',
    'user/revokeSessions',
    'user/revokeAccountAction',
    'user/listAccountActions',
    'modelProvider/list',
    'modelProvider/update',
  ])
    expect(entries.get(method), method).not.toBe('superadmin')
})

describe.sequential('superadmin / member authorization', () => {
  let target: OpenTestDatabase
  let deps: ServerDependencies
  let server: Server
  let base: string
  let root: string
  let ownerToken: string
  let ownerId: number
  let memberToken: string
  let memberId: number
  let thirdId: number

  async function rpc(method: string, body: unknown = {}, token?: string) {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (token) headers.authorization = `Bearer ${token}`
    const response = await fetch(`${base}/api/${method}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    return { response, body: (await response.json()) as Record<string, unknown> }
  }

  async function seedMember(account: string, createdBy: number) {
    const invite = await deps.humanAuth.createInvite(account, createdBy)
    const completed = await deps.humanAuth.completeInvite({
      account,
      inviteCode: invite.inviteCode,
      displayName: account,
      password: PASSWORD,
    })
    expect(completed.user.isSuperAdmin).toBe(false)
    return { token: completed.token, userId: completed.user.id }
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'superadmin-auth-'))
    target = await openTestDatabase('superadmin_auth')
    const previous = process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE
    process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE = BOOTSTRAP_CODE
    try {
      deps = createServerDependencies(target.database, {
        daemonTransport: createTestDaemonTransport(target.database),
        publicUrl: 'http://center.test',
        attachmentDir: join(root, 'attachments'),
        search: searchStub,
      })
    } finally {
      if (previous === undefined) delete process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE
      else process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE = previous
    }
    await deps.humanAuth.initializeBootstrap()
    await provisionInitialOwner(deps.db.orm, Date.now())
    server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing server address')
    base = `http://127.0.0.1:${address.port}`

    const bootstrap = await rpc('auth/bootstrap', {
      bootstrapCode: BOOTSTRAP_CODE,
      account: 'admin',
      displayName: '管理员',
      password: PASSWORD,
    })
    expect(bootstrap.response.status).toBe(200)
    ownerToken = bootstrap.body.token as string
    ownerId = bootstrap.body.user && (bootstrap.body.user as { id: number }).id
    expect((bootstrap.body.user as { isSuperAdmin: boolean }).isSuperAdmin).toBe(true)

    const member = await seedMember('member@example.test', ownerId)
    memberToken = member.token
    memberId = member.userId
    const third = await seedMember('third@example.test', ownerId)
    thirdId = third.userId
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await target.cleanup()
    rmSync(root, { recursive: true, force: true })
  })

  it('blocks members from account governance, server config and search while superadmin passes', async () => {
    const forbidden: Array<[string, unknown]> = [
      ['user/disable', { id: thirdId, disabled: true }],
      ['user/createPasswordReset', { userId: thirdId }],
      ['user/setSuperAdmin', { id: memberId, isSuperAdmin: true }],
      ['serverConfig/list', {}],
      ['gitea/orgStatus', {}],
      ['gitea/ensureOrg', {}],
      [
        'serverConfig/update',
        { entries: [{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', value: 'tasks_member_attempt' }] },
      ],
      ['search/status', {}],
      ['search/rebuild', {}],
    ]
    for (const [method, body] of forbidden) {
      const result = await rpc(method, body, memberToken)
      expect(result.response.status, method).toBe(403)
      expect(result.body.code, method).toBe('PermissionDenied')
    }

    expect(
      (await rpc('user/disable', { id: thirdId, disabled: true }, ownerToken)).response.status,
    ).toBe(200)
    expect(
      (await rpc('user/disable', { id: thirdId, disabled: false }, ownerToken)).response.status,
    ).toBe(200)
    expect(
      (await rpc('user/createPasswordReset', { userId: thirdId }, ownerToken)).response.status,
    ).toBe(200)
    expect((await rpc('serverConfig/list', {}, ownerToken)).response.status).toBe(200)
    expect(
      (
        await rpc(
          'serverConfig/update',
          {
            entries: [
              { key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', value: 'tasks_superadmin_test' },
            ],
          },
          ownerToken,
        )
      ).response.status,
    ).toBe(200)
  })

  it('keeps members productive for invites, directory and providers', async () => {
    expect((await rpc('user/list', {}, memberToken)).response.status).toBe(200)
    expect(
      (await rpc('user/createInvite', { account: 'invited@example.test' }, memberToken)).response
        .status,
    ).toBe(200)
    expect((await rpc('modelProvider/list', {}, memberToken)).response.status).toBe(200)
  })

  it('scopes self-service account actions by owner', async () => {
    const ownInvite = await rpc('user/createInvite', { account: 'owned@example.test' }, memberToken)
    expect(ownInvite.response.status).toBe(200)
    const ownerReset = await rpc('user/createPasswordReset', { userId: thirdId }, ownerToken)
    expect(ownerReset.response.status).toBe(200)

    const listed = await rpc('user/listAccountActions', {}, memberToken)
    expect(listed.response.status).toBe(200)
    const items = listed.body.items as Array<{ createdByUserId: number }>
    expect(items.length).toBeGreaterThan(0)
    expect(items.every((item) => item.createdByUserId === memberId)).toBe(true)

    expect(
      (await rpc('user/revokeAccountAction', { id: ownInvite.body.actionId }, memberToken)).response
        .status,
    ).toBe(200)
    const deniedAction = await rpc(
      'user/revokeAccountAction',
      { id: ownerReset.body.actionId },
      memberToken,
    )
    expect(deniedAction.response.status).toBe(403)
    expect(deniedAction.body.code).toBe('PermissionDenied')

    const deniedSessions = await rpc('user/revokeSessions', { userId: thirdId }, memberToken)
    expect(deniedSessions.response.status).toBe(403)
    expect(deniedSessions.body.code).toBe('PermissionDenied')
    expect(
      (await rpc('user/revokeSessions', { userId: thirdId }, ownerToken)).response.status,
    ).toBe(200)
    // 最后：撤自己的会话会作废 memberToken。
    expect(
      (await rpc('user/revokeSessions', { userId: memberId }, memberToken)).response.status,
    ).toBe(200)
  })

  it('scopes model Providers to owner with superadmin override', async () => {
    const ownerProvider = await rpc(
      'modelProvider/create',
      {
        name: 'Owner model',
        apiKey: 'owner-key',
        anthropicUrl: 'https://owner-model.test',
        models: [{ id: 'owner-model' }],
      },
      ownerToken,
    )
    expect(ownerProvider.response.status).toBe(200)
    expect(ownerProvider.body).toMatchObject({ ownerUserId: ownerId })
    const ownerProviderId = ownerProvider.body.id as number

    const memberProvider = await rpc(
      'modelProvider/create',
      {
        name: 'Member model',
        apiKey: 'member-key',
        anthropicUrl: 'https://member-model.test',
        models: [{ id: 'member-model' }],
      },
      memberToken,
    )
    expect(memberProvider.response.status).toBe(200)
    expect(memberProvider.body).toMatchObject({ ownerUserId: memberId })
    const memberProviderId = memberProvider.body.id as number

    const memberList = await rpc('modelProvider/list', {}, memberToken)
    expect(
      (memberList.body.items as Array<{ ownerUserId: number }>).map((p) => p.ownerUserId),
    ).toEqual([memberId])
    const ownerList = await rpc('modelProvider/list', {}, ownerToken)
    expect(
      (ownerList.body.items as Array<{ id: number }>).map((p) => p.id).sort((a, b) => a - b),
    ).toEqual([ownerProviderId, memberProviderId].sort((a, b) => a - b))

    expect(
      (await rpc('modelProvider/get', { id: ownerProviderId }, memberToken)).response.status,
    ).toBe(403)
    expect((await rpc('modelProvider/get', { id: ownerProviderId }, memberToken)).body.code).toBe(
      'PermissionDenied',
    )
    expect(
      (await rpc('modelProvider/update', { id: ownerProviderId, name: 'hijack' }, memberToken))
        .response.status,
    ).toBe(403)
    expect(
      (await rpc('modelProvider/delete', { id: ownerProviderId }, memberToken)).response.status,
    ).toBe(403)
    expect(
      (await rpc('modelProvider/get', { id: memberProviderId }, ownerToken)).response.status,
    ).toBe(200)

    expect(
      (
        await rpc(
          'modelProvider/create',
          {
            name: 'Shared name',
            apiKey: 'a',
            anthropicUrl: 'https://a.test',
            models: [{ id: 'a' }],
          },
          ownerToken,
        )
      ).response.status,
    ).toBe(200)
    expect(
      (
        await rpc(
          'modelProvider/create',
          {
            name: 'Shared name',
            apiKey: 'b',
            anthropicUrl: 'https://b.test',
            models: [{ id: 'b' }],
          },
          memberToken,
        )
      ).response.status,
    ).toBe(200)
    expect(
      (
        await rpc(
          'modelProvider/create',
          {
            name: 'shared name',
            apiKey: 'c',
            anthropicUrl: 'https://c.test',
            models: [{ id: 'c' }],
          },
          memberToken,
        )
      ).response.status,
    ).toBe(409)

    const memberComputer = await rpc('computer/create', { name: 'Member computer' }, memberToken)
    const memberComputerId = memberComputer.body.computerId as number
    expect(
      (
        await rpc(
          'agent/create',
          {
            name: 'Own model agent',
            computerId: memberComputerId,
            runtimeType: 'claude',
            providerId: memberProviderId,
            modelId: 'member-model',
            modelApi: 'anthropic.messages',
          },
          memberToken,
        )
      ).response.status,
    ).toBe(200)
    const foreignSelection = await rpc(
      'agent/create',
      {
        name: 'Foreign model agent',
        computerId: memberComputerId,
        runtimeType: 'claude',
        providerId: ownerProviderId,
        modelId: 'owner-model',
        modelApi: 'anthropic.messages',
      },
      memberToken,
    )
    expect(foreignSelection.response.status).toBe(400)
    expect(foreignSelection.body.code).toBe('InvalidParams')
  })

  it('applies role changes on the next request and protects the last active superadmin', async () => {
    const promote = await rpc(
      'user/setSuperAdmin',
      { id: memberId, isSuperAdmin: true },
      ownerToken,
    )
    expect(promote.response.status).toBe(200)
    expect(promote.body.isSuperAdmin).toBe(true)
    expect((await rpc('auth/me', {}, memberToken)).body.user).toMatchObject({ isSuperAdmin: true })

    const demote = await rpc(
      'user/setSuperAdmin',
      { id: memberId, isSuperAdmin: false },
      ownerToken,
    )
    expect(demote.response.status).toBe(200)
    expect((await rpc('auth/me', {}, memberToken)).body.user).toMatchObject({ isSuperAdmin: false })

    const lastDemote = await rpc(
      'user/setSuperAdmin',
      { id: ownerId, isSuperAdmin: false },
      ownerToken,
    )
    expect(lastDemote.response.status).toBe(409)
    expect(lastDemote.body.code).toBe('LastSuperAdmin')
    // 自助禁用自己优先命中 CannotDisableSelf；末位超管的 LastSuperAdmin 由 service 级用例覆盖。
    const selfDisable = await rpc('user/disable', { id: ownerId, disabled: true }, ownerToken)
    expect(selfDisable.response.status).toBe(409)
    expect(selfDisable.body.code).toBe('CannotDisableSelf')
  })
})

describe.sequential('last active superadmin protection', () => {
  let target: OpenTestDatabase
  let service: HumanAuthService

  const superadminPrincipal = (userId: number) => ({
    audience: 'human' as const,
    userId,
    authSessionId: 1,
    isSuperAdmin: true,
  })

  beforeEach(async () => {
    target = await openTestDatabase('superadmin_guard')
    service = new HumanAuthService(target.database.orm, {
      publicUrl: 'https://center.test',
      bootstrapCode: BOOTSTRAP_CODE,
      sessionRevocations: new HumanSessionRevocations(),
    })
    await provisionInitialOwner(target.database.orm, Date.now())
  })

  afterEach(async () => target.cleanup())

  it('rejects demoting or disabling the only active superadmin and accepts the same value', async () => {
    const owner = await service.bootstrap({
      bootstrapCode: BOOTSTRAP_CODE,
      account: 'admin',
      displayName: '管理员',
      password: PASSWORD,
    })
    expect(owner.user.isSuperAdmin).toBe(true)
    await expect(service.setSuperAdmin(owner.user.id, false)).rejects.toMatchObject({
      code: 'LastSuperAdmin',
    })
    await expect(
      service.disableUser(superadminPrincipal(999), owner.user.id, true),
    ).rejects.toMatchObject({ code: 'LastSuperAdmin' })
    await expect(service.setSuperAdmin(owner.user.id, true)).resolves.toMatchObject({
      id: owner.user.id,
      isSuperAdmin: true,
    })
  })

  it('serializes concurrent demotions so at least one active superadmin remains', async () => {
    const first = await service.bootstrap({
      bootstrapCode: BOOTSTRAP_CODE,
      account: 'a@example.test',
      displayName: 'A',
      password: PASSWORD,
    })
    const invite = await service.createInvite('b@example.test', first.user.id)
    const second = await service.completeInvite({
      account: 'b@example.test',
      inviteCode: invite.inviteCode,
      displayName: 'B',
      password: PASSWORD,
    })
    await service.setSuperAdmin(second.user.id, true)

    const results = await Promise.allSettled([
      service.setSuperAdmin(first.user.id, false),
      service.setSuperAdmin(second.user.id, false),
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    expect(rejected).toHaveLength(1)
    expect(rejected[0]?.reason).toMatchObject({ code: 'LastSuperAdmin' })

    const [row] = await target.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM "users" WHERE "isSuperAdmin" = true AND "status" = 'active'`,
    )
    expect(row?.count).toBe(1)
  })
})
