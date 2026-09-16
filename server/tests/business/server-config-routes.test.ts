import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { serverConfigs } from '../../src/db/schema.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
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
  humanToken = await seedHumanSession(target.database, 'server-config-routes')
  const app = buildApp({
    deps: createServerDependencies(target.database, {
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
  it('returns the list envelope with sources and never returns the secret value', async () => {
    process.env.BEECODEAI_SERVER_MEILISEARCH_INDEX = 'tasks_from_env'

    const { response, body } = await rpc('serverConfig/list')

    expect(response.status).toBe(200)
    expect(Object.keys(body)).toEqual(['items'])
    expect(items(body)).toEqual([
      {
        key: 'meilisearch.url',
        label: 'Meilisearch 地址',
        kind: 'plain',
        source: 'default',
        hasValue: false,
        maskedValue: null,
        value: '',
      },
      {
        key: 'meilisearch.apiKey',
        label: 'Meilisearch 密钥',
        kind: 'secret',
        source: 'default',
        hasValue: false,
        maskedValue: null,
      },
      {
        key: 'meilisearch.indexName',
        label: '搜索索引名',
        kind: 'plain',
        source: 'environment',
        hasValue: true,
        maskedValue: null,
        value: 'tasks_from_env',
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

describe('serverConfig/update', () => {
  it('writes one key, returns receipts in entry order, and makes the value effective', async () => {
    const first = await rpc('serverConfig/update', {
      entries: [
        { key: 'meilisearch.indexName', value: 'tasks_staging' },
        { key: 'meilisearch.url', value: 'http://127.0.0.1:7700' },
      ],
    })

    expect(first.response.status).toBe(200)
    expect(items(first.body)).toHaveLength(2)
    expect(items(first.body)[0]).toMatchObject({ key: 'meilisearch.indexName' })
    expect(items(first.body)[1]).toMatchObject({ key: 'meilisearch.url' })
    for (const receipt of items(first.body)) {
      expect(typeof receipt.updatedAt).toBe('number')
    }

    const rows = await target.database.orm.select().from(serverConfigs)
    expect(rows.map((row) => row.key).sort()).toEqual(['meilisearch.indexName', 'meilisearch.url'])
    expect(rows.every((row) => row.updatedByUserId > 0 && row.updatedAt > 0)).toBe(true)

    const listed = await rpc('serverConfig/list')
    const indexName = items(listed.body).find((item) => item.key === 'meilisearch.indexName')
    // 数据库行优先于环境变量，且来源标为 database。
    process.env.BEECODEAI_SERVER_MEILISEARCH_INDEX = 'tasks_from_env'
    const afterEnv = await rpc('serverConfig/list')
    expect(items(afterEnv.body).find((item) => item.key === 'meilisearch.indexName')).toMatchObject(
      {
        value: 'tasks_staging',
        source: 'database',
      },
    )
    expect(indexName).toMatchObject({ value: 'tasks_staging', source: 'database' })
  })

  it('clears a key by deleting the row and reports whether anything was cleared', async () => {
    await rpc('serverConfig/update', {
      entries: [{ key: 'meilisearch.indexName', value: 'tasks_staging' }],
    })

    const cleared = await rpc('serverConfig/update', {
      entries: [{ key: 'meilisearch.indexName', clear: true }],
    })
    expect(items(cleared.body)).toEqual([{ key: 'meilisearch.indexName', cleared: true }])

    const again = await rpc('serverConfig/update', {
      entries: [{ key: 'meilisearch.indexName', clear: true }],
    })
    expect(items(again.body)).toEqual([{ key: 'meilisearch.indexName', cleared: false }])

    const rows = await target.database.orm.select().from(serverConfigs)
    expect(rows).toHaveLength(0)
  })

  it('rejects empty entries, empty values, unknown keys, and both shapes at once', async () => {
    for (const entries of [
      [],
      [{ key: 'meilisearch.indexName', value: '' }],
      [{ key: 'meilisearch.unknown', value: 'x' }],
      [{ key: 'meilisearch.indexName', value: 'tasks', clear: true }],
      [{ key: 'meilisearch.indexName', clear: false }],
      [{ key: 'meilisearch.indexName' }],
    ]) {
      const { response, body } = await rpc('serverConfig/update', { entries })
      expect(response.status, JSON.stringify(entries)).toBe(400)
      expect(body.code).toBe('InvalidParams')
    }
    const rows = await target.database.orm.select().from(serverConfigs)
    expect(rows).toHaveLength(0)
  })

  it('refuses to clear the key that still comes from the environment while the url lives in the database', async () => {
    process.env.BEECODEAI_SERVER_MEILISEARCH_API_KEY = 'env-key'
    await rpc('serverConfig/update', {
      entries: [{ key: 'meilisearch.url', value: 'http://127.0.0.1:7700' }],
    })

    const denied = await rpc('serverConfig/update', {
      entries: [{ key: 'meilisearch.apiKey', clear: true }],
    })

    expect(denied.response.status).toBe(400)
    expect(denied.body.code).toBe('InvalidParams')
    const rows = await target.database.orm.select().from(serverConfigs)
    expect(rows.map((row) => row.key)).toEqual(['meilisearch.url'])
  })
})
