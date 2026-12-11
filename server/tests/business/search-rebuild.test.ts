import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachmentFilePath } from '../../src/attachment-ref.js'
import {
  attachments,
  repos,
  searchOutbox,
  searchRebuilds,
  taskEvents,
  tasks,
} from '../../src/db/schema.js'
import {
  MeilisearchError,
  type MeilisearchSearchResult,
} from '../../src/search/meilisearch-client.js'
import type { SearchDocument } from '../../src/search/search-documents.js'
import {
  chunkSearchDocuments,
  DEFAULT_REBUILD_BATCH_LIMITS,
  indexRebuildDocuments,
  resolveRebuildBatchLimits,
} from '../../src/search/search-rebuild.js'
import { type SearchIndexClient, SearchService } from '../../src/search/search-service.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const databases: OpenTestDatabase[] = []
let attachmentDir = ''

afterEach(async () => {
  vi.restoreAllMocks()
  if (attachmentDir) rmSync(attachmentDir, { recursive: true, force: true })
  attachmentDir = ''
  for (const database of databases.splice(0).reverse()) await database.cleanup()
})

async function database() {
  const target = await openTestDatabase('search_rebuild')
  databases.push(target)
  await target.database.orm.insert(repos).values({
    id: 1,
    name: 'Repo',
    repoType: 'git',
    gitUrl: 'https://example.test/repo.git',
    createdAt: 1,
    updatedAt: 1,
  })
  await target.database.orm.insert(tasks).values([
    {
      id: 1,
      repoId: 1,
      teamId: 1,
      title: 'First',
      description: 'First body',
      status: 'open',
      createdAt: 11,
      updatedAt: 1,
    },
    {
      id: 2,
      repoId: 1,
      teamId: 1,
      title: 'Second',
      status: 'closed',
      createdAt: 12,
      updatedAt: 1,
    },
  ])
  await target.database.orm.insert(taskEvents).values([
    {
      id: 1,
      taskId: 1,
      type: 'comment',
      authorType: 'user',
      createdAt: 21,
      content: 'Event one',
    },
    {
      id: 2,
      taskId: 1,
      type: 'comment',
      authorType: 'user',
      createdAt: 2,
      content: '   ',
    },
  ])
  await target.syncIdentities()
  return target
}

class FakeSearchClient implements SearchIndexClient {
  readonly indexName = 'tasks'
  calls: Array<{ name: string; value?: unknown }> = []
  activeExists = true
  failAdd = false
  failWait = false
  addError: Error = new Error('bulk failed')
  existingIndexes = new Set<string>()
  bulkProgressValue: {
    completedDocuments: number
    totalDocuments: number
    percentage: number
    step: string | null
  } | null = null
  failBulkProgress = false
  /** 第一次 addDocuments 永远不返回，用来验证 tick 超时看门狗。 */
  hangFirstAdd = false
  /** 第一次 updateSettings 永远不返回，用来验证 ensureIndexSchema 挂住时的看门狗。 */
  hangFirstSettings = false

  async search(): Promise<MeilisearchSearchResult> {
    return { hits: [], estimatedTotalHits: 0 }
  }
  async indexExists(indexUid: string): Promise<boolean> {
    this.calls.push({ name: 'exists', value: indexUid })
    return indexUid === 'tasks' ? this.activeExists : this.existingIndexes.has(indexUid)
  }
  async createIndex(indexUid: string): Promise<number> {
    this.calls.push({ name: 'create', value: indexUid })
    this.existingIndexes.add(indexUid)
    return 1
  }
  async updateSettings(indexUid: string): Promise<number> {
    this.calls.push({ name: 'settings', value: indexUid })
    if (this.hangFirstSettings) {
      this.hangFirstSettings = false
      return new Promise<number>(() => undefined)
    }
    return 2
  }
  async addDocuments(indexUid: string, documents: SearchDocument[]): Promise<number> {
    this.calls.push({ name: 'add', value: { indexUid, documents } })
    if (this.hangFirstAdd) {
      this.hangFirstAdd = false
      return new Promise<number>(() => undefined)
    }
    if (this.failAdd) throw this.addError
    return 3
  }
  async enqueueDocuments(indexUid: string, documents: SearchDocument[]): Promise<number> {
    this.calls.push({ name: 'enqueue', value: { indexUid, documents } })
    if (this.failAdd) throw this.addError
    return 3
  }
  async waitTasks(taskUids: number[]): Promise<void> {
    this.calls.push({ name: 'wait', value: taskUids })
    if (this.failWait) throw this.addError
  }
  async bulkProgress(indexUid: string) {
    this.calls.push({ name: 'progress', value: indexUid })
    if (this.failBulkProgress) throw new Error('batches unavailable')
    return this.bulkProgressValue
  }
  async swapIndexes(first: string, second: string): Promise<number> {
    this.calls.push({ name: 'swap', value: [first, second] })
    return 4
  }
  async deleteIndex(indexUid: string): Promise<number> {
    this.calls.push({ name: 'delete', value: indexUid })
    this.existingIndexes.delete(indexUid)
    return 5
  }
  async status() {
    return { version: '1.53.1', documentCount: 0, activeIndex: this.activeExists }
  }
}

function attachmentRoot(): string {
  if (!attachmentDir) attachmentDir = mkdtempSync(join(tmpdir(), 'search-rebuild-attachments-'))
  return attachmentDir
}

function service(target: OpenTestDatabase, client: FakeSearchClient, indexName = 'tasks') {
  return new SearchService(target.database.orm, {
    url: 'http://example.test',
    apiKey: 'key',
    indexName,
    attachmentDir: attachmentRoot(),
    syncIntervalMs: 60_000,
    requestTimeoutMs: 1_000,
    taskTimeoutMs: 1_000,
    client,
    now: () => 100,
  })
}

describe('search index rebuild', () => {
  it('bulk builds PostgreSQL documents, swaps atomically, and leaves outbox for replay', async () => {
    const target = await database()
    await target.database.orm.insert(searchOutbox).values({
      kind: 'task',
      sourceId: 1,
      availableAt: 1,
      createdAt: 1,
    })
    const client = new FakeSearchClient()
    const search = service(target, client)

    const operation = await search.requestRebuild()
    expect((await search.requestRebuild()).id).toBe(operation.id)
    await search.processOnce()

    expect(client.calls.map((call) => call.name)).toEqual([
      'exists',
      'create',
      'settings',
      'enqueue',
      'wait',
      'exists',
      'swap',
      'delete',
    ])
    const added = client.calls.find((call) => call.name === 'enqueue')?.value as {
      indexUid: string
      documents: SearchDocument[]
    }
    expect(added.indexUid).toBe(`tasks_build_${operation.id}`)
    expect(added.documents).toMatchObject([
      // 任务文档 = 标题 + 描述
      { id: 'task_1', kind: 'task', title: 'First', content: 'First body', createdAt: 11 },
      // 任务 2 没有描述：不带 content
      { id: 'task_2', kind: 'task', title: 'Second', createdAt: 12 },
      // 事件文档带上所属任务标题
      { id: 'event_1', kind: 'event', title: 'First', content: 'Event one', createdAt: 21 },
    ])
    expect(await target.database.orm.select().from(searchOutbox)).toHaveLength(1)
    expect(await target.database.orm.select().from(searchRebuilds)).toMatchObject([
      {
        id: operation.id,
        status: 'succeeded',
        phase: 'switch',
        totalTasks: 2,
        processedTasks: 2,
        indexedDocuments: 3,
        finishedAt: 100,
      },
    ])
  })

  it('keeps the active index and marks the operation failed when bulk indexing fails', async () => {
    const target = await database()
    const client = new FakeSearchClient()
    client.failAdd = true
    client.addError = new MeilisearchError('request_timeout', 'sensitive upstream detail')
    const search = service(target, client)
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await search.requestRebuild()
    await search.processOnce()

    expect(client.calls.some((call) => call.name === 'swap')).toBe(false)
    expect(client.calls).toContainEqual({ name: 'delete', value: 'tasks_build_1' })
    expect(await target.database.orm.select().from(searchRebuilds)).toMatchObject([
      { status: 'failed', lastError: 'request_timeout', finishedAt: 100 },
    ])
    expect(log).toHaveBeenCalledWith('[search] rebuild failed', {
      operationId: 1,
      phase: 'bulk',
      code: 'request_timeout',
    })
    expect(log.mock.calls.flat().join(' ')).not.toContain('sensitive upstream detail')
  })

  it('does not swap and cleans the build index when an enqueued task fails', async () => {
    const target = await database()
    const client = new FakeSearchClient()
    client.failWait = true
    client.addError = new MeilisearchError('invalid_document', 'rejected document', true)
    const search = service(target, client)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await search.requestRebuild()
    await search.processOnce()

    expect(client.calls.some((call) => call.name === 'enqueue')).toBe(true)
    expect(client.calls.some((call) => call.name === 'wait')).toBe(true)
    expect(client.calls.some((call) => call.name === 'swap')).toBe(false)
    expect(client.calls).toContainEqual({ name: 'delete', value: 'tasks_build_1' })
    expect(await target.database.orm.select().from(searchRebuilds)).toMatchObject([
      { status: 'failed', lastError: 'invalid_document', finishedAt: 100 },
    ])
  })

  it('cleans build indexes left by earlier rebuild operations before starting', async () => {
    const target = await database()
    await target.database.orm.insert(searchRebuilds).values({
      status: 'failed',
      indexName: 'tasks',
      totalTasks: 2,
      processedTasks: 1,
      indexedDocuments: 1,
      createdAt: 1,
      updatedAt: 1,
      finishedAt: 1,
      lastError: 'rebuild_failed',
    })
    const client = new FakeSearchClient()
    client.existingIndexes.add('tasks_build_1')
    const search = service(target, client)

    const operation = await search.requestRebuild()
    await search.processOnce()

    expect(operation.id).toBe(2)
    expect(client.calls).toContainEqual({ name: 'delete', value: 'tasks_build_1' })
  })

  it('records the configured index name and drives each rebuild from its own operation row', async () => {
    const target = await database()
    // 历史操作行记着旧索引名；当前配置已换成 tasks_staging。
    await target.database.orm.insert(searchRebuilds).values({
      status: 'failed',
      indexName: 'tasks',
      totalTasks: 2,
      processedTasks: 1,
      indexedDocuments: 1,
      createdAt: 1,
      updatedAt: 1,
      finishedAt: 1,
      lastError: 'rebuild_failed',
    })
    const client = new FakeSearchClient()
    client.existingIndexes.add('tasks_build_1')
    const search = service(target, client, 'tasks_staging')

    const operation = await search.requestRebuild()
    expect(operation.indexName).toBe('tasks_staging')
    await search.processOnce()

    // 旧名下的构建索引按历史操作行清理，当前重建全程用新名。
    expect(client.calls).toContainEqual({ name: 'delete', value: 'tasks_build_1' })
    const enqueued = client.calls.find((call) => call.name === 'enqueue')?.value as {
      indexUid: string
    }
    expect(enqueued.indexUid).toBe(`tasks_staging_build_${operation.id}`)
    expect(client.calls).toContainEqual({
      name: 'swap',
      value: ['tasks_staging', `tasks_staging_build_${operation.id}`],
    })
  })

  it('does not mark the active index when the finished rebuild belongs to another index', async () => {
    const target = await database()
    // 队列里是一条换名前的旧操作（indexName=tasks），当前配置是 tasks_staging。
    await target.database.orm.insert(searchRebuilds).values({
      status: 'queued',
      indexName: 'tasks',
      createdAt: 1,
      updatedAt: 1,
    })
    const client = new FakeSearchClient()
    const search = service(target, client, 'tasks_staging')

    await search.processOnce()

    // 新索引并不存在 ⇒ 搜索必须报 SearchUnavailable，而不是打到不存在的索引。
    await expect(
      search.search({ query: 'x', offset: 0, highlightStart: '<em>', highlightEnd: '</em>' }),
    ).rejects.toThrow('SearchUnavailable')
  })

  it('surfaces live bulk progress from the build index while running', async () => {
    const target = await database()
    const [operation] = await target.database.orm
      .insert(searchRebuilds)
      .values({
        status: 'running',
        phase: 'bulk',
        indexName: 'tasks',
        totalTasks: 1,
        processedTasks: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .returning()
    const client = new FakeSearchClient()
    client.bulkProgressValue = {
      completedDocuments: 30,
      totalDocuments: 100,
      percentage: 30,
      step: '写入文档',
    }
    const search = service(target, client)

    const result = await search.status()

    expect(result.rebuildProgress).toEqual({
      completedDocuments: 30,
      totalDocuments: 100,
      percentage: 30,
      step: '写入文档',
    })
    expect(client.calls).toContainEqual({ name: 'progress', value: `tasks_build_${operation.id}` })
  })

  it('keeps bulk progress monotonic when the submitted total grows', async () => {
    const target = await database()
    await target.database.orm.insert(searchRebuilds).values({
      status: 'running',
      phase: 'bulk',
      indexName: 'tasks',
      totalTasks: 1,
      processedTasks: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    const client = new FakeSearchClient()
    const search = service(target, client)
    const samples = [
      { completedDocuments: 1_000, totalDocuments: 5_000, percentage: 20, step: null },
      { completedDocuments: 1_000, totalDocuments: 50_000, percentage: 2, step: null },
      { completedDocuments: 10_000, totalDocuments: 50_000, percentage: 20, step: '写入文档' },
      { completedDocuments: 40_000, totalDocuments: 50_000, percentage: 80, step: '写入文档' },
    ]
    const percentages: number[] = []
    for (const sample of samples) {
      client.bulkProgressValue = sample
      const status = await search.status()
      percentages.push(status.rebuildProgress?.percentage ?? -1)
    }

    expect(percentages).toEqual([20, 20, 20, 80])
  })

  it('reports no bulk progress and keeps status healthy when Meilisearch progress is unavailable', async () => {
    const target = await database()
    await target.database.orm.insert(searchRebuilds).values({
      status: 'running',
      phase: 'bulk',
      indexName: 'tasks',
      totalTasks: 1,
      processedTasks: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    const client = new FakeSearchClient()
    client.failBulkProgress = true
    const search = service(target, client)

    const result = await search.status()

    expect(result.rebuildProgress).toBeNull()
    expect(result.rebuild?.phase).toBe('bulk')
  })
  it('indexes readable Markdown attachments and skips unreadable or non-Markdown files', async () => {
    const target = await database()
    const [note] = await target.database.orm
      .insert(attachments)
      .values({
        taskId: 1,
        createdByUserId: null,
        filename: 'note.md',
        extension: 'md',
        sizeBytes: 12,
        createdAt: 31,
      })
      .returning()
    const [image] = await target.database.orm
      .insert(attachments)
      .values({
        taskId: 1,
        createdByUserId: null,
        filename: 'shot.png',
        extension: 'png',
        sizeBytes: 3,
        createdAt: 32,
      })
      .returning()
    const [missing] = await target.database.orm
      .insert(attachments)
      .values({
        taskId: 2,
        createdByUserId: null,
        filename: 'missing.md',
        extension: 'md',
        sizeBytes: 10,
        createdAt: 33,
      })
      .returning()
    if (!note || !image || !missing) throw new Error('attachment insert failed')
    const notePath = attachmentFilePath(attachmentRoot(), note)
    mkdirSync(dirname(notePath), { recursive: true })
    writeFileSync(notePath, '# 搜索标题\n\n附件正文')
    const imagePath = attachmentFilePath(attachmentRoot(), image)
    mkdirSync(dirname(imagePath), { recursive: true })
    writeFileSync(imagePath, Buffer.from([1, 2, 3]))
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const client = new FakeSearchClient()
    const search = service(target, client)
    await search.requestRebuild()
    await search.processOnce()

    const documents = client.calls
      .filter((call) => call.name === 'enqueue')
      .flatMap((call) => (call.value as { documents: SearchDocument[] }).documents)
    expect(documents).toContainEqual({
      id: `attachment_${note.id}`,
      taskId: 1,
      teamId: 1,
      repoId: 1,
      createdAt: 31,
      kind: 'attachment',
      // 附件文档也带上所属任务标题
      title: 'First',
      content: '# 搜索标题\n\n附件正文',
    })
    expect(documents.some((document) => document.id === `attachment_${image.id}`)).toBe(false)
    expect(documents.some((document) => document.id === `attachment_${missing.id}`)).toBe(false)
    expect(log).toHaveBeenCalledWith(
      '[search] attachment text unreadable',
      expect.objectContaining({ attachmentId: missing.id, filename: 'missing.md', code: 'ENOENT' }),
    )
    // 任务 1 文档 + 任务 2 文档 + 事件文档 + 附件文档
    expect(await target.database.orm.select().from(searchRebuilds)).toMatchObject([
      { indexedDocuments: 4 },
    ])
  })

  it('keeps consuming the outbox after a hung worker tick times out', async () => {
    const target = await database()
    const client = new FakeSearchClient()
    client.hangFirstAdd = true
    const search = new SearchService(target.database.orm, {
      url: 'http://example.test',
      apiKey: 'key',
      indexName: 'tasks',
      attachmentDir: attachmentRoot(),
      syncIntervalMs: 60_000,
      requestTimeoutMs: 1_000,
      taskTimeoutMs: 1_000,
      tickTimeoutMs: 200,
      client,
      now: () => 100,
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // 先放工作项再 start：让 start 踢出的那一轮成为「卡住的那一轮」。
    // 反过来（先 start 再插入、再直接 processOnce）会和后台 tick 抢同一条工作项：
    // 单连接下数据库操作变慢，后台 tick 可能先取走工作项并卡住，直接调用的那一轮反而成功删掉它，
    // 断言就随调度翻掉。这里让整个过程只有一轮在跑。
    await target.database.orm.insert(searchOutbox).values({
      kind: 'event',
      sourceId: 1,
      availableAt: 1,
      createdAt: 1,
    })
    await search.start()

    // worker 卡在 addDocuments，看门狗超时后让出 tick（工作项仍在 outbox）
    await vi.waitFor(
      async () => {
        expect(log).toHaveBeenCalledWith(
          '[search] tick timed out',
          expect.objectContaining({ phase: 'worker' }),
        )
      },
      { timeout: 3_000, interval: 25 },
    )
    expect(await target.database.orm.select().from(searchOutbox)).toHaveLength(1)

    // 第二次：不再卡住，能正常消费并清掉工作项
    await search.processOnce()
    expect(await target.database.orm.select().from(searchOutbox)).toHaveLength(0)
    await search.stop()
  })

  it('keeps consuming across ticks after a hung worker tick (timer path)', async () => {
    const target = await database()
    const client = new FakeSearchClient()
    client.hangFirstAdd = true
    const search = new SearchService(target.database.orm, {
      url: 'http://example.test',
      apiKey: 'key',
      indexName: 'tasks',
      attachmentDir: attachmentRoot(),
      syncIntervalMs: 10,
      requestTimeoutMs: 1_000,
      taskTimeoutMs: 1_000,
      tickTimeoutMs: 200,
      client,
      now: () => Date.now(),
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // 同上前缀：工作项先于 start 落库，第一轮 tick 才会稳定地卡在 addDocuments。
    await target.database.orm.insert(searchOutbox).values({
      kind: 'event',
      sourceId: 1,
      availableAt: 1,
      createdAt: 1,
    })
    await search.start()

    // 第一次 tick 会卡在 addDocuments，看门狗超时后必须让后续 tick 继续消费
    await vi.waitFor(
      async () => {
        expect(await target.database.orm.select().from(searchOutbox)).toHaveLength(0)
      },
      { timeout: 3_000, interval: 25 },
    )
    expect(log).toHaveBeenCalledWith(
      '[search] tick timed out',
      expect.objectContaining({ phase: 'worker' }),
    )
    await search.stop()
  })

  it('keeps consuming across ticks when ensureIndexSchema hangs', async () => {
    const target = await database()
    const client = new FakeSearchClient()
    let indexName = 'tasks'
    const search = new SearchService(target.database.orm, {
      url: 'http://example.test',
      apiKey: 'key',
      indexName: 'tasks',
      attachmentDir: attachmentRoot(),
      syncIntervalMs: 10,
      requestTimeoutMs: 1_000,
      taskTimeoutMs: 1_000,
      tickTimeoutMs: 200,
      client,
      configSource: async () => ({ url: 'http://example.test', apiKey: 'key', indexName }),
      now: () => Date.now(),
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await search.start()
    client.hangFirstSettings = true
    // 换索引名触发配置变更：schemaChecked 重置，下一次 tick 会重新跑 ensureIndexSchema
    indexName = 'tasks2'
    await search.reloadConfig()
    await target.database.orm.insert(searchOutbox).values({
      kind: 'event',
      sourceId: 1,
      availableAt: 1,
      createdAt: 1,
    })

    await vi.waitFor(
      async () => {
        expect(await target.database.orm.select().from(searchOutbox)).toHaveLength(0)
      },
      { timeout: 3_000, interval: 25 },
    )
    expect(log).toHaveBeenCalledWith(
      '[search] tick timed out',
      expect.objectContaining({ phase: 'ensureIndexSchema' }),
    )
    await search.stop()
  })

  it('chunks rebuild documents by accumulated content bytes as well as document count', () => {
    const documents: SearchDocument[] = Array.from({ length: 4 }, (_, index) => ({
      id: `attachment_${index}`,
      taskId: 1,
      teamId: 1,
      repoId: 1,
      title: '',
      createdAt: 1,
      kind: 'attachment',
      content: 'a'.repeat(100),
    }))
    expect(chunkSearchDocuments(documents, 1_000).map((chunk) => chunk.length)).toEqual([2, 2])
    expect(chunkSearchDocuments(documents, 10_000).map((chunk) => chunk.length)).toEqual([4])
    expect(chunkSearchDocuments([], 1_000)).toEqual([])
  })

  it('resolves rebuild batch limits from the Meilisearch memory budget boundary', () => {
    expect(resolveRebuildBatchLimits(undefined)).toEqual(DEFAULT_REBUILD_BATCH_LIMITS)
    expect(resolveRebuildBatchLimits(Number(''))).toEqual(DEFAULT_REBUILD_BATCH_LIMITS)
    expect(resolveRebuildBatchLimits(Number('abc'))).toEqual(DEFAULT_REBUILD_BATCH_LIMITS)
    expect(resolveRebuildBatchLimits(4_095)).toEqual({
      maxBytes: 16 * 1024 * 1024,
      maxDocuments: 1_000,
    })
    expect(resolveRebuildBatchLimits(4_096)).toEqual({
      maxBytes: 64 * 1024 * 1024,
      maxDocuments: 4_096,
    })
    expect(resolveRebuildBatchLimits(8_192)).toEqual({
      maxBytes: 64 * 1024 * 1024,
      maxDocuments: 4_096,
    })
  })

  it('keeps the historical 1000-document batch cap when no limits are passed', () => {
    const documents: SearchDocument[] = Array.from({ length: 2_500 }, (_, index) => ({
      id: `task_${index}`,
      taskId: index,
      teamId: 1,
      repoId: 1,
      createdAt: index,
      kind: 'task',
      title: 't',
    }))
    expect(chunkSearchDocuments(documents).map((chunk) => chunk.length)).toEqual([
      1_000, 1_000, 500,
    ])
    expect(
      chunkSearchDocuments(documents, 64 * 1024 * 1024, 4_096).map((chunk) => chunk.length),
    ).toEqual([2_500])
  })

  it('limits in-flight rebuild batches so Meilisearch cannot merge all documents into one batch', async () => {
    const calls: string[] = []
    let nextUid = 0
    const client = {
      async enqueueDocuments(_indexUid: string, _documents: SearchDocument[]) {
        const uid = ++nextUid
        calls.push(`enqueue:${uid}`)
        return uid
      },
      async waitTasks(taskUids: number[]) {
        calls.push(`wait:${taskUids.join(',')}`)
      },
    }
    const chunks: SearchDocument[][] = Array.from({ length: 5 }, (_, index) => [
      {
        id: `task_${index}`,
        taskId: index,
        teamId: 1,
        repoId: 1,
        createdAt: index,
        kind: 'task',
        title: `title-${index}`,
      },
    ])
    await indexRebuildDocuments(client, 'tasks_build', chunks, 2)
    expect(calls).toEqual([
      'enqueue:1',
      'enqueue:2',
      'wait:1',
      'enqueue:3',
      'wait:2',
      'enqueue:4',
      'wait:3',
      'enqueue:5',
      'wait:4',
      'wait:5',
    ])
  })
})

describe('search scheduler invariants', () => {
  function scheduler(target: OpenTestDatabase, client: FakeSearchClient) {
    return new SearchService(target.database.orm, {
      url: 'http://example.test',
      apiKey: 'key',
      indexName: 'tasks',
      attachmentDir: attachmentRoot(),
      syncIntervalMs: 10,
      idleMaxIntervalMs: 10,
      requestTimeoutMs: 1_000,
      taskTimeoutMs: 1_000,
      client,
      now: () => Date.now(),
    })
  }

  it('keeps scheduling after processOnce rejects (I1)', async () => {
    const target = await database()
    const search = scheduler(target, new FakeSearchClient())
    const work = vi.spyOn(search as unknown as { processOnce(): Promise<boolean> }, 'processOnce')
    work.mockRejectedValueOnce(new Error('boom'))
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await search.start()
    await vi.waitFor(() => expect(work.mock.calls.length).toBeGreaterThanOrEqual(2), {
      timeout: 2_000,
      interval: 10,
    })
    await search.stop()
  })

  it('never runs two ticks at once and does not lose a kick during a running tick (I2)', async () => {
    const target = await database()
    const search = scheduler(target, new FakeSearchClient())
    let concurrent = 0
    let maxConcurrent = 0
    const work = vi.spyOn(search as unknown as { processOnce(): Promise<boolean> }, 'processOnce')
    work.mockImplementation(async () => {
      concurrent += 1
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      await new Promise((resolve) => setTimeout(resolve, 30))
      concurrent -= 1
      return false
    })

    await search.start()
    await vi.waitFor(() => expect(work.mock.calls.length).toBe(1))
    const kick = (search as unknown as { kick(): void }).kick.bind(search)
    kick()
    kick()
    kick()

    await vi.waitFor(() => expect(work.mock.calls.length).toBeGreaterThanOrEqual(2), {
      timeout: 2_000,
      interval: 10,
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(maxConcurrent).toBe(1)
    await search.stop()
  })

  it('stops scheduling after stop() (I3)', async () => {
    const target = await database()
    const search = scheduler(target, new FakeSearchClient())
    const work = vi.spyOn(search as unknown as { processOnce(): Promise<boolean> }, 'processOnce')

    await search.start()
    await vi.waitFor(() => expect(work.mock.calls.length).toBeGreaterThanOrEqual(1))
    await search.stop()
    const callsAfterStop = work.mock.calls.length
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(work.mock.calls.length).toBe(callsAfterStop)
  })
})
