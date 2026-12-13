import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { MeilisearchClient } from '../../src/search/meilisearch-client.js'

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  )
})

async function fakeMeilisearch(
  handler: (request: Request) => Promise<Response> | Response,
): Promise<string> {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = Buffer.concat(chunks)
    const result = await handler(
      new Request(`http://127.0.0.1${request.url}`, {
        method: request.method,
        headers: request.headers as HeadersInit,
        ...(body.length > 0 ? { body } : {}),
      }),
    )
    response.statusCode = result.status
    for (const [name, value] of result.headers) response.setHeader(name, value)
    response.end(Buffer.from(await result.arrayBuffer()))
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  return `http://127.0.0.1:${address.port}`
}

describe('Meilisearch HTTP client', () => {
  it('sends the fixed search contract and returns formatted hits', async () => {
    let captured:
      | { authorization: string | null; connection: string | null; body: unknown }
      | undefined
    const url = await fakeMeilisearch(async (request) => {
      expect(new URL(request.url).pathname).toBe('/indexes/tasks/search')
      captured = {
        authorization: request.headers.get('authorization'),
        connection: request.headers.get('connection'),
        body: await request.json(),
      }
      return Response.json({
        hits: [
          {
            taskId: 3,
            repoId: 4,
            kind: 'event',
            _formatted: { content: '前文__START__命中__END__后文' },
          },
        ],
        offset: 10,
        limit: 10,
        estimatedTotalHits: 21,
      })
    })
    const client = new MeilisearchClient({ url, apiKey: 'test-key', timeoutMs: 1_000 })

    const result = await client.search({
      query: '中文',
      teamIds: [4, 8],
      createdAtFrom: 100,
      createdAtTo: 200,
      offset: 10,
      highlightStart: '__START__',
      highlightEnd: '__END__',
    })

    expect(captured).toEqual({
      authorization: 'Bearer test-key',
      connection: 'close',
      body: {
        q: '中文',
        filter: 'teamId IN [4, 8] AND createdAt >= 100 AND createdAt <= 200',
        offset: 10,
        limit: 10,
        matchingStrategy: 'all',
        sort: ['createdAt:desc'],
        attributesToRetrieve: ['id', 'taskId', 'teamId', 'repoId'],
        attributesToCrop: ['title:30', 'content:5'],
        attributesToHighlight: ['title', 'content'],
        cropMarker: '…',
        highlightPreTag: '__START__',
        highlightPostTag: '__END__',
      },
    })
    expect(result).toMatchObject({ estimatedTotalHits: 21, hits: [{ taskId: 3 }] })
  })

  it('配置 taskId 在前的可搜索字段与 createdAt 排序，并用批量 POST 写文档', async () => {
    const requests: Array<{ method: string; path: string; body: unknown }> = []
    const url = await fakeMeilisearch(async (request) => {
      const path = new URL(request.url).pathname
      requests.push({
        method: request.method,
        path,
        body: request.method === 'GET' ? null : await request.json().catch(() => null),
      })
      // 任务轮询走 /tasks?uids=...：直接返回成功，避免 runTask 等到超时。
      if (request.method === 'GET' && path === '/tasks') {
        const uids = (new URL(request.url).searchParams.get('uids') ?? '')
          .split(',')
          .filter(Boolean)
          .map(Number)
        return Response.json({ results: uids.map((uid) => ({ uid, status: 'succeeded' })) })
      }
      return Response.json({ taskUid: requests.length })
    })
    const client = new MeilisearchClient({ url, apiKey: 'test-key', timeoutMs: 1_000 })

    await client.updateSettings('tasks')

    const settings = requests.find((item) => item.path === '/indexes/tasks/settings')
    expect(settings?.method).toBe('PATCH')
    // taskId 排第一：查询数字任务 ID 时，ID 命中的排序先于标题/正文命中。
    expect(settings?.body).toMatchObject({
      searchableAttributes: ['taskId', 'title', 'content'],
      sortableAttributes: ['createdAt'],
    })
    expect(requests.some((item) => item.path.startsWith('/tasks'))).toBe(true)
  })

  it('waits for asynchronous document tasks to succeed', async () => {
    let polls = 0
    const url = await fakeMeilisearch(async (request) => {
      const pathname = new URL(request.url).pathname
      if (pathname === '/indexes/tasks/documents') {
        expect(request.method).toBe('POST')
        expect(await request.json()).toEqual([
          { id: 'task_1', taskId: 1, repoId: 2, createdAt: 1, kind: 'task', title: 'Task' },
        ])
        return Response.json({ taskUid: 17 }, { status: 202 })
      }
      if (pathname === '/tasks') {
        polls += 1
        return Response.json({
          results: [{ uid: 17, status: polls === 1 ? 'processing' : 'succeeded' }],
        })
      }
      return Response.json({ message: 'missing' }, { status: 404 })
    })
    const client = new MeilisearchClient({ url, apiKey: 'test-key', timeoutMs: 1_000 })

    await client.addDocuments('tasks', [
      { id: 'task_1', taskId: 1, repoId: 2, createdAt: 1, kind: 'task', title: 'Task' },
    ])

    expect(polls).toBe(2)
  })

  it('uses a separate deadline while waiting for an asynchronous task', async () => {
    const startedAt = Date.now()
    const url = await fakeMeilisearch((request) => {
      const pathname = new URL(request.url).pathname
      if (pathname === '/indexes/tasks/documents')
        return Response.json({ taskUid: 19 }, { status: 202 })
      if (pathname === '/tasks')
        return Response.json({
          results: [
            {
              uid: 19,
              status: Date.now() - startedAt < 300 ? 'processing' : 'succeeded',
            },
          ],
        })
      return Response.json({ message: 'missing' }, { status: 404 })
    })
    const client = new MeilisearchClient({
      url,
      apiKey: 'test-key',
      timeoutMs: 200,
      taskTimeoutMs: 1_000,
    })

    await expect(
      client.addDocuments('tasks', [
        { id: 'task_1', taskId: 1, repoId: 2, createdAt: 1, kind: 'task', title: 'Task' },
      ]),
    ).resolves.toBe(19)
  })

  it('waits for multiple task UIDs with one bounded task-list request', async () => {
    let capturedUrl: URL | undefined
    const url = await fakeMeilisearch((request) => {
      capturedUrl = new URL(request.url)
      return Response.json({
        results: [
          { uid: 21, status: 'succeeded' },
          { uid: 22, status: 'succeeded' },
        ],
      })
    })
    const client = new MeilisearchClient({ url, apiKey: 'test-key', timeoutMs: 1_000 })

    await client.waitTasks([21, 22, 21])

    expect(capturedUrl?.pathname).toBe('/tasks')
    expect(capturedUrl?.searchParams.get('uids')).toBe('21,22')
    expect(capturedUrl?.searchParams.get('limit')).toBe('2')
  })

  it('reports an explicit failed Meilisearch task', async () => {
    const url = await fakeMeilisearch((request) => {
      const pathname = new URL(request.url).pathname
      if (pathname === '/indexes/tasks/documents')
        return Response.json({ taskUid: 18 }, { status: 202 })
      if (pathname === '/tasks')
        return Response.json({
          results: [
            {
              uid: 18,
              status: 'failed',
              error: { code: 'invalid_document_id', message: 'bad document' },
            },
          ],
        })
      return Response.json({ message: 'missing' }, { status: 404 })
    })
    const client = new MeilisearchClient({ url, apiKey: 'test-key', timeoutMs: 1_000 })

    await expect(
      client.addDocuments('tasks', [
        { id: 'task_1', taskId: 1, repoId: 2, createdAt: 1, kind: 'task', title: 'Task' },
      ]),
    ).rejects.toMatchObject({ code: 'invalid_document_id', explicitTaskFailure: true })
  })
  it('routes search and status to the configured index name instead of the default', async () => {
    const paths: string[] = []
    const url = await fakeMeilisearch(async (request) => {
      const { pathname } = new URL(request.url)
      paths.push(pathname)
      if (pathname === '/version') return Response.json({ pkgVersion: '1.2.3' })
      if (pathname.endsWith('/stats')) return Response.json({ numberOfDocuments: 7 })
      if (pathname === '/indexes/tasks_staging') return Response.json({ uid: 'tasks_staging' })
      return Response.json({ hits: [], offset: 0, limit: 10, estimatedTotalHits: 0 })
    })
    const client = new MeilisearchClient({
      url,
      apiKey: 'test-key',
      indexName: 'tasks_staging',
      timeoutMs: 1_000,
    })

    await client.search({
      query: 'staging',
      offset: 0,
      highlightStart: '__START__',
      highlightEnd: '__END__',
    })
    const status = await client.status()

    expect(paths).toContain('/indexes/tasks_staging/search')
    expect(paths).toContain('/indexes/tasks_staging/stats')
    expect(paths).toContain('/indexes/tasks_staging')
    expect(paths.some((path) => path.includes('/indexes/tasks/'))).toBe(false)
    expect(client.indexName).toBe('tasks_staging')
    expect(status).toEqual({ version: '1.2.3', documentCount: 7, activeIndex: true })
  })

  it('computes bulk progress from all submitted tasks and the processing batch', async () => {
    const url = await fakeMeilisearch(async (request) => {
      const parsed = new URL(request.url)
      if (parsed.pathname === '/tasks') {
        expect(parsed.searchParams.get('indexUids')).toBe('tasks_build_3')
        return Response.json({
          results: [
            { uid: 10, type: 'indexCreation', status: 'succeeded' },
            {
              uid: 11,
              type: 'documentAdditionOrUpdate',
              status: 'succeeded',
              batchUid: 2,
              details: { receivedDocuments: 1_000, indexedDocuments: 1_000 },
            },
            {
              uid: 12,
              type: 'documentAdditionOrUpdate',
              status: 'processing',
              batchUid: 5,
              details: { receivedDocuments: 1_000, indexedDocuments: null },
            },
            {
              uid: 13,
              type: 'documentAdditionOrUpdate',
              status: 'enqueued',
              details: { receivedDocuments: 1_000, indexedDocuments: null },
            },
          ],
          next: null,
        })
      }
      if (parsed.pathname === '/batches/5') {
        return Response.json({
          progress: {
            steps: [
              { currentStep: 'processing tasks', finished: 0, total: 2 },
              { currentStep: 'document', finished: 200, total: 1_000 },
            ],
            percentage: 50,
          },
          details: { receivedDocuments: 1_000, indexedDocuments: null },
        })
      }
      throw new Error(`unexpected request ${parsed.pathname}`)
    })
    const client = new MeilisearchClient({ url, apiKey: 'test-key', timeoutMs: 1_000 })

    await expect(client.bulkProgress('tasks_build_3')).resolves.toEqual({
      completedDocuments: 1_500,
      totalDocuments: 3_000,
      percentage: 50,
      step: '写入文档',
    })
  })

  it('never reports 100% while a task is still unfinished', async () => {
    const url = await fakeMeilisearch(async (request) => {
      const parsed = new URL(request.url)
      if (parsed.pathname === '/tasks')
        return Response.json({
          results: [
            {
              uid: 1,
              type: 'documentAdditionOrUpdate',
              status: 'processing',
              batchUid: 7,
              details: { receivedDocuments: 1_000, indexedDocuments: null },
            },
          ],
          next: null,
        })
      return Response.json({
        progress: { percentage: 100 },
        details: { receivedDocuments: 1_000, indexedDocuments: null },
      })
    })
    const client = new MeilisearchClient({ url, apiKey: 'test-key', timeoutMs: 1_000 })

    await expect(client.bulkProgress('tasks_build_4')).resolves.toMatchObject({ percentage: 99 })
  })

  it('returns null bulk progress when no documents were submitted', async () => {
    const url = await fakeMeilisearch(async () => Response.json({ results: [], next: null }))
    const client = new MeilisearchClient({ url, apiKey: 'test-key', timeoutMs: 1_000 })

    await expect(client.bulkProgress('tasks_build_9')).resolves.toBeNull()
  })
})
