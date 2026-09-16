import { afterEach, describe, expect, it } from 'vitest'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const databases: OpenTestDatabase[] = []

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.cleanup()
})

/** 全量迁移跑到最新（0028），断言迁移真正落库的结构。 */
async function migratedDatabase() {
  const target = await openTestDatabase('server_config_migration')
  databases.push(target)
  return target
}

type ColumnInfo = {
  column_name: string
  data_type: string
  character_maximum_length: number | null
  is_nullable: string
}

describe('Server config migration', () => {
  it('creates serverConfigs with exactly four columns and a varchar(120) primary key', async () => {
    const { query } = await migratedDatabase()

    const columns = await query<ColumnInfo>(`
      SELECT column_name, data_type, character_maximum_length, is_nullable
      FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'serverConfigs'
    `)
    expect(columns.map((row) => row.column_name).sort()).toEqual([
      'key',
      'updatedAt',
      'updatedByUserId',
      'value',
    ])
    expect(columns.find((row) => row.column_name === 'key')).toMatchObject({
      data_type: 'character varying',
      character_maximum_length: 120,
      is_nullable: 'NO',
    })
    expect(columns.find((row) => row.column_name === 'value')).toMatchObject({
      data_type: 'text',
      is_nullable: 'NO',
    })
    // 清除覆盖 = 删行，因此没有软删列。
    expect(columns.map((row) => row.column_name)).not.toContain('deletedAt')

    const primaryKey = await query<{ column_name: string }>(`
      SELECT kcu.column_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
      WHERE tc.table_schema = current_schema()
        AND tc.table_name = 'serverConfigs'
        AND tc.constraint_type = 'PRIMARY KEY'
    `)
    expect(primaryKey.map((row) => row.column_name)).toEqual(['key'])
  })

  it('bounds the key by varchar(120) and adds searchRebuilds.indexName', async () => {
    const { query } = await migratedDatabase()

    const insert = (key: string) =>
      query(
        'INSERT INTO "serverConfigs" ("key", "value", "updatedAt", "updatedByUserId") VALUES ($1, $2, $3, $4)',
        [key, 'v', 1, 1],
      )

    await expect(insert('k'.repeat(121))).rejects.toThrow(
      /too long for type character varying\(120\)/,
    )
    await expect(insert('k'.repeat(120))).resolves.toBeDefined()
    await expect(insert('k')).resolves.toBeDefined()

    const indexName = await query<ColumnInfo>(`
      SELECT column_name, data_type, character_maximum_length, is_nullable
      FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'searchRebuilds'
        AND column_name = 'indexName'
    `)
    expect(indexName).toEqual([
      {
        column_name: 'indexName',
        data_type: 'character varying',
        character_maximum_length: 120,
        is_nullable: 'YES',
      },
    ])
  })

  it('keeps one row per key through upsert and releases the slot on delete', async () => {
    const { query } = await migratedDatabase()
    const key = 'BEECODEAI_SERVER_MEILISEARCH_INDEX'
    const upsert = (value: string, at: number) =>
      query(
        'INSERT INTO "serverConfigs" ("key", "value", "updatedAt", "updatedByUserId") VALUES ($1, $2, $3, $4) ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updatedAt" = EXCLUDED."updatedAt", "updatedByUserId" = EXCLUDED."updatedByUserId"',
        [key, value, at, 7],
      )

    await upsert('tasks', 1)
    await upsert('tasks_v2', 2)
    const kept = await query<{ value: string; updatedAt: string }>(
      'SELECT "value", "updatedAt" FROM "serverConfigs" WHERE "key" = $1',
      [key],
    )
    expect(kept).toEqual([{ value: 'tasks_v2', updatedAt: '2' }])

    const deleted = await query<{ key: string }>(
      'DELETE FROM "serverConfigs" WHERE "key" = $1 RETURNING "key"',
      [key],
    )
    expect(deleted).toHaveLength(1)
    const again = await query<{ key: string }>(
      'DELETE FROM "serverConfigs" WHERE "key" = $1 RETURNING "key"',
      [key],
    )
    expect(again).toHaveLength(0)
  })
})
