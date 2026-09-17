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
    daemonEndpoint: 'http://daemon.test:9690',
    createdAt: 1,
    updatedAt: 1,
  })
})

afterEach(async () => {
  await target.cleanup()
})

describe('Computer reachability', () => {
  it('derives unknown, online, and offline only from Server observation time', () => {
    expect(deriveComputerReachability(null, 100_000)).toBe('unknown')
    expect(deriveComputerReachability(10_000, 100_000)).toBe('online')
    expect(deriveComputerReachability(9_999, 100_000)).toBe('offline')
  })

  it('publishes only real reachability transitions', async () => {
    let at = 1_000
    const published: unknown[] = []
    const service = new ComputerReachabilityService(target.database.orm, {
      now: () => at,
      publish: (event) => published.push(event),
    })
    await service.start()

    service.notePersistedEvidence(1, at)
    service.notePersistedEvidence(1, at)
    at += 90_001
    await service.tick()

    expect(published).toEqual([
      { type: 'computer.updated', computerId: 1 },
      { type: 'computer.updated', computerId: 1 },
    ])
    await service.stop()
  })

  it('records a successful existing Daemon RPC as online evidence', async () => {
    let at = 50_000
    const published: unknown[] = []
    const service = new ComputerReachabilityService(target.database.orm, {
      now: () => at,
      publish: (event) => published.push(event),
    })
    await service.start()

    await service.recordSuccessfulRpc('http://daemon.test:9690')

    expect(
      await target.one<{ lastSeenAt: string }>(
        'SELECT "lastSeenAt"::text AS "lastSeenAt" FROM "computers" WHERE id=1',
      ),
    ).toEqual({ lastSeenAt: String(at) })
    expect(published).toEqual([{ type: 'computer.updated', computerId: 1 }])

    at += 1
    await service.recordSuccessfulRpc('http://daemon.test:9690')
    expect(published).toHaveLength(1)
    await service.stop()
  })

  it('publishes when a newly created Computer first becomes online', async () => {
    const published: unknown[] = []
    const service = new ComputerReachabilityService(target.database.orm, {
      now: () => 50_000,
      publish: (event) => published.push(event),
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
    await service.stop()
  })
})
