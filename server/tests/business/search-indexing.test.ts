import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { repos, searchOutbox, taskEvents, tasks } from '../../src/db/schema.js'
import {
  attachmentSearchDocument,
  eventSearchDocument,
  taskSearchDocument,
} from '../../src/search/search-documents.js'
import { recordTaskEvent } from '../../src/task-events.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const databases: OpenTestDatabase[] = []

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.cleanup()
})

async function database() {
  const database = await openTestDatabase('task_search')
  databases.push(database)
  await database.database.orm.insert(repos).values({
    id: 1,
    name: 'Search repo',
    repoType: 'git',
    gitUrl: 'https://example.test/search.git',
    createdAt: 1,
    updatedAt: 1,
  })
  await database.database.orm.insert(tasks).values({
    id: 1,
    repoId: 1,
    title: '中文搜索',
    description: '  task body  ',
    status: 'open',
    createdAt: 1,
    updatedAt: 1,
  })
  return database
}

describe('search documents', () => {
  it('uses stable Task and Event document identities and omits empty content', () => {
    expect(
      taskSearchDocument({
        id: 7,
        teamId: 4,
        title: '标题',
        description: '  描述正文  ',
        createdAt: 123,
      }),
    ).toEqual({
      id: 'task_7',
      taskId: 7,
      teamId: 4,
      createdAt: 123,
      kind: 'task',
      title: '标题',
      content: '描述正文',
    })
    expect(
      taskSearchDocument({
        id: 7,
        teamId: 4,
        title: '标题',
        description: '  ',
        createdAt: 123,
      }),
    ).toEqual({
      id: 'task_7',
      taskId: 7,
      teamId: 4,
      createdAt: 123,
      kind: 'task',
      title: '标题',
    })
    expect(
      eventSearchDocument({
        id: 9,
        taskId: 7,
        teamId: 4,
        content: '  Event 正文  ',
        createdAt: 456,
      }),
    ).toEqual({
      id: 'event_9',
      taskId: 7,
      teamId: 4,
      createdAt: 456,
      kind: 'event',
      content: 'Event 正文',
    })
    expect(
      eventSearchDocument({
        id: 9,
        taskId: 7,
        teamId: 4,
        content: '   ',
        createdAt: 456,
      }),
    ).toBeNull()
    expect(
      attachmentSearchDocument({
        id: 11,
        taskId: 7,
        teamId: 4,
        createdAt: 789,
        content: '# 附件正文',
      }),
    ).toEqual({
      id: 'attachment_11',
      taskId: 7,
      teamId: 4,
      createdAt: 789,
      kind: 'attachment',
      content: '# 附件正文',
    })
  })
})

describe('Event search outbox boundary', () => {
  it('enqueues only non-empty Events among the first 1,000 Events of a Task', async () => {
    const target = await database()
    const orm = target.database.orm
    await orm.insert(taskEvents).values(
      Array.from({ length: 998 }, (_, index) => ({
        taskId: 1,
        type: 'comment',
        authorType: 'user',
        createdAt: index + 2,
        content: `existing-${index + 1}`,
      })),
    )

    const emptyId = await orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'comment',
        author: { type: 'user', id: null, taskId: null },
        content: '   ',
        at: 2_000,
      }),
    )
    const thousandthId = await orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'comment',
        author: { type: 'user', id: null, taskId: null },
        content: 'indexed event',
        at: 2_001,
      }),
    )
    const overLimitId = await orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'comment',
        author: { type: 'user', id: null, taskId: null },
        content: 'not indexed',
        at: 2_002,
      }),
    )

    expect(await orm.select().from(searchOutbox).orderBy(searchOutbox.id)).toMatchObject([
      { kind: 'event', sourceId: thousandthId, attempts: 0 },
    ])
    expect(emptyId).toBeLessThan(thousandthId)
    expect(thousandthId).toBeLessThan(overLimitId)
  })

  it('does not keep the outbox row when the surrounding transaction rolls back', async () => {
    const target = await database()
    const orm = target.database.orm

    await expect(
      orm.transaction(async (tx) => {
        await recordTaskEvent(tx, {
          taskId: 1,
          type: 'comment',
          author: { type: 'user', id: null, taskId: null },
          content: 'rolled back',
          at: 10,
        })
        throw new Error('rollback')
      }),
    ).rejects.toThrow('rollback')

    expect(await orm.select().from(searchOutbox).where(eq(searchOutbox.kind, 'event'))).toEqual([])
  })

  it('does not enqueue Events from the hidden systemTest Repo', async () => {
    const target = await database()
    const orm = target.database.orm
    await orm.insert(repos).values({
      id: 2,
      name: 'System test',
      repoType: 'systemTest',
      createdAt: 1,
      updatedAt: 1,
    })
    await orm.insert(tasks).values({
      id: 2,
      repoId: 2,
      title: 'Hidden',
      status: 'open',
      createdAt: 1,
      updatedAt: 1,
    })

    await orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 2,
        type: 'comment',
        author: { type: 'user', id: null, taskId: null },
        content: 'must stay hidden',
        at: 10,
      }),
    )

    expect(await orm.select().from(searchOutbox).where(eq(searchOutbox.kind, 'event'))).toEqual([])
  })
})
