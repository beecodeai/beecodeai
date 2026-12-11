import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

/**
 * 评论事务只锁一次任务行（45730）。锁仍从入口持有到提交；后续的负责人更新、
 * recordTaskEvent、会话规划都复用这一行，不再各自 `FOR UPDATE`。
 */
type Captured = { text: string; values: unknown[] }
const statements: Captured[] = []
let originalQuery: typeof Client.prototype.query
let root: string
let server: Server
let base: string
let target: OpenTestDatabase
let deps: ServerDependencies
let token: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'comment-single-lock-'))
  target = await openTestDatabase('comment_single_lock')
  token = await seedHumanSession(target.database, 'single-lock')
  const [user] = await target.query<{ id: number }>(
    'SELECT "id" FROM "users" ORDER BY "id" ASC LIMIT 1',
  )
  if (!user) throw new Error('missing user')
  const userId = Number(user.id)
  await target.query(
    'INSERT INTO "teamMembers" ("teamId","userId","createdAt","updatedAt") VALUES (1,$1,1,1) ON CONFLICT DO NOTHING',
    [userId],
  )
  await target.query(
    'INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,$1,$2,$3,1,1)',
    ['single-lock', 'git', 'git@example/r.git'],
  )
  await target.query(
    'INSERT INTO "tasks" ("id","repoId","title","status","agentIds","workflowStage","privilegedMode","ownerUserId","createdByUserId","timezone","createdAt","updatedAt") VALUES (1,1,$1,$2,$3::jsonb,$4,false,$5,$5,$6,1,1)',
    ['Lock once', 'open', '[]', 'discussing', userId, 'UTC'],
  )
  await target.syncIdentities()
  deps = createServerDependencies(target.database, {
    daemonTransport: {
      fetcherFor: () => (async () => Response.json({ status: 'accepted' })) as typeof fetch,
      isReachable: () => true,
      recordSuccess: () => {},
    },
    publicUrl: 'https://center.example.test',
    attachmentDir: join(root, 'attachments'),
  })
  server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
  statements.length = 0
  originalQuery = Client.prototype.query
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const first = args[0] as string | { text?: string; values?: unknown[] } | undefined
    const text = typeof first === 'string' ? first : (first?.text ?? '')
    const values = Array.isArray(args[1]) ? (args[1] as unknown[]) : (first?.values ?? [])
    statements.push({ text, values })
    return (originalQuery as (...params: unknown[]) => unknown).apply(this, args)
  } as typeof Client.prototype.query
})

afterEach(async () => {
  Client.prototype.query = originalQuery
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function rpc(method: string, params: unknown) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { status: response.status, body: await response.json() }
}

function taskLocksOn(taskId: number): Captured[] {
  return statements.filter(
    (statement) =>
      /for update/i.test(statement.text) &&
      /"tasks"/i.test(statement.text) &&
      statement.values.some((value) => Number(value) === taskId),
  )
}

describe('comment transaction locks the task row once', () => {
  it('plain comment: one FOR UPDATE on the task row', async () => {
    statements.length = 0
    const response = await rpc('comment/create', { taskId: 1, content: '进度同步' })
    expect(response.status).toBe(200)
    expect(taskLocksOn(1)).toHaveLength(1)
    expect(
      statements.filter((s) => /for update/i.test(s.text) && /"tasks"/i.test(s.text)),
    ).toHaveLength(1)
  })

  it('workflow action: one FOR UPDATE on the task row', async () => {
    statements.length = 0
    const response = await rpc('comment/create', {
      taskId: 1,
      content: '批准实施',
      workflowAction: 'confirm',
    })
    expect(response.status).toBe(200)
    expect(taskLocksOn(1)).toHaveLength(1)
    expect(
      statements.filter((s) => /for update/i.test(s.text) && /"tasks"/i.test(s.text)),
    ).toHaveLength(1)
  })
})
