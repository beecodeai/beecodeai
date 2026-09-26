import { sql as rawSql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { registerCredentialRoutes } from '../../src/credential-routes.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { registerRepoRoutes } from '../../src/repo-routes.js'
import type { HandlerCtx, RpcHandler } from '../../src/rpc.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const handlers = new Map<string, RpcHandler>()
for (const register of [registerCredentialRoutes, registerRepoRoutes])
  register((method, handler) => handlers.set(method, handler))

let target: TestDatabase
let database: ServerDatabase
let ctx: HandlerCtx

async function rpc(method: string, params: Record<string, unknown> = {}) {
  const handler = handlers.get(method)
  if (!handler) throw new Error('Missing handler: ' + method)
  return handler(ctx, params) as Promise<Record<string, unknown>>
}

async function createRepo(name: string) {
  return rpc('repo/create', { name, repoType: 'git', gitUrl: 'git@example/' + name + '.git' })
}

async function failure(promise: Promise<unknown>) {
  return promise.then(
    () => null,
    (error: { code?: string; message?: string }) => error,
  )
}

beforeAll(async () => {
  target = await createTestDatabase('beecodeai_t43650_credentials')
  database = await openDatabase(target.appUrl)
  await database.orm.execute(
    rawSql`INSERT INTO "users" ("id","email","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (1,'owner@example.test','Owner','active','hash',false,1,1)`,
  )
  ctx = {
    deps: {
      db: database,
      internalUrl: 'http://server.test:9630',
      daemonClient: { health: async () => ({ computerId: 1 }) },
      coordinator: { enqueueComputer() {}, enqueueSession() {} },
      committedChanges: {
        transaction: (
          orm: ServerDatabase['orm'],
          fn: (tx: unknown, changes: unknown) => Promise<unknown>,
        ) => orm.transaction((tx) => fn(tx, {})),
      },
    } as unknown as HandlerCtx['deps'],
    requestId: 'credential-two-scope-test',
    humanPrincipal: { audience: 'human', userId: 1, authSessionId: 1 },
  }
})

afterAll(async () => {
  await database.close()
  await target.drop()
})

describe('Credential 两态与库级共享（v50）', () => {
  it('个人凭证：不传 repoId；scope=personal，owner=当前用户；个人重名拒绝', async () => {
    const created = await rpc('credential/create', { name: 'Personal key', envText: 'A=B' })
    expect(created).toMatchObject({
      scope: 'personal',
      ownerUserId: 1,
      ownerRepoId: null,
      canManage: true,
      frozen: false,
    })
    expect(created.repoId).toBeNull()
    const detail = await rpc('credential/get', { id: created.id })
    expect(detail).toMatchObject({ scope: 'personal', ownerUserId: 1, envText: 'A=B' })
    const duplicate = await failure(rpc('credential/create', { name: 'personal KEY' }))
    expect(duplicate?.code).toBe('ObjectAlreadyExists')
  })

  it('库内凭证：repoId 必须存在；负责库行建立；名字按库唯一', async () => {
    const repo = await createRepo('repo-library')
    const created = await rpc('credential/create', {
      name: 'Deploy key',
      repoId: repo.id,
      envText: 'TOKEN=1',
    })
    expect(created).toMatchObject({ scope: 'repo', ownerRepoId: repo.id, ownerUserId: null })
    // 负责库行存在且默认不自动带上
    expect((await rpc('repo/get', { id: repo.id })).credentialIds).toEqual([])
    const access = await rpc('credential/get', { id: created.id })
    expect(access.access).toEqual([
      expect.objectContaining({ repoId: repo.id, isResponsible: true, autoMaterialize: false }),
    ])
    const duplicate = await failure(
      rpc('credential/create', { name: 'deploy key', repoId: repo.id }),
    )
    expect(duplicate?.code).toBe('ObjectAlreadyExists')
    const missing = await failure(rpc('credential/create', { name: 'Nowhere', repoId: 99999 }))
    expect(missing?.code).toBe('ObjectNotFound')
  })

  it('update 只改内容：归属变更（含清空 / 个人加库）一律 ImmutableField', async () => {
    const repoA = await createRepo('repo-immutable-a')
    const repoB = await createRepo('repo-immutable-b')
    const library = await rpc('credential/create', { name: 'Lib', repoId: repoA.id })
    const personal = await rpc('credential/create', { name: 'Mine' })
    expect(
      (await failure(rpc('credential/update', { id: library.id, repoId: repoB.id })))?.code,
    ).toBe('ImmutableField')
    expect((await failure(rpc('credential/update', { id: library.id, repoId: null })))?.code).toBe(
      'ImmutableField',
    )
    expect(
      (await failure(rpc('credential/update', { id: personal.id, repoId: repoA.id })))?.code,
    ).toBe('ImmutableField')
    // 传相同归属不算变更
    const same = await rpc('credential/update', {
      id: library.id,
      repoId: repoA.id,
      description: 'kept',
    })
    expect(same).toMatchObject({ ownerRepoId: repoA.id, description: 'kept' })
  })

  it('自动带上唯一入口在代码库凭证区：create/update 不再写 auto', async () => {
    const repo = await createRepo('repo-auto')
    const rejectedCreate = await failure(
      rpc('credential/create', { name: 'Auto', repoId: repo.id, autoMaterialize: true }),
    )
    expect(rejectedCreate?.code).toBe('InvalidParams')
    const credential = await rpc('credential/create', { name: 'Auto', repoId: repo.id })
    expect((await rpc('repo/get', { id: repo.id })).credentialIds).toEqual([])
    await rpc('repo/setCredentialAutoMaterialize', {
      repoId: repo.id,
      credentialId: credential.id,
      enabled: true,
    })
    expect((await rpc('repo/get', { id: repo.id })).credentialIds).toEqual([credential.id])
    const rejectedUpdate = await failure(
      rpc('credential/update', { id: credential.id, autoMaterialize: false }),
    )
    expect(rejectedUpdate?.code).toBe('InvalidParams')
    // 传相同值被忽略
    const same = await rpc('credential/update', { id: credential.id, autoMaterialize: true })
    expect(same.autoMaterialize).toBe(true)
  })

  it('changeOwner：个人→库保留 id；库→库源库保留为共享行且 auto 保留', async () => {
    const repoA = await createRepo('repo-change-a')
    const repoB = await createRepo('repo-change-b')
    const personal = await rpc('credential/create', { name: 'To team', envText: 'K=V' })
    const moved = await rpc('credential/changeOwner', { id: personal.id, repoId: repoA.id })
    expect(moved).toMatchObject({ id: personal.id, scope: 'repo', ownerRepoId: repoA.id })
    expect((await rpc('credential/get', { id: personal.id })).envText).toBe('K=V')

    // repoA 负责 + 共享给 repoB，且 repoA auto 打开
    await rpc('credential/updateAccess', { id: personal.id, addRepoIds: [repoB.id] })
    await rpc('repo/setCredentialAutoMaterialize', {
      repoId: repoA.id,
      credentialId: personal.id,
      enabled: true,
    })
    // 库→库：repoA 降级为共享行，auto 保留；repoB 升为负责行
    const moved2 = await rpc('credential/changeOwner', { id: personal.id, repoId: repoB.id })
    expect(moved2).toMatchObject({ ownerRepoId: repoB.id })
    const access = (await rpc('credential/get', { id: personal.id })).access as Array<
      Record<string, unknown>
    >
    const byRepo = new Map(access.map((row) => [row.repoId, row]))
    expect(byRepo.get(repoA.id)).toMatchObject({ isResponsible: false, autoMaterialize: true })
    expect(byRepo.get(repoB.id)).toMatchObject({ isResponsible: true, autoMaterialize: false })
  })

  it('updateAccess：共享增删、负责行不可移除；self-exit 走 repo/removeCredentialShare', async () => {
    const repoA = await createRepo('repo-share-a')
    const repoB = await createRepo('repo-share-b')
    const credential = await rpc('credential/create', { name: 'Shared', repoId: repoA.id })
    await rpc('credential/updateAccess', { id: credential.id, addRepoIds: [repoB.id] })
    expect((await rpc('repo/get', { id: repoB.id })).credentialIds).toEqual([])
    // 负责行不可移除：removeRepoIds 里含 repoA 被忽略
    await rpc('credential/updateAccess', { id: credential.id, removeRepoIds: [repoA.id] })
    let access = (await rpc('credential/get', { id: credential.id })).access as Array<
      Record<string, unknown>
    >
    expect(access.some((row) => row.repoId === repoA.id)).toBe(true)
    // 负责行不能被 self-exit
    const selfExit = await failure(
      rpc('repo/removeCredentialShare', { repoId: repoA.id, credentialId: credential.id }),
    )
    expect(selfExit?.code).toBe('InvalidParams')
    // 共享库 self-exit
    await rpc('repo/removeCredentialShare', { repoId: repoB.id, credentialId: credential.id })
    access = (await rpc('credential/get', { id: credential.id })).access as Array<
      Record<string, unknown>
    >
    expect(access.map((row) => row.repoId)).toEqual([repoA.id])
  })

  it('delete 清理 credentialRepos；删库后凭证冻结：不可管理/不可自动带上', async () => {
    const repo = await createRepo('repo-delete')
    const credential = await rpc('credential/create', { name: 'Temp', repoId: repo.id })
    await rpc('credential/delete', { id: credential.id })
    expect((await rpc('repo/get', { id: repo.id })).credentialIds).toEqual([])

    const repoA = await createRepo('repo-freeze-a')
    const repoB = await createRepo('repo-freeze-b')
    const frozenCred = await rpc('credential/create', { name: 'Frozen', repoId: repoA.id })
    await rpc('credential/updateAccess', { id: frozenCred.id, addRepoIds: [repoB.id] })
    await rpc('repo/setCredentialAutoMaterialize', {
      repoId: repoB.id,
      credentialId: frozenCred.id,
      enabled: true,
    })
    expect((await rpc('repo/get', { id: repoB.id })).credentialIds).toEqual([frozenCred.id])

    await rpc('repo/delete', { id: repoA.id })

    expect((await failure(rpc('credential/get', { id: frozenCred.id })))?.code).toBe(
      'PermissionDenied',
    )
    expect(
      (await failure(rpc('credential/update', { id: frozenCred.id, description: 'nope' })))?.code,
    ).toBe('PermissionDenied')
    expect(
      (await failure(rpc('credential/updateAccess', { id: frozenCred.id, addRepoIds: [repoB.id] })))
        ?.code,
    ).toBe('PermissionDenied')
    expect((await failure(rpc('credential/delete', { id: frozenCred.id })))?.code).toBe(
      'PermissionDenied',
    )
    expect(
      (await failure(rpc('credential/changeOwner', { id: frozenCred.id, repoId: repoB.id })))?.code,
    ).toBe('PermissionDenied')
    expect(
      (
        await failure(
          rpc('repo/setCredentialAutoMaterialize', {
            repoId: repoB.id,
            credentialId: frozenCred.id,
            enabled: true,
          }),
        )
      )?.code,
    ).toBe('PermissionDenied')
    // 冻结后共享库不再自动带上
    expect((await rpc('repo/get', { id: repoB.id })).credentialIds).toEqual([])
    const listItem = (await rpc('credential/list')).items as Array<Record<string, unknown>>
    const frozenRow = listItem.find((item) => item.id === frozenCred.id)
    expect(frozenRow?.frozen).toBe(true)
    expect(frozenRow?.canManage).toBe(false)
  })

  it('超管 credential/list 返回他人个人凭证（同一界面、范围=全部）', async () => {
    await database.orm.execute(
      rawSql`INSERT INTO "users" ("id","email","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (99,'other@example.test','Other','active','hash',false,1,1)`,
    )
    const inserted = (await database.orm.execute(
      rawSql`INSERT INTO "credentials" ("name","description","instructions","envText","ownerUserId","repoId","createdByUserId","deletedAt","createdAt","updatedAt") VALUES ('他人个人','','','',99,NULL,99,NULL,1,1) RETURNING "id"`,
    )) as unknown as { rows: Array<{ id: number }> }
    const otherId = Number(inserted.rows[0]?.id)

    // 非超管：看不到他人的个人凭证。
    const normal = (await rpc('credential/list')).items as Array<Record<string, unknown>>
    expect(normal.some((item) => item.id === otherId)).toBe(false)

    const principal = ctx.humanPrincipal as unknown as { isSuperAdmin?: boolean }
    principal.isSuperAdmin = true
    try {
      const all = (await rpc('credential/list')).items as Array<Record<string, unknown>>
      const row = all.find((item) => item.id === otherId)
      expect(row?.ownerUserId).toBe(99)
      expect(row?.canManage).toBe(true)
    } finally {
      principal.isSuperAdmin = false
    }
  })
})
