import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { SearchService } from '../../src/search/search-service.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const databases: OpenTestDatabase[] = []
const servers: Server[] = []

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.cleanup()
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  )
})

/** 记录收到的索引路径，并按 Meilisearch 的最小响应形状作答。 */
async function fakeMeilisearch(): Promise<{ url: string; paths: string[] }> {
  const paths: string[] = []
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://127.0.0.1')
    paths.push(pathname)
    response.setHeader('content-type', 'application/json')
    if (pathname === '/version') {
      response.end(JSON.stringify({ pkgVersion: '1.0.0' }))
      return
    }
    if (pathname.endsWith('/stats')) {
      response.end(JSON.stringify({ numberOfDocuments: 3 }))
      return
    }
    if (/^\/indexes\/[^/]+$/.test(pathname)) {
      response.end(JSON.stringify({ uid: pathname.split('/')[2] }))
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

describe('search runtime configuration reload', () => {
  it('applies a changed index name without restarting the Server', async () => {
    const target = await openTestDatabase('search_reload')
    databases.push(target)
    const meilisearch = await fakeMeilisearch()

    let settings = {
      url: meilisearch.url,
      apiKey: 'test-key',
      indexName: 'tasks',
    }
    const service = new SearchService(target.database.orm, {
      configSource: async () => settings,
      syncIntervalMs: 60_000,
      requestTimeoutMs: 1_000,
      taskTimeoutMs: 1_000,
    })

    await service.reloadConfig()
    expect(service.configured).toBe(true)
    const before = await service.status()
    expect(before.meilisearch).toMatchObject({
      available: true,
      indexName: 'tasks',
      configError: null,
    })
    expect(meilisearch.paths).toContain('/indexes/tasks')

    // 模拟 APP 改配置：只有配置来源变了，服务对象本身不重建。
    settings = { ...settings, indexName: 'tasks_staging' }
    const switchedAt = meilisearch.paths.length
    await service.reloadConfig()
    const after = await service.status()
    expect(after.meilisearch.indexName).toBe('tasks_staging')
    // 切换之后只访问新索引，旧索引一次都不再碰。
    const afterSwitch = meilisearch.paths.slice(switchedAt)
    expect(afterSwitch).toContain('/indexes/tasks_staging')
    expect(afterSwitch.filter((path) => path.startsWith('/indexes/tasks/'))).toEqual([])
  })

  it('reports an illegal index name as an explicit config error instead of writing elsewhere', async () => {
    const target = await openTestDatabase('search_reload_bad')
    databases.push(target)
    const meilisearch = await fakeMeilisearch()
    const service = new SearchService(target.database.orm, {
      configSource: async () => ({
        url: meilisearch.url,
        apiKey: 'test-key',
        indexName: 'tasks/staging',
      }),
      syncIntervalMs: 60_000,
      requestTimeoutMs: 1_000,
      taskTimeoutMs: 1_000,
    })

    await service.reloadConfig()
    expect(service.configured).toBe(false)
    const status = await service.status()
    expect(status.state).toBe('unavailable')
    expect(status.meilisearch).toMatchObject({ available: false, configError: 'invalid' })
    expect(meilisearch.paths).toEqual([])
  })

  it('distinguishes missing credentials from an illegal index name', async () => {
    const target = await openTestDatabase('search_reload_missing')
    databases.push(target)
    const service = new SearchService(target.database.orm, {
      configSource: async () => ({ url: '', apiKey: '', indexName: 'tasks' }),
      syncIntervalMs: 60_000,
      requestTimeoutMs: 1_000,
      taskTimeoutMs: 1_000,
    })

    await service.reloadConfig()
    const status = await service.status()
    expect(status.meilisearch).toMatchObject({ available: false, configError: 'missing' })
  })
})
