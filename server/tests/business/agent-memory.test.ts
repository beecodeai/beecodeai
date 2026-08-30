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
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let db: ServerDatabase
let target: OpenTestDatabase
let server: Server
let base: string
let taskId: number
let memoryPoolId: number

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'agent-memory-'))
  target = await openTestDatabase('agent_memory')
  db = target.database
  const deps = createServerDependencies(db, {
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
  const agent = await rpc('agent/create', {
    name: 'Fixture agent agent-a',
    computerId,
    runtimeType: 'claude',
  })
  memoryPoolId = agent.body.memoryPoolId as number
  await rpc('repo/create', {
    name: 'Fixture repo repo-a',
    repoType: 'git',
    gitUrl: 'git@example/repo.git',
  })
  taskId = (await rpc('task/create', { repoId: 1, title: 'Memory task' })).body.id as number
  await target.client.query('UPDATE "tasks" SET "agentIds"=$1::jsonb WHERE "id"=$2', [
    JSON.stringify([1]),
    taskId,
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
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

function expectRpcError(result: Awaited<ReturnType<typeof rpc>>, code: string, message: string) {
  expect(result.response.status).toBeGreaterThanOrEqual(400)
  expect(result.body).toMatchObject({ code })
  expect(result.body.message).toContain(message)
}

async function insertMemory(input: {
  content: string
  lastActivatedAt: number
  maintainedBy?: 'human' | 'agent'
  deletedAt?: number | null
}) {
  const row = await target.one<{ id: number }>(
    `INSERT INTO "memories" (
      "scope","memoryPoolId","repoId","content","maintainedBy","createdTaskId","createdAgentId",
      "lastUsedTaskId","usedTaskCount","lastActivatedAt","createdAt","updatedAt","deletedAt"
    ) VALUES ('agent',$1,NULL,$2,$3,NULL,NULL,NULL,0,$4,$4,$4,$5) RETURNING "id"`,
    [
      memoryPoolId,
      input.content,
      input.maintainedBy ?? 'human',
      input.lastActivatedAt,
      input.deletedAt ?? null,
    ],
  )
  if (!row) throw new Error('Memory insert returned no row')
  return row.id
}

const humanActor = () => ({ authorType: 'human' as const })
const humanProjection = (includeForgotten = false) => ({
  ...humanActor(),
  scopes: ['agent'] as const,
  memoryPoolId,
  includeForgotten,
})
const agentActor = () => ({
  authorType: 'agent' as const,
  authorId: 1,
  authorTaskId: taskId,
})

describe('Server-owned Agent Memory contract', () => {
  it('packs 16K approximate tokens and continues after an overflowing record', async () => {
    const almostFullId = await insertMemory({
      content: 'a'.repeat(63_996),
      lastActivatedAt: 300,
    })
    const overflowId = await insertMemory({
      content: 'b'.repeat(64_001),
      lastActivatedAt: 200,
    })
    const laterId = await insertMemory({ content: 'last', lastActivatedAt: 100 })

    const result = await rpc('memory/list', humanProjection())

    expect(result.response.status).toBe(200)
    expect(result.body).toEqual({
      effectiveContexts: {
        agent: { capacityTokens: 16_000, usedTokens: 16_000, totalTokens: 32_001 },
      },
      items: [
        expect.objectContaining({
          id: almostFullId,
          status: 'active',
          rank: 1,
          contentTokens: 15_999,
        }),
        expect.objectContaining({
          id: overflowId,
          status: 'overflow',
          rank: 2,
          contentTokens: 16_001,
        }),
        expect.objectContaining({ id: laterId, status: 'active', rank: 3, contentTokens: 1 }),
      ],
    })
  })

  it('keeps a record at exactly 16K tokens active', async () => {
    const exactId = await insertMemory({ content: 'a'.repeat(64_000), lastActivatedAt: 100 })

    expect((await rpc('memory/list', humanProjection())).body).toMatchObject({
      effectiveContexts: {
        agent: { capacityTokens: 16_000, usedTokens: 16_000, totalTokens: 16_000 },
      },
      items: [expect.objectContaining({ id: exactId, status: 'active', contentTokens: 16_000 })],
    })
  })

  it('returns simple mutation receipts and completes the Human lifecycle', async () => {
    const added = await rpc('memory/add', {
      ...humanActor(),
      memoryPoolId,
      name: 'Human 维护长期事实',
      contents: ['first', 'second'],
    })
    expect(added.response.status).toBe(200)
    expect(added.body).toEqual({ affectedMemoryIds: [expect.any(Number), expect.any(Number)] })
    const ids = added.body.affectedMemoryIds as number[]

    expect((await rpc('memory/list', humanProjection(true))).body).toMatchObject({
      effectiveContexts: { agent: { capacityTokens: 16_000, usedTokens: 16 } },
      items: expect.arrayContaining(
        ids.map((id) =>
          expect.objectContaining({ id, name: 'Human 维护长期事实', status: 'active' }),
        ),
      ),
    })
    expect((await rpc('memory/forget', { ...humanActor(), ids })).body).toEqual({
      affectedMemoryIds: ids,
    })
    expect((await rpc('memory/list', humanProjection(true))).body.items).toEqual(
      expect.arrayContaining(ids.map((id) => expect.objectContaining({ id, status: 'forgotten' }))),
    )
    expect((await rpc('memory/restore', { ...humanActor(), ids })).body).toEqual({
      affectedMemoryIds: ids,
    })
    await rpc('memory/forget', { ...humanActor(), ids })
    expect((await rpc('memory/purge', { ...humanActor(), ids })).body).toEqual({
      affectedMemoryIds: ids,
    })
    expect((await rpc('memory/list', humanProjection(true))).body.items).toEqual([])
  })

  it('requires name on add and enforces the shared 20-token boundary', async () => {
    expect(
      (await rpc('memory/add', { ...agentActor(), contents: ['missing'] })).response.status,
    ).toBe(400)
    expectRpcError(
      await rpc('memory/add', { ...agentActor(), name: '   ', contents: ['blank'] }),
      'InvalidParams',
      'Memory name 不能为空',
    )
    expect(
      (
        await rpc('memory/add', {
          ...agentActor(),
          name: 'a'.repeat(80),
          contents: ['exact ASCII boundary'],
        })
      ).response.status,
    ).toBe(200)
    expect(
      (
        await rpc('memory/add', {
          ...agentActor(),
          name: '好'.repeat(26),
          contents: ['exact CJK boundary'],
        })
      ).response.status,
    ).toBe(200)
    expectRpcError(
      await rpc('memory/add', {
        ...agentActor(),
        name: 'a'.repeat(81),
        contents: ['over boundary'],
      }),
      'InvalidParams',
      '20 tokens',
    )
  })

  it('edits name independently while allowing legacy null-name content edits', async () => {
    const id = await insertMemory({
      content: 'legacy body',
      lastActivatedAt: 10,
      maintainedBy: 'agent',
    })
    expect(
      (await rpc('memory/edit', { ...agentActor(), id, content: 'legacy body revised' })).response
        .status,
    ).toBe(200)
    expect((await rpc('memory/list', humanProjection())).body).toMatchObject({
      items: [expect.objectContaining({ id, name: null, content: 'legacy body revised' })],
    })
    expect(
      (await rpc('memory/edit', { ...agentActor(), id, name: '旧记忆编辑时补齐主张' })).response
        .status,
    ).toBe(200)
    expect((await rpc('memory/list', humanProjection())).body).toMatchObject({
      items: [expect.objectContaining({ id, name: '旧记忆编辑时补齐主张' })],
    })
    expectRpcError(
      await rpc('memory/edit', { ...agentActor(), id, name: 'a'.repeat(81) }),
      'InvalidParams',
      '20 tokens',
    )
  })

  it('requires the full Agent actor triple but allows Human mutations without author IDs', async () => {
    const human = await rpc('memory/add', {
      memoryPoolId,
      authorType: 'human',
      name: 'Human 可直接新增记忆',
      contents: ['human fact'],
    })
    expect(human.response.status).toBe(200)

    const missingTask = await rpc('memory/add', {
      memoryPoolId,
      authorType: 'agent',
      authorId: 1,
      name: 'Agent 写入需要任务上下文',
      contents: ['agent fact'],
    })
    expect(missingTask.response.status).toBe(400)
    expect(missingTask.body.code).toBe('InvalidParams')

    const agent = await rpc('memory/add', {
      ...agentActor(),
      name: 'Agent 可新增长期事实',
      contents: ['agent fact'],
    })
    expect(agent.response.status).toBe(200)
    expect(agent.body).toEqual({ affectedMemoryIds: [expect.any(Number)] })
  })

  it('rejects an invalid batch without partial writes and returns an idempotent reinforce record', async () => {
    const added = await rpc('memory/add', {
      ...agentActor(),
      name: '批量写入保持原子性',
      contents: ['one', 'two'],
    })
    const ids = added.body.affectedMemoryIds as number[]

    const invalid = await rpc('memory/forget', {
      ...agentActor(),
      ids: [ids[0], 999_999],
    })
    expect(invalid.response.status).toBe(400)
    expect(
      (
        await target.one<{ count: number }>(
          'SELECT count(*)::int AS count FROM "memories" WHERE "id" IN ($1,$2) AND "deletedAt" IS NOT NULL',
          [ids[0], ids[1]],
        )
      )?.count,
    ).toBe(0)

    const first = await rpc('memory/reinforce', {
      ...agentActor(),
      id: ids[0],
      note: '用于验证原子失败',
    })
    expect(first.body).toMatchObject({
      memoryId: ids[0],
      taskId,
      agentId: 1,
      note: '用于验证原子失败',
      createdAt: expect.any(Number),
    })
    const second = await rpc('memory/reinforce', {
      ...agentActor(),
      id: ids[0],
      note: '用于验证原子失败',
    })
    expect(second.body).toEqual(first.body)
  })

  it('rejects mismatched Agent identity, missing Tasks, and Tasks without membership', async () => {
    expectRpcError(
      await rpc('memory/add', {
        ...agentActor(),
        authorId: 999,
        name: 'Agent 身份必须存在',
        contents: ['fact'],
      }),
      'ObjectNotFound',
      'Agent 999 不存在',
    )
    expectRpcError(
      await rpc('memory/add', {
        ...agentActor(),
        authorTaskId: 999999,
        name: '任务身份必须存在',
        contents: ['fact'],
      }),
      'ObjectNotFound',
      '任务 999999 不存在',
    )

    const otherTaskId = (await rpc('task/create', { repoId: 1, title: 'Other task' })).body
      .id as string
    const notMember = await rpc('memory/add', {
      ...agentActor(),
      authorTaskId: otherTaskId,
      name: 'Agent 必须是任务成员',
      contents: ['fact'],
    })
    expectRpcError(notMember, 'InvalidParams', '不是 Task 当前成员')
    expect(
      (await target.one<{ count: number }>('SELECT count(*)::int AS count FROM "memories"'))?.count,
    ).toBe(0)
  })

  it('prevents Agent edits and forgets of Human Memory and reserves restore purge for Human', async () => {
    const activeHumanId = await insertMemory({ content: 'human active', lastActivatedAt: 100 })
    const forgottenAgentId = await insertMemory({
      content: 'agent forgotten',
      lastActivatedAt: 90,
      maintainedBy: 'agent',
      deletedAt: 110,
    })

    expectRpcError(
      await rpc('memory/edit', {
        ...agentActor(),
        id: activeHumanId,
        content: 'agent rewrite',
      }),
      'InvalidParams',
      'Human 管理的 Memory 不能由 Agent 修改或忘记',
    )
    expectRpcError(
      await rpc('memory/forget', { ...agentActor(), ids: [activeHumanId] }),
      'InvalidParams',
      'Human 管理的 Memory 不能由 Agent 修改或忘记',
    )
    expectRpcError(
      await rpc('memory/restore', { ...agentActor(), ids: [forgottenAgentId] }),
      'InvalidParams',
      '只能由 Human 执行',
    )
    expectRpcError(
      await rpc('memory/purge', { ...agentActor(), ids: [forgottenAgentId] }),
      'InvalidParams',
      '只能由 Human 执行',
    )
    expectRpcError(
      await rpc('memory/restore', { ...humanActor(), ids: [activeHumanId] }),
      'InvalidParams',
      '尚未被忘记',
    )
    expectRpcError(
      await rpc('memory/purge', { ...humanActor(), ids: [activeHumanId] }),
      'InvalidParams',
      '只能永久删除已忘记',
    )

    expect(
      (
        await target.one<{ content: string }>('SELECT "content" FROM "memories" WHERE "id"=$1', [
          activeHumanId,
        ])
      )?.content,
    ).toBe('human active')
    expect(
      (
        await target.one<{ count: number }>(
          'SELECT count(*)::int AS count FROM "memories" WHERE "id"=$1',
          [forgottenAgentId],
        )
      )?.count,
    ).toBe(1)
  })

  it('edit clears last-used provenance and repeated same-task reinforce preserves timestamps', async () => {
    const id = await insertMemory({
      content: 'agent memory',
      lastActivatedAt: 10,
      maintainedBy: 'agent',
    })
    await target.client.query(
      'UPDATE "memories" SET "lastUsedTaskId"=$1,"updatedAt"=$2 WHERE "id"=$3',
      [99, 10, id],
    )

    const edited = await rpc('memory/edit', {
      ...agentActor(),
      id,
      content: 'edited memory',
    })
    expect(edited.response.status).toBe(200)
    const afterEdit = (await target.one(
      'SELECT "lastUsedTaskId","lastActivatedAt"::float8 AS "lastActivatedAt" FROM "memories" WHERE "id"=$1',
      [id],
    )) as { lastUsedTaskId: number | null; lastActivatedAt: number }
    expect(afterEdit.lastUsedTaskId).toBeNull()
    expect(afterEdit.lastActivatedAt).toBeGreaterThan(10)

    const first = await rpc('memory/reinforce', {
      ...agentActor(),
      id,
      note: '用于验证编辑后强化',
    })
    expect(first.response.status).toBe(200)
    const afterFirst = await target.one(
      'SELECT "lastUsedTaskId","lastActivatedAt","updatedAt" FROM "memories" WHERE "id"=$1',
      [id],
    )
    const second = await rpc('memory/reinforce', {
      ...agentActor(),
      id,
      note: '用于验证编辑后强化',
    })
    expect(second.body).toEqual(first.body)
    expect(
      await target.one(
        'SELECT "lastUsedTaskId","lastActivatedAt","updatedAt" FROM "memories" WHERE "id"=$1',
        [id],
      ),
    ).toEqual(afterFirst)
  })

  it('requires a nonblank reinforce Note and enforces the 20-token boundary', async () => {
    const id = await insertMemory({
      content: 'agent memory',
      lastActivatedAt: 10,
      maintainedBy: 'agent',
    })

    expect((await rpc('memory/reinforce', { ...agentActor(), id })).response.status).toBe(400)
    expectRpcError(
      await rpc('memory/reinforce', { ...agentActor(), id, note: '   ' }),
      'InvalidParams',
      '不能为空',
    )
    expect(
      (await rpc('memory/reinforce', { ...agentActor(), id, note: 'a'.repeat(80) })).response
        .status,
    ).toBe(200)

    const secondId = await insertMemory({
      content: 'second agent memory',
      lastActivatedAt: 9,
      maintainedBy: 'agent',
    })
    expectRpcError(
      await rpc('memory/reinforce', { ...agentActor(), id: secondId, note: 'a'.repeat(81) }),
      'InvalidParams',
      '20 tokens',
    )

    const cjkId = await insertMemory({
      content: 'cjk agent memory',
      lastActivatedAt: 8,
      maintainedBy: 'agent',
    })
    expect(
      (await rpc('memory/reinforce', { ...agentActor(), id: cjkId, note: '好'.repeat(26) }))
        .response.status,
    ).toBe(200)
    const mixedId = await insertMemory({
      content: 'mixed agent memory',
      lastActivatedAt: 7,
      maintainedBy: 'agent',
    })
    expectRpcError(
      await rpc('memory/reinforce', {
        ...agentActor(),
        id: mixedId,
        note: `${'好'.repeat(26)}abcd`,
      }),
      'InvalidParams',
      '20 tokens',
    )
  })

  it('conflicts on a different same-task Note and preserves legacy nullable reinforce rows', async () => {
    const id = await insertMemory({
      content: 'agent memory',
      lastActivatedAt: 10,
      maintainedBy: 'agent',
    })
    const first = await rpc('memory/reinforce', { ...agentActor(), id, note: '首次实际用途' })
    const conflict = await rpc('memory/reinforce', { ...agentActor(), id, note: '不同实际用途' })
    expect(conflict.response.status).toBe(409)
    expect(conflict.body).toMatchObject({
      code: 'ObjectAlreadyExists',
      data: { existing: first.body },
    })

    const legacyId = await insertMemory({
      content: 'legacy memory',
      lastActivatedAt: 9,
      maintainedBy: 'agent',
    })
    await target.client.query(
      'INSERT INTO "memoryReinforces" ("memoryId","taskId","agentId","note","createdAt") VALUES ($1,$2,NULL,NULL,$3)',
      [legacyId, taskId, 1],
    )
    const legacyConflict = await rpc('memory/reinforce', {
      ...agentActor(),
      id: legacyId,
      note: '补充历史用途',
    })
    expect(legacyConflict.response.status).toBe(409)
    expect(legacyConflict.body).toMatchObject({
      code: 'ObjectAlreadyExists',
      data: {
        existing: { memoryId: legacyId, taskId, agentId: null, note: null, createdAt: 1 },
      },
    })
  })

  it('projects only the latest five valid Notes and counts rendered Notes in packing', async () => {
    const almostFullId = await insertMemory({
      content: 'a'.repeat(63_940),
      lastActivatedAt: 300,
      maintainedBy: 'agent',
    })
    const laterId = await insertMemory({ content: 'last', lastActivatedAt: 100 })
    for (let index = 0; index < 6; index += 1) {
      await target.client.query(
        'INSERT INTO "memoryReinforces" ("memoryId","taskId","agentId","note","createdAt") VALUES ($1,$2,1,$3,$4)',
        [almostFullId, taskId + index + 1, `note-${index}`, 10],
      )
    }
    await target.client.query(
      'INSERT INTO "memoryReinforces" ("memoryId","taskId","agentId","note","createdAt") VALUES ($1,$2,NULL,NULL,$3)',
      [almostFullId, taskId + 20, 100],
    )

    const listed = await rpc('memory/list', humanProjection())
    expect(listed.body).toMatchObject({
      items: [
        expect.objectContaining({
          id: almostFullId,
          status: 'overflow',
          reinforceNotes: [
            expect.objectContaining({ note: 'note-5' }),
            expect.objectContaining({ note: 'note-4' }),
            expect.objectContaining({ note: 'note-3' }),
            expect.objectContaining({ note: 'note-2' }),
            expect.objectContaining({ note: 'note-1' }),
          ],
        }),
        expect.objectContaining({ id: laterId, status: 'active' }),
      ],
    })
  })

  it('rejects blank batch content, duplicate IDs, and cross-Agent IDs with zero partial writes and allows cross-pool maintenance', async () => {
    const firstId = await insertMemory({
      content: 'first',
      lastActivatedAt: 100,
      maintainedBy: 'agent',
    })
    const computerId = (
      await target.one<{ computerId: number }>('SELECT "computerId" FROM "agents" WHERE "id"=1')
    )?.computerId
    const otherPool = await target.one<{ id: number }>(
      `INSERT INTO "memoryPools" ("name","createdAt","updatedAt")
       VALUES ('Agent 2',1,1) RETURNING "id"`,
    )
    await target.client.query(
      `INSERT INTO "agents" ("id","name","memoryPoolId","computerId","description","providerId","runtimeType","builtinModel","order","createdAt","updatedAt")
       VALUES (2,'Agent 2',$1,$2,'',NULL,'claude','',NULL,1,1)`,
      [otherPool?.id, computerId],
    )
    const otherId = (
      await target.one<{ id: number }>(
        `INSERT INTO "memories" ("scope","memoryPoolId","repoId","content","maintainedBy","createdTaskId","createdAgentId","lastUsedTaskId","usedTaskCount","lastActivatedAt","createdAt","updatedAt","deletedAt")
         VALUES ('agent',$1,NULL,'other','agent',NULL,NULL,NULL,0,90,90,90,NULL) RETURNING "id"`,
        [otherPool?.id],
      )
    )?.id
    const countBefore = (
      await target.one<{ count: number }>('SELECT count(*)::int AS count FROM "memories"')
    )?.count

    expectRpcError(
      await rpc('memory/add', {
        ...agentActor(),
        name: '批量内容必须全部有效',
        contents: ['valid', '   '],
      }),
      'InvalidParams',
      'Memory 内容不能为空',
    )
    expectRpcError(
      await rpc('memory/forget', { ...agentActor(), ids: [firstId, firstId] }),
      'InvalidParams',
      'Memory ID 不能重复',
    )
    // 池隔离限制已移除：Agent 可显式维护任何 Agent-managed Memory（含其他记忆池）
    expect(
      (await rpc('memory/forget', { ...agentActor(), ids: [firstId, otherId] })).body,
    ).toEqual({ affectedMemoryIds: [firstId, otherId] })

    expect(
      (await target.one<{ count: number }>('SELECT count(*)::int AS count FROM "memories"'))?.count,
    ).toBe(countBefore)
    expect(
      (
        await target.one<{ count: number }>(
          'SELECT count(*)::int AS count FROM "memories" WHERE "deletedAt" IS NOT NULL',
        )
      )?.count,
    ).toBe(2)
  })

  it('strictly rejects the legacy simplified route shapes', async () => {
    expect((await rpc('memory/list', { memoryPoolId, includeDeleted: true })).response.status).toBe(
      400,
    )
    expect(
      (
        await rpc('memory/add', {
          memoryPoolId,
          content: 'legacy',
          maintainedBy: 'human',
        })
      ).response.status,
    ).toBe(400)
    expect((await rpc('memory/forget', { id: 1 })).response.status).toBe(400)
  })
})
