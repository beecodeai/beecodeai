import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let db: ServerDatabase
let target: OpenTestDatabase
let server: Server
let base: string
let humanToken: string
let taskId: number
let otherTaskId: number
let firstMemoryPoolId: number

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'memory-scopes-'))
  target = await openTestDatabase('memory_scopes')
  db = target.database
  humanToken = await seedHumanSession(db, 'agent-memory-scopes')
  const deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.example.test',
    attachmentDir: join(root, 'attachments'),
  })
  const app = buildApp({ deps, router: createRouter() })
  server = createServer(toNodeHandler(app, deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`

  const computerId = (await rpc('computer/create', { name: 'Memory computer' })).body
    .computerId as number
  firstMemoryPoolId = (
    await rpc('agent/create', { name: 'Agent one', computerId, runtimeType: 'claude' })
  ).body.memoryPoolId as number
  await rpc('agent/create', { name: 'Agent two', computerId, runtimeType: 'claude' })
  await rpc('repo/create', { name: 'Repo one', repoType: 'git', gitUrl: 'git@example/one.git' })
  await rpc('repo/create', { name: 'Repo two', repoType: 'git', gitUrl: 'git@example/two.git' })
  taskId = (await rpc('task/create', { repoId: 1, title: 'Task one' })).body.id as number
  otherTaskId = (await rpc('task/create', { repoId: 2, title: 'Task two' })).body.id as number
  await target.client.query('UPDATE "tasks" SET "agentIds"=$1::jsonb WHERE "id"=$2', [
    JSON.stringify([1, 2]),
    taskId,
  ])
  await target.client.query('UPDATE "tasks" SET "agentIds"=$1::jsonb WHERE "id"=$2', [
    JSON.stringify([1]),
    otherTaskId,
  ])
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function rpc(method: string, params: unknown = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

const agentActor = (authorTaskId = taskId, authorId = 1) => ({
  authorType: 'agent' as const,
  authorId,
  authorTaskId,
})

function expectReceipt(body: Record<string, unknown>, ids?: number[]) {
  expect(body).toEqual({ affectedMemoryIds: ids ?? [expect.any(Number)] })
}

describe('two-scope Memory contract', () => {
  it('requires explicit scope on add and lists Agent plus current Repo as independent pools', async () => {
    const agentAdd = await rpc('memory/add', {
      scope: 'agent',
      ...agentActor(),
      name: 'Agent Memory 属于当前池',
      contents: ['agent fact'],
    })
    expect(agentAdd.response.status).toBe(200)
    expectReceipt(agentAdd.body)

    const repoAdd = await rpc('memory/add', {
      ...agentActor(),
      scope: 'repo',
      name: 'Repo Memory 属于当前仓库',
      contents: ['repo fact'],
    })
    expect(repoAdd.response.status).toBe(200)
    expectReceipt(repoAdd.body)

    const listed = await rpc('memory/list', agentActor())
    expect(listed.response.status).toBe(200)
    expect(listed.body).toMatchObject({
      effectiveContexts: {
        agent: { capacityTokens: 16_000, usedTokens: 10 },
        repo: { capacityTokens: 16_000, usedTokens: 10 },
      },
      items: expect.arrayContaining([
        expect.objectContaining({
          scope: 'agent',
          memoryPoolId: firstMemoryPoolId,
          repoId: null,
          name: 'Agent Memory 属于当前池',
          content: 'agent fact',
          status: 'active',
          rank: 1,
          usedTaskCount: 0,
        }),
        expect.objectContaining({
          scope: 'repo',
          memoryPoolId: null,
          repoId: 1,
          createdAgentId: 1,
          name: 'Repo Memory 属于当前仓库',
          content: 'repo fact',
          status: 'active',
          rank: 1,
          usedTaskCount: 0,
        }),
      ]),
    })
  })

  it('rejects add without explicit scope and writes nothing', async () => {
    const rejected = await rpc('memory/add', {
      ...agentActor(),
      name: '缺少 scope 应拒绝',
      contents: ['no scope'],
    })
    expect(rejected.response.status).toBe(400)
    expect(rejected.body).toMatchObject({ code: 'InvalidParams' })
    expect(
      (await target.one<{ count: number }>('SELECT count(*)::int AS count FROM "memories"'))?.count,
    ).toBe(0)
  })

  it('allows an Agent to read and write an explicitly selected Repo across repos', async () => {
    await target.client.query(
      `INSERT INTO "memories" ("scope","memoryPoolId","repoId","content","createdTaskId","createdAgentId","lastUsedTaskId","usedTaskCount","lastActivatedAt","createdAt","updatedAt","deletedAt")
       VALUES ('repo',NULL,2,'other repo fact',$1,1,NULL,0,1,1,1,NULL)`,
      [otherTaskId],
    )

    const readOther = await rpc('memory/list', { ...agentActor(), scopes: ['repo'], repoId: 2 })
    expect(readOther.response.status).toBe(200)
    expect(readOther.body).toMatchObject({
      effectiveContexts: { repo: { usedTokens: 4 } },
      items: [expect.objectContaining({ repoId: 2, content: 'other repo fact' })],
    })

    // 跨仓显式写入：目标仓库由 repoId 决定，不再绑定当前 Task 仓库
    const explicitWrite = await rpc('memory/add', {
      ...agentActor(),
      scope: 'repo',
      repoId: 2,
      name: '跨仓写入目标仓库',
      contents: ['explicit repo fact'],
    })
    expect(explicitWrite.response.status).toBe(200)
    const explicitId = (explicitWrite.body.affectedMemoryIds as number[])[0]
    expect(
      await target.one(
        'SELECT "scope","memoryPoolId","repoId","createdAgentId" FROM "memories" WHERE "id"=$1',
        [explicitId],
      ),
    ).toEqual({ scope: 'repo', memoryPoolId: null, repoId: 2, createdAgentId: 1 })

    // 省略 repoId 时保持原行为：落入当前 Task 的仓库
    const defaultWrite = await rpc('memory/add', {
      ...agentActor(),
      scope: 'repo',
      name: '默认当前仓库',
      contents: ['default repo fact'],
    })
    const defaultId = (defaultWrite.body.affectedMemoryIds as number[])[0]
    expect(
      (
        await target.one<{ repoId: number }>('SELECT "repoId" FROM "memories" WHERE "id"=$1', [
          defaultId,
        ])
      )?.repoId,
    ).toBe(1)

    // 记忆池 → 其他仓库移动（edit + repoId）
    const poolAdd = await rpc('memory/add', {
      scope: 'agent',
      ...agentActor(),
      name: '待迁移',
      contents: ['move me across'],
    })
    const poolId = (poolAdd.body.affectedMemoryIds as number[])[0]
    expectReceipt(
      (
        await rpc('memory/edit', {
          ...agentActor(),
          id: poolId,
          ifVersion: 1,
          scope: 'repo',
          repoId: 2,
        })
      ).body,
      [poolId],
    )
    expect(
      await target.one('SELECT "scope","memoryPoolId","repoId" FROM "memories" WHERE "id"=$1', [
        poolId,
      ]),
    ).toEqual({ scope: 'repo', memoryPoolId: null, repoId: 2 })

    // repo 层内跨仓库移动（不带 scope，仅 repoId）
    expectReceipt(
      (await rpc('memory/edit', { ...agentActor(), id: defaultId, ifVersion: 1, repoId: 2 })).body,
      [defaultId],
    )
    expect(
      (
        await target.one<{ repoId: number }>('SELECT "repoId" FROM "memories" WHERE "id"=$1', [
          defaultId,
        ])
      )?.repoId,
    ).toBe(2)

    // 跨仓 Memory 可在本任务 reinforce
    expect(
      (await rpc('memory/reinforce', { ...agentActor(), id: explicitId, note: '跨仓读取后使用' }))
        .body,
    ).toMatchObject({ memoryId: explicitId, taskId, agentId: 1 })

    // repoId 参数错配仍然拒绝
    expect(
      (
        await rpc('memory/add', {
          scope: 'agent',
          ...agentActor(),
          repoId: 2,
          name: '参数错配',
          contents: ['x'],
        })
      ).response.status,
    ).toBe(400)
    expect(
      (
        await rpc('memory/edit', {
          ...agentActor(),
          id: poolId,
          ifVersion: 2,
          scope: 'agent',
          repoId: 2,
        })
      ).response.status,
    ).toBe(400)
    // Agent 显式指定任意记忆池：他人的池也合法；不存在的池报 ObjectNotFound
    expect(
      (
        await rpc('memory/add', {
          scope: 'agent',
          ...agentActor(),
          memoryPoolId: firstMemoryPoolId + 1,
          name: '显式其他池',
          contents: ['other pool explicit'],
        })
      ).response.status,
    ).toBe(200)
    expect(
      (
        await rpc('memory/edit', {
          ...agentActor(),
          id: poolId,
          ifVersion: 2,
          scope: 'agent',
          memoryPoolId: firstMemoryPoolId + 100,
        })
      ).response.status,
    ).toBe(404)

    // 读路径对称：Agent 可显式列出任意记忆池；不存在报 404；scope 错配拒绝
    const pool2List = await rpc('memory/list', {
      ...agentActor(),
      scopes: ['agent'],
      memoryPoolId: firstMemoryPoolId + 1,
    })
    expect(pool2List.response.status).toBe(200)
    expect(pool2List.body.items).toEqual([
      expect.objectContaining({
        scope: 'agent',
        memoryPoolId: firstMemoryPoolId + 1,
        name: '显式其他池',
      }),
    ])
    expect(
      (
        await rpc('memory/list', {
          ...agentActor(),
          scopes: ['agent'],
          memoryPoolId: firstMemoryPoolId + 100,
        })
      ).response.status,
    ).toBe(404)
    expect(
      (
        await rpc('memory/list', {
          ...agentActor(),
          scopes: ['repo'],
          memoryPoolId: firstMemoryPoolId + 1,
        })
      ).response.status,
    ).toBe(400)
  })

  it('lets an unbound-pool Agent write into an explicitly named pool', async () => {
    const unboundPoolId = (
      await rpc('agent/create', { name: 'Unbound agent', computerId: 1, runtimeType: 'claude' })
    ).body.memoryPoolId as number
    const unboundAgentId = (
      await target.one<{ id: number }>('SELECT "id" FROM "agents" WHERE "memoryPoolId"=$1', [
        unboundPoolId,
      ])
    )?.id as number
    await target.client.query('UPDATE "agents" SET "memoryPoolId"=NULL WHERE "id"=$1', [
      unboundAgentId,
    ])
    await target.client.query('UPDATE "tasks" SET "agentIds"=$1::jsonb WHERE "id"=$2', [
      JSON.stringify([1, unboundAgentId]),
      taskId,
    ])
    const unboundActor = {
      authorType: 'agent' as const,
      authorId: unboundAgentId,
      authorTaskId: taskId,
    }

    // 未绑池且未显式指定：拒绝（避免写出 owner 全空的非法行）
    expect(
      (
        await rpc('memory/add', {
          ...unboundActor,
          scope: 'agent',
          name: '无池无指向',
          contents: ['x'],
        })
      ).response.status,
    ).toBe(400)

    // 显式指定池：合法写入与移入
    const added = await rpc('memory/add', {
      scope: 'agent',
      ...unboundActor,
      memoryPoolId: firstMemoryPoolId,
      name: '显式池写入',
      contents: ['into named pool'],
    })
    expect(added.response.status).toBe(200)
    const rowId = (added.body.affectedMemoryIds as number[])[0]
    expect(
      (
        await target.one<{ memoryPoolId: number }>(
          'SELECT "memoryPoolId" FROM "memories" WHERE "id"=$1',
          [rowId],
        )
      )?.memoryPoolId,
    ).toBe(firstMemoryPoolId)

    const repoAdd = await rpc('memory/add', {
      ...unboundActor,
      scope: 'repo',
      name: '待移回池',
      contents: ['move back'],
    })
    const repoRowId = (repoAdd.body.affectedMemoryIds as number[])[0]
    expectReceipt(
      (
        await rpc('memory/edit', {
          ...unboundActor,
          id: repoRowId,
          ifVersion: 1,
          scope: 'agent',
          memoryPoolId: unboundPoolId,
        })
      ).body,
      [repoRowId],
    )
    expect(
      (
        await target.one<{ memoryPoolId: number }>(
          'SELECT "memoryPoolId" FROM "memories" WHERE "id"=$1',
          [repoRowId],
        )
      )?.memoryPoolId,
    ).toBe(unboundPoolId)
  })

  it('lets Human move Memory across scopes and owners with explicit owner parameters', async () => {
    // Agent 层 → 指定仓库：Human 显式 owner 移动，同一条记录不丢 reinforce 历史
    const added = await rpc('memory/add', {
      scope: 'agent',
      ...agentActor(),
      name: 'Human 可跨层移动',
      contents: ['human moves me'],
    })
    const poolRowId = (added.body.affectedMemoryIds as number[])[0]
    await rpc('memory/reinforce', { ...agentActor(), id: poolRowId, note: '移动前实际使用' })

    expectReceipt(
      (
        await rpc('memory/edit', {
          authorType: 'human',
          id: poolRowId,
          ifVersion: 1,
          scope: 'repo',
          repoId: 2,
        })
      ).body,
      [poolRowId],
    )
    expect(
      await target.one('SELECT "scope","memoryPoolId","repoId" FROM "memories" WHERE "id"=$1', [
        poolRowId,
      ]),
    ).toEqual({ scope: 'repo', memoryPoolId: null, repoId: 2 })
    expect(
      (
        await target.one<{ count: number }>(
          'SELECT count(*)::int AS count FROM "memoryReinforces" WHERE "memoryId"=$1',
          [poolRowId],
        )
      )?.count,
    ).toBe(1)

    // Repo 层 → 指定记忆池：需要显式 memoryPoolId
    const repoAdd = await rpc('memory/add', {
      ...agentActor(),
      scope: 'repo',
      repoId: 2,
      name: 'Human 移回记忆池',
      contents: ['back to pool'],
    })
    const repoRowId = (repoAdd.body.affectedMemoryIds as number[])[0]
    expect(
      (
        await rpc('memory/edit', {
          authorType: 'human',
          id: repoRowId,
          ifVersion: 1,
          scope: 'agent',
        })
      ).response.status,
    ).toBe(400)
    expectReceipt(
      (
        await rpc('memory/edit', {
          authorType: 'human',
          id: repoRowId,
          ifVersion: 1,
          scope: 'agent',
          memoryPoolId: firstMemoryPoolId,
        })
      ).body,
      [repoRowId],
    )
    expect(
      await target.one('SELECT "scope","memoryPoolId","repoId" FROM "memories" WHERE "id"=$1', [
        repoRowId,
      ]),
    ).toEqual({ scope: 'agent', memoryPoolId: firstMemoryPoolId, repoId: null })

    // Human repo 层内跨仓移动也走显式 repoId
    expectReceipt(
      (
        await rpc('memory/edit', {
          authorType: 'human',
          id: poolRowId,
          ifVersion: 2,
          repoId: 1,
        })
      ).body,
      [poolRowId],
    )
    expect(
      (
        await target.one<{ repoId: number }>('SELECT "repoId" FROM "memories" WHERE "id"=$1', [
          poolRowId,
        ])
      )?.repoId,
    ).toBe(1)
  })

  it('shares Repo Memory maintenance with every Agent in the current Task', async () => {
    const added = await rpc('memory/add', {
      ...agentActor(),
      scope: 'repo',
      name: '任务成员共享 Repo Memory',
      contents: ['shared fact'],
    })
    const id = (added.body.affectedMemoryIds as number[])[0]

    expectReceipt(
      (
        await rpc('memory/edit', {
          ...agentActor(taskId, 2),
          id,
          ifVersion: 1,
          content: 'shared fact updated by agent two',
        })
      ).body,
      [id],
    )
    expect(
      (
        await rpc('memory/reinforce', {
          ...agentActor(taskId, 2),
          id,
          note: '由 Agent two 验证共享事实',
        })
      ).body,
    ).toMatchObject({ memoryId: id, taskId, agentId: 2 })
    expect(
      await target.one(
        'SELECT "content","createdAgentId","usedTaskCount" FROM "memories" WHERE "id"=$1',
        [id],
      ),
    ).toEqual({
      content: 'shared fact updated by agent two',
      createdAgentId: 1,
      usedTaskCount: 1,
    })
  })

  it('counts reinforce once per Task even across A-B-A and does not use count for ranking', async () => {
    const added = await rpc('memory/add', {
      scope: 'agent',
      ...agentActor(),
      name: 'Reinforce 按任务去重',
      contents: ['used fact'],
    })
    const id = (added.body.affectedMemoryIds as number[])[0]

    const first = await rpc('memory/reinforce', {
      ...agentActor(),
      id,
      note: 'Task one 实际使用',
    })
    expect(first.body).toMatchObject({ memoryId: id, taskId, agentId: 1 })
    expect(
      (
        await rpc('memory/reinforce', {
          ...agentActor(otherTaskId),
          id,
          note: 'Task two 实际使用',
        })
      ).body,
    ).toMatchObject({ memoryId: id, taskId: otherTaskId, agentId: 1 })
    expect(
      (
        await rpc('memory/reinforce', {
          ...agentActor(),
          id,
          note: 'Task one 实际使用',
        })
      ).body,
    ).toEqual(first.body)

    expect(
      await target.one('SELECT "usedTaskCount","lastUsedTaskId" FROM "memories" WHERE "id"=$1', [
        id,
      ]),
    ).toEqual({
      usedTaskCount: 2,
      lastUsedTaskId: otherTaskId,
    })
    expect(
      (
        await target.one<{ count: number }>(
          'SELECT count(*)::int AS count FROM "memoryReinforces" WHERE "memoryId"=$1',
          [id],
        )
      )?.count,
    ).toBe(2)
  })

  it('moves Memory between scopes without changing ID or reinforce history', async () => {
    const added = await rpc('memory/add', {
      scope: 'agent',
      ...agentActor(),
      name: 'Memory 可在两层移动',
      contents: ['move me'],
    })
    const id = (added.body.affectedMemoryIds as number[])[0]
    await rpc('memory/reinforce', { ...agentActor(), id, note: '移动前实际使用' })
    const beforeMove = await target.one(
      'SELECT "lastUsedTaskId","lastActivatedAt","createdAt","updatedAt" FROM "memories" WHERE "id"=$1',
      [id],
    )

    expectReceipt(
      (await rpc('memory/edit', { ...agentActor(), id, ifVersion: 1, scope: 'repo' })).body,
      [id],
    )
    expect(
      await target.one(
        'SELECT "scope","memoryPoolId","repoId","usedTaskCount","lastUsedTaskId","lastActivatedAt","createdAt","updatedAt" FROM "memories" WHERE "id"=$1',
        [id],
      ),
    ).toEqual({
      scope: 'repo',
      memoryPoolId: null,
      repoId: 1,
      usedTaskCount: 1,
      ...(beforeMove as Record<string, unknown>),
    })

    expectReceipt(
      (
        await rpc('memory/edit', {
          ...agentActor(),
          id,
          ifVersion: 2,
          scope: 'agent',
          content: 'moved back',
        })
      ).body,
      [id],
    )
    expect(
      await target.one(
        'SELECT "scope","memoryPoolId","repoId","content","usedTaskCount" FROM "memories" WHERE "id"=$1',
        [id],
      ),
    ).toEqual({
      scope: 'agent',
      memoryPoolId: firstMemoryPoolId,
      repoId: null,
      content: 'moved back',
      usedTaskCount: 1,
    })
  })
})
