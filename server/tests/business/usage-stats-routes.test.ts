import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { auditEvents, serverConfigs } from '../../src/db/schema.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const KEY = 'BEECODEAI_SERVER_USAGE_STATS'
const attachmentDir = join(process.cwd(), '..', 'tmp', 'usage-stats-routes-attachments')

let server: Server
let base: string
let target: OpenTestDatabase
let adminToken: string
let memberToken: string

beforeEach(async () => {
  delete process.env[KEY]
  mkdirSync(attachmentDir, { recursive: true })
  target = await openTestDatabase('usage_stats_routes')
  adminToken = await seedHumanSession(target.database, 'usage-stats-admin', { isSuperAdmin: true })
  memberToken = await seedHumanSession(target.database, 'usage-stats-member')
  const app = buildApp({
    deps: createServerDependencies(target.database, {
      daemonTransport: createTestDaemonTransport(target.database),
      publicUrl: 'https://center.example.test',
      attachmentDir,
    }),
    router: createRouter(),
  })
  server = createServer(toNodeHandler(app))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = 'http://127.0.0.1:' + address.port
})

afterEach(async () => {
  delete process.env[KEY]
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(attachmentDir, { recursive: true, force: true })
})

async function rpc(method: string, params: unknown = {}, token = adminToken) {
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

function items(body: Record<string, unknown>) {
  return body.items as Array<Record<string, unknown>>
}

describe('serverConfig group=usage', () => {
  it('没有行、没有环境变量时默认开启', async () => {
    const { response, body } = await rpc('serverConfig/list', { group: 'usage' })
    expect(response.status).toBe(200)
    expect(items(body)).toEqual([
      {
        key: KEY,
        label: '运行统计',
        kind: 'plain',
        source: 'default',
        value: 'true',
        inheritedValue: 'true',
      },
    ])
  })

  it('写入 false 落库，并在同一请求里记审计（只记 set 的值）', async () => {
    const updated = await rpc('serverConfig/update', { entries: [{ key: KEY, value: 'false' }] })
    expect(updated.response.status).toBe(200)
    expect(items(updated.body)).toEqual([{ key: KEY, updatedAt: expect.any(Number) }])

    const listed = await rpc('serverConfig/list', { group: 'usage' })
    expect(items(listed.body)).toEqual([
      {
        key: KEY,
        label: '运行统计',
        kind: 'plain',
        source: 'database',
        value: 'false',
        inheritedValue: 'true',
      },
    ])

    const rows = await target.database.orm.select().from(serverConfigs)
    expect(rows.map((row) => row.key)).toEqual([KEY])
    const [event] = await target.database.orm.select().from(auditEvents)
    expect(event?.action).toBe('serverConfig/update')
    expect(event?.targetType).toBe('serverConfig')
    expect(event?.targetId).toBe(KEY)
    expect(event?.after).toEqual({ action: 'set', value: 'false' })
  })

  it('clear 删行回落到默认，并记 clear 审计', async () => {
    await rpc('serverConfig/update', { entries: [{ key: KEY, value: 'false' }] })
    const cleared = await rpc('serverConfig/update', { entries: [{ key: KEY, clear: true }] })
    expect(cleared.response.status).toBe(200)
    expect(items(cleared.body)).toEqual([{ key: KEY, cleared: true }])

    const listed = await rpc('serverConfig/list', { group: 'usage' })
    expect(items(listed.body)[0]).toMatchObject({ source: 'default', value: 'true' })

    const events = await target.database.orm.select().from(auditEvents)
    expect(
      events.filter((event) => event.action === 'serverConfig/update').map((event) => event.after),
    ).toEqual([{ action: 'set', value: 'false' }, { action: 'clear' }])
  })

  it('非法值写入返回 InvalidParams', async () => {
    const { response, body } = await rpc('serverConfig/update', {
      entries: [{ key: KEY, value: 'maybe' }],
    })
    expect(response.status).toBe(400)
    expect(body.code).toBe('InvalidParams')
    const rows = await target.database.orm.select().from(serverConfigs)
    expect(rows).toEqual([])
  })

  it('环境变量：0 关闭、true 开启、非法值回落默认开启', async () => {
    process.env[KEY] = '0'
    let listed = await rpc('serverConfig/list', { group: 'usage' })
    expect(items(listed.body)[0]).toMatchObject({
      source: 'environment',
      value: 'false',
      inheritedValue: 'false',
    })

    process.env[KEY] = ' TRUE '
    listed = await rpc('serverConfig/list', { group: 'usage' })
    expect(items(listed.body)[0]).toMatchObject({ source: 'environment', value: 'true' })

    process.env[KEY] = 'disable'
    listed = await rpc('serverConfig/list', { group: 'usage' })
    expect(items(listed.body)[0]).toMatchObject({
      source: 'default',
      value: 'true',
      inheritedValue: 'true',
    })
  })

  it('成员读取 403', async () => {
    const { response } = await rpc('serverConfig/list', { group: 'usage' }, memberToken)
    expect(response.status).toBe(403)
  })

  it('已删除的 serverSettings 方法返回 404 MethodNotFound', async () => {
    const { response, body } = await rpc('serverSettings/get')
    expect(response.status).toBe(404)
    expect(body.code).toBe('MethodNotFound')
  })
})
