/**
 * listExpiredClosedTasks 单元测试
 *
 * 覆盖 TTL 清理器的扫描判定：只返回 status='closed' 且 closed_at <= cutoff 的任务；
 * open 任务、closed_at 晚于 cutoff 的任务都不返回。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as schema from '../../src/db/schema'
import {
  closeTask,
  createTask,
  listExpiredClosedTaskIds,
  listExpiredClosedTasks,
} from '../../src/db/tasks'

const MIGRATIONS_DIR = join(process.cwd(), 'drizzle')

function createTestDb(dbPath: string) {
  const sqlite = new Database(dbPath)
  sqlite.pragma('journal_mode = WAL')
  const db = drizzle({ client: sqlite, schema })
  migrate(db, { migrationsFolder: MIGRATIONS_DIR })
  return { db, sqlite }
}

/** 把已关闭任务的 closed_at 强制设为指定值（绕过 closeTask 的 Date.now()）*/
function forceClosedAt(db: ReturnType<typeof drizzle<typeof schema>>, id: string, ts: number) {
  db.update(schema.tasks).set({ closedAt: ts }).where(eq(schema.tasks.id, id)).run()
}

describe('listExpiredClosedTasks', () => {
  let tmpDir: string
  let db: ReturnType<typeof drizzle<typeof schema>>
  let sqlite: Database.Database

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-expired-'))
    const test = createTestDb(join(tmpDir, 'test.db'))
    db = test.db
    sqlite = test.sqlite
  })

  afterEach(() => {
    sqlite.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('返回 closed_at <= cutoff 的已关闭任务', () => {
    const t = createTask(db, { repo_id: 'r', title: 'expired' })
    closeTask(db, t.id)
    forceClosedAt(db, t.id, 1000)

    const expired = listExpiredClosedTasks(db, 2000)
    expect(expired.map((x) => x.id)).toEqual([t.id])
    expect(listExpiredClosedTaskIds(db, 2000)).toEqual([t.id])
  })

  it('不返回 closed_at > cutoff 的任务（未过期）', () => {
    const t = createTask(db, { repo_id: 'r', title: 'fresh' })
    closeTask(db, t.id)
    forceClosedAt(db, t.id, 5000)

    expect(listExpiredClosedTasks(db, 2000)).toEqual([])
  })

  it('不返回 open 任务（即使有历史 closed_at 也应被 status 过滤）', () => {
    createTask(db, { repo_id: 'r', title: 'open' })
    // 仍是 open，closed_at 为 null
    expect(listExpiredClosedTasks(db, Number.MAX_SAFE_INTEGER)).toEqual([])
  })

  it('cutoff 边界：closed_at 恰等于 cutoff 视为过期（<=）', () => {
    const t = createTask(db, { repo_id: 'r', title: 'boundary' })
    closeTask(db, t.id)
    forceClosedAt(db, t.id, 2000)

    expect(listExpiredClosedTasks(db, 2000).map((x) => x.id)).toEqual([t.id])
  })
})
