import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let db: ServerDatabase
let target: OpenTestDatabase
let server: Server
let base: string
let tokenA: string
let tokenB: string
let tokenS: string
let computerA: number
let computerB: number

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'memory-access-'))
  target = await openTestDatabase('memory_access')
  db = target.database
  tokenA = await seedHumanSession(db, 'memory-access-a')
  tokenB = await seedHumanSession(db, 'memory-access-b')
  tokenS = await seedHumanSession(db, 'memory-access-super', { isSuperAdmin: true })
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
  base = 'http://127.0.0.1:' + address.port
  computerA = (await rpcAs(tokenA, 'computer/create', { name: 'Computer A' })).body
    .computerId as number
  computerB = (await rpcAs(tokenB, 'computer/create', { name: 'Computer B' })).body
    .computerId as number
})

afterEach(async () => {
  clearRepoVisibilityCache()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function rpcAs(token: string, method: string, params: unknown = {}) {
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function createAgent(token: string, name: string, computerId: number, memoryPoolId?: number) {
  const result = await rpcAs(token, 'agent/create', {
    name,
    computerId,
    runtimeType: 'claude',
    ...(memoryPoolId === undefined ? {} : { memoryPoolId }),
  })
  expect(result.response.status).toBe(200)
  return result.body as { id: number; memoryPoolId: number }
}

async function createPool(token: string, name: string) {
  const result = await rpcAs(token, 'memoryPool/create', { authorType: 'human', name })
  expect(result.response.status).toBe(200)
  return result.body as { id: number; ownerUserId: number }
}

async function addHumanMemory(token: string, memoryPoolId: number, name: string) {
  const result = await rpcAs(token, 'memory/add', {
    authorType: 'human',
    scope: 'agent',
    memoryPoolId,
    name,
    contents: ['content ' + name],
  })
  expect(result.response.status).toBe(200)
  return (result.body.affectedMemoryIds as number[])[0] as number
}

describe('MemoryPool/Memory owner 判定', () => {
  it('池按 owner 唯一、list 只返回本人（超管全部）', async () => {
    const poolA = await createPool(tokenA, 'shared-name')
    const poolB = await createPool(tokenB, 'shared-name')
    expect(poolA.ownerUserId).not.toBe(poolB.ownerUserId)

    const listA = (await rpcAs(tokenA, 'memoryPool/list', { authorType: 'human' })).body.items as {
      id: number
    }[]
    expect(listA.map((item) => item.id)).toContain(poolA.id)
    expect(listA.map((item) => item.id)).not.toContain(poolB.id)

    const listS = (await rpcAs(tokenS, 'memoryPool/list', { authorType: 'human' })).body.items as {
      id: number
    }[]
    expect(listS.map((item) => item.id)).toEqual(expect.arrayContaining([poolA.id, poolB.id]))
  })

  it('get/rename/delete/merge 非 owner -> 403，不存在 -> 404', async () => {
    const poolA = await createPool(tokenA, 'A pool')
    expect(
      (await rpcAs(tokenB, 'memoryPool/get', { authorType: 'human', id: poolA.id })).response
        .status,
    ).toBe(403)
    expect(
      (await rpcAs(tokenB, 'memoryPool/get', { authorType: 'human', id: 9999999 })).response.status,
    ).toBe(404)
    expect(
      (
        await rpcAs(tokenB, 'memoryPool/rename', {
          authorType: 'human',
          id: poolA.id,
          name: 'hijack',
        })
      ).response.status,
    ).toBe(403)
    expect(
      (await rpcAs(tokenB, 'memoryPool/delete', { authorType: 'human', id: poolA.id })).response
        .status,
    ).toBe(403)

    const poolB = await createPool(tokenB, 'B pool')
    expect(
      (
        await rpcAs(tokenA, 'memoryPool/merge', {
          authorType: 'human',
          targetPoolId: poolA.id,
          sourcePoolIds: [poolB.id],
        })
      ).response.status,
    ).toBe(403)
    // owner 改自己的池 OK
    expect(
      (
        await rpcAs(tokenA, 'memoryPool/rename', {
          authorType: 'human',
          id: poolA.id,
          name: 'A pool 2',
        })
      ).response.status,
    ).toBe(200)
  })

  it('bind 双判：目标 Agent owner + 目标池 owner', async () => {
    const agentA = await createAgent(tokenA, 'agent A', computerA)
    const agentB = await createAgent(tokenB, 'agent B', computerB)
    const poolA = await createPool(tokenA, 'A bind pool')
    const poolB = await createPool(tokenB, 'B bind pool')

    // A 绑 B 的 Agent -> 403
    expect(
      (
        await rpcAs(tokenA, 'memoryPool/bind', {
          authorType: 'human',
          agentId: agentB.id,
          memoryPoolId: poolA.id,
        })
      ).response.status,
    ).toBe(403)
    // A 把 A 的 Agent 绑 B 的池 -> 403
    expect(
      (
        await rpcAs(tokenA, 'memoryPool/bind', {
          authorType: 'human',
          agentId: agentA.id,
          memoryPoolId: poolB.id,
        })
      ).response.status,
    ).toBe(403)
    // 两方都是 A -> 200
    expect(
      (
        await rpcAs(tokenA, 'memoryPool/bind', {
          authorType: 'human',
          agentId: agentA.id,
          memoryPoolId: poolA.id,
        })
      ).response.status,
    ).toBe(200)
  })

  it('agent/create 绑池：他人池 -> 403，自己的池 -> 200，自动建池归 Computer owner', async () => {
    const poolB = await createPool(tokenB, 'B create pool')
    expect(
      (
        await rpcAs(tokenA, 'agent/create', {
          name: 'x1',
          computerId: computerA,
          runtimeType: 'claude',
          memoryPoolId: poolB.id,
        })
      ).response.status,
    ).toBe(403)
    const poolA = await createPool(tokenA, 'A create pool')
    expect((await createAgent(tokenA, 'x2', computerA, poolA.id)).memoryPoolId).toBe(poolA.id)
    const auto = await createAgent(tokenA, 'x3', computerA)
    const [pool] = await target.client
      .query('SELECT "ownerUserId" FROM "memoryPools" WHERE "id"=$1', [auto.memoryPoolId])
      .then((r) => r.rows)
    expect(Number(pool.ownerUserId)).toBe(1)
  })

  it('agent-scope memory：非 owner 一律 403；混合 forget 不部分生效；超管可读', async () => {
    const poolA = await createPool(tokenA, 'A mem pool')
    const poolB = await createPool(tokenB, 'B mem pool')
    const memoryA = await addHumanMemory(tokenA, poolA.id, 'mem-a')
    const memoryB = await addHumanMemory(tokenB, poolB.id, 'mem-b')

    expect(
      (
        await rpcAs(tokenB, 'memory/list', {
          authorType: 'human',
          scopes: ['agent'],
          memoryPoolId: poolA.id,
        })
      ).response.status,
    ).toBe(403)
    expect(
      (
        await rpcAs(tokenB, 'memory/add', {
          authorType: 'human',
          scope: 'agent',
          memoryPoolId: poolA.id,
          name: 'n',
          contents: ['c'],
        })
      ).response.status,
    ).toBe(403)
    // 非 owner 改别人的 Memory
    expect(
      (
        await rpcAs(tokenB, 'memory/edit', {
          authorType: 'human',
          id: memoryA,
          ifVersion: 1,
          name: 'hijack',
        })
      ).response.status,
    ).toBe(403)
    // owner 把自己的 Memory 移入他人池 -> 目标越权 403
    expect(
      (
        await rpcAs(tokenA, 'memory/edit', {
          authorType: 'human',
          id: memoryA,
          ifVersion: 1,
          memoryPoolId: poolB.id,
        })
      ).response.status,
    ).toBe(403)
    // 混合 ids forget -> 403 且不部分生效
    expect(
      (await rpcAs(tokenB, 'memory/forget', { authorType: 'human', ids: [memoryA, memoryB] }))
        .response.status,
    ).toBe(403)
    const listA = (
      await rpcAs(tokenA, 'memory/list', {
        authorType: 'human',
        scopes: ['agent'],
        memoryPoolId: poolA.id,
      })
    ).body.items as { id: number }[]
    expect(listA.map((item) => item.id)).toContain(memoryA)
    const listB = (
      await rpcAs(tokenB, 'memory/list', {
        authorType: 'human',
        scopes: ['agent'],
        memoryPoolId: poolB.id,
      })
    ).body.items as { id: number }[]
    expect(listB.map((item) => item.id)).toContain(memoryB)
    // 超管可读 A 的池
    expect(
      (
        await rpcAs(tokenS, 'memory/list', {
          authorType: 'human',
          scopes: ['agent'],
          memoryPoolId: poolA.id,
        })
      ).response.status,
    ).toBe(200)
  })

  it('repo-scope：写按 canManageRepo；internal 读全员，private 读按库可见性', async () => {
    const repo = (
      await rpcAs(tokenA, 'repo/create', {
        name: 'A repo',
        repoType: 'git',
        gitUrl: 'git@example/a.git',
      })
    ).body
    const repoId = repo.id as number
    const poolA = await createPool(tokenA, 'A repo pool')
    await addHumanMemory(tokenA, poolA.id, 'seed')
    // A 写 A 的库 repo memory -> 200
    const added = await rpcAs(tokenA, 'memory/add', {
      authorType: 'human',
      scope: 'repo',
      repoId,
      name: 'repo-a',
      contents: ['repo content'],
    })
    expect(added.response.status).toBe(200)
    const repoMemoryId = (added.body.affectedMemoryIds as number[])[0] as number

    // B（非成员）写 A 的库 -> 403
    expect(
      (
        await rpcAs(tokenB, 'memory/add', {
          authorType: 'human',
          scope: 'repo',
          repoId,
          name: 'repo-b',
          contents: ['x'],
        })
      ).response.status,
    ).toBe(403)
    // B 改 A 库内的 Memory -> 403
    expect(
      (
        await rpcAs(tokenB, 'memory/edit', {
          authorType: 'human',
          id: repoMemoryId,
          ifVersion: 1,
          name: 'hijack',
        })
      ).response.status,
    ).toBe(403)
    // internal 读：全员可读
    expect(
      (await rpcAs(tokenB, 'memory/list', { authorType: 'human', scopes: ['repo'], repoId }))
        .response.status,
    ).toBe(200)
    // private 读：非成员 403，owner 200
    await target.client.query('UPDATE "repos" SET "visibility"=$1 WHERE "id"=$2', [
      'private',
      repoId,
    ])
    clearRepoVisibilityCache()
    expect(
      (await rpcAs(tokenB, 'memory/list', { authorType: 'human', scopes: ['repo'], repoId }))
        .response.status,
    ).toBe(403)
    expect(
      (await rpcAs(tokenA, 'memory/list', { authorType: 'human', scopes: ['repo'], repoId }))
        .response.status,
    ).toBe(200)
  })

  it('池被软删后 owner 仍可维护其 Memory，非 owner 仍 403', async () => {
    const poolA = await createPool(tokenA, 'deleted pool')
    const memory = await addHumanMemory(tokenA, poolA.id, 'm')
    expect(
      (await rpcAs(tokenA, 'memoryPool/delete', { authorType: 'human', id: poolA.id })).response
        .status,
    ).toBe(200)
    expect(
      (await rpcAs(tokenB, 'memory/forget', { authorType: 'human', ids: [memory] })).response
        .status,
    ).toBe(403)
    expect(
      (
        await rpcAs(tokenA, 'memory/edit', {
          authorType: 'human',
          id: memory,
          ifVersion: 1,
          name: 'm2',
        })
      ).response.status,
    ).toBe(200)
    expect(
      (await rpcAs(tokenA, 'memory/forget', { authorType: 'human', ids: [memory] })).response
        .status,
    ).toBe(200)
  })
})
