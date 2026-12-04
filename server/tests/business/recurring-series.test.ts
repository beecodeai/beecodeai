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
let otherToken: string

const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const repoId = 1

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'recurring-series-'))
  target = await openTestDatabase('recurring_series')
  db = target.database
  await target.client.query(
    'INSERT INTO "users" ("id","account","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (1,$$owner@test$$,$$Owner$$,$$active$$,$$x$$,false,1,1),(2,$$other@test$$,$$Other$$,$$active$$,$$x$$,false,1,1)',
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
  ownerToken = await seedHumanSession(target.database, 'recurring-owner', { isSuperAdmin: true })
  otherToken = await seedHumanSession(target.database, 'recurring-other')
  // 程序令牌按 owner 身份读仓库、不继承超管：把 owner 加进默认团队，验证白名单可用。
  const ownerUserId = Number(
    (
      await target.one<{ id: number }>(
        'SELECT "id" FROM "users" WHERE "account" LIKE $$recurring-owner-%$$ ORDER BY "id" DESC LIMIT 1',
      )
    )?.id,
  )
  await target.client.query(
    'INSERT INTO "teamMembers" ("teamId","userId","createdAt","updatedAt") VALUES (1,$1,1,1)',
    [ownerUserId],
  )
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

async function rpc(
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = humanHeaders(ownerToken),
) {
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(params),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

type TaskRow = {
  id: number
  status: string
  isRecurring: boolean
  recurrenceRule: string | null
  recurringSeriesId: number | null
  relatedIds: number[]
}

async function taskRow(id: number) {
  return target.one<TaskRow>(
    'SELECT "id","status","isRecurring","recurrenceRule","recurringSeriesId","relatedIds" FROM "tasks" WHERE "id"=$1',
    [id],
  )
}

async function createRecurring(title = '每日预检') {
  const created = await rpc('task/create', {
    repoId,
    title,
    isRecurring: true,
    recurrenceRule: 'FREQ=DAILY;INTERVAL=1',
    dtstart: 1_000_000,
    recurringAgentIds: [1],
  })
  expect(created.status).toBe(200)
  return Number(created.body.id)
}

async function latestOf(id: number) {
  return rpc('task/getLatestRecurringInstance', { id })
}

describe('recurring series id', () => {
  it('新建重复任务：系列 ID 等于自身任务 ID', async () => {
    const id = await createRecurring()
    expect(await taskRow(id)).toMatchObject({
      isRecurring: true,
      recurringSeriesId: id,
    })
    const got = await rpc('task/get', { id })
    expect(got.body).toMatchObject({ id, isRecurring: true, recurringSeriesId: id })
  })

  it('关闭滚动：继任实例沿用系列 ID，旧实例保留', async () => {
    const first = await createRecurring()
    const closed = await rpc('task/close', { id: first })
    expect(closed.status).toBe(200)
    const successor = await target.one<{ id: number }>(
      'SELECT "id" FROM "tasks" WHERE "recurringSeriesId"=$1 ORDER BY "id" DESC LIMIT 1',
      [first],
    )
    expect(successor).not.toBeNull()
    const next = Number(successor?.id)
    expect(next).not.toBe(first)
    expect(await taskRow(next)).toMatchObject({ isRecurring: true, recurringSeriesId: first })
    expect(await taskRow(first)).toMatchObject({ status: 'closed', recurringSeriesId: first })
  })

  it('替代重复任务：新任务沿用系列 ID，旧任务保留，双方都能定位最新', async () => {
    const old = await createRecurring('可替代')
    const replaced = await rpc('task/create', { replaceTaskId: old, description: '新的巡检标准' })
    expect(replaced.status).toBe(200)
    const next = Number(replaced.body.id)
    expect(next).toBeGreaterThan(old)
    expect(await taskRow(next)).toMatchObject({ isRecurring: true, recurringSeriesId: old })
    expect(await taskRow(old)).toMatchObject({ isRecurring: false, recurringSeriesId: old })
    const fromOld = await latestOf(old)
    const fromNext = await latestOf(next)
    expect(fromOld.body).toMatchObject({ id: next, recurringSeriesId: old })
    expect(fromNext.body).toMatchObject({ id: next, recurringSeriesId: old })
  })

  it('task/update 打开重复时写入系列 ID，关闭重复后保留', async () => {
    const created = await rpc('task/create', { repoId, title: '普通任务' })
    const id = Number(created.body.id)
    expect(created.body.recurringSeriesId).toBeNull()
    const enabled = await rpc('task/update', {
      id,
      isRecurring: true,
      recurrenceRule: 'FREQ=WEEKLY;INTERVAL=1;BYDAY=MO',
      dtstart: 1_000_000,
      recurringAgentIds: [1],
    })
    expect(enabled.status).toBe(200)
    expect(await taskRow(id)).toMatchObject({ recurringSeriesId: id, isRecurring: true })
    const disabled = await rpc('task/update', { id, isRecurring: false })
    expect(disabled.status).toBe(200)
    expect(await taskRow(id)).toMatchObject({ recurringSeriesId: id, isRecurring: false })
  })
})

describe('task/getLatestRecurringInstance', () => {
  it('首实例、中间实例、当前实例都返回最新实例', async () => {
    const first = await createRecurring()
    await rpc('task/close', { id: first })
    const [middleRow] = await target.query<{ id: number }>(
      'SELECT "id" FROM "tasks" WHERE "recurringSeriesId"=$1 AND "id" > $2 ORDER BY "id" LIMIT 1',
      [first, first],
    )
    const middle = Number(middleRow?.id)
    await rpc('task/close', { id: middle })
    const [latestRow] = await target.query<{ id: number }>(
      'SELECT "id" FROM "tasks" WHERE "recurringSeriesId"=$1 ORDER BY "id" DESC LIMIT 1',
      [first],
    )
    const latest = Number(latestRow?.id)
    for (const anchor of [first, middle, latest]) {
      const result = await latestOf(anchor)
      expect(result.status).toBe(200)
      expect(result.body.id).toBe(latest)
    }
  })

  it('系列永久关闭后返回最后一个实例（已关闭）', async () => {
    const first = await createRecurring()
    await rpc('task/close', { id: first })
    const [latestRow] = await target.query<{ id: number }>(
      'SELECT "id" FROM "tasks" WHERE "recurringSeriesId"=$1 ORDER BY "id" DESC LIMIT 1',
      [first],
    )
    const latest = Number(latestRow?.id)
    const closed = await rpc('task/close', { id: latest, permanent: true })
    expect(closed.status).toBe(200)
    const result = await latestOf(first)
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({ id: latest, status: 'closed', isRecurring: false })
  })

  it('普通任务返回 InvalidParams，任务不存在返回 ObjectNotFound', async () => {
    const normal = await rpc('task/create', { repoId, title: '普通任务' })
    const invalid = await latestOf(Number(normal.body.id))
    expect(invalid.status).toBe(400)
    expect(invalid.body.code).toBe('InvalidParams')
    const missing = await latestOf(999_999)
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('ObjectNotFound')
  })

  it('非团队成员被拒', async () => {
    const id = await createRecurring()
    const denied = await rpc('task/getLatestRecurringInstance', { id }, humanHeaders(otherToken))
    expect(denied.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')
  })

  it('程序令牌可以调用', async () => {
    const id = await createRecurring()
    const created = await rpc('programToken/create', { name: 'mailroom' })
    expect(created.status).toBe(200)
    const token = String(created.body.token)
    const result = await rpc(
      'task/getLatestRecurringInstance',
      { id },
      { authorization: 'Program ' + token },
    )
    expect(result.status).toBe(200)
    expect(result.body.id).toBe(id)
  })
})
