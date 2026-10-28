import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { and, eq, sql } from 'drizzle-orm'
import { buildApp } from '../src/app-builder.js'
import { attachmentFilePath } from '../src/attachment-ref.js'
import { openDatabase } from '../src/db/database.js'
import {
  attachments,
  authSessions,
  repos,
  searchOutbox,
  taskEvents,
  tasks,
  teams,
  users,
} from '../src/db/schema.js'
import { createServerDependencies } from '../src/dependencies.js'
import { sha256 } from '../src/hash.js'
import { toNodeHandler } from '../src/http-bridge.js'
import { createRouter } from '../src/router-setup.js'
import { isIndexableAttachment, readAttachmentText } from '../src/search/attachment-text.js'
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
  // 与被测库的真实附件字节保持一致：默认用 Server 的默认目录，部署到别处时显式设置。
  const attachmentDir =
    process.env.BEECODEAI_SERVER_ATTACHMENT_DIR ?? join(process.cwd(), 'data', 'attachments')
  const search = new SearchService(database.orm, {
    url: meilisearchUrl,
    apiKey: meilisearchApiKey,
    attachmentDir,
    syncIntervalMs: 60_000,
    requestTimeoutMs: 5_000,
    taskTimeoutMs: 300_000,
  })
  const deps = createServerDependencies(database, {
    publicUrl: 'http://127.0.0.1',
    attachmentDir,
    search,
  })
  const server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  // task/search 需要 human 身份；验收备份上临时建一个 superadmin 会话，结束时删除。
  const acceptanceToken = randomBytes(32).toString('base64url')
  let acceptanceTokenHash: Buffer | undefined
  try {
    const [superAdmin] = await database.orm
      .select({ id: users.id })
      .from(users)
      .where(eq(users.isSuperAdmin, true))
      .limit(1)
    if (!superAdmin) throw new Error('Production backup has no superadmin for acceptance')
    acceptanceTokenHash = sha256(acceptanceToken)
    await database.orm.insert(authSessions).values({
      userId: superAdmin.id,
      tokenHash: acceptanceTokenHash,
      createdAt: Date.now(),
    })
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
        INNER JOIN "teams" ON "teams"."id" = ${tasks.teamId}
        WHERE "teams"."isSystem" = false
      )
      SELECT (
        (SELECT count(*) FROM ${tasks} INNER JOIN "repos" ON "repos".id = ${tasks.repoId} INNER JOIN "teams" ON "teams"."id" = ${tasks.teamId} WHERE "teams"."isSystem" = false)
        + (SELECT count(*) FROM eligible_events WHERE ordinal <= 1000 AND length(trim(content)) > 0)
      )::integer count
    `)
    const attachmentRows = await database.orm
      .select({
        id: attachments.id,
        filename: attachments.filename,
        extension: attachments.extension,
        createdAt: attachments.createdAt,
      })
      .from(attachments)
      .innerJoin(tasks, eq(tasks.id, attachments.taskId))
      .innerJoin(repos, eq(repos.id, tasks.repoId))
      .innerJoin(teams, eq(teams.id, tasks.teamId))
      .where(eq(teams.isSystem, false))
    let candidateAttachments = 0
    let expectedAttachments = 0
    for (const attachment of attachmentRows) {
      if (!isIndexableAttachment(attachment.filename)) continue
      candidateAttachments += 1
      const content = await readAttachmentText(
        attachment.filename,
        attachmentFilePath(attachmentDir, attachment),
        attachment.id,
      )
      if (content) expectedAttachments += 1
    }
    // 这里只判断「所有候选都读不到」，用于抓目录/权限错误；候选全为空/空白/NUL 时也会命中，不区分。
    if (candidateAttachments > 0 && expectedAttachments === 0)
      throw new Error(
        `No Markdown attachment text readable under ${attachmentDir}; set BEECODEAI_SERVER_ATTACHMENT_DIR`,
      )
    const expectedDocuments = (expected.rows[0]?.count ?? 0) + expectedAttachments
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
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${acceptanceToken}`,
        },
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
      .innerJoin(teams, eq(teams.id, tasks.teamId))
      .where(eq(teams.isSystem, false))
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
      attachmentDir,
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
    await new SearchOutboxWorker(database.orm, healthyClient, {
      attachmentDir,
      now: () => now,
    }).processOnce()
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
    await new SearchOutboxWorker(database.orm, healthyClient, {
      attachmentDir,
      now: () => now,
    }).processOnce()
    if (
      !(await request(replacementToken, source.repoId === null ? [] : [source.repoId])).items.some(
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
    await new SearchOutboxWorker(database.orm, healthyClient, {
      attachmentDir,
      now: () => now,
    }).processOnce()
    if (
      (await request(replacementToken, source.repoId === null ? [] : [source.repoId])).items.some(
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
    if (acceptanceTokenHash)
      await database.orm
        .delete(authSessions)
        .where(eq(authSessions.tokenHash, acceptanceTokenHash))
        .catch(() => undefined)
    await database.close()
  }
}

await main()
