import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ServerDatabase } from '../../src/db/database.js'
import { repos, teams } from '../../src/db/schema.js'
import { ensureSystemTestRepo } from '../../src/system-test-repo.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

/**
 * system 团队/systemTest 库只在首次自检时懒建（0004 空库不建）：
 * 没有 active 超管时 fail-loud；并发自检用 ON CONFLICT 后回查，不能 23505。
 */
let target: OpenTestDatabase
let db: ServerDatabase

beforeEach(async () => {
  target = await openTestDatabase('system_team_lazy')
  db = target.database
})

afterEach(async () => {
  await target.cleanup()
})

async function seedSuperAdmin(id = 9) {
  await db.orm.execute(
    sql`INSERT INTO "users" ("id","email","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt")
        VALUES (${id},'lazy-admin-' || ${id} || '@test','系统管理员','active','x',true,1,1)`,
  )
}

describe('system 团队懒建', () => {
  it('没有 active 超管时抛 SystemTeamUnavailable，不创建空 owner 团队', async () => {
    await expect(ensureSystemTestRepo(db.orm)).rejects.toMatchObject({
      code: 'SystemTeamUnavailable',
    })
    const allTeams = await db.orm.select({ id: teams.id, isSystem: teams.isSystem }).from(teams)
    expect(allTeams.filter((team) => team.isSystem)).toHaveLength(0)
    expect(await db.orm.select({ id: repos.id }).from(repos)).toHaveLength(0)
  })

  it('首个超管存在时创建唯一 system 团队与 systemTest 库', async () => {
    await seedSuperAdmin()
    const first = await ensureSystemTestRepo(db.orm)
    const second = await ensureSystemTestRepo(db.orm)
    expect(second).toEqual(first)
    const teamRows = await db.orm.select().from(teams)
    const systemTeams = teamRows.filter((team) => team.isSystem)
    expect(systemTeams).toHaveLength(1)
    expect(systemTeams[0]).toMatchObject({ isSystem: true, ownerUserId: 9, name: 'systemtest' })
    const repoRows = await db.orm.select().from(repos)
    expect(repoRows).toHaveLength(1)
    expect(repoRows[0]).toMatchObject({ repoType: 'systemTest', teamId: first.teamId })
  })

  it('并发自检只建一套 system 团队/库', async () => {
    await seedSuperAdmin()
    const results = await Promise.all([
      ensureSystemTestRepo(db.orm),
      ensureSystemTestRepo(db.orm),
      ensureSystemTestRepo(db.orm),
    ])
    expect(new Set(results.map((item) => item.teamId)).size).toBe(1)
    expect(new Set(results.map((item) => item.repoId)).size).toBe(1)
    expect(
      (await db.orm.select({ id: teams.id, isSystem: teams.isSystem }).from(teams)).filter(
        (team) => team.isSystem,
      ),
    ).toHaveLength(1)
    expect(await db.orm.select({ id: repos.id }).from(repos)).toHaveLength(1)
  })
})
