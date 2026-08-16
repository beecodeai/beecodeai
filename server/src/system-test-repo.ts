import type Database from 'better-sqlite3'

export const SYSTEM_TEST_REPO_NAME = 'BeeCodeAI 系统测试'

export function ensureSystemTestRepo(db: Database.Database): number {
  const existing = db.prepare("SELECT id FROM repos WHERE repoType='systemTest'").get() as
    | { id: number }
    | undefined
  if (existing) return existing.id
  const at = Date.now()
  return Number(
    db
      .prepare(
        `INSERT INTO repos(name,repoType,description,credentialIds,createdAt,updatedAt)
         VALUES(?,'systemTest','System self-test','[]',?,?)`,
      )
      .run(SYSTEM_TEST_REPO_NAME, at, at).lastInsertRowid,
  )
}
