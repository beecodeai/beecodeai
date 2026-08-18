import { asc, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sessions } from '../../src/db/schema.js'
import { StatusProjector } from '../../src/status-projector.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase

beforeEach(async () => {
  target = await openTestDatabase('status_projection')
  await target.database.orm.insert(sessions).values({
    id: 1,
    taskId: 1,
    agentId: 1,
    computerId: 1,
    desiredState: 'active',
    lastStatus: 'idle',
    lastStatusAt: 1,
    createdAt: 1,
    updatedAt: 1,
  })
})

afterEach(async () => {
  await target.cleanup()
})

async function sessionProjection(id: number) {
  const [row] = await target.database.orm
    .select({
      lastStatus: sessions.lastStatus,
      lastStatusAt: sessions.lastStatusAt,
      updatedAt: sessions.updatedAt,
    })
    .from(sessions)
    .where(eq(sessions.id, id))
  return row
}

describe('status projection', () => {
  it('serializes fresh pulls and publishes each successful observation', async () => {
    let concurrent = 0
    let max = 0
    const values = ['preparing', 'turn_running'] as const
    const published: unknown[] = []
    const projector = new StatusProjector(
      target.database.orm,
      async () => {
        concurrent++
        max = Math.max(max, concurrent)
        const value = values.shift()
        if (!value) throw new Error('missing status')
        await new Promise((resolve) => setTimeout(resolve, 5))
        concurrent--
        return value
      },
      (event) => published.push(event),
    )
    await Promise.all([projector.refresh(1), projector.refresh(1)])
    expect(max).toBe(1)
    expect((await sessionProjection(1))?.lastStatus).toBe('turn_running')
    expect(published).toHaveLength(2)
    await projector.stop()
  })

  it('leaves projection and publisher unchanged when pull fails', async () => {
    const published: unknown[] = []
    const projector = new StatusProjector(
      target.database.orm,
      async () => {
        throw new Error('offline')
      },
      (event) => published.push(event),
    )
    await expect(projector.refresh(1)).rejects.toThrow('offline')
    expect(await sessionProjection(1)).toMatchObject({ lastStatus: 'idle', lastStatusAt: 1 })
    expect(published).toEqual([])
    await projector.stop()
  })

  it('projects missing inventory only after a successful full list', async () => {
    await target.database.orm.insert(sessions).values({
      id: 2,
      taskId: 2,
      agentId: 2,
      computerId: 1,
      desiredState: 'active',
      lastStatus: 'ended',
      lastStatusAt: 2,
      createdAt: 2,
      updatedAt: 2,
    })
    const published: unknown[] = []
    const projector = new StatusProjector(
      target.database.orm,
      async () => 'idle',
      (event) => published.push(event),
    )
    await projector.applyInventory(1, [{ sessionId: 1, lastStatus: 'preparing' }])
    expect(
      await target.database.orm
        .select({ id: sessions.id, lastStatus: sessions.lastStatus })
        .from(sessions)
        .orderBy(asc(sessions.id)),
    ).toEqual([
      { id: 1, lastStatus: 'preparing' },
      { id: 2, lastStatus: 'not_running' },
    ])
    expect(published).toHaveLength(2)
    await projector.stop()
  })
})

it('rejects duplicate or foreign inventory atomically without changes or events', async () => {
  const published: unknown[] = []
  const projector = new StatusProjector(
    target.database.orm,
    async () => 'idle',
    (event) => published.push(event),
  )
  const before = await target.database.orm.select().from(sessions)
  await expect(
    projector.applyInventory(1, [
      { sessionId: 1, lastStatus: 'preparing' },
      { sessionId: 1, lastStatus: 'ended' },
    ]),
  ).rejects.toThrow('InvalidDaemonResponse')
  await expect(
    projector.applyInventory(1, [{ sessionId: 999, lastStatus: 'idle' }]),
  ).rejects.toThrow('InvalidDaemonResponse')
  expect(await target.database.orm.select().from(sessions)).toEqual(before)
  expect(published).toEqual([])
  await projector.stop()
})

it('waits for an in-flight pull and prevents writes or events after stop begins', async () => {
  const published: unknown[] = []
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const projector = new StatusProjector(
    target.database.orm,
    async () => {
      await blocked
      return 'ended'
    },
    (event) => published.push(event),
  )
  const before = await sessionProjection(1)
  const refresh = projector.refresh(1)
  const stopping = projector.stop()
  release()
  await Promise.allSettled([refresh, stopping])
  expect(await sessionProjection(1)).toEqual(before)
  expect(published).toEqual([])
})
