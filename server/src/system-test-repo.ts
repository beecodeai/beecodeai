import { and, eq, isNull } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { repos, teams, users } from './db/schema.js'
import { RpcError } from './rpc.js'

export const SYSTEM_TEST_REPO_NAME = 'BeeCodeAI 系统测试'
export const SYSTEM_TEST_TEAM_NAME = 'systemtest'

/** 懒建隐藏 system 团队：owner 取第一个 active 超管；并发用 ON CONFLICT 后回查。 */
async function ensureSystemTeam(db: ServerOrm): Promise<number> {
  const [existing] = await db
    .select({ id: teams.id })
    .from(teams)
    .where(eq(teams.isSystem, true))
    .limit(1)
  if (existing) return Number(existing.id)
  const [admin] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.status, 'active'), eq(users.isSuperAdmin, true)))
    .orderBy(users.id)
    .limit(1)
  // 自检不应依赖“恰好有超管”：production bootstrap 一定有，但空库/测试可能没有。
  // system 团队对 ACL 不可见，owner 只是 NOT NULL 的占位；优先超管，其次第一个 active 用户。
  const owner =
    (admin
      ? Number(admin.id)
      : await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.status, 'active'))
          .orderBy(users.id)
          .limit(1)
          .then((rows) => (rows[0] ? Number(rows[0].id) : null))) ?? 1
  const at = Date.now()
  await db
    .insert(teams)
    .values({
      ownerUserId: owner,
      name: SYSTEM_TEST_TEAM_NAME,
      description: 'System self-test',
      agentIds: [],
      isSystem: true,
      createdAt: at,
      updatedAt: at,
    })
    .onConflictDoNothing()
  const [created] = await db
    .select({ id: teams.id })
    .from(teams)
    .where(eq(teams.isSystem, true))
    .limit(1)
  if (!created) throw new Error('System team insert returned no row')
  return Number(created.id)
}

export async function ensureSystemTestRepo(
  db: ServerOrm,
): Promise<{ repoId: number; teamId: number }> {
  const [existing] = await db
    .select({ id: repos.id, teamId: repos.teamId })
    .from(repos)
    .where(eq(repos.repoType, 'systemTest'))
    .limit(1)
  if (existing) return { repoId: Number(existing.id), teamId: Number(existing.teamId) }
  const teamId = await ensureSystemTeam(db)
  const at = Date.now()
  await db
    .insert(repos)
    .values({
      teamId,
      name: SYSTEM_TEST_REPO_NAME,
      repoType: 'systemTest',
      description: 'System self-test',
      createdAt: at,
      updatedAt: at,
    })
    .onConflictDoNothing()
  const [created] = await db
    .select({ id: repos.id, teamId: repos.teamId })
    .from(repos)
    .where(eq(repos.repoType, 'systemTest'))
    .limit(1)
  if (!created) throw new Error('System test repo insert returned no row')
  return { repoId: Number(created.id), teamId: Number(created.teamId) }
}
