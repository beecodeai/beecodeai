import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { repos, searchOutbox, taskEvents, tasks } from '../../src/db/schema.js'
import { SearchService } from '../../src/search/search-service.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const databases: OpenTestDatabase[] = []
const servers: Server[] = []
const attachmentDir = join(process.cwd(), '..', 'tmp', 'search-config-attachments')

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.cleanup()
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  )
})

/** 记录收到的索引路径，并按 Meilisearch 的最小响应形状作答（含索引与写入任务）。 */
async function fakeMeilisearch(): Promise<{ url: string; paths: string[] }> {
  const paths: string[] = []
  const server = createServer((request, response) => {
    const parsed = new URL(request.url ?? '/', 'http://127.0.0.1')
    paths.push(parsed.pathname)
    response.setHeader('content-type', 'application/json')
    if (parsed.pathname === '/tasks') {
      const uids = (parsed.searchParams.get('uids') ?? '1').split(',')
      response.end(
        JSON.stringify({
          results: uids.map((uid) => ({ uid: Number(uid), status: 'succeeded' })),
        }),
      )
      return
    }
    if (parsed.pathname.endsWith('/documents')) {
      response.end(JSON.stringify({ taskUid: 1 }))
      return
    }
    if (parsed.pathname.endsWith('/search')) {
      response.end(JSON.stringify({ hits: [], estimatedTotalHits: 0 }))
      return
    }
    if (parsed.pathname === '/version') {
      response.end(JSON.stringify({ pkgVersion: '1.0.0' }))
      return
    }
    if (parsed.pathname.endsWith('/stats')) {
      response.end(JSON.stringify({ numberOfDocuments: 3 }))
      return
    }
    if (/^\/indexes\/[^/]+$/.test(parsed.pathname)) {
      response.end(JSON.stringify({ uid: parsed.pathname.split('/')[2] }))
      return
    }
    response.statusCode = 404
    response.end(JSON.stringify({ code: 'not_found', message: 'missing' }))
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  return { url: `http://127.0.0.1:${address.port}`, paths }
}

function service(
  target: OpenTestDatabase,
  settings: { url: string; apiKey: string; indexName: string },
  syncIntervalMs = 60_000,
) {
  return new SearchService(target.database.orm, {
    attachmentDir,
    configSource: async () => settings,
    syncIntervalMs,
    requestTimeoutMs: 1_000,
    taskTimeoutMs: 1_000,
  })
}

describe('search runtime configuration reload', () => {
  it('applies a changed index name without restarting the Server', async () => {
    const target = await openTestDatabase('search_reload')
    databases.push(target)
    const meilisearch = await fakeMeilisearch()

    const settings = {
      url: meilisearch.url,
      apiKey: 'test-key',
      indexName: 'tasks',
    }
    const search = service(target, settings)

    await search.reloadConfig()
    expect(search.configured).toBe(true)
    const before = await search.status()
    expect(before.meilisearch).toMatchObject({
      available: true,
      indexName: 'tasks',
      configError: null,
    })
    expect(meilisearch.paths).toContain('/indexes/tasks')

    // 模拟 APP 改配置：只有配置来源变了，服务对象本身不重建。
    settings.indexName = 'tasks_staging'
    const switchedAt = meilisearch.paths.length
    await search.reloadConfig()
    const after = await search.status()
    expect(after.meilisearch.indexName).toBe('tasks_staging')
    // 切换之后只访问新索引，旧索引一次都不再碰。
    const afterSwitch = meilisearch.paths.slice(switchedAt)
    expect(afterSwitch).toContain('/indexes/tasks_staging')
    expect(afterSwitch.filter((path) => path.startsWith('/indexes/tasks/'))).toEqual([])
  })

  it('probes the new index and keeps consuming the outbox after a configured->configured change', async () => {
    const target = await openTestDatabase('search_reload_active')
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
      title: 'First',
      description: 'Body',
      status: 'open',
      createdAt: 11,
      updatedAt: 1,
    })
    await target.database.orm.insert(taskEvents).values({
      id: 1,
      taskId: 1,
      type: 'comment',
      authorType: 'user',
      createdAt: 21,
      content: 'Event one',
    })
    const meilisearch = await fakeMeilisearch()
    const settings = { url: meilisearch.url, apiKey: 'test-key', indexName: 'tasks' }
    const search = service(target, settings, 25)

    // outbox 先设为"未来可用"，避免启动时的后台消费把它带走（start 不阻塞、不 await 消费）。
    const [outbox] = await target.database.orm
      .insert(searchOutbox)
      .values({ kind: 'task', sourceId: 1, availableAt: Date.now() + 3_600_000, createdAt: 1 })
      .returning()

    // start() 建立 timer，且不被一次消费阻塞。
    await search.start()
    expect(search.configured).toBe(true)

    // 运行中改配置，然后**只调 reloadConfig()、不调 status()**。
    settings.indexName = 'tasks_staging'
    const switchedAt = meilisearch.paths.length
    await search.reloadConfig()

    // 新索引被探测：无需 status() 也能搜索。
    await expect(
      search.search({ query: 'x', offset: 0, highlightStart: '<em>', highlightEnd: '</em>' }),
    ).resolves.toMatchObject({ hits: [] })

    // 让 outbox 可用，等待后台消费完成；必须落到新索引。
    await target.database.orm
      .update(searchOutbox)
      .set({ availableAt: 1 })
      .where(eq(searchOutbox.id, outbox?.id ?? 0))
    await vi.waitFor(
      async () => {
        expect(await target.database.orm.select().from(searchOutbox)).toHaveLength(0)
      },
      { timeout: 2_000, interval: 20 },
    )
    expect(meilisearch.paths.slice(switchedAt)).toContain('/indexes/tasks_staging/documents')

    await search.stop()
  })

  it('reports an illegal index name as an explicit config error instead of writing elsewhere', async () => {
    const target = await openTestDatabase('search_reload_bad')
    databases.push(target)
    const meilisearch = await fakeMeilisearch()
    const search = service(target, {
      url: meilisearch.url,
      apiKey: 'test-key',
      indexName: 'tasks/staging',
    })

    await search.reloadConfig()
    expect(search.configured).toBe(false)
    const status = await search.status()
    expect(status.state).toBe('unavailable')
    expect(status.meilisearch).toMatchObject({ available: false, configError: 'invalid' })
    expect(meilisearch.paths).toEqual([])
  })

  it('distinguishes missing credentials from an illegal index name', async () => {
    const target = await openTestDatabase('search_reload_missing')
    databases.push(target)
    const search = new SearchService(target.database.orm, {
      attachmentDir,
      configSource: async () => ({ url: '', apiKey: '', indexName: 'tasks' }),
      syncIntervalMs: 60_000,
      requestTimeoutMs: 1_000,
      taskTimeoutMs: 1_000,
    })

    await search.reloadConfig()
    const status = await search.status()
    expect(status.meilisearch).toMatchObject({ available: false, configError: 'missing' })
  })
})
