import { asc } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CommittedChangePublisher } from '../../src/committed-changes.js'
import { computers, sessions } from '../../src/db/schema.js'
import { type GlobalEvent, GlobalEventPublisher } from '../../src/global-events.js'
import { StatusProjector } from '../../src/status-projector.js'
import { TaskEventPublisher } from '../../src/task-event-publisher.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase

beforeEach(async () => {
  target = await openTestDatabase('status_projection')
  await target.database.orm.insert(computers).values({
    id: 1,
    ownerUserId: 1,
    name: 'Computer',
    instanceId: 'instance-current',
    createdAt: 1,
    updatedAt: 1,
  })
  await target.database.orm.insert(sessions).values([
    {
      id: 1,
      taskId: 1,
      agentId: 1,
      computerId: 1,
      desiredState: 'active',
      lastStatus: 'idle',
      lastStatusAt: 1,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 2,
      taskId: 2,
      agentId: 2,
      computerId: 1,
      desiredState: 'active',
      lastStatus: 'failed',
      lastStatusAt: 1,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 3,
      taskId: 3,
      agentId: 3,
      computerId: 1,
      desiredState: 'ended',
      desiredReason: 'close',
      desiredEndedAt: 1,
      lastStatus: 'turn_running',
      lastStatusAt: 1,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 4,
      taskId: 4,
      agentId: 4,
      computerId: 1,
      desiredState: 'active',
      lastStatus: 'ended',
      lastStatusAt: 1,
      createdAt: 1,
      updatedAt: 1,
    },
  ])
})

afterEach(async () => {
  await target.cleanup()
})

describe('Computer status projection', () => {
  it('preserves missing active statuses and ends missing desired-ended Sessions', async () => {
    const globalEvents = new GlobalEventPublisher()
    const published: GlobalEvent[] = []
    globalEvents.subscribe((event) => published.push(event))
    const projector = new StatusProjector(
      target.database.orm,
      new CommittedChangePublisher(globalEvents, new TaskEventPublisher()),
    )

    await projector.applyReport({
      computerId: 1,
      instanceId: 'instance-current',
      reportSeq: 1,
      sessions: [],
    })

    expect(
      await target.database.orm
        .select({ id: sessions.id, lastStatus: sessions.lastStatus })
        .from(sessions)
        .orderBy(asc(sessions.id)),
    ).toEqual([
      { id: 1, lastStatus: 'idle' },
      { id: 2, lastStatus: 'failed' },
      { id: 3, lastStatus: 'ended' },
      { id: 4, lastStatus: 'ended' },
    ])
    expect(published).toEqual([{ type: 'session.updated', sessionId: 3, taskId: 3 }])
  })

  it('rejects duplicate or foreign Session IDs atomically', async () => {
    const globalEvents = new GlobalEventPublisher()
    const published: GlobalEvent[] = []
    globalEvents.subscribe((event) => published.push(event))
    const projector = new StatusProjector(
      target.database.orm,
      new CommittedChangePublisher(globalEvents, new TaskEventPublisher()),
    )
    const before = await target.database.orm.select().from(sessions).orderBy(asc(sessions.id))

    await expect(
      projector.applyReport({
        computerId: 1,
        instanceId: 'instance-current',
        reportSeq: 1,
        sessions: [
          { sessionId: 1, lastStatus: 'idle' },
          { sessionId: 1, lastStatus: 'ended' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'InvalidDaemonResponse' })
    await expect(
      projector.applyReport({
        computerId: 1,
        instanceId: 'instance-current',
        reportSeq: 1,
        sessions: [{ sessionId: 999, lastStatus: 'idle' }],
      }),
    ).rejects.toMatchObject({ code: 'InvalidDaemonResponse' })
    expect(await target.database.orm.select().from(sessions).orderBy(asc(sessions.id))).toEqual(
      before,
    )
    expect(published).toEqual([])
  })

  it('rejects a superseded Daemon heartbeat without changing Session status', async () => {
    const projector = new StatusProjector(
      target.database.orm,
      new CommittedChangePublisher(new GlobalEventPublisher(), new TaskEventPublisher()),
    )

    await expect(
      projector.applyReport({
        computerId: 1,
        instanceId: 'instance-old',
        reportSeq: 1,
        sessions: [{ sessionId: 1, lastStatus: 'idle' }],
      }),
    ).rejects.toMatchObject({ code: 'DaemonInstanceSuperseded' })
    expect(await target.one('SELECT "lastStatus" FROM "sessions" WHERE "id"=1')).toEqual({
      lastStatus: 'idle',
    })
  })
})
