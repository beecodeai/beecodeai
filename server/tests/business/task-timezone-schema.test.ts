import { sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { openDatabase } from '../../src/db/database.js'
import { createTestDatabase } from '../fixtures/postgres.js'

it('tasks.timezone 迁移后无默认值，缺省写入被拒绝', async () => {
  const provisioned = await createTestDatabase('timezone_schema')
  const db = await openDatabase(provisioned.appUrl)
  try {
    const column =
      "select column_default, is_nullable from information_schema.columns where table_name='tasks' and column_name='timezone'"
    const rows = (await db.orm.execute(column)).rows as unknown as Array<Record<string, unknown>>
    expect(rows[0]).toMatchObject({ column_default: null, is_nullable: 'NO' })
    const insert = sql`insert into "tasks" ("repoId","teamId","title","status","createdAt","updatedAt") values (1,1,'no-tz','open',1,1)`
    await expect(db.orm.execute(insert)).rejects.toThrow()
  } finally {
    await db.close()
    await provisioned.drop()
  }
})
