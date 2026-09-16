import { afterEach, describe, expect, it } from 'vitest'
import {
  applyServerConfigPlan,
  listServerConfigs,
  planServerConfigUpdate,
  readServerConfigRows,
  receiptsFor,
} from '../../src/server-config.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const databases: OpenTestDatabase[] = []

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.cleanup()
})

async function database() {
  // 配置表由 0026 迁移建立，openTestDatabase 会把全部迁移跑到最新。
  const target = await openTestDatabase('server_config')
  databases.push(target)
  return target.database.orm
}

describe('server config planning', () => {
  it('rejects unknown keys, empty values, and a self-contradicting api key clear', () => {
    const rows = new Map<string, { value: string; updatedAt: number }>()
    expect(planServerConfigUpdate([{ key: 'nope', value: 'x' }], { rows, env: {} }, 1)).toEqual({
      ok: false,
      reason: 'unknown-key',
    })
    expect(
      planServerConfigUpdate([{ key: 'meilisearch.indexName', value: '' }], { rows, env: {} }, 1),
    ).toEqual({ ok: false, reason: 'empty-value' })

    // 地址来自数据库行、密钥只在环境变量时，清除密钥会让服务不可用 ⇒ 拒绝。
    const guardedRows = new Map([['meilisearch.url', { value: 'http://meili', updatedAt: 1 }]])
    expect(
      planServerConfigUpdate(
        [{ key: 'meilisearch.apiKey', clear: true }],
        {
          rows: guardedRows,
          env: { BEECODEAI_SERVER_MEILISEARCH_API_KEY: 'env-key' },
        },
        2,
      ),
    ).toEqual({ ok: false, reason: 'api-key-guard' })

    // 同一批里把地址写进数据库、同时清密钥，同样属于自相矛盾。
    expect(
      planServerConfigUpdate(
        [
          { key: 'meilisearch.url', value: 'http://meili' },
          { key: 'meilisearch.apiKey', clear: true },
        ],
        { rows, env: { BEECODEAI_SERVER_MEILISEARCH_API_KEY: 'env-key' } },
        3,
      ),
    ).toEqual({ ok: false, reason: 'api-key-guard' })

    // 环境变量里没有密钥时不拦：清除只是把"没有密钥"这件事写实。
    expect(
      planServerConfigUpdate(
        [{ key: 'meilisearch.apiKey', clear: true }],
        {
          rows: guardedRows,
          env: {},
        },
        4,
      ),
    ).toEqual({
      ok: true,
      at: 4,
      entries: [{ key: 'meilisearch.apiKey', clear: true }],
    })
  })

  it('accepts writes and clears and keeps entry order', () => {
    const entries = [
      { key: 'meilisearch.indexName', value: 'tasks_staging' },
      { key: 'meilisearch.apiKey', clear: true as const },
    ]
    expect(planServerConfigUpdate(entries, { rows: new Map(), env: {} }, 9)).toEqual({
      ok: true,
      at: 9,
      entries,
    })
  })
})

describe('server config listing', () => {
  it('reports the default index name, database precedence, and never returns secrets', () => {
    const emptyRows = new Map<string, { value: string; updatedAt: number }>()
    const defaults = listServerConfigs(emptyRows, {}).items
    expect(defaults).toEqual([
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
        source: 'default',
        hasValue: true,
        maskedValue: null,
        value: 'tasks',
      },
    ])

    const rows = new Map([
      ['meilisearch.indexName', { value: 'tasks_staging', updatedAt: 5 }],
      ['meilisearch.apiKey', { value: 'database-secret-key', updatedAt: 6 }],
    ])
    const listed = listServerConfigs(rows, {
      BEECODEAI_SERVER_MEILISEARCH_INDEX: 'tasks_env',
    }).items
    const indexName = listed.find((entry) => entry.key === 'meilisearch.indexName')
    const apiKey = listed.find((entry) => entry.key === 'meilisearch.apiKey')
    // 数据库行优先于环境变量。
    expect(indexName).toMatchObject({ value: 'tasks_staging', source: 'database' })
    // 密钥永不回读：没有 value 字段，只给尾 4 位。
    expect(apiKey).toEqual({
      key: 'meilisearch.apiKey',
      label: 'Meilisearch 密钥',
      kind: 'secret',
      source: 'database',
      hasValue: true,
      maskedValue: '-key',
    })
    expect(apiKey && 'value' in apiKey).toBe(false)

    // 来源是环境变量时连掩码都不给；短密钥不给掩码。
    const envOnly = listServerConfigs(
      new Map([['meilisearch.apiKey', { value: 'short', updatedAt: 1 }]]),
      {},
    ).items
    expect(envOnly.find((entry) => entry.key === 'meilisearch.apiKey')).toMatchObject({
      source: 'database',
      maskedValue: null,
      hasValue: true,
    })
    expect(
      listServerConfigs(new Map(), {
        BEECODEAI_SERVER_MEILISEARCH_API_KEY: 'env-secret',
      }).items.find((entry) => entry.key === 'meilisearch.apiKey'),
    ).toEqual({
      key: 'meilisearch.apiKey',
      label: 'Meilisearch 密钥',
      kind: 'secret',
      source: 'environment',
      hasValue: true,
      maskedValue: null,
    })
  })
})

describe('server config persistence', () => {
  it('keeps one row per key, advances write time on same-value writes, and reports clears', async () => {
    const orm = await database()

    const first = planServerConfigUpdate(
      [{ key: 'meilisearch.indexName', value: 'tasks_staging' }],
      { rows: new Map(), env: {} },
      10,
    )
    if (!first.ok) throw new Error('expected plan')
    const firstResult = await applyServerConfigPlan(orm, first, 7)
    expect([...firstResult.applied.keys()]).toEqual(['meilisearch.indexName'])
    expect([...firstResult.cleared.keys()]).toEqual([])

    // 同值重写仍推进 updatedAt（APP 用它判断"这次保存生效了"）。
    const second = planServerConfigUpdate(
      [{ key: 'meilisearch.indexName', value: 'tasks_staging' }],
      { rows: await readServerConfigRows(orm), env: {} },
      20,
    )
    if (!second.ok) throw new Error('expected plan')
    await applyServerConfigPlan(orm, second, 8)
    const rows = await readServerConfigRows(orm)
    expect(rows.get('meilisearch.indexName')).toEqual({ value: 'tasks_staging', updatedAt: 20 })
    expect(rows.size).toBe(1)

    const clearPlan = planServerConfigUpdate(
      [{ key: 'meilisearch.indexName', clear: true }],
      {
        rows,
        env: {},
      },
      30,
    )
    if (!clearPlan.ok) throw new Error('expected plan')
    const cleared = await applyServerConfigPlan(orm, clearPlan, 8)
    expect(receiptsFor(clearPlan.entries, cleared)).toEqual([
      { key: 'meilisearch.indexName', cleared: true },
    ])

    const again = await applyServerConfigPlan(orm, clearPlan, 8)
    expect(receiptsFor(clearPlan.entries, again)).toEqual([
      { key: 'meilisearch.indexName', cleared: false },
    ])

    // 回执与 entry 一一对应且顺序一致。
    const mixed = planServerConfigUpdate(
      [
        { key: 'meilisearch.indexName', value: 'tasks' },
        { key: 'meilisearch.url', value: 'http://127.0.0.1:7700' },
      ],
      { rows: new Map(), env: {} },
      40,
    )
    if (!mixed.ok) throw new Error('expected plan')
    const mixedResult = await applyServerConfigPlan(orm, mixed, 9)
    expect(receiptsFor(mixed.entries, mixedResult)).toEqual([
      { key: 'meilisearch.indexName', updatedAt: 40 },
      { key: 'meilisearch.url', updatedAt: 40 },
    ])
  })
})
