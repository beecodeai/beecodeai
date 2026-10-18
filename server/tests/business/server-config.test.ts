import { afterEach, describe, expect, it } from 'vitest'
import { createSecretBox } from '../../src/secret-box.js'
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
  // 配置表由 0028 迁移建立，openTestDatabase 会把全部迁移跑到最新。
  const target = await openTestDatabase('server_config')
  databases.push(target)
  return target.database.orm
}

describe('server config planning', () => {
  it('rejects unknown keys and empty values and applies no extra guards', () => {
    expect(planServerConfigUpdate([{ key: 'nope', value: 'x' }], 1)).toEqual({
      ok: false,
      reason: 'unknown-key',
    })
    expect(
      planServerConfigUpdate([{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', value: '' }], 1),
    ).toEqual({ ok: false, reason: 'empty-value' })

    // 不做额外防御（Boss 决定）：地址来自数据库、密钥来自环境变量时，仍允许清除密钥。
    expect(
      planServerConfigUpdate([{ key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY', clear: true }], 2),
    ).toEqual({
      ok: true,
      at: 2,
      entries: [{ key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY', clear: true }],
    })
  })

  it('accepts writes and clears and keeps entry order', () => {
    const entries = [
      { key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', value: 'tasks_staging' },
      { key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY', clear: true as const },
    ]
    expect(planServerConfigUpdate(entries, 9)).toEqual({ ok: true, at: 9, entries })
  })
})

describe('server config listing', () => {
  it('reports a source per key and returns real values including the api key', () => {
    const emptyRows = new Map<string, { value: string; updatedAt: number }>()
    expect(listServerConfigs(emptyRows, {}).items).toEqual([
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
        source: 'default',
        value: 'tasks',
        inheritedValue: 'tasks',
      },
    ])

    const rows = new Map([
      ['BEECODEAI_SERVER_MEILISEARCH_INDEX', { value: 'tasks_staging', updatedAt: 5 }],
      ['BEECODEAI_SERVER_MEILISEARCH_API_KEY', { value: 'database-secret-key', updatedAt: 6 }],
    ])
    const listed = listServerConfigs(rows, {
      BEECODEAI_SERVER_MEILISEARCH_INDEX: 'tasks_env',
    }).items
    // 数据库行优先于环境变量。
    expect(
      listed.find((entry) => entry.key === 'BEECODEAI_SERVER_MEILISEARCH_INDEX'),
    ).toMatchObject({ value: 'tasks_staging', source: 'database' })
    // API Key 回显真实值；`kind: 'secret'` 只告诉界面默认掩码。
    expect(listed.find((entry) => entry.key === 'BEECODEAI_SERVER_MEILISEARCH_API_KEY')).toEqual({
      key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY',
      label: '访问密钥',
      kind: 'secret',
      source: 'database',
      value: 'database-secret-key',
      inheritedValue: '',
    })
    // 来源是环境变量时同样回显真实值。
    expect(
      listServerConfigs(new Map(), {
        BEECODEAI_SERVER_MEILISEARCH_API_KEY: 'env-secret',
      }).items.find((entry) => entry.key === 'BEECODEAI_SERVER_MEILISEARCH_API_KEY'),
    ).toMatchObject({ source: 'environment', value: 'env-secret' })
  })

  it('marks the OIDC client id as coming from the default value in the gitea group', () => {
    const listed = listServerConfigs(new Map(), {}, 'gitea').items
    expect(listed.find((entry) => entry.key === 'BEECODEAI_SERVER_OIDC_CLIENT_ID')).toEqual({
      key: 'BEECODEAI_SERVER_OIDC_CLIENT_ID',
      label: 'OIDC 客户端 ID',
      kind: 'plain',
      source: 'default',
      value: 'beecodeai',
      inheritedValue: 'beecodeai',
    })
  })
})

describe('server config persistence', () => {
  it('keeps one row per key, advances write time on same-value writes, and reports clears', async () => {
    const orm = await database()
    const box = createSecretBox('server-config-test')

    const first = planServerConfigUpdate(
      [{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', value: 'tasks_staging' }],
      10,
    )
    if (!first.ok) throw new Error('expected plan')
    const firstResult = await applyServerConfigPlan(orm, first, 7, box)
    expect([...firstResult.applied.keys()]).toEqual(['BEECODEAI_SERVER_MEILISEARCH_INDEX'])
    expect([...firstResult.cleared.keys()]).toEqual([])

    // 同值重写仍推进 updatedAt（APP 用它判断"这次保存生效了"）。
    const second = planServerConfigUpdate(
      [{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', value: 'tasks_staging' }],
      20,
    )
    if (!second.ok) throw new Error('expected plan')
    await applyServerConfigPlan(orm, second, 8, box)
    const rows = await readServerConfigRows(orm, box)
    expect(rows.get('BEECODEAI_SERVER_MEILISEARCH_INDEX')).toEqual({
      value: 'tasks_staging',
      updatedAt: 20,
    })
    expect(rows.size).toBe(1)

    const clearPlan = planServerConfigUpdate(
      [{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', clear: true }],
      30,
    )
    if (!clearPlan.ok) throw new Error('expected plan')
    const cleared = await applyServerConfigPlan(orm, clearPlan, 8, box)
    expect(receiptsFor(clearPlan.entries, cleared)).toEqual([
      { key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', cleared: true },
    ])

    const again = await applyServerConfigPlan(orm, clearPlan, 8, box)
    expect(receiptsFor(clearPlan.entries, again)).toEqual([
      { key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', cleared: false },
    ])

    // 回执与 entry 一一对应且顺序一致。
    const mixed = planServerConfigUpdate(
      [
        { key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', value: 'tasks' },
        { key: 'BEECODEAI_SERVER_MEILISEARCH_URL', value: 'http://127.0.0.1:7700' },
      ],
      40,
    )
    if (!mixed.ok) throw new Error('expected plan')
    const mixedResult = await applyServerConfigPlan(orm, mixed, 9, box)
    expect(receiptsFor(mixed.entries, mixedResult)).toEqual([
      { key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', updatedAt: 40 },
      { key: 'BEECODEAI_SERVER_MEILISEARCH_URL', updatedAt: 40 },
    ])
  })
})
