import { afterEach, describe, expect, it } from 'vitest'
import { repos, searchOutbox, taskEvents, tasks } from '../../src/db/schema.js'
import { MeilisearchError } from '../../src/search/meilisearch-client.js'
import { SearchOutboxWorker, type SearchWriter } from '../../src/search/search-worker.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const databases: OpenTestDatabase[] = []

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.cleanup()
})

async function database() {
  const target = await openTestDatabase('search_worker')
  databases.push(target)
  await target.database.orm.insert(repos).values({
    id: 1,
    name: 'Repo',
    repoType: 'git',
    gitUrl: 'https://example.test/repo.git',
    createdAt: 1,
    updatedAt: 1,
  })
  await target.database.orm.insert(tasks).values({
    id: 1,
    repoId: 1,
    title: 'Current title',
    description: 'Current body',
    status: 'open',
    createdAt: 1,
    updatedAt: 1,
  })
  await target.database.orm.insert(taskEvents).values({
    id: 1,
    taskId: 1,
    type: 'comment',
    authorType: 'human',
    createdAt: 1,
    content: 'Event body',
  })
  await target.syncIdentities()
  return target
}

function writer(
  add: SearchWriter['addDocuments'] = async () => 1,
): SearchWriter & { calls: unknown[][] } {
  const calls: unknown[][] = []
  return {
    indexName: 'tasks',
    calls,
    async addDocuments(indexUid, documents) {
      calls.push([indexUid, documents])
      return add(indexUid, documents)
    },
  }
}

describe('search outbox worker', () => {
  it('coalesces duplicate sources, writes current documents, and keeps newer delayed work', async () => {
    const target = await database()
    await target.database.orm.insert(searchOutbox).values([
      { kind: 'task', sourceId: 1, availableAt: 1, createdAt: 1 },
      { kind: 'task', sourceId: 1, availableAt: 1, createdAt: 2 },
      { kind: 'event', sourceId: 1, availableAt: 1, createdAt: 3 },
      { kind: 'task', sourceId: 1, availableAt: 10_000, createdAt: 4 },
    ])
    const client = writer()
    const worker = new SearchOutboxWorker(target.database.orm, client, { now: () => 100 })

    expect(await worker.processOnce()).toBe(3)

    expect(client.calls).toHaveLength(1)
    expect(client.calls[0]).toMatchObject([
      'tasks',
      [
        {
          id: 'task_1',
          taskId: 1,
          repoId: 1,
          createdAt: 1,
          kind: 'task',
          title: 'Current title',
          content: 'Current body',
        },
        {
          id: 'event_1',
          taskId: 1,
          repoId: 1,
          createdAt: 1,
          kind: 'event',
          content: 'Event body',
        },
      ],
    ])
    expect(await target.database.orm.select().from(searchOutbox)).toMatchObject([
      { id: 4, kind: 'task', sourceId: 1 },
    ])
  })

  it('isolates an explicit batch failure and advances healthy sources', async () => {
    const target = await database()
    await target.database.orm.insert(tasks).values({
      id: 2,
      repoId: 1,
      title: 'Bad task',
      status: 'open',
      createdAt: 1,
      updatedAt: 1,
    })
    await target.database.orm.insert(searchOutbox).values([
      { kind: 'task', sourceId: 1, availableAt: 1, createdAt: 1 },
      { kind: 'task', sourceId: 2, availableAt: 1, createdAt: 2 },
    ])
    const client = writer(async (_indexUid, documents) => {
      if (documents.length > 1) throw new MeilisearchError('invalid_document', 'batch failed', true)
      if (documents[0]?.id === 'task_2')
        throw new MeilisearchError('invalid_document', 'document failed', true)
      return 1
    })
    const worker = new SearchOutboxWorker(target.database.orm, client, { now: () => 100 })

    expect(await worker.processOnce()).toBe(2)

    expect(client.calls).toHaveLength(3)
    expect(await target.database.orm.select().from(searchOutbox)).toMatchObject([
      {
        kind: 'task',
        sourceId: 2,
        attempts: 1,
        availableAt: 1_100,
        lastError: 'invalid_document',
      },
    ])
  })

  it('backs off the whole selected batch on a transport failure without per-document retries', async () => {
    const target = await database()
    await target.database.orm.insert(searchOutbox).values([
      { kind: 'task', sourceId: 1, availableAt: 1, createdAt: 1 },
      { kind: 'event', sourceId: 1, availableAt: 1, createdAt: 2 },
    ])
    const client = writer(async () => {
      throw new MeilisearchError('unavailable', 'offline')
    })
    const worker = new SearchOutboxWorker(target.database.orm, client, { now: () => 100 })

    expect(await worker.processOnce()).toBe(2)

    expect(client.calls).toHaveLength(1)
    expect(await target.database.orm.select().from(searchOutbox)).toMatchObject([
      { kind: 'task', sourceId: 1, attempts: 1, availableAt: 1_100, lastError: 'unavailable' },
      { kind: 'event', sourceId: 1, attempts: 1, availableAt: 1_100, lastError: 'unavailable' },
    ])
  })

  it('stops per-document isolation after a transport failure and backs off the remainder', async () => {
    const target = await database()
    await target.database.orm.insert(tasks).values({
      id: 2,
      repoId: 1,
      title: 'Second task',
      status: 'open',
      createdAt: 1,
      updatedAt: 1,
    })
    await target.database.orm.insert(searchOutbox).values([
      { kind: 'task', sourceId: 1, availableAt: 1, createdAt: 1 },
      { kind: 'task', sourceId: 2, availableAt: 1, createdAt: 2 },
      { kind: 'event', sourceId: 1, availableAt: 1, createdAt: 3 },
    ])
    const client = writer(async (_indexUid, documents) => {
      if (documents.length > 1) throw new MeilisearchError('invalid_document', 'batch failed', true)
      throw new MeilisearchError('unavailable', 'offline')
    })
    const worker = new SearchOutboxWorker(target.database.orm, client, { now: () => 100 })

    expect(await worker.processOnce()).toBe(3)

    expect(client.calls).toHaveLength(2)
    expect(await target.database.orm.select().from(searchOutbox)).toMatchObject([
      { attempts: 1, availableAt: 1_100, lastError: 'unavailable' },
      { attempts: 1, availableAt: 1_100, lastError: 'unavailable' },
      { attempts: 1, availableAt: 1_100, lastError: 'unavailable' },
    ])
  })
})
