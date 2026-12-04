import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let base: string
let db: ServerDatabase
let api: Server
let deps: ServerDependencies
let target: OpenTestDatabase
let ownerToken: string

const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const repoId = 1

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'recurring-timezone-'))
  target = await openTestDatabase('recurring_timezone')
  db = target.database
  await target.client.query(
    'INSERT INTO "users" ("id","account","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (1,$$owner@test$$,$$Owner$$,$$active$$,$$x$$,false,1,1)',
  )
  await target.client.query(
    'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,1,$$C$$,$1,1,1)',
    [computerTokenHash(computerToken)],
  )
  setTestDaemonEndpoint(1, 'http://127.0.0.1:1')
  await target.client.query(
    'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$$A$$,1,$$claude$$,1,1)',
  )
  await target.client.query(
    'INSERT INTO "repos" ("id","teamId","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,1,$$Repo$$,$$git$$,$$https://github.com/acme/repo.git$$,1,1)',
  )
  await target.syncIdentities()
  ownerToken = await seedHumanSession(target.database, 'recurring-tz-owner', { isSuperAdmin: true })
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.test',
  })
  api = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const address = api.address()
  if (!address || typeof address === 'string') throw new Error('missing api address')
  base = 'http://127.0.0.1:' + address.port
})

afterEach(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function rpc(method: string, params: Record<string, unknown> = {}) {
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(ownerToken) },
    body: JSON.stringify(params),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

/** 每周一 03:00 上海 = 2026-01-04T19:00:00Z。 */
const SHANGHAI_MONDAY_3AM = Date.UTC(2026, 0, 4, 19, 0)

async function createRecurring(extra: Record<string, unknown> = {}) {
  return rpc('task/create', {
    repoId,
    title: '定时任务',
    isRecurring: true,
    recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO',
    dtstart: SHANGHAI_MONDAY_3AM,
    timezone: 'Asia/Shanghai',
    recurringAgentIds: [1],
    ...extra,
  })
}

describe('任务时区合同', () => {
  it('创建时记录 timezone，nextRunAt 按任务时区计算', async () => {
    const created = await createRecurring()
    expect(created.status).toBe(200)
    const id = Number(created.body.id)
    expect(created.body.timezone).toBe('Asia/Shanghai')
    expect(created.body.nextRunAt).toBe(SHANGHAI_MONDAY_3AM)
    const fetched = await rpc('task/get', { id })
    expect(fetched.body.timezone).toBe('Asia/Shanghai')
  })

  it('不传 timezone 时是 UTC（与改动前一致）', async () => {
    const created = await createRecurring({ timezone: undefined })
    expect(created.status).toBe(200)
    expect(created.body.timezone).toBe('UTC')
    // 规则按 UTC 日历展开：dtstart 是周日 19:00Z，下一个周一是 1/5 19:00Z。
    expect(created.body.nextRunAt).toBe(Date.UTC(2026, 0, 5, 19, 0))
  })

  it('外部规则收窄：带 BYHOUR 的规则被拒绝并给出原文', async () => {
    const created = await createRecurring({ recurrenceRule: 'FREQ=DAILY;BYHOUR=9' })
    expect(created.status).toBe(400)
    expect(created.body.message ?? created.body.error).toBe(
      '重复规则不支持 BYHOUR，触发时刻请用 dtstart 指定',
    )
  })

  it('非法时区被拒绝', async () => {
    const created = await createRecurring({ timezone: 'Mars/Base' })
    expect(created.status).toBe(400)
    expect(created.body.message ?? created.body.error).toBe(
      '时区无效，请使用 IANA 时区名称，例如 Asia/Shanghai',
    )
  })

  it('单独改 timezone 被拒绝', async () => {
    const created = await createRecurring()
    const id = Number(created.body.id)
    const updated = await rpc('task/update', { id, timezone: 'UTC' })
    expect(updated.status).toBe(400)
    expect(updated.body.message ?? updated.body.error).toBe(
      '修改时区需要同时提交重复规则和开始时间',
    )
  })

  it('规则 + dtstart + timezone 一起提交时按时区重算 nextRunAt', async () => {
    const created = await createRecurring()
    const id = Number(created.body.id)
    const dtstart = Date.UTC(2026, 0, 5, 9, 0)
    const updated = await rpc('task/update', {
      id,
      recurrenceRule: 'FREQ=DAILY',
      dtstart,
      timezone: 'UTC',
    })
    expect(updated.status).toBe(200)
    expect(updated.body.timezone).toBe('UTC')
    expect(updated.body.nextRunAt).toBe(dtstart)
  })

  it('只改标题时规则、时区、nextRunAt 都不动', async () => {
    const created = await createRecurring()
    const id = Number(created.body.id)
    const updated = await rpc('task/update', { id, title: '只改标题' })
    expect(updated.status).toBe(200)
    const row = await target.one<{ timezone: string; nextRunAt: string; recurrenceRule: string }>(
      'SELECT "timezone","nextRunAt","recurrenceRule" FROM "tasks" WHERE "id"=$1',
      [id],
    )
    expect(row).toMatchObject({
      timezone: 'Asia/Shanghai',
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO',
    })
    expect(Number(row?.nextRunAt)).toBe(SHANGHAI_MONDAY_3AM)
  })

  it('关闭重复实例后，继任实例继承 timezone 与 nextRunAt', async () => {
    const created = await createRecurring()
    const id = Number(created.body.id)
    const closed = await rpc('task/close', { id })
    expect(closed.status).toBe(200)
    const [row] = [
      await target.one<{ id: number; relatedIds: number[] }>(
        'SELECT "id","relatedIds" FROM "tasks" WHERE "id"=$1',
        [id],
      ),
    ]
    const nextId = Number(row?.relatedIds?.[0])
    expect(nextId).toBeGreaterThan(0)
    const next = await rpc('task/get', { id: nextId })
    expect(next.body.timezone).toBe('Asia/Shanghai')
    expect(next.body.nextRunAt).toBe(SHANGHAI_MONDAY_3AM)
  })
})
