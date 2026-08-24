import { createServer } from 'node:http'
import { join } from 'node:path'
import { and, eq, ne, sql } from 'drizzle-orm'
import { buildApp } from '../src/app-builder.js'
import { openDatabase } from '../src/db/database.js'
import { repos, searchOutbox, taskEvents, tasks } from '../src/db/schema.js'
import { createServerDependencies } from '../src/dependencies.js'
import { toNodeHandler } from '../src/http-bridge.js'
import { createRouter } from '../src/router-setup.js'
import { MeilisearchClient } from '../src/search/meilisearch-client.js'
import { SearchService } from '../src/search/search-service.js'
import { SearchOutboxWorker } from '../src/search/search-worker.js'

type SearchResponse = {
  items: Array<{
    task: { id: number; repoId: number }
    match: { parts: Array<{ text: string; highlighted: boolean }> }
  }>
  nextOffset: number | null
}

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}

function percentile(values: number[], fraction: number): number {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.ceil(sorted.length * fraction) - 1] ?? 0
}

async function main(): Promise<void> {
  const meilisearchUrl = required('BEECODEAI_SERVER_MEILISEARCH_URL')
  const meilisearchApiKey = required('BEECODEAI_SERVER_MEILISEARCH_API_KEY')
  const queries = (process.env.SEARCH_ACCEPT_QUERIES ?? '人,中文,Meilisearhc')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
  const repetitions = Number(process.env.SEARCH_ACCEPT_REPETITIONS ?? 50)
  const p95LimitMs = Number(process.env.SEARCH_ACCEPT_P95_LIMIT_MS ?? 50)
  if (!Number.isSafeInteger(repetitions) || repetitions < 1) throw new Error('Invalid repetitions')
  if (!Number.isFinite(p95LimitMs) || p95LimitMs <= 0) throw new Error('Invalid P95 limit')

  const database = await openDatabase()
  const search = new SearchService(database.orm, {
    url: meilisearchUrl,
    apiKey: meilisearchApiKey,
    syncIntervalMs: 60_000,
    requestTimeoutMs: 5_000,
    taskTimeoutMs: 300_000,
  })
  const attachmentDir = join(process.cwd(), '..', 'tmp', 'search-acceptance-attachments')
  const deps = createServerDependencies(database, {
    publicUrl: 'http://127.0.0.1',
    attachmentDir,
    search,
  })
  const server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  try {
    const operation = await search.requestRebuild()
    await search.processOnce()
    const status = await search.status()
    if (status.rebuild?.id !== operation.id || status.rebuild.status !== 'succeeded')
      throw new Error('Search rebuild did not succeed')

    const expected = await database.orm.execute<{ count: number }>(sql`
      WITH eligible_events AS (
        SELECT content, row_number() OVER (PARTITION BY ${taskEvents.taskId} ORDER BY ${taskEvents.id}) ordinal
        FROM ${taskEvents}
        INNER JOIN ${tasks} ON ${tasks.id} = ${taskEvents.taskId}
        INNER JOIN "repos" ON "repos".id = ${tasks.repoId}
        WHERE "repos"."repoType" <> 'systemTest'
      )
      SELECT (
        (SELECT count(*) FROM ${tasks} INNER JOIN "repos" ON "repos".id = ${tasks.repoId} WHERE "repos"."repoType" <> 'systemTest')
        + (SELECT count(*) FROM eligible_events WHERE ordinal <= 1000 AND length(trim(content)) > 0)
      )::integer count
    `)
    const expectedDocuments = expected.rows[0]?.count ?? 0
    if (status.meilisearch.documentCount !== expectedDocuments)
      throw new Error('Meilisearch document count does not match PostgreSQL projection')

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string')
      throw new Error('Search acceptance server missing port')
    const endpoint = `http://127.0.0.1:${address.port}/api/task/search`
    const request = async (query: string, repoIds?: number[]): Promise<SearchResponse> => {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, ...(repoIds ? { repoIds } : {}) }),
      })
      if (!response.ok) throw new Error(`Search HTTP failed (${response.status})`)
      return (await response.json()) as SearchResponse
    }

    const queryMetrics: Array<{ queryLength: number; hits: number; p95Ms: number }> = []
    for (const query of queries) {
      const first = await request(query)
      if (first.items.length === 0)
        throw new Error(`Acceptance query length ${query.length} missed`)
      if (new Set(first.items.map((item) => item.task.id)).size !== first.items.length)
        throw new Error('Search returned duplicate Tasks')
      if (
        !first.items.every((item) =>
          item.match.parts.every(
            (part) => typeof part.text === 'string' && typeof part.highlighted === 'boolean',
          ),
        )
      )
        throw new Error('Search highlight parts are invalid')
      const scoped = await request(query, [first.items[0]?.task.repoId ?? 0])
      if (!scoped.items.every((item) => item.task.repoId === first.items[0]?.task.repoId))
        throw new Error('Repo filter leaked results')
      const durations: number[] = []
      for (let index = 0; index < repetitions; index += 1) {
        const started = performance.now()
        await request(query)
        durations.push(performance.now() - started)
      }
      const p95Ms = percentile(durations, 0.95)
      if (p95Ms > p95LimitMs) throw new Error(`Search P95 exceeded ${p95LimitMs}ms`)
      queryMetrics.push({ queryLength: [...query].length, hits: first.items.length, p95Ms })
    }

    const boundary = await database.orm.execute<{ insideId: number; outsideId: number }>(sql`
      SELECT
        max(id) FILTER (WHERE ordinal = 1000)::integer AS "insideId",
        max(id) FILTER (WHERE ordinal = 1001)::integer AS "outsideId"
      FROM (
        SELECT ${taskEvents.id} id,
          row_number() OVER (PARTITION BY ${taskEvents.taskId} ORDER BY ${taskEvents.id}) ordinal
        FROM ${taskEvents}
        INNER JOIN ${tasks} ON ${tasks.id} = ${taskEvents.taskId}
      ) ranked
      WHERE ordinal IN (1000, 1001)
    `)
    const boundaryRow = boundary.rows[0]
    if (!boundaryRow?.insideId || !boundaryRow.outsideId)
      throw new Error('Production backup has no 1,001-Event Task for boundary acceptance')
    await database.orm
      .update(taskEvents)
      .set({ content: 'task543boundaryinside' })
      .where(eq(taskEvents.id, boundaryRow.insideId))
    await database.orm
      .update(taskEvents)
      .set({ content: 'task543boundaryoutside' })
      .where(eq(taskEvents.id, boundaryRow.outsideId))
    await search.requestRebuild()
    await search.processOnce()
    if ((await request('task543boundaryinside')).items.length === 0)
      throw new Error('1,000th Event was not indexed')
    if ((await request('task543boundaryoutside')).items.length !== 0)
      throw new Error('1,001st Event was indexed')

    const [source] = await database.orm
      .select({ id: tasks.id, repoId: tasks.repoId })
      .from(tasks)
      .innerJoin(repos, eq(repos.id, tasks.repoId))
      .where(ne(repos.repoType, 'systemTest'))
      .limit(1)
    if (!source) throw new Error('Production backup has no Task')
    const now = Date.now()
    await database.orm.insert(searchOutbox).values({
      kind: 'task',
      sourceId: source.id,
      availableAt: now,
      createdAt: now,
    })
    const unavailableClient = new MeilisearchClient({
      url: 'http://127.0.0.1:1',
      apiKey: meilisearchApiKey,
      timeoutMs: 100,
      taskTimeoutMs: 100,
    })
    await new SearchOutboxWorker(database.orm, unavailableClient, {
      now: () => now,
      retryBaseMs: 1,
    }).processOnce()
    const [failed] = await database.orm
      .select({ attempts: searchOutbox.attempts })
      .from(searchOutbox)
      .where(and(eq(searchOutbox.kind, 'task'), eq(searchOutbox.sourceId, source.id)))
    if (failed?.attempts !== 1) throw new Error('Outage did not retain failed outbox work')
    await database.orm
      .update(searchOutbox)
      .set({ availableAt: now })
      .where(and(eq(searchOutbox.kind, 'task'), eq(searchOutbox.sourceId, source.id)))
    const healthyClient = new MeilisearchClient({
      url: meilisearchUrl,
      apiKey: meilisearchApiKey,
      timeoutMs: 5_000,
      taskTimeoutMs: 300_000,
    })
    await new SearchOutboxWorker(database.orm, healthyClient, { now: () => now }).processOnce()
    const remaining = await database.orm
      .select({ id: searchOutbox.id })
      .from(searchOutbox)
      .where(and(eq(searchOutbox.kind, 'task'), eq(searchOutbox.sourceId, source.id)))
    if (remaining.length !== 0) throw new Error('Recovered worker did not clear outbox work')

    const replacementToken = `task543descriptionreplacement${source.id}`
    await database.orm
      .update(tasks)
      .set({ description: replacementToken })
      .where(eq(tasks.id, source.id))
    await database.orm.insert(searchOutbox).values({
      kind: 'task',
      sourceId: source.id,
      availableAt: now,
      createdAt: now,
    })
    await new SearchOutboxWorker(database.orm, healthyClient, { now: () => now }).processOnce()
    if (
      !(await request(replacementToken, [source.repoId])).items.some(
        (item) => item.task.id === source.id,
      )
    )
      throw new Error('Updated Task description was not indexed')
    await database.orm.update(tasks).set({ description: '' }).where(eq(tasks.id, source.id))
    await database.orm.insert(searchOutbox).values({
      kind: 'task',
      sourceId: source.id,
      availableAt: now,
      createdAt: now,
    })
    await new SearchOutboxWorker(database.orm, healthyClient, { now: () => now }).processOnce()
    if (
      (await request(replacementToken, [source.repoId])).items.some(
        (item) => item.task.id === source.id,
      )
    )
      throw new Error('Cleared Task description remained searchable')

    process.stdout.write(
      `${JSON.stringify({
        taskCount: status.rebuild.totalTasks,
        documentCount: expectedDocuments,
        meilisearchVersion: status.meilisearch.version,
        queries: queryMetrics,
        eventBoundary: 'passed',
        outageRecovery: 'passed',
        descriptionReplacement: 'passed',
        rebuild: 'passed',
      })}\n`,
    )
  } finally {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
    await database.close()
  }
}

await main()
