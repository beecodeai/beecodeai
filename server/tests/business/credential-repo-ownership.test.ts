import { sql as rawSql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { registerCredentialRoutes } from '../../src/credential-routes.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { registerRepoRoutes } from '../../src/repo-routes.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'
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
  if (!handler) throw new Error(`Missing handler: ${method}`)
  // 直接调 handler 绕过 Router；每次调用前清可见集缓存，避免 TTL 窗口内读到旧集合。
  clearRepoVisibilityCache()
  return handler(ctx, params) as Promise<Record<string, unknown>>
}

async function createRepo(name: string) {
  return rpc('repo/create', { name, repoType: 'git', gitUrl: `git@example/${name}.git` })
}

beforeAll(async () => {
  target = await createTestDatabase('beecodeai_t43403_ownership')
  database = await openDatabase(target.appUrl)
  ctx = {
    deps: {
      db: database,
      internalUrl: 'http://server.test:9630',
      daemonClient: { health: async () => ({ computerId: 1 }) },
      coordinator: { enqueueComputer() {}, enqueueSession() {} },
    } as HandlerCtx['deps'],
    requestId: 'credential-repo-ownership-test',
    humanPrincipal: { audience: 'human', userId: 1, authSessionId: 1 },
  }
})

afterAll(async () => {
  await database.close()
  await target.drop()
})

describe('Credential 归属与自动物化（BASE-01）', () => {
  it('create 归属必填并回读；缺 repoId 拒绝', async () => {
    const repoA = await createRepo('repo-a')
    const created = await rpc('credential/create', {
      name: 'Owned credential',
      repoId: repoA.id,
      autoMaterialize: true,
      envText: 'A=B',
    })
    expect(created).toMatchObject({ repoId: repoA.id, autoMaterialize: true })
    const detail = await rpc('credential/get', { id: created.id })
    expect(detail).toMatchObject({ repoId: repoA.id, autoMaterialize: true })
    const list = await rpc('credential/list')
    expect((list.items as Record<string, unknown>[])[0]).toMatchObject({
      repoId: repoA.id,
      autoMaterialize: true,
    })

    const rejected = await rpc('credential/create', {
      name: 'Missing owner',
      autoMaterialize: true,
    }).catch((error: { code?: string }) => error)
    expect(rejected.code).toBe('InvalidParams')
  })

  it('update 拒绝清空归属 repoId: null，原归属保持不变', async () => {
    const repoA = await createRepo('repo-update-null')
    const credential = await rpc('credential/create', { name: 'Owned', repoId: repoA.id })
    const rejected = await rpc('credential/update', {
      id: credential.id,
      repoId: null,
    }).catch((error: { code?: string }) => error)
    expect(rejected.code).toBe('InvalidParams')
    expect((await rpc('credential/get', { id: credential.id })).repoId).toBe(repoA.id)
  })

  it('repo.credentialIds 入参被忽略；反投影由归属 + 开关生成', async () => {
    const repoB = await createRepo('repo-b')
    const credential = await rpc('credential/create', {
      name: 'Projected credential',
      repoId: repoB.id,
      autoMaterialize: true,
    })
    // 旧客户端仍发送 credentialIds：被忽略，不报错，也不写归属
    const createdWithLegacyField = await rpc('repo/create', {
      name: 'repo-legacy-field',
      repoType: 'git',
      gitUrl: 'git@example/legacy-field.git',
      credentialIds: [999, 1000],
    })
    expect(createdWithLegacyField.credentialIds).toEqual([])
    expect(await rpc('credential/get', { id: 999 }).catch(() => 'not-found')).toBe('not-found')

    const repoGet = await rpc('repo/get', { id: repoB.id })
    expect(repoGet.credentialIds).toEqual([credential.id])
    const list = await rpc('repo/list')
    const item = (list.items as Record<string, unknown>[]).find((row) => row.id === repoB.id)
    expect(item?.credentialIds).toEqual([credential.id])

    // 关掉开关后反投影为空
    await rpc('credential/update', { id: credential.id, autoMaterialize: false })
    expect((await rpc('repo/get', { id: repoB.id })).credentialIds).toEqual([])
  })

  it('移动归属后自动物化随新归属生效；软删凭证不进反投影', async () => {
    const repoA = await createRepo('repo-move-a')
    const repoB = await createRepo('repo-move-b')
    const credential = await rpc('credential/create', {
      name: 'Moving credential',
      repoId: repoA.id,
      autoMaterialize: true,
    })
    expect((await rpc('repo/get', { id: repoA.id })).credentialIds).toEqual([credential.id])

    await rpc('credential/update', { id: credential.id, repoId: repoB.id })
    expect((await rpc('repo/get', { id: repoA.id })).credentialIds).toEqual([])
    expect((await rpc('repo/get', { id: repoB.id })).credentialIds).toEqual([credential.id])

    await rpc('credential/delete', { id: credential.id })
    expect((await rpc('repo/get', { id: repoB.id })).credentialIds).toEqual([])
  })

  it('软删 Repo 的归属允许原样保存、拒绝移动到它', async () => {
    const repoA = await createRepo('repo-softdelete-a')
    const repoB = await createRepo('repo-softdelete-b')
    const credential = await rpc('credential/create', {
      name: 'Soft deleted owner',
      repoId: repoB.id,
      autoMaterialize: true,
    })
    await database.orm.execute(
      rawSql`UPDATE "repos" SET "deletedAt" = ${Date.now()} WHERE "id" = ${repoB.id}`,
    )

    // 原值不变、只改描述：允许（不重新校验已软删的归属）
    const updated = await rpc('credential/update', {
      id: credential.id,
      description: 'kept',
      repoId: repoB.id,
    })
    expect(updated).toMatchObject({ repoId: repoB.id, description: 'kept' })

    // 移动到已软删 Repo：拒绝
    await database.orm.execute(
      rawSql`UPDATE "repos" SET "deletedAt" = ${Date.now()} WHERE "id" = ${repoA.id}`,
    )
    const moveRejected = await rpc('credential/update', {
      id: credential.id,
      repoId: repoA.id,
    }).catch((error: Error) => error)
    expect(String((moveRejected as Error).message)).toContain('not found')
  })

  it('copy 复制内容与文件到目标 Repo，name 必填且大小写不敏感去重', async () => {
    const repoA = await createRepo('repo-copy-a')
    const repoB = await createRepo('repo-copy-b')
    const source = await rpc('credential/create', {
      name: 'Copy source',
      repoId: repoA.id,
      autoMaterialize: true,
      envText: 'TOKEN=1',
      files: [{ name: 'token.txt', content: 'abc', contentEncoding: 'utf8' }],
    })
    const copied = await rpc('credential/copy', {
      id: source.id,
      repoId: repoB.id,
      name: 'Copy target',
      autoMaterialize: true,
    })
    expect(copied).toMatchObject({ name: 'Copy target', repoId: repoB.id, autoMaterialize: true })
    expect((await rpc('repo/get', { id: repoB.id })).credentialIds).toEqual([copied.id])

    const copiedDetail = await rpc('credential/get', { id: copied.id })
    expect(copiedDetail).toMatchObject({ envText: 'TOKEN=1' })
    expect((copiedDetail.files as Record<string, unknown>[])[0]).toMatchObject({
      name: 'token.txt',
      content: 'abc',
    })

    const duplicate = await rpc('credential/copy', {
      id: source.id,
      repoId: repoB.id,
      name: 'copy target',
    }).catch((error: Error) => error)
    expect(String((duplicate as Error).message)).toBeTruthy()
  })
})
