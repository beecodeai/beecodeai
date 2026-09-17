import { afterEach, describe, expect, it } from 'vitest'
import { CommittedChangePublisher } from '../../src/committed-changes.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { agents, computers, repos, sessions, taskEvents, tasks } from '../../src/db/schema.js'
import { type GlobalEvent, GlobalEventPublisher } from '../../src/global-events.js'
import { triggerRecurringTask } from '../../src/recurring-task.js'
import { type PublishedTaskEvent, TaskEventPublisher } from '../../src/task-event-publisher.js'
import { recordTaskEvent } from '../../src/task-events.js'
import * as workflowRoutes from '../../src/workflow-routes.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const opened: ServerDatabase[] = []
const provisioned: TestDatabase[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map((database) => database.close()))
  await Promise.all(provisioned.splice(0).map((database) => database.drop()))
})

async function database() {
  const testDatabase = await createTestDatabase('task_event')
  provisioned.push(testDatabase)
  const database = await openDatabase(testDatabase.appUrl)
  opened.push(database)
  await database.orm.insert(repos).values({
    id: 1,
    name: 'Repo 1',
    repoType: 'git',
    gitUrl: 'https://example.test/r.git',
    createdAt: 1,
    updatedAt: 1,
  })
  await database.orm
    .insert(computers)
    .values({ id: 1, ownerUserId: 1, name: 'Computer 1', createdAt: 1, updatedAt: 1 })
  await database.orm.insert(agents).values({
    id: 1,
    computerId: 1,
    name: 'Agent 1',
    runtimeType: 'claude',
    createdAt: 1,
    updatedAt: 1,
  })
  await database.orm.insert(tasks).values({
    id: 1,
    repoId: 1,
    title: 'Task',
    status: 'open',
    createdAt: 1,
    updatedAt: 1,
  })
  return database.orm
}

describe('PostgreSQL task event transaction', () => {
  it('serializes a recurring trigger on the Task row and advances a busy Task without emitting', async () => {
    const orm = await database()
    await orm.update(tasks).set({
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY',
      dtstart: Date.UTC(2026, 0, 1),
      recurringAgentIds: [1],
      agentIds: [1],
      executorAgentId: 1,
      reviewerAgentId: 1,
    })
    await orm.insert(sessions).values({
      id: 1,
      taskId: 1,
      agentId: 1,
      computerId: 1,
      desiredState: 'active',
      lastStatus: 'turn_running',
      createdAt: 1,
      updatedAt: 1,
    })
    const publisher = new CommittedChangePublisher(
      new GlobalEventPublisher(),
      new TaskEventPublisher(),
    )

    const emitted = await publisher.transaction(orm, (tx, changes) =>
      triggerRecurringTask(tx, changes, 1, Date.UTC(2026, 0, 2), {
        type: 'system',
        id: null,
        taskId: null,
      }),
    )

    expect(emitted).toBe(false)
    expect(await orm.select().from(taskEvents)).toEqual([])
    expect(await orm.select().from(tasks)).toMatchObject([
      { id: 1, nextRunAt: Date.UTC(2026, 0, 3), updatedAt: Date.UTC(2026, 0, 2) },
    ])
  })

  it('locks opposite Task link requests in one stable order without losing either projection', async () => {
    const orm = await database()
    await orm.insert(tasks).values({
      id: 2,
      repoId: 1,
      title: 'Related',
      status: 'open',
      createdAt: 1,
      updatedAt: 1,
    })
    const publisher = new CommittedChangePublisher(
      new GlobalEventPublisher(),
      new TaskEventPublisher(),
    )
    const linkTasks = (
      workflowRoutes as unknown as {
        linkTasks: typeof import('../../src/workflow-routes.js')['linkTasks']
      }
    ).linkTasks
    const author = { type: 'human', id: null, taskId: null } as const

    await Promise.all([
      publisher.transaction(orm, (tx, changes) => linkTasks(tx, changes, 1, 2, author)),
      publisher.transaction(orm, (tx, changes) => linkTasks(tx, changes, 2, 1, author)),
    ])

    const rows = await orm.select().from(tasks)
    expect(rows.find((row) => row.id === 1)?.relatedIds).toEqual([2])
    expect(rows.find((row) => row.id === 2)?.relatedIds).toEqual([1])
    expect(await orm.select().from(taskEvents)).toMatchObject([
      { taskId: 1, type: 'tasks_linked', relatedTaskId: 2 },
      { taskId: 2, type: 'tasks_linked', relatedTaskId: 1 },
    ])
  })

  it('publishes the deterministic change set only after commit', async () => {
    const orm = await database()
    const globalEvents = new GlobalEventPublisher()
    const taskEventsPublisher = new TaskEventPublisher()
    const publisher = new CommittedChangePublisher(globalEvents, taskEventsPublisher)
    const globalPublished: GlobalEvent[] = []
    const taskPublished: PublishedTaskEvent[] = []
    globalEvents.subscribe((event) => globalPublished.push(event))
    taskEventsPublisher.subscribe(1, (event) => taskPublished.push(event))

    await publisher.transaction(orm, async (tx, changes) => {
      await recordTaskEvent(
        tx,
        {
          taskId: 1,
          type: 'comment',
          author: { type: 'human', id: null, taskId: null },
          content: 'committed',
          at: 11,
        },
        changes,
      )
      expect(globalPublished).toEqual([])
      expect(taskPublished).toEqual([])
    })

    expect(globalPublished).toEqual([{ type: 'task.updated', taskId: 1 }])
    expect(taskPublished).toMatchObject([{ id: 1, taskId: 1, content: 'committed' }])
  })

  it('publishes nothing and leaves no projection when the transaction rolls back', async () => {
    const orm = await database()
    const globalEvents = new GlobalEventPublisher()
    const taskEventsPublisher = new TaskEventPublisher()
    const publisher = new CommittedChangePublisher(globalEvents, taskEventsPublisher)
    const globalPublished: GlobalEvent[] = []
    const taskPublished: PublishedTaskEvent[] = []
    globalEvents.subscribe((event) => globalPublished.push(event))
    taskEventsPublisher.subscribe(1, (event) => taskPublished.push(event))

    await expect(
      publisher.transaction(orm, async (tx, changes) => {
        await recordTaskEvent(
          tx,
          {
            taskId: 1,
            type: 'comment',
            author: { type: 'human', id: null, taskId: null },
            content: 'rolled back',
            at: 12,
          },
          changes,
        )
        throw new Error('rollback')
      }),
    ).rejects.toThrow('rollback')

    expect(globalPublished).toEqual([])
    expect(taskPublished).toEqual([])
    expect(await orm.select().from(taskEvents)).toEqual([])
    expect(await orm.select().from(tasks)).toMatchObject([
      { id: 1, lastEventId: null, updatedAt: 1 },
    ])
  })

  it('inserts the event and projects lastEventId on the same transaction', async () => {
    const orm = await database()

    const eventId = await orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'comment',
        author: { type: 'human', id: null, taskId: null },
        content: 'hello',
        at: 10,
      }),
    )

    expect(eventId).toBe(1)
    expect(await orm.select().from(taskEvents)).toMatchObject([
      { id: 1, taskId: 1, type: 'comment', content: 'hello' },
    ])
    expect(await orm.select().from(tasks)).toMatchObject([{ id: 1, lastEventId: 1, updatedAt: 10 }])
  })
})
