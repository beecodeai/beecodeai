import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import { agents, computers, repos, sessions, tasks, teams } from '../../src/db/schema.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import type { MeilisearchHit } from '../../src/search/meilisearch-client.js'
import type { SearchSystem } from '../../src/search/search-service.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let server: Server
let base: string
let target: OpenTestDatabase
let humanToken: string
const attachmentDir = join(process.cwd(), '..', 'tmp', 'search-routes-attachments')
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

let searched: Parameters<SearchSystem['search']>[0] | undefined
let rebuildRequested = false
let rebuildError = false
let hitOverrides: MeilisearchHit[] | undefined
const search: SearchSystem = {
  configured: true,
  start: async () => undefined,
  stop: async () => undefined,
  async search(input) {
    searched = input
    const hits: MeilisearchHit[] = hitOverrides ?? [
      {
        id: 'event_16',
        taskId: 1,
        teamId: 1,
        repoId: 1,
        _formatted: {
          content: `旧文本 ${input.highlightStart}命中${input.highlightEnd} 后文`,
        },
      },
      {
        id: 'task_999',
        taskId: 999,
        teamId: 1,
        repoId: 1,
        _formatted: { title: `${input.highlightStart}stale${input.highlightEnd}` },
      },
    ]
    return { estimatedTotalHits: hitOverrides ? hitOverrides.length : 21, hits }
  },
  async status() {
    return {
      state: 'normal',
      meilisearch: { available: true, version: '1.53.1', activeIndex: true, documentCount: 2 },
      outbox: { pendingDocuments: 0, oldestPendingAt: null, failedDocuments: 0, lastError: null },
      rebuild: null,
      rebuildProgress: null,
    }
  },
  async requestRebuild() {
    rebuildRequested = true
    if (rebuildError) throw new Error('Search unavailable')
    return {
      id: 7,
      status: 'queued',
      indexName: 'tasks',
      phase: null,
      totalTasks: 0,
      processedTasks: 0,
      indexedDocuments: 0,
      createdAt: 30,
      updatedAt: 30,
      startedAt: null,
      finishedAt: null,
      lastError: null,
    }
  },
  health() {
    return { state: 'normal', pendingDocuments: 0, oldestPendingAt: null }
  },
}

beforeEach(async () => {
  searched = undefined
  rebuildRequested = false
  rebuildError = false
  hitOverrides = undefined
  mkdirSync(attachmentDir, { recursive: true })
  target = await openTestDatabase('search_routes')
  // 搜索管理面（search/status、search/rebuild）是 superadmin 权限；本文件的搜索用例统一用超管身份跑。
  humanToken = await seedHumanSession(target.database, 'search-routes', { isSuperAdmin: true })
  await target.database.orm.insert(repos).values([
    {
      id: 1,
      name: 'Visible repo',
      repoType: 'git',
      gitUrl: 'https://example.test/visible.git',
      teamId: 1,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 2,
      name: 'Hidden repo',
      repoType: 'git',
      gitUrl: 'https://example.test/hidden.git',
      teamId: 100,
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  await target.database.orm
    .insert(teams)
    .values({ id: 100, ownerUserId: 999, name: 'hidden-team', createdAt: 1, updatedAt: 1 })
  await target.database.orm.insert(tasks).values({
    id: 1,
    repoId: 1,
    teamId: 1,
    title: 'Current Task title',
    status: 'open',
    createdAt: 1,
    updatedAt: 20,
  })
  const app = buildApp({
    deps: createServerDependencies(target.database, {
      daemonTransport: createTestDaemonTransport(target.database),
      publicUrl: 'https://center.example.test',
      attachmentDir,
      search,
    }),
    router: createRouter(),
  })
  server = createServer(toNodeHandler(app))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(attachmentDir, { recursive: true, force: true })
})

async function rpc(method: string, params: unknown = {}, callerSessionId?: number) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(callerSessionId
        ? {
            authorization: `Computer ${computerToken}`,
            'x-beecodeai-caller-session-id': String(callerSessionId),
          }
        : humanHeaders(humanToken)),
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

describe('task/search', () => {
  it('hydrates current Task facts, keeps formatted stale text, and returns the next offset', async () => {
    const result = await rpc('task/search', {
      query: '  中文  ',
      teamIds: [1, 1],
      offset: 10,
      createdAtFrom: 100,
      createdAtTo: 200,
    })

    expect(result.response.status).toBe(200)
    expect(searched).toMatchObject({
      query: '中文',
      teamIds: [1],
      offset: 10,
      createdAtFrom: 100,
      createdAtTo: 200,
    })
    expect(result.body).toEqual({
      items: [
        {
          task: {
            id: 1,
            title: 'Current Task title',
            repoId: 1,
            repoName: 'Visible repo',
            teamId: 1,
            teamName: 'test-default',
            status: 'open',
            updatedAt: 20,
          },
          match: {
            parts: [
              { text: '旧文本 ', highlighted: false },
              { text: '命中', highlighted: true },
              { text: ' 后文', highlighted: false },
            ],
          },
          matchTarget: { kind: 'event', eventId: 16 },
        },
      ],
      nextOffset: 20,
    })
  })

  it('maps document ids to match targets and falls back to task', async () => {
    const cases: Array<[string, unknown]> = [
      ['task_1', { kind: 'task' }],
      ['event_16', { kind: 'event', eventId: 16 }],
      ['attachment_2', { kind: 'attachment', attachmentId: 2 }],
      ['unknown_9', { kind: 'task' }],
      ['event_0', { kind: 'task' }],
    ]
    for (const [id, expected] of cases) {
      hitOverrides = [{ id, taskId: 1, teamId: 1, repoId: 1, _formatted: { title: 'hit' } }]
      const result = await rpc('task/search', { query: '中文', teamIds: [1] })
      expect(result.response.status).toBe(200)
      expect((result.body.items as Array<{ matchTarget: unknown }>)[0]?.matchTarget).toEqual(
        expected,
      )
    }
  })

  it('rejects a hidden Team rather than passing a raw filter to Meilisearch', async () => {
    const result = await rpc('task/search', { query: '中文', teamIds: [999] })

    expect(result.response.status).toBe(400)
    expect(result.body.code).toBe('InvalidParams')
    expect(searched).toBeUndefined()
  })

  it('rejects empty and overlong queries', async () => {
    expect((await rpc('task/search', { query: '   ' })).response.status).toBe(400)
    expect((await rpc('task/search', { query: 'x'.repeat(101) })).response.status).toBe(400)
  })

  it('requires a complete ordered time range', async () => {
    expect((await rpc('task/search', { query: '中文', createdAtFrom: 100 })).response.status).toBe(
      400,
    )
    expect(
      (
        await rpc('task/search', {
          query: '中文',
          createdAtFrom: 200,
          createdAtTo: 100,
        })
      ).response.status,
    ).toBe(400)
    expect(
      (
        await rpc('task/search', {
          query: '中文',
          createdAtFrom: -1,
          createdAtTo: 100,
        })
      ).response.status,
    ).toBe(400)
    expect(
      (
        await rpc('task/search', {
          query: '中文',
          createdAtFrom: 100,
          createdAtTo: Number.MAX_SAFE_INTEGER + 1,
        })
      ).response.status,
    ).toBe(400)
    expect(searched).toBeUndefined()
  })
})

describe('search management API', () => {
  it('allows Human status and rebuild operations', async () => {
    const status = await rpc('search/status')
    expect(status.response.status).toBe(200)
    expect(status.body.state).toBe('normal')

    const rebuild = await rpc('search/rebuild')
    expect(rebuild.response.status).toBe(200)
    expect(rebuild.body).toMatchObject({ id: 7, status: 'queued' })
    expect(rebuildRequested).toBe(true)

    const rows = await target.query<{ targetType: string; targetId: string; after: unknown }>(
      'SELECT "targetType","targetId","after" FROM "auditEvents" WHERE "action"=$1',
      ['search/rebuild'],
    )
    expect(rows).toEqual([
      {
        targetType: 'searchRebuild',
        targetId: '7',
        after: { indexName: 'tasks', status: 'queued' },
      },
    ])
  })

  it('records a failure row and returns 503 when the search rebuild fails', async () => {
    rebuildError = true
    const failure = await rpc('search/rebuild')
    expect(failure.response.status).toBe(503)
    expect(failure.body.code).toBe('SearchUnavailable')
    const rows = await target.query<{
      targetType: string
      targetId: string | null
      outcome: string
      errorCode: string | null
    }>(
      'SELECT "targetType","targetId","outcome","errorCode" FROM "auditEvents" WHERE "action"=$1',
      ['search/rebuild'],
    )
    expect(rows).toEqual([
      {
        targetType: 'searchRebuild',
        targetId: null,
        outcome: 'failure',
        errorCode: 'SearchUnavailable',
      },
    ])
  })

  it('denies Agent search management operations', async () => {
    await target.database.orm.insert(computers).values({
      id: 1,
      ownerUserId: 1,
      name: 'Search Computer',
      tokenHash: computerTokenHash(computerToken),
      createdAt: 1,
      updatedAt: 1,
    })
    await target.database.orm.insert(agents).values({
      id: 9,
      computerId: 1,
      name: 'Search Agent',
      runtimeType: 'claude',
      createdAt: 1,
      updatedAt: 1,
    })
    await target.database.orm.insert(tasks).values({
      id: 3,
      repoId: 1,
      title: 'Agent task',
      status: 'open',
      createdAt: 1,
      updatedAt: 1,
    })
    await target.database.orm.insert(sessions).values({
      id: 1,
      taskId: 3,
      agentId: 9,
      computerId: 1,
      desiredState: 'active',
      createdAt: 1,
      updatedAt: 1,
    })
    expect((await rpc('search/status', {}, 1)).response.status).toBe(401)
    expect((await rpc('search/rebuild', {}, 1)).response.status).toBe(401)
    expect(rebuildRequested).toBe(false)
  })
})
