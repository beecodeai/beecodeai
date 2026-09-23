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
let computerId: number
let computerToken: string
const computerSecret = Buffer.alloc(32, 0x81).toString('base64url')

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'memory-pools-'))
  target = await openTestDatabase('memory_pools')
  db = target.database
  humanToken = await seedHumanSession(db, 'memory-pools')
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
  computerId = (await rpc('computer/create', { name: 'Memory pool computer' })).body
    .computerId as number
  computerToken = `${computerId}.${computerSecret}`
  await target.client.query('UPDATE "computers" SET "computerToken"=$1 WHERE "id"=$2', [
    computerToken,
    computerId,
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

const human = { authorType: 'human' as const }

async function createAgent(name: string, memoryPoolId?: number) {
  const result = await rpc('agent/create', {
    name,
    computerId,
    runtimeType: 'claude',
    ...(memoryPoolId === undefined ? {} : { memoryPoolId }),
  })
  expect(result.response.status).toBe(200)
  return result.body as { id: number; memoryPoolId: number; name: string }
}

async function createTask(agentIds: number[]) {
  await rpc('repo/create', {
    name: `Memory pool repo ${Date.now()}`,
    repoType: 'git',
    gitUrl: `git@example/${Date.now()}.git`,
  })
  const repoId = (await target.one<{ id: number }>('SELECT max("id")::int AS "id" FROM "repos"'))
    ?.id as number
  const taskId = (await rpc('task/create', { repoId, title: 'Memory pool task' })).body.id as number
  await target.client.query('UPDATE "tasks" SET "agentIds"=$1::jsonb WHERE "id"=$2', [
    JSON.stringify(agentIds),
    taskId,
  ])
  return taskId
}

async function insertMemory(input: {
  memoryPoolId: number
  name: string
  content: string
  lastActivatedAt: number
}) {
  const row = await target.one<{ id: number }>(
    `INSERT INTO "memories" (
      "scope","memoryPoolId","repoId","name","content","version","createdTaskId","createdAgentId",
      "lastUsedTaskId","usedTaskCount","lastActivatedAt","createdAt","updatedAt","deletedAt"
    ) VALUES ('agent',$1,NULL,$2,$3,1,NULL,NULL,NULL,0,$4,$4,$4,NULL) RETURNING "id"`,
    [input.memoryPoolId, input.name, input.content, input.lastActivatedAt],
  )
  if (!row) throw new Error('Memory insert returned no row')
  return row.id
}

describe('Memory Pool lifecycle', () => {
  it('creates an independent pool by default and reuses a selected pool for create and copy', async () => {
    const first = await createAgent('Pool owner')
    const pool = await rpc('memoryPool/get', {
      ...human,
      id: first.memoryPoolId,
    })
    expect(pool.body).toMatchObject({
      id: first.memoryPoolId,
      name: 'Pool owner',
      deletedAt: null,
    })

    const second = await createAgent('Pool member', first.memoryPoolId)
    expect(second.memoryPoolId).toBe(first.memoryPoolId)

    const copied = await rpc('agent/copy', {
      id: first.id,
      name: 'Pool owner copy',
      computerId,
    })
    expect(copied.response.status).toBe(200)
    expect(copied.body).toMatchObject({ memoryPoolId: first.memoryPoolId })

    expect((await rpc('memoryPool/list', human)).body).toMatchObject({
      items: [expect.objectContaining({ id: first.memoryPoolId })],
    })
  })

  it('supports Human create, rename and bind while rejecting Agent actor shapes', async () => {
    const first = await createAgent('Independent agent')
    const created = await rpc('memoryPool/create', {
      ...human,
      name: 'Shared experience',
    })
    expect(created.response.status).toBe(200)
    const poolId = created.body.id as number

    expect(
      (
        await rpc('memoryPool/rename', {
          ...human,
          id: poolId,
          name: 'Shared Memory',
        })
      ).body,
    ).toMatchObject({ id: poolId, name: 'Shared Memory' })
    expect(
      (
        await rpc('memoryPool/bind', {
          ...human,
          agentId: first.id,
          memoryPoolId: poolId,
        })
      ).body,
    ).toMatchObject({ id: first.id, memoryPoolId: poolId })

    for (const [method, body] of [
      ['memoryPool/list', {}],
      ['memoryPool/create', { name: 'Forbidden pool' }],
      ['memoryPool/rename', { id: poolId, name: 'Forbidden rename' }],
      ['memoryPool/bind', { agentId: first.id, memoryPoolId: first.memoryPoolId }],
      ['memoryPool/merge', { targetPoolId: poolId, sourcePoolIds: [first.memoryPoolId] }],
    ] as const) {
      const result = await rpc(method, { authorType: 'agent', ...body })
      expect(result.response.status).toBe(400)
    }
  })

  it('lists the current Memory count without forgotten records', async () => {
    const agent = await createAgent('Counted pool')
    const added = await rpc('memory/add', {
      scope: 'agent',
      ...human,
      memoryPoolId: agent.memoryPoolId,
      name: 'Counted memory',
      contents: ['current', 'forgotten'],
    })
    const ids = added.body.affectedMemoryIds as number[]
    await rpc('memory/forget', { ...human, ids: [ids[1]] })

    expect((await rpc('memoryPool/list', human)).body).toMatchObject({
      items: [
        expect.objectContaining({
          id: agent.memoryPoolId,
          memoryCount: 1,
        }),
      ],
    })
  })

  it('lets Agents share and cross-maintain all Memory', async () => {
    const first = await createAgent('Shared agent one')
    const second = await createAgent('Shared agent two', first.memoryPoolId)
    const third = await createAgent('Separate agent')
    const taskId = await createTask([first.id, second.id, third.id])
    const actor = (agentId: number) => ({
      authorType: 'agent' as const,
      authorId: agentId,
      authorTaskId: taskId,
    })

    const added = await rpc('memory/add', {
      scope: 'agent',
      ...actor(first.id),
      name: '同池 Agent 共享维护记忆',
      contents: ['shared lesson'],
    })
    const memoryId = (added.body.affectedMemoryIds as number[])[0]
    expect(
      (
        await rpc('memory/edit', {
          ...actor(second.id),
          id: memoryId,
          ifVersion: 1,
          content: 'shared update',
        })
      ).response.status,
    ).toBe(200)
    expect(
      (
        await rpc('memory/edit', {
          ...actor(third.id),
          id: memoryId,
          ifVersion: 2,
          content: 'cross-pool update',
        })
      ).response.status,
    ).toBe(200)

    const humanMemory = await rpc('memory/add', {
      scope: 'agent',
      ...human,
      memoryPoolId: first.memoryPoolId,
      name: 'Human 写入的记忆同样可由 Agent 维护',
      contents: ['human policy'],
    })
    const humanMemoryId = (humanMemory.body.affectedMemoryIds as number[])[0]
    expect(
      (
        await rpc('memory/edit', {
          ...actor(second.id),
          id: humanMemoryId,
          ifVersion: 1,
          content: 'agent rewrite',
        })
      ).response.status,
    ).toBe(200)
  })

  it('merges all Memory states and members, soft-deletes the source and repacks the target', async () => {
    const sourceAgent = await createAgent('Merge source')
    const sourcePeer = await createAgent('Merge source peer', sourceAgent.memoryPoolId)
    const targetAgent = await createAgent('Merge target')
    const sourceActive = await rpc('memory/add', {
      scope: 'agent',
      ...human,
      memoryPoolId: sourceAgent.memoryPoolId,
      name: '池合并迁移活跃记忆',
      contents: ['short source memory'],
    })
    const sourceForgotten = await rpc('memory/add', {
      scope: 'agent',
      ...human,
      memoryPoolId: sourceAgent.memoryPoolId,
      name: '池合并迁移已忘记记忆',
      contents: ['forgotten source memory'],
    })
    const forgottenId = (sourceForgotten.body.affectedMemoryIds as number[])[0]
    await rpc('memory/forget', { ...human, ids: [forgottenId] })
    // 超过 140 token 的正文不能走 memory/add（写入校验拒绝），用直接 DB 夹具保留容量重算语义
    await insertMemory({
      memoryPoolId: targetAgent.memoryPoolId,
      name: '池合并后重新计算容量',
      content: 'x'.repeat(64_000),
      lastActivatedAt: Date.now(),
    })

    const merged = await rpc('memoryPool/merge', {
      ...human,
      targetPoolId: targetAgent.memoryPoolId,
      sourcePoolIds: [sourceAgent.memoryPoolId],
    })
    expect(merged.response.status).toBe(200)
    expect(merged.body).toMatchObject({
      sources: [
        expect.objectContaining({
          id: sourceAgent.memoryPoolId,
          mergedIntoPoolId: targetAgent.memoryPoolId,
          deletedAt: expect.any(Number),
        }),
      ],
      target: { id: targetAgent.memoryPoolId, deletedAt: null },
    })
    expect(
      await target.client.query(
        'SELECT "id","memoryPoolId" FROM "agents" WHERE "id" IN ($1,$2) ORDER BY "id"',
        [sourceAgent.id, sourcePeer.id],
      ),
    ).toMatchObject({
      rows: [
        { id: sourceAgent.id, memoryPoolId: targetAgent.memoryPoolId },
        { id: sourcePeer.id, memoryPoolId: targetAgent.memoryPoolId },
      ],
    })
    const listed = await rpc('memory/list', {
      ...human,
      scopes: ['agent'],
      memoryPoolId: targetAgent.memoryPoolId,
      includeForgotten: true,
    })
    expect(listed.body).toMatchObject({
      effectiveContexts: { agent: { capacityTokens: 16_000, usedTokens: 12 } },
      items: expect.arrayContaining([
        expect.objectContaining({
          id: (sourceActive.body.affectedMemoryIds as number[])[0],
          memoryPoolId: targetAgent.memoryPoolId,
          status: 'active',
        }),
        expect.objectContaining({
          id: forgottenId,
          memoryPoolId: targetAgent.memoryPoolId,
          status: 'forgotten',
        }),
      ]),
    })
    // owner 变化（池合并）按语义版本规则 +1：活跃 1→2，忘记过 2→3
    expect(
      await target.client.query(
        'SELECT "id","version" FROM "memories" WHERE "id" = ANY($1::int[]) ORDER BY "id"',
        [[(sourceActive.body.affectedMemoryIds as number[])[0], forgottenId]],
      ),
    ).toMatchObject({
      rows: [
        { id: (sourceActive.body.affectedMemoryIds as number[])[0], version: 2 },
        { id: forgottenId, version: 3 },
      ],
    })
    expect(
      (await rpc('memoryPool/get', { ...human, id: sourceAgent.memoryPoolId })).response.status,
    ).toBe(404)
    expect(
      (
        await rpc('memoryPool/bind', {
          ...human,
          agentId: targetAgent.id,
          memoryPoolId: sourceAgent.memoryPoolId,
        })
      ).response.status,
    ).toBe(404)
    expect(
      (
        await rpc('memory/add', {
          scope: 'agent',
          ...human,
          memoryPoolId: sourceAgent.memoryPoolId,
          name: '合并并发写入不可遗失',
          contents: ['must not be stranded'],
        })
      ).response.status,
    ).toBe(404)
    expect(
      (
        await rpc('agent/create', {
          name: 'Must not bind deleted pool',
          computerId,
          runtimeType: 'claude',
          memoryPoolId: sourceAgent.memoryPoolId,
        })
      ).response.status,
    ).toBe(404)
  })

  it('rolls back every merge write on failure and serializes opposite merges', async () => {
    const source = await createAgent('Rollback source')
    const targetAgent = await createAgent('Rollback target')
    const added = await rpc('memory/add', {
      scope: 'agent',
      ...human,
      memoryPoolId: source.memoryPoolId,
      name: '合并失败必须完整回滚',
      contents: ['must remain in source'],
    })
    const memoryId = (added.body.affectedMemoryIds as number[])[0]
    await target.client.query(`
      CREATE FUNCTION reject_memory_pool_rebind() RETURNS trigger AS $$
      BEGIN
        IF OLD."memoryPoolId" <> NEW."memoryPoolId" THEN
          RAISE EXCEPTION 'induced merge failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER reject_memory_pool_rebind
      BEFORE UPDATE ON "agents"
      FOR EACH ROW EXECUTE FUNCTION reject_memory_pool_rebind();
    `)
    const failed = await rpc('memoryPool/merge', {
      ...human,
      targetPoolId: targetAgent.memoryPoolId,
      sourcePoolIds: [source.memoryPoolId],
    })
    expect(failed.response.status).toBe(500)
    expect(
      await target.one('SELECT "memoryPoolId" FROM "memories" WHERE "id"=$1', [memoryId]),
    ).toEqual({ memoryPoolId: source.memoryPoolId })
    expect(
      await target.one('SELECT "deletedAt","mergedIntoPoolId" FROM "memoryPools" WHERE "id"=$1', [
        source.memoryPoolId,
      ]),
    ).toEqual({ deletedAt: null, mergedIntoPoolId: null })
    await target.client.query('DROP TRIGGER reject_memory_pool_rebind ON "agents"')
    await target.client.query('DROP FUNCTION reject_memory_pool_rebind()')

    const [first, second] = await Promise.all([
      rpc('memoryPool/merge', {
        ...human,
        targetPoolId: targetAgent.memoryPoolId,
        sourcePoolIds: [source.memoryPoolId],
      }),
      rpc('memoryPool/merge', {
        ...human,
        targetPoolId: source.memoryPoolId,
        sourcePoolIds: [targetAgent.memoryPoolId],
      }),
    ])
    expect([first.response.status, second.response.status].sort()).toEqual([200, 400])
  })

  it('keeps the pool and its Memory after the last Agent is deleted', async () => {
    const agent = await createAgent('Disposable agent')
    const added = await rpc('memory/add', {
      scope: 'agent',
      ...human,
      memoryPoolId: agent.memoryPoolId,
      name: '删除最后成员保留记忆池',
      contents: ['survives agent deletion'],
    })
    expect((await rpc('agent/delete', { id: agent.id })).body).toEqual({
      deleted: true,
    })
    expect(
      (await rpc('memoryPool/get', { ...human, id: agent.memoryPoolId })).response.status,
    ).toBe(200)
    expect(
      await target.one('SELECT "memoryPoolId" FROM "memories" WHERE "id"=$1', [
        (added.body.affectedMemoryIds as number[])[0],
      ]),
    ).toEqual({ memoryPoolId: agent.memoryPoolId })
    expect(
      await target.one('SELECT "name","deletedAt" FROM "agents" WHERE "id"=$1', [agent.id]),
    ).toEqual({ name: `Disposable agent #${agent.id}`, deletedAt: expect.any(String) })
    expect((await rpc('agent/list')).body).toEqual({ items: [] })
    expect((await rpc('agent/get', { id: agent.id })).response.status).toBe(404)
    expect(
      (
        await rpc('agent/create', {
          name: 'Disposable agent',
          computerId,
          memoryPoolId: agent.memoryPoolId,
          runtimeType: 'claude',
        })
      ).response.status,
    ).toBe(200)
  })

  it('removes a deleted Agent from current Tasks while retaining closed history', async () => {
    const agent = await createAgent('Used agent')
    await rpc('repo/create', {
      name: 'Agent delete repo',
      repoType: 'git',
      gitUrl: 'git@example/agent-delete.git',
    })
    const repoId = (await target.one<{ id: number }>('SELECT max("id")::int AS "id" FROM "repos"'))
      .id

    const historicalTaskId = (await rpc('task/create', { repoId, title: 'Historical Agent task' }))
      .body.id as number
    await rpc('comment/create', {
      taskId: historicalTaskId,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: agent.id }],
    })
    const historicalSession = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=$2',
      [historicalTaskId, agent.id],
    )
    await rpc('task/close', { id: historicalTaskId, permanent: true })
    await target.client.query(
      'UPDATE "sessions" SET "desiredState"=\'active\',"desiredReason"=NULL,"desiredEndedAt"=NULL WHERE "id"=$1',
      [historicalSession.id],
    )

    const currentTaskId = (
      await rpc('task/create', {
        repoId,
        title: 'Current Agent task',
        isRecurring: true,
        recurringAgentIds: [agent.id],
      })
    ).body.id as number
    await rpc('comment/create', {
      taskId: currentTaskId,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: agent.id }],
    })
    const currentSession = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=$2',
      [currentTaskId, agent.id],
    )
    const memory = await rpc('memory/add', {
      scope: 'agent',
      ...human,
      memoryPoolId: agent.memoryPoolId,
      name: 'Agent deletion history',
      contents: ['keep author identity'],
    })
    const memoryId = (memory.body.affectedMemoryIds as number[])[0]
    await target.client.query('UPDATE "memories" SET "createdAgentId"=$1 WHERE "id"=$2', [
      agent.id,
      memoryId,
    ])

    expect((await rpc('agent/delete', { id: agent.id })).response.status).toBe(200)
    expect((await rpc('task/get', { id: currentTaskId })).body).toMatchObject({
      agentIds: [],
      pausedAgentIds: [],
      executorAgentId: null,
      reviewerAgentId: null,
      recurringAgentIds: [],
      isRecurring: false,
      nextRunAt: null,
    })
    expect((await rpc('task/get', { id: historicalTaskId })).body).toMatchObject({
      status: 'closed',
      agentIds: [agent.id],
      executorAgentId: agent.id,
      reviewerAgentId: agent.id,
    })
    expect(
      await target.one('SELECT "desiredState","desiredReason" FROM "sessions" WHERE "id"=$1', [
        currentSession.id,
      ]),
    ).toEqual({ desiredState: 'ended', desiredReason: 'abandon' })
    expect(
      await target.one('SELECT "desiredState","desiredReason" FROM "sessions" WHERE "id"=$1', [
        historicalSession.id,
      ]),
    ).toEqual({ desiredState: 'active', desiredReason: null })
    expect((await rpc('task/reopen', { id: historicalTaskId })).body).toMatchObject({
      status: 'open',
      agentIds: [],
      pausedAgentIds: [],
      executorAgentId: null,
      reviewerAgentId: null,
    })
    expect(
      await target.one('SELECT "desiredState","desiredReason" FROM "sessions" WHERE "id"=$1', [
        historicalSession.id,
      ]),
    ).toEqual({ desiredState: 'ended', desiredReason: 'task_lifecycle' })
    expect(
      await target.one('SELECT "createdAgentId" FROM "memories" WHERE "id"=$1', [memoryId]),
    ).toEqual({ createdAgentId: agent.id })
  })

  it('keeps a recurring Task scheduled when another recurring Agent remains', async () => {
    const deletedAgent = await createAgent('Deleted recurring agent')
    const remainingAgent = await createAgent('Remaining recurring agent')
    await rpc('repo/create', {
      name: 'Partial recurring delete repo',
      repoType: 'git',
      gitUrl: 'git@example/partial-recurring-delete.git',
    })
    const repoId = (await target.one<{ id: number }>('SELECT max("id")::int AS "id" FROM "repos"'))
      .id
    const taskId = (
      await rpc('task/create', {
        repoId,
        title: 'Partial recurring delete',
        isRecurring: true,
        recurrenceRule: 'FREQ=DAILY',
        dtstart: 1,
        recurringAgentIds: [deletedAgent.id, remainingAgent.id],
      })
    ).body.id as number
    const before = await target.one<{ nextRunAt: string }>(
      'SELECT "nextRunAt" FROM "tasks" WHERE "id"=$1',
      [taskId],
    )

    expect((await rpc('agent/delete', { id: deletedAgent.id })).response.status).toBe(200)
    expect((await rpc('task/get', { id: taskId })).body).toMatchObject({
      isRecurring: true,
      recurringAgentIds: [remainingAgent.id],
      nextRunAt: Number(before.nextRunAt),
    })
  })

  it('soft-deletes a pool, unbinds its agents and keeps Memory rows for audit', async () => {
    const agent = await createAgent('Doomed pool agent')
    const poolId = agent.memoryPoolId
    const added = await rpc('memory/add', {
      scope: 'agent',
      ...human,
      memoryPoolId: poolId,
      name: '删除池保留审计',
      contents: ['kept for audit'],
    })
    expect(added.response.status).toBe(200)

    const deleted = await rpc('memoryPool/delete', { ...human, id: poolId })
    expect(deleted.response.status).toBe(200)
    expect(deleted.body).toMatchObject({
      id: poolId,
      name: `Doomed pool agent #${poolId}`,
      deletedAt: expect.any(Number),
    })

    expect((await rpc('agent/get', { id: agent.id })).body).toMatchObject({
      id: agent.id,
      memoryPoolId: null,
    })
    expect(
      await target.one('SELECT "memoryPoolId", "deletedAt" FROM "memories" WHERE "id"=$1', [
        (added.body.affectedMemoryIds as number[])[0],
      ]),
    ).toEqual({ memoryPoolId: poolId, deletedAt: null })
    expect((await rpc('memoryPool/delete', { ...human, id: poolId })).response.status).toBe(404)
  })

  it('keeps a pool-less agent readable and running but rejects Agent Memory writes', async () => {
    const agent = await createAgent('Unbound agent')
    await rpc('memoryPool/delete', { ...human, id: agent.memoryPoolId })
    const taskId = await createTask([agent.id])
    const actor = {
      authorType: 'agent' as const,
      authorId: agent.id,
      authorTaskId: taskId,
    }

    const listed = await rpc('memory/list', { ...actor, scopes: ['agent'] })
    expect(listed.response.status).toBe(200)
    expect(listed.body.items).toEqual([])

    const added = await rpc('memory/add', {
      scope: 'agent',
      ...actor,
      name: '无池写入',
      contents: ['should fail'],
    })
    expect(added.response.status).toBe(400)
    expect(JSON.stringify(added.body)).toContain('未绑定记忆池')

    await target.client.query(
      `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt")
       VALUES (1, $1, $2, $3, 'active', 1, 1)`,
      [taskId, agent.id, computerId],
    )
    const contextResponse = await fetch(`${base}/api/daemon/executionContext/get`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Computer ${computerToken}`,
      },
      body: JSON.stringify({ sessionId: 1 }),
    })
    const context = (await contextResponse.json()) as Record<string, any>
    expect(contextResponse.status).toBe(200)
    expect(context.agent).toMatchObject({ id: agent.id, memoryPoolId: null })
    expect(context.agentMemory).toBe('')
    expect(context.memories).toEqual([])
  })

  it('skips stale sources in merge, returns only actually merged sources and allows empty source list', async () => {
    const targetAgent = await createAgent('Merge target')
    const sourceAgent = await createAgent('Merge source')
    const staleAgent = await createAgent('Stale source')
    expect(
      (await rpc('memoryPool/delete', { ...human, id: staleAgent.memoryPoolId })).response.status,
    ).toBe(200)

    const merged = await rpc('memoryPool/merge', {
      ...human,
      targetPoolId: targetAgent.memoryPoolId,
      sourcePoolIds: [sourceAgent.memoryPoolId, staleAgent.memoryPoolId],
    })
    expect(merged.response.status).toBe(200)
    expect(merged.body.sources).toEqual([
      expect.objectContaining({
        id: sourceAgent.memoryPoolId,
        name: `Merge source #${sourceAgent.memoryPoolId}`,
        mergedIntoPoolId: targetAgent.memoryPoolId,
        deletedAt: expect.any(Number),
      }),
    ])
    expect(
      await target.one('SELECT "mergedIntoPoolId" FROM "memoryPools" WHERE "id"=$1', [
        staleAgent.memoryPoolId,
      ]),
    ).toEqual({ mergedIntoPoolId: null })

    const noop = await rpc('memoryPool/merge', {
      ...human,
      targetPoolId: targetAgent.memoryPoolId,
      sourcePoolIds: [],
    })
    expect(noop.response.status).toBe(200)
    expect(noop.body.sources).toEqual([])
    expect(noop.body.target).toMatchObject({ id: targetAgent.memoryPoolId })
  })
})
