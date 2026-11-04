import { createServer } from 'node:http'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { buildApp } from '../src/app-builder.js'
import { openDatabase } from '../src/db/database.js'
import { repos, taskEvents, tasks, teams } from '../src/db/schema.js'
import { createServerDependencies } from '../src/dependencies.js'
import { toNodeHandler } from '../src/http-bridge.js'
import { createRouter } from '../src/router-setup.js'
import { MeilisearchClient } from '../src/search/meilisearch-client.js'
import type { SearchDocument } from '../src/search/search-documents.js'
import { SearchService } from '../src/search/search-service.js'

const CAPACITY_TASK_COUNT = 50_000
const EVENTS_PER_TASK = 10
const INDEX_UID = 'tasks_capacity'

type SearchResponse = {
  items: Array<{ task: { id: number }; match: { parts: unknown[] } }>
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

async function seedDatabase(
  database: Awaited<ReturnType<typeof openDatabase>>,
): Promise<{ teamId: number; repoId: number }> {
  const [existing] = await database.orm
    .select({ count: sql<number>`count(*)::integer` })
    .from(tasks)
  if ((existing?.count ?? 0) === 0) {
    const now = Date.now()
    const [existingRepo] = await database.orm
      .select({ id: repos.id, teamId: repos.teamId })
      .from(repos)
      .limit(1)
    const [existingTeam] = existingRepo
      ? []
      : await database.orm.select({ id: teams.id }).from(teams).limit(1)
    const team =
      existingTeam ??
      (existingRepo
        ? null
        : (
            await database.orm
              .insert(teams)
              .values({ ownerUserId: 1, name: 'benchmark-team', createdAt: now, updatedAt: now })
              .returning({ id: teams.id })
          )[0])
    const [createdRepo] = existingRepo
      ? []
      : await database.orm
          .insert(repos)
          .values({
            teamId: Number(team?.id),
            name: 'Task Search Capacity',
            repoType: 'git',
            gitUrl: 'https://example.invalid/search-capacity.git',
            branch: 'main',
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: repos.id, teamId: repos.teamId })
    const repo = existingRepo ?? createdRepo
    if (!repo) throw new Error('Capacity Repo insert returned no row')
    await database.orm.execute(sql`
      INSERT INTO ${tasks} (
        id, "repoId", "teamId", title, description, status, "agentIds", "pausedAgentIds",
        "relatedIds", "createdAt", "updatedAt", "recurringAgentIds", "workflowStage",
        "privilegedMode", "credentialIds", "referencedRepoIds", "autoFollowUpEnabled"
      )
      SELECT value, ${repo.id}, ${repo.teamId}, '容量任务 ' || value,
        '中文搜索 Meilisearch capacity task ' || value, 'open', '[]'::jsonb, '[]'::jsonb,
        '[]'::jsonb, ${now}, ${now}, '[]'::jsonb, 'developing', false, '[]'::jsonb,
        '[]'::jsonb, false
      FROM generate_series(1, ${CAPACITY_TASK_COUNT}) value
    `)
    await database.orm.execute(sql`
      INSERT INTO "taskEvents" (id, "taskId", type, "authorType", "createdAt", content)
      SELECT ((task_id - 1) * ${EVENTS_PER_TASK}) + event_no, task_id, 'comment', 'user',
        ${now}, '中文搜索 人 Meilisearch capacity event ' || event_no || ' task ' || task_id
      FROM generate_series(1, ${CAPACITY_TASK_COUNT}) task_id
      CROSS JOIN generate_series(1, ${EVENTS_PER_TASK}) event_no
    `)
    return { teamId: repo.teamId, repoId: repo.id }
  }
  if (existing?.count !== CAPACITY_TASK_COUNT)
    throw new Error(`Capacity database must contain exactly ${CAPACITY_TASK_COUNT} Tasks`)
  const [existingEvents] = await database.orm
    .select({ count: sql<number>`count(*)::integer` })
    .from(taskEvents)
  if (existingEvents?.count !== CAPACITY_TASK_COUNT * EVENTS_PER_TASK)
    throw new Error(
      `Capacity database must contain exactly ${CAPACITY_TASK_COUNT * EVENTS_PER_TASK} Events`,
    )
  const [repo] = await database.orm
    .select({ id: repos.id, teamId: repos.teamId })
    .from(repos)
    .limit(1)
  if (!repo) throw new Error('Capacity database has no searchable Repo')
  return { teamId: repo.teamId, repoId: repo.id }
}

function documents(
  teamId: number,
  repoId: number,
  startTaskId: number,
  taskCount: number,
): SearchDocument[] {
  const result: SearchDocument[] = []
  for (let taskId = startTaskId; taskId < startTaskId + taskCount; taskId += 1) {
    const title = `容量任务 ${taskId}`
    result.push({
      id: `task_${taskId}`,
      taskId,
      teamId,
      repoId,
      createdAt: taskId,
      kind: 'task',
      title,
      content: `中文搜索 Meilisearch capacity task ${taskId}`,
    })
    for (let eventNo = 1; eventNo <= EVENTS_PER_TASK; eventNo += 1) {
      const eventId = (taskId - 1) * EVENTS_PER_TASK + eventNo
      result.push({
        id: `event_${eventId}`,
        taskId,
        teamId,
        repoId,
        createdAt: eventId,
        kind: 'event',
        title,
        content: `中文搜索 人 Meilisearch capacity event ${eventNo} task ${taskId}`,
      })
    }
  }
  return result
}

async function main(): Promise<void> {
  const url = required('BEECODEAI_SERVER_MEILISEARCH_URL')
  const apiKey = required('BEECODEAI_SERVER_MEILISEARCH_API_KEY')
  const repetitions = Number(process.env.SEARCH_BENCHMARK_REPETITIONS ?? 50)
  const limitMs = Number(process.env.SEARCH_BENCHMARK_P95_LIMIT_MS ?? 50)
  const taskCount = Number(process.env.SEARCH_BENCHMARK_TASK_COUNT ?? CAPACITY_TASK_COUNT)
  if (!Number.isSafeInteger(repetitions) || repetitions < 1) throw new Error('Invalid repetitions')
  if (!Number.isFinite(limitMs) || limitMs <= 0) throw new Error('Invalid P95 limit')
  if (!Number.isSafeInteger(taskCount) || taskCount < 1 || taskCount > CAPACITY_TASK_COUNT)
    throw new Error('Invalid benchmark Task count')

  const database = await openDatabase()
  const client = new MeilisearchClient({ url, apiKey, timeoutMs: 5_000, taskTimeoutMs: 300_000 })
  let swapped = false
  let search: SearchService | undefined
  let server: ReturnType<typeof createServer> | undefined
  try {
    const { teamId, repoId } = await seedDatabase(database)
    if (await client.indexExists(INDEX_UID)) await client.deleteIndex(INDEX_UID)
    await client.createIndex(INDEX_UID)
    await client.updateSettings(INDEX_UID)
    const indexingStartedAt = performance.now()
    for (let start = 1; start <= taskCount; start += 1_000)
      await client.addDocuments(
        INDEX_UID,
        documents(teamId, repoId, start, Math.min(1_000, taskCount - start + 1)),
      )
    const indexingMs = performance.now() - indexingStartedAt
    if (!(await client.indexExists('tasks'))) {
      await client.createIndex('tasks')
      await client.updateSettings('tasks')
    }
    await client.swapIndexes('tasks', INDEX_UID)
    swapped = true

    search = new SearchService(database.orm, {
      url,
      apiKey,
      attachmentDir: join(process.cwd(), '..', 'tmp', 'search-benchmark-attachments'),
      syncIntervalMs: 60_000,
      requestTimeoutMs: 5_000,
      taskTimeoutMs: 300_000,
    })
    await search.start()
    const deps = createServerDependencies(database, {
      publicUrl: 'http://127.0.0.1',
      attachmentDir: join(process.cwd(), '..', 'tmp', 'search-benchmark-attachments'),
      search,
    })
    server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Benchmark server missing port')
    const endpoint = `http://127.0.0.1:${address.port}/api/task/search`
    const metrics: Array<{ query: string; p95Ms: number }> = []
    for (const query of ['人', '中文', 'Meilisearhc']) {
      const durations: number[] = []
      for (let attempt = 0; attempt < repetitions; attempt += 1) {
        const startedAt = performance.now()
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query, teamIds: [teamId] }),
        })
        if (!response.ok) throw new Error(`Search HTTP failed (${response.status})`)
        const body = (await response.json()) as SearchResponse
        if (body.items.length !== 10 || new Set(body.items.map((item) => item.task.id)).size !== 10)
          throw new Error('Capacity search did not return 10 distinct Tasks')
        durations.push(performance.now() - startedAt)
      }
      const p95Ms = percentile(durations, 0.95)
      if (p95Ms > limitMs) throw new Error(`Search P95 exceeded ${limitMs}ms`)
      metrics.push({ query, p95Ms })
    }
    process.stdout.write(
      `${JSON.stringify({ tasks: taskCount, events: taskCount * EVENTS_PER_TASK, indexingMs, metrics })}\n`,
    )
  } finally {
    if (server?.listening) await new Promise<void>((resolve) => server?.close(() => resolve()))
    await search?.stop()
    if (swapped) await client.swapIndexes('tasks', INDEX_UID)
    if (await client.indexExists(INDEX_UID)) await client.deleteIndex(INDEX_UID)
    await database.close()
  }
}

await main()
