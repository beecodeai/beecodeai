import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachmentFilePath } from '../../src/attachment-ref.js'
import { attachments, repos, searchOutbox, taskEvents, tasks } from '../../src/db/schema.js'
import { MeilisearchError } from '../../src/search/meilisearch-client.js'
import { SearchOutboxWorker, type SearchWriter } from '../../src/search/search-worker.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const databases: OpenTestDatabase[] = []
let attachmentDir = ''

afterEach(async () => {
  vi.restoreAllMocks()
  if (attachmentDir) rmSync(attachmentDir, { recursive: true, force: true })
  attachmentDir = ''
  for (const database of databases.splice(0).reverse()) await database.cleanup()
})

function attachmentRoot(): string {
  if (!attachmentDir) attachmentDir = mkdtempSync(join(tmpdir(), 'search-worker-attachments-'))
  return attachmentDir
}

async function database() {
  const target = await openTestDatabase('search_worker')
  databases.push(target)
  await target.database.orm.insert(repos).values({
    id: 1,
    teamId: 1,
    name: 'Repo',
    repoType: 'git',
    gitUrl: 'https://example.test/repo.git',
    createdAt: 1,
    updatedAt: 1,
  })
  await target.database.orm.insert(tasks).values({
    id: 1,
    repoId: 1,
    teamId: 1,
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
    authorType: 'user',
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
    const worker = new SearchOutboxWorker(target.database.orm, client, {
      attachmentDir: attachmentRoot(),
      now: () => 100,
    })

    expect(await worker.processOnce()).toBe(3)

    expect(client.calls).toHaveLength(1)
    expect(client.calls[0]).toMatchObject([
      'tasks',
      [
        // 任务文档 = 标题 + 描述
        {
          id: 'task_1',
          taskId: 1,
          teamId: 1,
          createdAt: 1,
          kind: 'task',
          title: 'Current title',
          content: 'Current body',
        },
        // 事件文档带上任务标题
        {
          id: 'event_1',
          taskId: 1,
          teamId: 1,
          createdAt: 1,
          kind: 'event',
          title: 'Current title',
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
      teamId: 1,
      title: 'Bad task',
      status: 'open',
      createdAt: 1,
      updatedAt: 1,
    })
    await target.database.orm.insert(searchOutbox).values([
      { kind: 'task', sourceId: 1, availableAt: 1, createdAt: 1 },
      { kind: 'task', sourceId: 2, availableAt: 1, createdAt: 2 },
    ])
    let call = 0
    const client = writer(async (_indexUid, documents) => {
      call += 1
      // 只让第一批失败，逐条重试时任务 1 的文档应正常写入。
      if (call === 1) throw new MeilisearchError('invalid_document', 'batch failed', true)
      if (documents[0]?.id === 'task_2')
        throw new MeilisearchError('invalid_document', 'document failed', true)
      return 1
    })
    const worker = new SearchOutboxWorker(target.database.orm, client, {
      attachmentDir: attachmentRoot(),
      now: () => 100,
    })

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
    const worker = new SearchOutboxWorker(target.database.orm, client, {
      attachmentDir: attachmentRoot(),
      now: () => 100,
    })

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
      teamId: 1,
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
    let call = 0
    const client = writer(async () => {
      call += 1
      // 第一批显式失败 → 进入逐条重试；之后遇到传输失败 → 整批退避、不再逐条重试。
      if (call === 1) throw new MeilisearchError('invalid_document', 'batch failed', true)
      throw new MeilisearchError('unavailable', 'offline')
    })
    const worker = new SearchOutboxWorker(target.database.orm, client, {
      attachmentDir: attachmentRoot(),
      now: () => 100,
    })

    expect(await worker.processOnce()).toBe(3)

    expect(client.calls).toHaveLength(2)
    expect(await target.database.orm.select().from(searchOutbox)).toMatchObject([
      { attempts: 1, availableAt: 1_100, lastError: 'unavailable' },
      { attempts: 1, availableAt: 1_100, lastError: 'unavailable' },
      { attempts: 1, availableAt: 1_100, lastError: 'unavailable' },
    ])
  })
  it('indexes a readable Markdown attachment as its own document', async () => {
    const target = await database()
    const [attachment] = await target.database.orm
      .insert(attachments)
      .values({
        taskId: 1,
        createdByUserId: null,
        filename: 'note.md',
        extension: 'md',
        sizeBytes: 10,
        createdAt: 5,
      })
      .returning()
    if (!attachment) throw new Error('attachment insert failed')
    const filePath = attachmentFilePath(attachmentRoot(), attachment)
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, '# 标题\n\n附件正文')
    await target.database.orm.insert(searchOutbox).values({
      kind: 'attachment',
      sourceId: attachment.id,
      availableAt: 1,
      createdAt: 1,
    })
    const client = writer()
    const worker = new SearchOutboxWorker(target.database.orm, client, {
      attachmentDir: attachmentRoot(),
      now: () => 100,
    })

    expect(await worker.processOnce()).toBe(1)

    expect(client.calls).toHaveLength(1)
    expect(client.calls[0]).toMatchObject([
      'tasks',
      [
        {
          id: `attachment_${attachment.id}`,
          taskId: 1,
          teamId: 1,
          createdAt: 5,
          kind: 'attachment',
          content: '# 标题\n\n附件正文',
        },
      ],
    ])
    expect(await target.database.orm.select().from(searchOutbox)).toEqual([])
  })

  it('skips non-Markdown attachments without writing a document', async () => {
    const target = await database()
    const [attachment] = await target.database.orm
      .insert(attachments)
      .values({
        taskId: 1,
        createdByUserId: null,
        filename: 'shot.png',
        extension: 'png',
        sizeBytes: 3,
        createdAt: 5,
      })
      .returning()
    if (!attachment) throw new Error('attachment insert failed')
    await target.database.orm.insert(searchOutbox).values({
      kind: 'attachment',
      sourceId: attachment.id,
      availableAt: 1,
      createdAt: 1,
    })
    const client = writer()
    const worker = new SearchOutboxWorker(target.database.orm, client, {
      attachmentDir: attachmentRoot(),
      now: () => 100,
    })

    expect(await worker.processOnce()).toBe(1)
    expect(client.calls).toEqual([])
    expect(await target.database.orm.select().from(searchOutbox)).toEqual([])
  })

  it('skips an unreadable Markdown attachment without blocking healthy work in the same batch', async () => {
    const target = await database()
    const [attachment] = await target.database.orm
      .insert(attachments)
      .values({
        taskId: 1,
        createdByUserId: null,
        filename: 'missing.md',
        extension: 'md',
        sizeBytes: 10,
        createdAt: 5,
      })
      .returning()
    if (!attachment) throw new Error('attachment insert failed')
    await target.database.orm.insert(searchOutbox).values([
      { kind: 'task', sourceId: 1, availableAt: 1, createdAt: 1 },
      { kind: 'attachment', sourceId: attachment.id, availableAt: 1, createdAt: 2 },
    ])
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const client = writer()
    const worker = new SearchOutboxWorker(target.database.orm, client, {
      attachmentDir: attachmentRoot(),
      now: () => 100,
    })

    expect(await worker.processOnce()).toBe(2)

    expect(client.calls).toHaveLength(1)
    expect(client.calls[0]).toMatchObject([
      'tasks',
      [{ id: 'task_1', kind: 'task', title: 'Current title', content: 'Current body' }],
    ])
    expect(log).toHaveBeenCalledWith(
      '[search] attachment text unreadable',
      expect.objectContaining({
        attachmentId: attachment.id,
        filename: 'missing.md',
        code: 'ENOENT',
      }),
    )
    expect(await target.database.orm.select().from(searchOutbox)).toEqual([])
  })

  it('rewrites the task document without content when the description is empty', async () => {
    const target = await database()
    await target.database.orm.insert(tasks).values({
      id: 2,
      repoId: 1,
      teamId: 1,
      title: 'No description',
      status: 'open',
      createdAt: 1,
      updatedAt: 1,
    })
    await target.database.orm.insert(searchOutbox).values({
      kind: 'task',
      sourceId: 2,
      availableAt: 1,
      createdAt: 1,
    })
    const client = writer()
    const worker = new SearchOutboxWorker(target.database.orm, client, {
      attachmentDir: attachmentRoot(),
      now: () => 100,
    })

    expect(await worker.processOnce()).toBe(1)

    // 覆盖写任务文档：不带 content，旧描述随之消失
    expect(client.calls[0]).toMatchObject([
      'tasks',
      [{ id: 'task_2', kind: 'task', title: 'No description' }],
    ])
    const firstDocument = (client.calls[0]?.[1] as Array<Record<string, unknown>> | undefined)?.[0]
    expect(firstDocument).not.toHaveProperty('content')
    expect(await target.database.orm.select().from(searchOutbox)).toEqual([])
  })
})
