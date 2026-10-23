import { sql as rawSql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AccessChanges } from '../../src/access-changes.js'
import { registerCredentialRoutes } from '../../src/credential-routes.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { registerRepoRoutes } from '../../src/repo-routes.js'
import type { HandlerCtx, RpcHandler } from '../../src/rpc.js'
import { createSecretBox } from '../../src/secret-box.js'
import {
  createTestDatabase,
  seedTestTeamDefaults,
  type TestDatabase,
} from '../fixtures/postgres.js'

const handlers = new Map<string, RpcHandler>()
for (const register of [registerCredentialRoutes, registerRepoRoutes])
  register((method, handler) => handlers.set(method, handler))

let target: TestDatabase
let database: ServerDatabase
let ctx: HandlerCtx

async function rpc(method: string, params: Record<string, unknown> = {}) {
  const handler = handlers.get(method)
  if (!handler) throw new Error(`Missing handler: ${method}`)
  return handler(ctx, params) as Promise<Record<string, unknown>>
}

async function createRepo(name: string) {
  return rpc('repo/create', { teamId: 1, name, repoType: 'git', gitUrl: `git@example/${name}.git` })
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
  await seedTestTeamDefaults(database)
  await database.orm.execute(
    rawSql`INSERT INTO "users" ("id","email","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (1,'owner@example.test','Owner','active','hash',false,1,1)`,
  )
  ctx = {
    deps: {
      db: database,
      secretBox: createSecretBox(),
      internalUrl: 'http://server.test:9630',
      daemonClient: { health: async () => ({ computerId: 1 }) },
      coordinator: { enqueueComputer() {}, enqueueSession() {} },
      accessChanges: new AccessChanges(),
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
    expect(detail).toMatchObject({ scope: 'personal', ownerUserId: 1, envConfigured: true })
    expect(detail).not.toHaveProperty('envText')
    expect((await rpc('credential/reveal', { id: created.id })).envText).toBe('A=B')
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

  it('save：个人→库保留 id；库→库省略共享时源库保留为共享行且 auto 保留', async () => {
    const repoA = await createRepo('repo-change-a')
    const repoB = await createRepo('repo-change-b')
    const personal = await rpc('credential/create', { name: 'To team', envText: 'K=V' })
    const d0 = await rpc('credential/get', { id: personal.id })
    const moved = await rpc('credential/save', {
      id: personal.id,
      ownerRepoId: repoA.id,
      accessRepoIds: [],
      expectedUpdatedAt: d0.updatedAt,
    })
    expect(moved).toMatchObject({ id: personal.id, scope: 'repo', ownerRepoId: repoA.id })
    expect((await rpc('credential/reveal', { id: personal.id })).envText).toBe('K=V')

    const d1 = await rpc('credential/get', { id: personal.id })
    await rpc('credential/save', {
      id: personal.id,
      accessRepoIds: [repoA.id, repoB.id],
      expectedUpdatedAt: d1.updatedAt,
    })
    await rpc('repo/setCredentialAutoMaterialize', {
      repoId: repoA.id,
      credentialId: personal.id,
      enabled: true,
    })
    // 库→库：省略 accessRepoIds → 沿用现有使用关系（repoA 降级为共享、auto 保留；repoB 升为负责）
    const d2 = await rpc('credential/get', { id: personal.id })
    const moved2 = await rpc('credential/save', {
      id: personal.id,
      ownerRepoId: repoB.id,
      expectedUpdatedAt: d2.updatedAt,
    })
    expect(moved2).toMatchObject({ ownerRepoId: repoB.id })
    const access = (await rpc('credential/get', { id: personal.id })).access as Array<
      Record<string, unknown>
    >
    const byRepo = new Map(access.map((row) => [row.repoId, row]))
    expect(byRepo.get(repoA.id)).toMatchObject({ isResponsible: false, autoMaterialize: true })
    expect(byRepo.get(repoB.id)).toMatchObject({ isResponsible: true, autoMaterialize: false })
  })

  it('save：共享按最终集合对齐；负责行不可移除', async () => {
    const repoA = await createRepo('repo-share-a')
    const repoB = await createRepo('repo-share-b')
    const credential = await rpc('credential/create', { name: 'Shared', repoId: repoA.id })
    let d = await rpc('credential/get', { id: credential.id })
    await rpc('credential/save', {
      id: credential.id,
      accessRepoIds: [repoA.id, repoB.id],
      expectedUpdatedAt: d.updatedAt,
    })
    expect((await rpc('repo/get', { id: repoB.id })).credentialIds).toEqual([])
    // 最终集合不含 repoB → 移除共享；负责行始终保留
    d = await rpc('credential/get', { id: credential.id })
    await rpc('credential/save', {
      id: credential.id,
      accessRepoIds: [repoA.id],
      expectedUpdatedAt: d.updatedAt,
    })
    const access = (await rpc('credential/get', { id: credential.id })).access as Array<
      Record<string, unknown>
    >
    expect(access.map((row) => row.repoId)).toEqual([repoA.id])
    const selfExit = await failure(
      rpc('repo/removeCredentialShare', { repoId: repoA.id, credentialId: credential.id }),
    )
    expect(selfExit?.code).toBe('InvalidParams')
  })

  it('save 是 patch：只改单字段不影响其他字段；expectedUpdatedAt 冲突返回 ObjectModified', async () => {
    const repo = await createRepo('repo-patch')
    const credential = await rpc('credential/create', {
      name: 'Patch',
      repoId: repo.id,
      description: 'keep',
      envText: 'K=V',
    })
    const d0 = await rpc('credential/get', { id: credential.id })
    const renamed = await rpc('credential/save', {
      id: credential.id,
      name: 'Renamed',
      expectedUpdatedAt: d0.updatedAt,
    })
    expect(renamed).toMatchObject({ name: 'Renamed', description: 'keep' })
    // save 返回元数据 detail（含 access）；envText 只在 reveal
    expect(renamed).not.toHaveProperty('envText')
    expect(Array.isArray(renamed.access)).toBe(true)
    expect((renamed.access as unknown[]).length).toBe(1)
    expect((await rpc('credential/reveal', { id: credential.id })).envText).toBe('K=V')

    // 用过期 expectedUpdatedAt 再保存 → ObjectModified，且不落库
    const stale = await failure(
      rpc('credential/save', {
        id: credential.id,
        description: 'stale',
        expectedUpdatedAt: d0.updatedAt,
      }),
    )
    expect(stale?.code).toBe('ObjectModified')
    expect((await rpc('credential/get', { id: credential.id })).description).toBe('keep')
  })

  it('save 真并发：同 expectedUpdatedAt 两个请求只有一个成功，另一个 ObjectModified', async () => {
    const repo = await createRepo('repo-concurrent')
    const credential = await rpc('credential/create', {
      name: 'Concurrent',
      repoId: repo.id,
      description: 'a',
    })
    const before = await rpc('credential/get', { id: credential.id })
    const results = await Promise.allSettled([
      rpc('credential/save', {
        id: credential.id,
        description: 'one',
        expectedUpdatedAt: before.updatedAt,
      }),
      rpc('credential/save', {
        id: credential.id,
        description: 'two',
        expectedUpdatedAt: before.updatedAt,
      }),
    ])
    const ok = results.filter((result) => result.status === 'fulfilled')
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    expect(ok).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0].reason as { code?: string }).code).toBe('ObjectModified')
    // 用新 updatedAt 重试成功
    const after = await rpc('credential/get', { id: credential.id })
    const retried = await rpc('credential/save', {
      id: credential.id,
      description: 'retry',
      expectedUpdatedAt: after.updatedAt,
    })
    expect(retried.description).toBe('retry')
  })

  it('delete 清理 credentialRepos；删库后凭证冻结：不可管理/不可自动带上', async () => {
    const repo = await createRepo('repo-delete')
    const credential = await rpc('credential/create', { name: 'Temp', repoId: repo.id })
    await rpc('credential/delete', { id: credential.id })
    expect((await rpc('repo/get', { id: repo.id })).credentialIds).toEqual([])

    const repoA = await createRepo('repo-freeze-a')
    const repoB = await createRepo('repo-freeze-b')
    const frozenCred = await rpc('credential/create', { name: 'Frozen', repoId: repoA.id })
    const fd = await rpc('credential/get', { id: frozenCred.id })
    await rpc('credential/save', {
      id: frozenCred.id,
      accessRepoIds: [repoA.id, repoB.id],
      expectedUpdatedAt: fd.updatedAt,
    })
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
      (await failure(rpc('credential/save', { id: frozenCred.id, accessRepoIds: [repoB.id] })))
        ?.code,
    ).toBe('PermissionDenied')
    expect((await failure(rpc('credential/delete', { id: frozenCred.id })))?.code).toBe(
      'PermissionDenied',
    )
    expect(
      (await failure(rpc('credential/save', { id: frozenCred.id, ownerRepoId: repoB.id })))?.code,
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
    // 冻结后共享库不再自动带上；软删库=物理删除：非超管的 credential/list 不再出现该冻结凭证
    expect((await rpc('repo/get', { id: repoB.id })).credentialIds).toEqual([])
    const listItem = (await rpc('credential/list')).items as Array<Record<string, unknown>>
    expect(listItem.some((item) => item.id === frozenCred.id)).toBe(false)
    // 超管不受影响，仍可见冻结凭证（canManage 由 frozen 决定）
    const principal = ctx.humanPrincipal as unknown as { isSuperAdmin?: boolean }
    principal.isSuperAdmin = true
    try {
      const superItems = (await rpc('credential/list')).items as Array<Record<string, unknown>>
      const frozenRow = superItems.find((item) => item.id === frozenCred.id)
      expect(frozenRow?.frozen).toBe(true)
      expect(frozenRow?.canManage).toBe(true)
    } finally {
      principal.isSuperAdmin = false
    }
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

  it('REVEAL-01：明文只在 reveal，get/save/create 只回元数据', async () => {
    const repo = await createRepo('repo-reveal')
    const created = await rpc('credential/create', {
      name: 'Reveal',
      repoId: repo.id,
      envText: 'TOKEN=abc',
      files: [{ name: 'sa.json', content: '{"k":1}', contentEncoding: 'utf8' }],
    })
    expect(created).not.toHaveProperty('envText')
    expect((created.files as Record<string, unknown>[])[0]).not.toHaveProperty('content')

    const detail = await rpc('credential/get', { id: created.id })
    expect(detail).not.toHaveProperty('envText')
    expect((detail.files as Record<string, unknown>[])[0]).not.toHaveProperty('content')
    expect(detail.envConfigured).toBe(true)

    const saved = await rpc('credential/save', { id: created.id, name: 'Reveal renamed' })
    expect(saved).not.toHaveProperty('envText')
    expect((saved.files as Record<string, unknown>[])[0]).not.toHaveProperty('content')

    const revealed = await rpc('credential/reveal', { id: created.id })
    expect(revealed).toMatchObject({
      id: created.id,
      envText: 'TOKEN=abc',
      files: [{ name: 'sa.json', content: '{"k":1}', contentEncoding: 'utf8' }],
    })
    expect(typeof revealed.updatedAt).toBe('number')
  })

  it('REVEAL-01：envText 省略=不改、空串=报错、null=清空', async () => {
    const created = await rpc('credential/create', { name: 'Env three states', envText: 'A=B' })
    await rpc('credential/update', { id: created.id, description: 'changed' })
    expect((await rpc('credential/reveal', { id: created.id })).envText).toBe('A=B')
    // 只发空串 = 显式报错；库内值不变
    const ignored = await failure(rpc('credential/update', { id: created.id, envText: '' }))
    expect(ignored?.code).toBe('InvalidParams')
    expect((await rpc('credential/reveal', { id: created.id })).envText).toBe('A=B')
    await rpc('credential/update', { id: created.id, envText: null })
    expect((await rpc('credential/reveal', { id: created.id })).envText).toBe('')
    expect((await rpc('credential/get', { id: created.id })).envConfigured).toBe(false)
  })

  it('REVEAL-01：仅发 {id, envText:""} 报错', async () => {
    const created = await rpc('credential/create', { name: 'Empty body', envText: 'A=B' })
    const error = await failure(rpc('credential/update', { id: created.id, envText: '' }))
    expect(error?.code).toBe('InvalidParams')
  })

  it('REVEAL-01：旧端格式 files 缺 content 被拒绝且不改库', async () => {
    const created = await rpc('credential/create', {
      name: 'Missing content',
      files: [{ name: 'keep.txt', content: 'hello', contentEncoding: 'utf8' }],
    })
    const error = await failure(
      rpc('credential/update', {
        id: created.id,
        files: [{ name: 'keep.txt', contentEncoding: 'utf8' }],
      }),
    )
    expect(error?.code).toBe('InvalidParams')
    expect((await rpc('credential/reveal', { id: created.id })).files).toEqual([
      { id: expect.any(Number), name: 'keep.txt', content: 'hello', contentEncoding: 'utf8' },
    ])
  })

  it('REVEAL-01：reveal 后把已有文件内容改成空，落库为空', async () => {
    const created = await rpc('credential/create', {
      name: 'Clear file content',
      files: [{ name: 'a.txt', content: 'hello', contentEncoding: 'utf8' }],
    })
    await rpc('credential/update', {
      id: created.id,
      files: [{ name: 'a.txt', content: '', contentEncoding: 'utf8' }],
    })
    expect((await rpc('credential/reveal', { id: created.id })).files).toEqual([
      { id: expect.any(Number), name: 'a.txt', content: '', contentEncoding: 'utf8' },
    ])
  })

  it('envText 只接受 .env 文本：reveal 信封/YAML/JSON 等非 env 文本被拒', async () => {
    const envelope =
      'id: 1\nenvText: "A=B\\nC=D"\nupdatedAt: "2026-10-08T22:03:57+08:00"\nfiles: []'
    const badCreate = await failure(
      rpc('credential/create', { name: 'Bad env', envText: envelope }),
    )
    expect(badCreate?.code).toBe('InvalidParams')
    expect(badCreate?.message).toContain('.env')

    const valid = '# comment\r\nexport A=1\r\nB=x=y\r\n\r\nC='
    const created = await rpc('credential/create', { name: 'Good env', envText: valid })
    expect((await rpc('credential/reveal', { id: created.id })).envText).toBe(valid)

    const badUpdate = await failure(
      rpc('credential/update', { id: created.id, envText: '{"id":1,"envText":"A=B"}' }),
    )
    expect(badUpdate?.code).toBe('InvalidParams')

    const badSave = await failure(
      rpc('credential/save', { id: created.id, envText: 'not an env line' }),
    )
    expect(badSave?.code).toBe('InvalidParams')

    // 清空（null）仍允许
    await rpc('credential/save', { id: created.id, envText: null })
    expect((await rpc('credential/get', { id: created.id })).envConfigured).toBe(false)
  })
})
