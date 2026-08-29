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
let otherTaskId: number
let firstMemoryPoolId: number

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'memory-scopes-'))
  target = await openTestDatabase('memory_scopes')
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
    headers: { 'content-type': 'application/json' },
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
  it('defaults add to Agent Memory and lists Agent plus current Repo as independent pools', async () => {
    const agentAdd = await rpc('memory/add', {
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

  it('allows any Agent to read an explicitly selected Repo but keeps writes on the current Task Repo', async () => {
    await target.client.query(
      `INSERT INTO "memories" ("scope","memoryPoolId","repoId","content","maintainedBy","createdTaskId","createdAgentId","lastUsedTaskId","usedTaskCount","lastActivatedAt","createdAt","updatedAt","deletedAt")
       VALUES ('repo',NULL,2,'other repo fact','agent',$1,1,NULL,0,1,1,1,NULL)`,
      [otherTaskId],
    )

    const readOther = await rpc('memory/list', { ...agentActor(), scopes: ['repo'], repoId: 2 })
    expect(readOther.response.status).toBe(200)
    expect(readOther.body).toMatchObject({
      effectiveContexts: { repo: { usedTokens: 4 } },
      items: [expect.objectContaining({ repoId: 2, content: 'other repo fact' })],
    })

    const invalidWrite = await rpc('memory/add', {
      ...agentActor(),
      scope: 'repo',
      repoId: 2,
      name: 'Agent 不能自报 Repo owner',
      contents: ['must not trust client owner'],
    })
    expect(invalidWrite.response.status).toBe(400)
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

  it('moves Agent-managed Memory between scopes without changing ID or reinforce history', async () => {
    const added = await rpc('memory/add', {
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

    expectReceipt((await rpc('memory/edit', { ...agentActor(), id, scope: 'repo' })).body, [id])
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
      (await rpc('memory/edit', { ...agentActor(), id, scope: 'agent', content: 'moved back' }))
        .body,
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
