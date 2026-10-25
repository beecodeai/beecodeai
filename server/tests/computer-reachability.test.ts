import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ComputerReachabilityService,
  deriveComputerReachability,
} from '../src/computer-reachability.js'
import { computers } from '../src/db/schema.js'
import { type OpenTestDatabase, openTestDatabase } from './fixtures/postgres.js'

let target: OpenTestDatabase

beforeEach(async () => {
  target = await openTestDatabase('computer_reachability')
  await target.database.orm.insert(computers).values({
    id: 1,
    ownerUserId: 1,
    name: 'Computer',
    createdAt: 1,
    updatedAt: 1,
  })
})

afterEach(async () => {
  await target.cleanup()
})

describe('Computer reachability', () => {
  it('is unknown until seen, then follows the execution tunnel only', () => {
    expect(deriveComputerReachability(null, false)).toBe('unknown')
    expect(deriveComputerReachability(null, true)).toBe('unknown')
    expect(deriveComputerReachability(10_000, true)).toBe('online')
    // 心跳新鲜但隧道不在：必须 offline（心跳方向不证明 Server 能驱动它）。
    expect(deriveComputerReachability(10_000, false)).toBe('offline')
  })

  it('publishes only real reachability transitions', async () => {
    const at = 1_000
    // 让 tick 读到的 lastSeenAt 非空，避免 offline→unknown 的额外转换干扰断言。
    await target.database.orm.update(computers).set({ lastSeenAt: at }).where(eq(computers.id, 1))
    let tunnelReachable = false
    const published: unknown[] = []
    const service = new ComputerReachabilityService(target.database.orm, {
      now: () => at,
      publish: (event) => published.push(event),
      isTunnelReachable: () => tunnelReachable,
    })
    await service.start()

    tunnelReachable = true
    service.notePersistedEvidence(1, at)
    service.notePersistedEvidence(1, at)
    tunnelReachable = false
    service.notePersistedEvidence(1, at)
    expect(published).toEqual([
      { type: 'computer.updated', computerId: 1 },
      { type: 'computer.updated', computerId: 1 },
    ])
  })

  it('publishes when a newly created Computer first becomes online', async () => {
    const published: unknown[] = []
    const service = new ComputerReachabilityService(target.database.orm, {
      now: () => 50_000,
      publish: (event) => published.push(event),
      isTunnelReachable: (computerId) => computerId === 2,
    })
    await service.start()
    await target.database.orm.insert(computers).values({
      id: 2,
      ownerUserId: 1,
      name: 'New Computer',
      createdAt: 1,
      updatedAt: 1,
    })

    service.notePersistedEvidence(2, 50_000)

    expect(published).toEqual([{ type: 'computer.updated', computerId: 2 }])
  })

  it('does not need a timer to publish transitions', async () => {
    // 可达性只由事件推动：没有任何定时器，状态变化也必须立即发布。
    // 定时轮询是「lastSeenAt 超时算 offline」时代留下的，判定改成隧道后就是多余的。
    const published: unknown[] = []
    let tunnelReachable = false
    const service = new ComputerReachabilityService(target.database.orm, {
      now: () => 10_000,
      publish: (event) => published.push(event),
      isTunnelReachable: () => tunnelReachable,
    })
    await service.start()

    tunnelReachable = true
    service.notePersistedEvidence(1, 10_000)
    tunnelReachable = false
    service.notePersistedEvidence(1, 10_000)

    expect(published).toEqual([
      { type: 'computer.updated', computerId: 1 },
      { type: 'computer.updated', computerId: 1 },
    ])
  })
})
