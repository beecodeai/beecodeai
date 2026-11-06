import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { serverConfigs } from '../../src/db/schema.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let server: Server
let base: string
let target: OpenTestDatabase
let humanToken: string
const attachmentDir = join(process.cwd(), '..', 'tmp', 'server-config-routes-attachments')

beforeEach(async () => {
  mkdirSync(attachmentDir, { recursive: true })
  target = await openTestDatabase('server_config_routes')
  humanToken = await seedHumanSession(target.database, 'server-config-routes', {
    isSuperAdmin: true,
  })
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
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(attachmentDir, { recursive: true, force: true })
  delete process.env.BEECODEAI_SERVER_MEILISEARCH_INDEX
  delete process.env.BEECODEAI_SERVER_MEILISEARCH_API_KEY
  delete process.env.BEECODEAI_SERVER_MEILISEARCH_URL
})

async function rpc(method: string, params: unknown = {}, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(Object.keys(headers).length > 0 ? headers : humanHeaders(humanToken)),
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

function items(body: Record<string, unknown>): Array<Record<string, unknown>> {
  return body.items as Array<Record<string, unknown>>
}

describe('serverConfig/list', () => {
  it('returns the list envelope with sources and real values', async () => {
    process.env.BEECODEAI_SERVER_MEILISEARCH_INDEX = 'tasks_from_env'

    const { response, body } = await rpc('serverConfig/list')

    expect(response.status).toBe(200)
    expect(Object.keys(body)).toEqual(['items', 'issuer'])
    expect(body.issuer).toBe('https://center.example.test')
    expect(items(body)).toEqual([
      {
        key: 'BEECODEAI_SERVER_MEILISEARCH_URL',
        label: '服务地址',
        kind: 'plain',
        source: 'default',
        value: '',
        inheritedValue: '',
      },
      {
        key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY',
        label: '访问密钥',
        kind: 'secret',
        source: 'default',
        value: '',
        inheritedValue: '',
      },
      {
        key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX',
        label: '索引名称',
        kind: 'plain',
        source: 'environment',
        value: 'tasks_from_env',
        inheritedValue: 'tasks_from_env',
      },
    ])
  })

  it('never serves a caller without Human credentials', async () => {
    // 无凭据在身份层就被拒（与 search/status 的既有行为一致），
    // 因此 human-only 分支之外的调用方根本到不了 handler。
    const { response, body } = await rpc(
      'serverConfig/list',
      {},
      { 'content-type': 'application/json' },
    )

    expect(response.status).toBe(401)
    expect(body.code).toBeDefined()
  })
})

describe('serverConfig/list 读取审计', () => {
  it('每次读取写一条：操作者 + 实际分组，且不含任何配置值', async () => {
    await rpc('serverConfig/update', {
      entries: [{ key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY', value: 'secret-read-by-audit' }],
    })
    const [superadmin] = await target.query<{ id: number }>(
      'SELECT "id" FROM "users" ORDER BY "id" DESC LIMIT 1',
    )

    const listed = await rpc('serverConfig/list')
    expect(listed.response.status).toBe(200)

    const rows = await target.query<{
      actorType: string
      actorUserId: number | null
      actorName: string | null
      targetType: string
      targetId: string | null
      targetName: string | null
      outcome: string
      before: unknown
      after: unknown
    }>(
      'SELECT "actorType","actorUserId","actorName","targetType","targetId","targetName","outcome","before","after" FROM "auditEvents" WHERE "action"=$1 ORDER BY "id"',
      ['serverConfig/list'],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: Number(superadmin?.id),
      targetType: 'serverConfig',
      targetId: 'search',
      targetName: null,
      outcome: 'success',
      before: null,
      after: null,
    })
    const leaked = await target.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM "auditEvents" WHERE to_jsonb("auditEvents")::text LIKE $1',
      ['%secret-read-by-audit%'],
    )
    expect(leaked[0]?.count).toBe(0)
  })

  it('记录的是实际返回的分组：group=gitea', async () => {
    const listed = await rpc('serverConfig/list', { group: 'gitea' })
    expect(listed.response.status).toBe(200)

    const rows = await target.query<{ targetId: string }>(
      'SELECT "targetId" FROM "auditEvents" WHERE "action"=$1 ORDER BY "id"',
      ['serverConfig/list'],
    )
    expect(rows.map((row) => row.targetId)).toEqual(['gitea'])
  })

  it('每次读取各写一条', async () => {
    await rpc('serverConfig/list')
    await rpc('serverConfig/list')

    const rows = await target.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM "auditEvents" WHERE "action"=$1',
      ['serverConfig/list'],
    )
    expect(rows[0]?.count).toBe(2)
  })

  it('审计写失败时不返回配置值（读取 fail-closed）', async () => {
    await rpc('serverConfig/update', {
      entries: [{ key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY', value: 'secret-when-audit-broken' }],
    })
    await target.query('ALTER TABLE "auditEvents" RENAME TO "auditEvents_tmp"')
    try {
      const { response, body } = await rpc('serverConfig/list')
      expect(response.status).toBe(500)
      expect(body.code).toBe('InternalError')
      expect(body).not.toHaveProperty('items')
      expect(JSON.stringify(body)).not.toContain('secret-when-audit-broken')
    } finally {
      await target.query('ALTER TABLE "auditEvents_tmp" RENAME TO "auditEvents"')
    }
  })
})

describe('serverConfig/update', () => {
  it('writes keys, returns receipts in entry order, and reports effective sources', async () => {
    const first = await rpc('serverConfig/update', {
      entries: [
        { key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', value: 'tasks_staging' },
        { key: 'BEECODEAI_SERVER_MEILISEARCH_URL', value: 'http://127.0.0.1:7700' },
      ],
    })

    expect(first.response.status).toBe(200)
    expect(items(first.body)).toHaveLength(2)
    expect(items(first.body)[0]).toMatchObject({ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX' })
    expect(items(first.body)[1]).toMatchObject({ key: 'BEECODEAI_SERVER_MEILISEARCH_URL' })
    for (const receipt of items(first.body)) {
      expect(typeof receipt.updatedAt).toBe('number')
    }

    const rows = await target.database.orm.select().from(serverConfigs)
    expect(rows.map((row) => row.key).sort()).toEqual([
      'BEECODEAI_SERVER_MEILISEARCH_INDEX',
      'BEECODEAI_SERVER_MEILISEARCH_URL',
    ])
    expect(rows.every((row) => row.updatedByUserId > 0 && row.updatedAt > 0)).toBe(true)

    // 数据库行优先于环境变量，且来源标为 database。
    process.env.BEECODEAI_SERVER_MEILISEARCH_INDEX = 'tasks_from_env'
    const listed = await rpc('serverConfig/list')
    expect(
      items(listed.body).find((item) => item.key === 'BEECODEAI_SERVER_MEILISEARCH_INDEX'),
    ).toMatchObject({ value: 'tasks_staging', source: 'database' })
  })

  it('returns the api key value on list after it is saved', async () => {
    const saved = await rpc('serverConfig/update', {
      entries: [{ key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY', value: 'secret-from-app' }],
    })
    expect(saved.response.status).toBe(200)

    const listed = await rpc('serverConfig/list')
    expect(
      items(listed.body).find((item) => item.key === 'BEECODEAI_SERVER_MEILISEARCH_API_KEY'),
    ).toEqual({
      key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY',
      label: '访问密钥',
      kind: 'secret',
      source: 'database',
      value: 'secret-from-app',
      inheritedValue: '',
    })
  })

  it('clears a key by deleting the row and reports whether anything was cleared', async () => {
    await rpc('serverConfig/update', {
      entries: [{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', value: 'tasks_staging' }],
    })

    const cleared = await rpc('serverConfig/update', {
      entries: [{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', clear: true }],
    })
    expect(items(cleared.body)).toEqual([
      { key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', cleared: true },
    ])

    const again = await rpc('serverConfig/update', {
      entries: [{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', clear: true }],
    })
    expect(items(again.body)).toEqual([
      { key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', cleared: false },
    ])

    const rows = await target.database.orm.select().from(serverConfigs)
    expect(rows).toHaveLength(0)
  })

  it('rejects empty entries, empty values, unknown keys, and both shapes at once', async () => {
    for (const entries of [
      [],
      [{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', value: '' }],
      [{ key: 'meilisearch.unknown', value: 'x' }],
      [{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', value: 'tasks', clear: true }],
      [{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', clear: false }],
      [{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX' }],
    ]) {
      const { response, body } = await rpc('serverConfig/update', { entries })
      expect(response.status, JSON.stringify(entries)).toBe(400)
      expect(body.code).toBe('InvalidParams')
    }
    const rows = await target.database.orm.select().from(serverConfigs)
    expect(rows).toHaveLength(0)
  })

  it('clears the api key even when the url lives in the database and the key comes from env', async () => {
    // 不做额外防御（Boss 决定）：这条路径允许执行，不返回 InvalidParams。
    process.env.BEECODEAI_SERVER_MEILISEARCH_API_KEY = 'env-key'
    await rpc('serverConfig/update', {
      entries: [{ key: 'BEECODEAI_SERVER_MEILISEARCH_URL', value: 'http://127.0.0.1:7700' }],
    })

    const cleared = await rpc('serverConfig/update', {
      entries: [{ key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY', clear: true }],
    })

    expect(cleared.response.status).toBe(200)
    expect(items(cleared.body)).toEqual([
      { key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY', cleared: false },
    ])
    const rows = await target.database.orm.select().from(serverConfigs)
    expect(rows.map((row) => row.key)).toEqual(['BEECODEAI_SERVER_MEILISEARCH_URL'])
  })

  it('records one audit row per entry with only set/clear and never the value', async () => {
    await rpc('serverConfig/update', {
      entries: [
        { key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY', value: 'secret-from-app' },
        { key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', value: 'tasks_staging' },
      ],
    })
    const cleared = await rpc('serverConfig/update', {
      entries: [{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', clear: true }],
    })
    expect(cleared.response.status).toBe(200)

    const rows = await target.query<{ targetId: string; targetType: string; after: unknown }>(
      'SELECT "targetId","targetType","after" FROM "auditEvents" WHERE "action"=$1 ORDER BY "id"',
      ['serverConfig/update'],
    )
    expect(rows.map((row) => [row.targetId, row.targetType, row.after])).toEqual([
      ['BEECODEAI_SERVER_MEILISEARCH_API_KEY', 'serverConfig', { action: 'set' }],
      ['BEECODEAI_SERVER_MEILISEARCH_INDEX', 'serverConfig', { action: 'set' }],
      ['BEECODEAI_SERVER_MEILISEARCH_INDEX', 'serverConfig', { action: 'clear' }],
    ])
    const leaked = await target.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM "auditEvents" WHERE to_jsonb("auditEvents")::text LIKE $1',
      ['%secret-from-app%'],
    )
    expect(leaked[0]?.count).toBe(0)
  })

  it('rolls back the config update when the audit insert fails (A-class fail-closed)', async () => {
    await target.query('ALTER TABLE "auditEvents" RENAME TO "auditEvents_tmp"')
    try {
      const { response, body } = await rpc('serverConfig/update', {
        entries: [{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', value: 'tasks_staging' }],
      })
      expect(response.status).toBe(500)
      expect(body.code).toBe('InternalError')
    } finally {
      await target.query('ALTER TABLE "auditEvents_tmp" RENAME TO "auditEvents"')
    }
    const rows = await target.database.orm.select().from(serverConfigs)
    expect(rows).toHaveLength(0)
  })
})

describe('serverConfig/list loopback issuer', () => {
  it('returns a loopback issuer without rejecting it', async () => {
    const deps = createServerDependencies(target.database, {
      daemonTransport: createTestDaemonTransport(target.database),
      publicUrl: 'http://127.0.0.1:9630',
      attachmentDir,
    })
    const app = buildApp({ deps, router: createRouter() })
    const loopback = createServer(toNodeHandler(app))
    await new Promise<void>((resolve) => loopback.listen(0, '127.0.0.1', resolve))
    try {
      const address = loopback.address()
      if (!address || typeof address === 'string') throw new Error('missing address')
      const response = await fetch(`http://127.0.0.1:${address.port}/api/serverConfig/list`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
        body: JSON.stringify({ group: 'gitea' }),
      })
      const body = (await response.json()) as Record<string, unknown>
      expect(response.status).toBe(200)
      expect(body.issuer).toBe('http://127.0.0.1:9630')
    } finally {
      await new Promise<void>((resolve) => loopback.close(() => resolve()))
    }
  })
})
