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
let taskId: number
let memoryPoolId: number
let humanToken: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'agent-memory-'))
  target = await openTestDatabase('agent_memory')
  db = target.database
  humanToken = await seedHumanSession(db, 'agent-memory')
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
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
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
  createdTaskId?: number | null
  deletedAt?: number | null
}) {
  const row = await target.one<{ id: number }>(
    `INSERT INTO "memories" (
      "scope","memoryPoolId","repoId","content","createdTaskId","createdAgentId",
      "lastUsedTaskId","usedTaskCount","lastActivatedAt","createdAt","updatedAt","deletedAt"
    ) VALUES ('agent',$1,NULL,$2,$3,NULL,NULL,0,$4,$4,$4,$5) RETURNING "id"`,
    [
      memoryPoolId,
      input.content,
      input.createdTaskId ?? null,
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
  it('projects source Task Repo names in one memory/list response', async () => {
    const sourceId = await insertMemory({
      content: 'source task exists',
      createdTaskId: taskId,
      lastActivatedAt: 200,
    })
    const missingId = await insertMemory({
      content: 'source task is missing',
      createdTaskId: 999_999,
      lastActivatedAt: 100,
    })

    const result = await rpc('memory/list', humanProjection())

    expect(result.response.status).toBe(200)
    expect(result.body.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: sourceId,
          createdTaskId: taskId,
          createdTaskRepoName: 'Fixture repo repo-a',
        }),
        expect.objectContaining({
          id: missingId,
          createdTaskId: 999_999,
          createdTaskRepoName: null,
        }),
      ]),
    )
  })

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
      scope: 'agent',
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
      (await rpc('memory/add', { ...agentActor(), scope: 'agent', contents: ['missing'] })).response
        .status,
    ).toBe(400)
    expectRpcError(
      await rpc('memory/add', {
        ...agentActor(),
        scope: 'agent',
        name: '   ',
        contents: ['blank'],
      }),
      'InvalidParams',
      'Memory name 不能为空',
    )
    expect(
      (
        await rpc('memory/add', {
          scope: 'agent',
          ...agentActor(),
          name: 'a'.repeat(80),
          contents: ['exact ASCII boundary'],
        })
      ).response.status,
    ).toBe(200)
    expect(
      (
        await rpc('memory/add', {
          scope: 'agent',
          ...agentActor(),
          name: '好'.repeat(26),
          contents: ['exact CJK boundary'],
        })
      ).response.status,
    ).toBe(200)
    expectRpcError(
      await rpc('memory/add', {
        scope: 'agent',
        ...agentActor(),
        name: 'a'.repeat(81),
        contents: ['over boundary'],
      }),
      'InvalidParams',
      '20 tokens',
    )
  })

  it('enforces the shared 140-token content boundary on add and edit', async () => {
    // 560 bytes = 140 tokens 通过；561 bytes = 141 tokens 拒绝
    expect(
      (
        await rpc('memory/add', {
          scope: 'agent',
          ...agentActor(),
          name: 'ASCII 正文边界',
          contents: ['a'.repeat(560)],
        })
      ).response.status,
    ).toBe(200)
    expect(
      (
        await rpc('memory/add', {
          scope: 'agent',
          ...agentActor(),
          name: 'CJK 正文边界',
          contents: ['好'.repeat(186)],
        })
      ).response.status,
    ).toBe(200)
    expectRpcError(
      await rpc('memory/add', {
        scope: 'agent',
        ...agentActor(),
        name: 'ASCII 正文超限',
        contents: ['a'.repeat(561)],
      }),
      'InvalidParams',
      '140 tokens',
    )
    // 批量中任一条超限整体拒绝
    expect(
      (
        await rpc('memory/add', {
          scope: 'agent',
          ...agentActor(),
          name: '批量正文超限',
          contents: ['ok', 'b'.repeat(561)],
        })
      ).response.status,
    ).toBe(400)

    // edit：超限正文拒绝；未提供 content 的改名不重校验旧正文
    const legacyId = await insertMemory({ content: 'x'.repeat(1_000), lastActivatedAt: 5 })
    expectRpcError(
      await rpc('memory/edit', {
        ...agentActor(),
        id: legacyId,
        ifVersion: 1,
        content: 'c'.repeat(561),
      }),
      'InvalidParams',
      '140 tokens',
    )
    expect(
      (
        await rpc('memory/edit', {
          ...agentActor(),
          id: legacyId,
          ifVersion: 1,
          name: 'legacy renamed',
        })
      ).response.status,
    ).toBe(200)
  })

  it('edits name independently while allowing legacy null-name content edits', async () => {
    const id = await insertMemory({
      content: 'legacy body',
      lastActivatedAt: 10,
    })
    expect(
      (
        await rpc('memory/edit', {
          ...agentActor(),
          id,
          ifVersion: 1,
          content: 'legacy body revised',
        })
      ).response.status,
    ).toBe(200)
    expect((await rpc('memory/list', humanProjection())).body).toMatchObject({
      items: [expect.objectContaining({ id, name: null, content: 'legacy body revised' })],
    })
    expect(
      (
        await rpc('memory/edit', {
          ...agentActor(),
          id,
          ifVersion: 2,
          name: '旧记忆编辑时补齐主张',
        })
      ).response.status,
    ).toBe(200)
    expect((await rpc('memory/list', humanProjection())).body).toMatchObject({
      items: [expect.objectContaining({ id, name: '旧记忆编辑时补齐主张' })],
    })
    expectRpcError(
      await rpc('memory/edit', { ...agentActor(), id, ifVersion: 3, name: 'a'.repeat(81) }),
      'InvalidParams',
      '20 tokens',
    )
  })

  it('requires the full Agent actor triple but allows Human mutations without author IDs', async () => {
    const human = await rpc('memory/add', {
      scope: 'agent',
      memoryPoolId,
      authorType: 'human',
      name: 'Human 可直接新增记忆',
      contents: ['human fact'],
    })
    expect(human.response.status).toBe(200)

    const missingTask = await rpc('memory/add', {
      scope: 'agent',
      memoryPoolId,
      authorType: 'agent',
      authorId: 1,
      name: 'Agent 写入需要任务上下文',
      contents: ['agent fact'],
    })
    expect(missingTask.response.status).toBe(400)
    expect(missingTask.body.code).toBe('InvalidParams')

    const agent = await rpc('memory/add', {
      scope: 'agent',
      ...agentActor(),
      name: 'Agent 可新增长期事实',
      contents: ['agent fact'],
    })
    expect(agent.response.status).toBe(200)
    expect(agent.body).toEqual({ affectedMemoryIds: [expect.any(Number)] })
  })

  it('rejects an invalid batch without partial writes and returns an idempotent reinforce record', async () => {
    const added = await rpc('memory/add', {
      scope: 'agent',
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
        scope: 'agent',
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
        scope: 'agent',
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
      scope: 'agent',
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

  it('lets Agents edit and forget any Memory and reserves restore purge for Human', async () => {
    const activeHumanId = await insertMemory({ content: 'human active', lastActivatedAt: 100 })
    const forgottenAgentId = await insertMemory({
      content: 'agent forgotten',
      lastActivatedAt: 90,
      deletedAt: 110,
    })

    expect(
      (
        await rpc('memory/edit', {
          ...agentActor(),
          id: activeHumanId,
          ifVersion: 1,
          content: 'agent rewrite',
        })
      ).response.status,
    ).toBe(200)
    expect(
      (
        await target.one<{ content: string }>('SELECT "content" FROM "memories" WHERE "id"=$1', [
          activeHumanId,
        ])
      )?.content,
    ).toBe('agent rewrite')
    expect((await rpc('memory/forget', { ...agentActor(), ids: [activeHumanId] })).body).toEqual({
      affectedMemoryIds: [activeHumanId],
    })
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
    const activeGuardId = await insertMemory({ content: 'guard active', lastActivatedAt: 80 })
    expectRpcError(
      await rpc('memory/restore', { ...humanActor(), ids: [activeGuardId] }),
      'InvalidParams',
      '尚未被忘记',
    )
    expectRpcError(
      await rpc('memory/purge', { ...humanActor(), ids: [activeGuardId] }),
      'InvalidParams',
      '只能永久删除已忘记',
    )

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
    })
    await target.client.query(
      'UPDATE "memories" SET "lastUsedTaskId"=$1,"updatedAt"=$2 WHERE "id"=$3',
      [99, 10, id],
    )

    const edited = await rpc('memory/edit', {
      ...agentActor(),
      id,
      ifVersion: 1,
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

  it('requires a nonblank reinforce Note and enforces the 24-token boundary', async () => {
    const id = await insertMemory({
      content: 'agent memory',
      lastActivatedAt: 10,
    })

    expect((await rpc('memory/reinforce', { ...agentActor(), id })).response.status).toBe(400)
    expectRpcError(
      await rpc('memory/reinforce', { ...agentActor(), id, note: '   ' }),
      'InvalidParams',
      '不能为空',
    )
    expect(
      (await rpc('memory/reinforce', { ...agentActor(), id, note: 'a'.repeat(96) })).response
        .status,
    ).toBe(200)

    const secondId = await insertMemory({
      content: 'second agent memory',
      lastActivatedAt: 9,
    })
    expectRpcError(
      await rpc('memory/reinforce', { ...agentActor(), id: secondId, note: 'a'.repeat(97) }),
      'InvalidParams',
      '24 tokens',
    )

    const cjkId = await insertMemory({
      content: 'cjk agent memory',
      lastActivatedAt: 8,
    })
    expect(
      (await rpc('memory/reinforce', { ...agentActor(), id: cjkId, note: '好'.repeat(32) }))
        .response.status,
    ).toBe(200)
    const mixedId = await insertMemory({
      content: 'mixed agent memory',
      lastActivatedAt: 7,
    })
    expectRpcError(
      await rpc('memory/reinforce', {
        ...agentActor(),
        id: mixedId,
        note: `${'好'.repeat(32)}abcd`,
      }),
      'InvalidParams',
      '24 tokens',
    )
  })

  it('conflicts on a different same-task Note and preserves legacy nullable reinforce rows', async () => {
    const id = await insertMemory({
      content: 'agent memory',
      lastActivatedAt: 10,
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

  it('projects only the latest ten valid Notes and counts rendered Notes in packing', async () => {
    const almostFullId = await insertMemory({
      content: 'a'.repeat(63_940),
      lastActivatedAt: 300,
    })
    const laterId = await insertMemory({ content: 'last', lastActivatedAt: 100 })
    for (let index = 0; index < 11; index += 1) {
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
            expect.objectContaining({ note: 'note-10' }),
            expect.objectContaining({ note: 'note-9' }),
            expect.objectContaining({ note: 'note-8' }),
            expect.objectContaining({ note: 'note-7' }),
            expect.objectContaining({ note: 'note-6' }),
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
    })
    const computerId = (
      await target.one<{ computerId: number }>('SELECT "computerId" FROM "agents" WHERE "id"=1')
    )?.computerId
    const otherPool = await target.one<{ id: number }>(
      `INSERT INTO "memoryPools" ("ownerUserId","name","createdAt","updatedAt")
       VALUES ((SELECT "ownerUserId" FROM "computers" WHERE "id"=$1),'Agent 2',1,1) RETURNING "id"`,
      [computerId],
    )
    await target.client.query(
      `INSERT INTO "agents" ("id","name","memoryPoolId","computerId","description","providerId","runtimeType","builtinModel","order","createdAt","updatedAt")
       VALUES (2,'Agent 2',$1,$2,'',NULL,'claude','',NULL,1,1)`,
      [otherPool?.id, computerId],
    )
    const otherId = (
      await target.one<{ id: number }>(
        `INSERT INTO "memories" ("scope","memoryPoolId","repoId","content","createdTaskId","createdAgentId","lastUsedTaskId","usedTaskCount","lastActivatedAt","createdAt","updatedAt","deletedAt")
         VALUES ('agent',$1,NULL,'other',NULL,NULL,NULL,0,90,90,90,NULL) RETURNING "id"`,
        [otherPool?.id],
      )
    )?.id
    const countBefore = (
      await target.one<{ count: number }>('SELECT count(*)::int AS count FROM "memories"')
    )?.count

    expectRpcError(
      await rpc('memory/add', {
        scope: 'agent',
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
    expect((await rpc('memory/forget', { ...agentActor(), ids: [firstId, otherId] })).body).toEqual(
      { affectedMemoryIds: [firstId, otherId] },
    )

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
          scope: 'agent',
          memoryPoolId,
          content: 'legacy',
          maintainedBy: 'human',
        })
      ).response.status,
    ).toBe(400)
    expect((await rpc('memory/forget', { id: 1 })).response.status).toBe(400)
  })

  it('validates markdown reference links on memory mutations', async () => {
    const seed = await rpc('memory/add', {
      scope: 'agent',
      ...humanActor(),
      memoryPoolId,
      name: '引用校验种子',
      contents: ['种子正文'],
    })
    expect(seed.response.status).toBe(200)
    const seedId = (seed.body as { affectedMemoryIds: number[] }).affectedMemoryIds[0]
    const attachmentUuid = '0197e1a2-b3c4-7568-9abc-def012345678'
    const attachmentRef = `20260614/${attachmentUuid}.png`
    await target.client.query(
      `INSERT INTO "attachments" ("id","taskId","filename","extension","sizeBytes","createdAt")
       VALUES ($1,$2,'shot.png','png',10,$3)`,
      [attachmentUuid, taskId, Date.now()],
    )

    const ok = await rpc('memory/add', {
      scope: 'agent',
      ...humanActor(),
      memoryPoolId,
      name: '引用合法',
      contents: [
        `任务 [#${taskId}](mention://task/${taskId})、仓库 [仓库](mention://repo/1)、附件 [截图](mention://attachment/${attachmentRef})、记忆 [种子](mention://memory/${seedId})`,
      ],
    })
    expect(ok.response.status).toBe(200)

    const rejectedAdds: Array<[string, string]> = [
      ['[@a](mention://agent/1)', 'mention://agent/1 不允许引用'],
      ['[c](mention://credential/1)', 'mention://credential/1 不允许引用'],
      ['[w](mention://workfile/1/2.ts)', 'workfile 是临时文件'],
      ['[e](mention://taskevent/12/34)', 'mention://taskevent/12/34 不允许引用'],
      ['[u](mention://unknown/1)', '不是有效的 Memory 引用'],
      ['[t](mention://task/abc)', '不是有效的 Memory 引用'],
      [`[t](mention://task/999999999)`, 'mention://task/999999999 对应的 Task 不存在'],
      ['[r](mention://repo/999999999)', 'mention://repo/999999999 对应的 Repo 不存在'],
      [
        `[m](mention://memory/999999999)`,
        'mention://memory/999999999 对应的 Memory 不存在或已忘记',
      ],
      [
        `[a](mention://attachment/20260614/0197e1a2-b3c4-7568-9abc-def012345679.png)`,
        '对应的附件不存在',
      ],
      ['[a](mention://attachment/../etc/passwd)', '引用格式无效'],
    ]
    for (const [content, fragment] of rejectedAdds)
      expectRpcError(
        await rpc('memory/add', {
          scope: 'agent',
          ...humanActor(),
          memoryPoolId,
          name: '坏引用',
          contents: [content],
        }),
        'InvalidParams',
        fragment,
      )

    // 互链目标被忘记后引用变坏
    await rpc('memory/forget', { ...humanActor(), ids: [seedId] })
    expectRpcError(
      await rpc('memory/add', {
        scope: 'agent',
        ...humanActor(),
        memoryPoolId,
        name: '互链失效',
        contents: [`[种子](mention://memory/${seedId})`],
      }),
      'InvalidParams',
      `mention://memory/${seedId} 对应的 Memory 不存在或已忘记`,
    )

    // edit 只校验传入字段：存量 content 带旧引用不受影响，传入新 content 才校验
    const legacy = await rpc('memory/add', {
      scope: 'agent',
      ...humanActor(),
      memoryPoolId,
      name: '存量旧格式',
      contents: ['旧正文'],
    })
    const legacyId = (legacy.body as { affectedMemoryIds: number[] }).affectedMemoryIds[0]
    await target.client.query(`UPDATE "memories" SET "content"=$1 WHERE "id"=$2`, [
      '[@a](mention://agent/1)',
      legacyId,
    ])
    expect(
      (await rpc('memory/edit', { ...humanActor(), id: legacyId, ifVersion: 1, name: '只改名' }))
        .response.status,
    ).toBe(200)
    expectRpcError(
      await rpc('memory/edit', {
        ...humanActor(),
        id: legacyId,
        ifVersion: 2,
        content: '[@a](mention://agent/1)',
      }),
      'InvalidParams',
      'mention://agent/1 不允许引用',
    )

    // reinforce note 带坏引用被拒绝
    const okId = (ok.body as { affectedMemoryIds: number[] }).affectedMemoryIds[0]
    expectRpcError(
      await rpc('memory/reinforce', {
        ...agentActor(),
        id: okId,
        note: '[w](mention://workfile/1/2.ts)',
      }),
      'InvalidParams',
      'workfile 是临时文件',
    )
  })
})
