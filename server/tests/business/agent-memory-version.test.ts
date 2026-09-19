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
let computerId: number

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'agent-memory-version-'))
  target = await openTestDatabase('agent_memory_version')
  db = target.database
  humanToken = await seedHumanSession(db, 'agent-memory-version')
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

  computerId = (await rpc('computer/create', { name: 'Version computer' })).body
    .computerId as number
  const agentRow = await rpc('agent/create', {
    name: 'Fixture agent version-a',
    computerId,
    runtimeType: 'claude',
  })
  memoryPoolId = agentRow.body.memoryPoolId as number
  await rpc('repo/create', {
    name: 'Fixture repo version-a',
    repoType: 'git',
    gitUrl: 'git@example/version-repo.git',
  })
  taskId = (await rpc('task/create', { repoId: 1, title: 'Version task' })).body.id as number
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

const human = () => ({ authorType: 'human' as const })
const agent = () => ({ authorType: 'agent' as const, authorId: 1, authorTaskId: taskId })

async function addAgentMemory(name: string, content: string): Promise<number> {
  const result = await rpc('memory/add', {
    ...human(),
    scope: 'agent',
    memoryPoolId,
    name,
    contents: [content],
  })
  if (result.response.status !== 200)
    throw new Error(`add failed: ${result.response.status} ${JSON.stringify(result.body)}`)
  return (result.body.affectedMemoryIds as number[])[0] as number
}

async function listAgent(includeForgotten = false) {
  const result = await rpc('memory/list', {
    ...human(),
    scopes: ['agent'],
    memoryPoolId,
    includeForgotten,
  })
  return (result.body.items ?? []) as Array<{
    id: number
    version: number
    name: string | null
    content: string
  }>
}

async function agentVersion(id: number, includeForgotten = false): Promise<number | undefined> {
  return (await listAgent(includeForgotten)).find((item) => item.id === id)?.version
}

describe('Memory version and duplicate-name contract', () => {
  it('returns version in list and bumps it on content/name/move but not on no-op or reinforce', async () => {
    const id = await addAgentMemory('版本主张', '初始正文')
    expect(await agentVersion(id)).toBe(1)

    expect(
      (await rpc('memory/edit', { ...human(), id, ifVersion: 1, content: '初始正文' })).response
        .status,
    ).toBe(200)
    expect(await agentVersion(id)).toBe(1)

    expect(
      (await rpc('memory/edit', { ...human(), id, ifVersion: 1, content: '修订正文' })).response
        .status,
    ).toBe(200)
    expect(await agentVersion(id)).toBe(2)

    expect(
      (await rpc('memory/edit', { ...human(), id, ifVersion: 2, name: '版本主张改名' })).response
        .status,
    ).toBe(200)
    expect(await agentVersion(id)).toBe(3)

    expect(
      (await rpc('memory/reinforce', { ...agent(), id, note: '用于验证版本不变' })).response.status,
    ).toBe(200)
    expect(await agentVersion(id)).toBe(3)

    expect(
      (await rpc('memory/edit', { ...human(), id, ifVersion: 3, scope: 'repo', repoId: 1 }))
        .response.status,
    ).toBe(200)
    const repoItem = (
      (await rpc('memory/list', { ...human(), scopes: ['repo'], repoId: 1 })).body.items as Array<{
        id: number
        version: number
      }>
    ).find((item) => item.id === id)
    expect(repoItem?.version).toBe(4)
  })

  it('rejects a stale ifVersion with ObjectModified and the current persisted item', async () => {
    const id = await addAgentMemory('冲突主张', 'v1')
    await rpc('memory/edit', { ...human(), id, ifVersion: 1, content: 'v2' })

    const stale = await rpc('memory/edit', { ...human(), id, ifVersion: 1, content: 'v3' })
    expect(stale.response.status).toBe(409)
    expect(stale.body).toMatchObject({ code: 'ObjectModified' })
    expect(stale.body.data).toMatchObject({
      current: { id, version: 2, content: 'v2', name: '冲突主张' },
    })
    expect((await listAgent()).find((item) => item.id === id)?.content).toBe('v2')
  })

  it('rejects edit without ifVersion with guidance to memory list', async () => {
    const id = await addAgentMemory('缺版本', 'x')
    const missing = await rpc('memory/edit', { ...human(), id, content: 'y' })
    expect(missing.response.status).toBe(400)
    expect(missing.body).toMatchObject({ code: 'InvalidParams' })
    expect(String(missing.body.message)).toContain('memory list')
  })

  it('rejects same-name add within one owner, normalized by case, and returns the existing item', async () => {
    await addAgentMemory('Duplicate Name', 'a')
    const duplicate = await rpc('memory/add', {
      ...human(),
      scope: 'agent',
      memoryPoolId,
      name: 'duplicate name',
      contents: ['b'],
    })
    expect(duplicate.response.status).toBe(409)
    expect(duplicate.body).toMatchObject({ code: 'ObjectAlreadyExists' })
    expect(duplicate.body.data).toMatchObject({
      existing: { name: 'Duplicate Name', version: 1 },
    })

    expect(
      (
        await rpc('memory/add', {
          ...human(),
          scope: 'agent',
          memoryPoolId,
          name: '另一个主张',
          contents: ['c'],
        })
      ).response.status,
    ).toBe(200)

    const other = await rpc('agent/create', {
      name: 'Fixture agent version-b',
      computerId,
      runtimeType: 'claude',
    })
    expect(
      (
        await rpc('memory/add', {
          ...human(),
          scope: 'agent',
          memoryPoolId: other.body.memoryPoolId as number,
          name: 'Duplicate Name',
          contents: ['d'],
        })
      ).response.status,
    ).toBe(200)

    const forgotten = await addAgentMemory('先忘后加', 'x')
    await rpc('memory/forget', { ...human(), ids: [forgotten] })
    expect(
      (
        await rpc('memory/add', {
          ...human(),
          scope: 'agent',
          memoryPoolId,
          name: '先忘后加',
          contents: ['y'],
        })
      ).response.status,
    ).toBe(200)
  })

  it('rejects rename and move into an owner that already has the same name', async () => {
    const first = await addAgentMemory('甲', 'a')
    const second = await addAgentMemory('乙', 'b')

    const rename = await rpc('memory/edit', {
      ...human(),
      id: second,
      ifVersion: 1,
      name: '甲',
    })
    expect(rename.response.status).toBe(409)
    expect(rename.body).toMatchObject({
      code: 'ObjectAlreadyExists',
      data: { existing: { id: first } },
    })

    expect(
      (await rpc('memory/edit', { ...human(), id: second, ifVersion: 1, name: '乙' })).response
        .status,
    ).toBe(200)

    const repoAdd = await rpc('memory/add', {
      ...human(),
      scope: 'repo',
      repoId: 1,
      name: '甲',
      contents: ['repo a'],
    })
    expect(repoAdd.response.status).toBe(200)
    const move = await rpc('memory/edit', {
      ...human(),
      id: first,
      ifVersion: 1,
      scope: 'repo',
      repoId: 1,
    })
    expect(move.response.status).toBe(409)
    expect(move.body).toMatchObject({ code: 'ObjectAlreadyExists' })

    expect(
      (
        await rpc('memory/edit', {
          ...human(),
          id: first,
          ifVersion: 1,
          scope: 'repo',
          repoId: 1,
          name: '甲搬迁',
        })
      ).response.status,
    ).toBe(200)
  })

  it('bumps version on forget and restore', async () => {
    const id = await addAgentMemory('忘记恢复', 'x')
    expect((await rpc('memory/forget', { ...human(), ids: [id] })).response.status).toBe(200)
    expect(await agentVersion(id, true)).toBe(2)
    expect(
      (await rpc('memory/edit', { ...human(), id, ifVersion: 2, content: 'y' })).response.status,
    ).toBe(400)
    expect((await rpc('memory/restore', { ...human(), ids: [id] })).response.status).toBe(200)
    expect(await agentVersion(id)).toBe(3)
  })

  it('lets exactly one of two concurrent stale edits win', async () => {
    const id = await addAgentMemory('并发编辑', 'base')
    const [first, second] = await Promise.all([
      rpc('memory/edit', { ...human(), id, ifVersion: 1, content: 'edit A' }),
      rpc('memory/edit', { ...human(), id, ifVersion: 1, content: 'edit B' }),
    ])
    expect([first.response.status, second.response.status].sort()).toEqual([200, 409])
    expect(await agentVersion(id)).toBe(2)
  })

  it('inserts exactly one of two concurrent same-name adds', async () => {
    const name = '并发同名新增'
    const [first, second] = await Promise.all([
      rpc('memory/add', { ...human(), scope: 'agent', memoryPoolId, name, contents: ['a'] }),
      rpc('memory/add', { ...human(), scope: 'agent', memoryPoolId, name, contents: ['b'] }),
    ])
    expect([first.response.status, second.response.status].sort()).toEqual([200, 409])
    const row = await target.one<{ count: number }>(
      'SELECT count(*)::int AS count FROM "memories" WHERE lower(btrim("name"))=$1 AND "deletedAt" IS NULL',
      [name],
    )
    expect(row?.count).toBe(1)
  })

  it('does not retroactively reject names added before the rule, but blocks new duplicates', async () => {
    const legacy = await target.one<{ id: number }>(
      `INSERT INTO "memories" ("scope","memoryPoolId","repoId","name","content","lastUsedTaskId","usedTaskCount","lastActivatedAt","createdAt","updatedAt","deletedAt")
       VALUES ('agent',$1,NULL,'存量同名','body one',NULL,0,1,1,1,NULL) RETURNING "id"`,
      [memoryPoolId],
    )
    expect(legacy?.id).toBeGreaterThan(0)
    const second = await target.one<{ id: number }>(
      `INSERT INTO "memories" ("scope","memoryPoolId","repoId","name","content","lastUsedTaskId","usedTaskCount","lastActivatedAt","createdAt","updatedAt","deletedAt")
       VALUES ('agent',$1,NULL,'存量同名','body two',NULL,0,1,1,1,NULL) RETURNING "id"`,
      [memoryPoolId],
    )
    expect(second?.id).toBeGreaterThan(0)
    const blocked = await rpc('memory/add', {
      ...human(),
      scope: 'agent',
      memoryPoolId,
      name: '存量同名',
      contents: ['body three'],
    })
    expect(blocked.response.status).toBe(409)
  })

  it('serializes concurrent renames of different memories into the same name', async () => {
    const first = await addAgentMemory('并发改名甲', 'a')
    const second = await addAgentMemory('并发改名乙', 'b')
    const results = await Promise.all([
      rpc('memory/edit', { ...human(), id: first, ifVersion: 1, name: '并发改名目标' }),
      rpc('memory/edit', { ...human(), id: second, ifVersion: 1, name: '并发改名目标' }),
    ])
    expect(results.map((result) => result.response.status).sort()).toEqual([200, 409])
    const row = await target.one<{ count: number }>(
      'SELECT count(*)::int AS count FROM "memories" WHERE "memoryPoolId"=$1 AND lower(btrim("name"))=$2 AND "deletedAt" IS NULL',
      [memoryPoolId, '并发改名目标'],
    )
    expect(row?.count).toBe(1)
  })

  it('serializes concurrent moves into the same repo owner with the same name', async () => {
    const first = await addAgentMemory('并发移入甲', 'a')
    const second = await addAgentMemory('并发移入乙', 'b')
    const results = await Promise.all([
      rpc('memory/edit', {
        ...human(),
        id: first,
        ifVersion: 1,
        scope: 'repo',
        repoId: 1,
        name: '并发移入目标',
      }),
      rpc('memory/edit', {
        ...human(),
        id: second,
        ifVersion: 1,
        scope: 'repo',
        repoId: 1,
        name: '并发移入目标',
      }),
    ])
    expect(results.map((result) => result.response.status).sort()).toEqual([200, 409])
    const row = await target.one<{ count: number }>(
      'SELECT count(*)::int AS count FROM "memories" WHERE "repoId"=$1 AND lower(btrim("name"))=$2 AND "deletedAt" IS NULL',
      [1, '并发移入目标'],
    )
    expect(row?.count).toBe(1)
  })
})
