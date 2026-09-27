import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type MemoryPoolOwnerBackfillState,
  parseMemoryPoolOwnerMap,
  planMemoryPoolOwnerBackfill,
  runBackfillMemoryPoolOwner,
} from '../../src/backfill-memory-pool-owner.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { agents, computers, memories, memoryPools, tasks, users } from '../../src/db/schema.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

function baseState(
  overrides: Partial<MemoryPoolOwnerBackfillState> = {},
): MemoryPoolOwnerBackfillState {
  return {
    bootstrapUserId: 1,
    pools: [],
    agentOwners: [],
    memoryAgentOwners: [],
    memoryTaskOwners: [],
    ...overrides,
  }
}

describe('backfill-memory-pool-owner plan（纯函数）', () => {
  it('按 引用 Agent -> createdAgent -> createdTask 顺序推导，冲突/孤立进清单', () => {
    const plan = planMemoryPoolOwnerBackfill(
      baseState({
        pools: [
          { id: 1, ownerUserId: 1 },
          { id: 2, ownerUserId: 1 },
          { id: 3, ownerUserId: 1 },
          { id: 4, ownerUserId: 1 },
          { id: 5, ownerUserId: 1 },
        ],
        agentOwners: [
          { poolId: 1, ownerUserId: 2 },
          { poolId: 5, ownerUserId: 2 },
          { poolId: 5, ownerUserId: 3 },
        ],
        memoryAgentOwners: [{ poolId: 2, ownerUserId: 3 }],
        memoryTaskOwners: [{ poolId: 3, ownerUserId: 2 }],
      }),
      { pools: [] },
    )
    expect(plan.changes).toEqual([
      { poolId: 1, fromUserId: 1, toUserId: 2, source: 'agents' },
      { poolId: 2, fromUserId: 1, toUserId: 3, source: 'memory-created-agent' },
      { poolId: 3, fromUserId: 1, toUserId: 2, source: 'memory-created-task' },
    ])
    expect(plan.unresolvedPoolIds).toEqual([4])
    expect(plan.conflictPoolIds).toEqual([5])
    expect(plan.summary).toEqual({
      pools: 5,
      reassigned: 3,
      unchanged: 0,
      unresolved: 1,
      conflicted: 1,
    })
  })

  it('已归属用户的池绝不改回 bootstrap；map 可改派任意池', () => {
    const plan = planMemoryPoolOwnerBackfill(
      baseState({
        pools: [
          { id: 1, ownerUserId: 2 },
          { id: 2, ownerUserId: 1 },
        ],
        agentOwners: [{ poolId: 1, ownerUserId: 9 }],
      }),
      { pools: [{ poolId: 2, ownerUserId: 3 }] },
    )
    // pool1 已归用户 2 -> unchanged（不被 agentOwners 改回）；pool2 由 map 改派 3
    expect(plan.changes).toEqual([{ poolId: 2, fromUserId: 1, toUserId: 3, source: 'map' }])
    expect(plan.summary.unchanged).toBe(1)
  })

  it('map 重复 poolId 或未知 poolId 报错', () => {
    const state = baseState({ pools: [{ id: 1, ownerUserId: 1 }] })
    expect(() =>
      planMemoryPoolOwnerBackfill(state, {
        pools: [
          { poolId: 1, ownerUserId: 2 },
          { poolId: 1, ownerUserId: 3 },
        ],
      }),
    ).toThrow()
    expect(() =>
      planMemoryPoolOwnerBackfill(state, { pools: [{ poolId: 9, ownerUserId: 2 }] }),
    ).toThrow()
  })

  it('--map - 从注入的 stdin reader 解析', async () => {
    const map = await parseMemoryPoolOwnerMap('-', async () =>
      JSON.stringify({ pools: [{ poolId: 4, ownerUserId: 7 }] }),
    )
    expect(map).toEqual({ pools: [{ poolId: 4, ownerUserId: 7 }] })
  })
})

describe('backfill-memory-pool-owner DB（dry-run / apply / 幂等 / map）', () => {
  let target: TestDatabase
  let database: ServerDatabase

  beforeAll(async () => {
    target = await createTestDatabase('beecodeai_t43677_backfill')
    database = await openDatabase(target.appUrl)
    const orm = database.orm
    await orm.insert(users).values([
      {
        id: 1,
        email: 'admin@example.test',
        displayName: 'Admin',
        status: 'active',
        isSuperAdmin: true,
        passwordHash: 'x',
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 2,
        email: 'u2@example.test',
        displayName: 'User 2',
        status: 'active',
        isSuperAdmin: false,
        passwordHash: 'x',
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 3,
        email: 'u3@example.test',
        displayName: 'User 3',
        status: 'active',
        isSuperAdmin: false,
        passwordHash: 'x',
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    await orm.insert(computers).values([
      { id: 1, ownerUserId: 2, name: 'C2', createdAt: 1, updatedAt: 1 },
      { id: 2, ownerUserId: 3, name: 'C3', createdAt: 1, updatedAt: 1 },
    ])
    await orm.insert(memoryPools).values([
      { id: 1, ownerUserId: 1, name: 'P1', createdAt: 1, updatedAt: 1 },
      { id: 2, ownerUserId: 1, name: 'P2', createdAt: 1, updatedAt: 1 },
      { id: 3, ownerUserId: 1, name: 'P3', createdAt: 1, updatedAt: 1 },
      { id: 4, ownerUserId: 1, name: 'P4', createdAt: 1, updatedAt: 1 },
    ])
    await orm.insert(agents).values([
      {
        id: 1,
        computerId: 1,
        memoryPoolId: 1,
        name: 'A1',
        runtimeType: 'claude',
        createdAt: 1,
        updatedAt: 1,
      },
      // A2 已软删，但 createdAgent 仍用于推导 P2
      {
        id: 2,
        computerId: 2,
        memoryPoolId: 2,
        name: 'A2',
        runtimeType: 'claude',
        deletedAt: 5,
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    await orm.insert(tasks).values({
      id: 1,
      repoId: 1,
      title: 'T1',
      status: 'open',
      ownerUserId: 2,
      createdByUserId: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    await orm.insert(memories).values([
      {
        id: 1,
        scope: 'agent',
        memoryPoolId: 2,
        name: 'M2',
        content: 'x',
        version: 1,
        createdAgentId: 2,
        lastActivatedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 2,
        scope: 'agent',
        memoryPoolId: 3,
        name: 'M3',
        content: 'x',
        version: 1,
        createdTaskId: 1,
        lastActivatedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ])
  })

  afterAll(async () => {
    await database.close()
    await target.drop()
  })

  function owners() {
    return database.orm
      .select({ id: memoryPools.id, ownerUserId: memoryPools.ownerUserId })
      .from(memoryPools)
      .orderBy(memoryPools.id)
  }

  it('dry-run 不改，apply 后幂等，map 改派', async () => {
    const dry = await runBackfillMemoryPoolOwner({
      orm: database.orm,
      apply: false,
      write: () => {},
    })
    expect(dry.changes.map((c) => [c.poolId, c.toUserId])).toEqual([
      [1, 2],
      [2, 3],
      [3, 2],
    ])
    expect((await owners()).map((row) => Number(row.ownerUserId))).toEqual([1, 1, 1, 1])

    const applied = await runBackfillMemoryPoolOwner({
      orm: database.orm,
      apply: true,
      write: () => {},
    })
    expect(applied.summary.reassigned).toBe(3)
    expect((await owners()).map((row) => Number(row.ownerUserId))).toEqual([2, 3, 2, 1])

    // 幂等：再跑 0 变更
    const again = await runBackfillMemoryPoolOwner({
      orm: database.orm,
      apply: true,
      write: () => {},
    })
    expect(again.summary.reassigned).toBe(0)

    // map 显式改派 P4（孤立）给用户 3；重复执行幂等
    const mapped = await runBackfillMemoryPoolOwner({
      orm: database.orm,
      apply: true,
      map: { pools: [{ poolId: 4, ownerUserId: 3 }] },
      write: () => {},
    })
    expect(mapped.changes).toEqual([{ poolId: 4, fromUserId: 1, toUserId: 3, source: 'map' }])
    const mappedAgain = await runBackfillMemoryPoolOwner({
      orm: database.orm,
      apply: true,
      map: { pools: [{ poolId: 4, ownerUserId: 3 }] },
      write: () => {},
    })
    expect(mappedAgain.changes).toEqual([])
    expect((await owners()).map((row) => Number(row.ownerUserId))).toEqual([2, 3, 2, 3])
    expect(
      (await database.orm.select().from(memoryPools).where(eq(memoryPools.id, 2)))[0]?.ownerUserId,
    ).toBe(3)
  })
})
