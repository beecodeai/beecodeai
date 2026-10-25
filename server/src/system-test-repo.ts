import { and, eq, isNull } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { repos } from './db/schema.js'
import { ensureSystemTeam } from './system-team.js'

export const SYSTEM_TEST_REPO_NAME = 'BeeCodeAI 系统测试'

/**
 * 懒建 system 团队下的自检库：empty 类型、固定名，无锁；并发靠
 * (teamId, lower(name)) 唯一索引 + onConflictDoNothing + 回查。
 */
export async function ensureSystemTestRepo(
  db: ServerOrm,
): Promise<{ repoId: number; teamId: number }> {
  const teamId = await ensureSystemTeam(db)
  const [existing] = await db
    .select({ id: repos.id, teamId: repos.teamId })
    .from(repos)
    .where(
      and(
        eq(repos.teamId, teamId),
        eq(repos.repoType, 'empty'),
        eq(repos.name, SYSTEM_TEST_REPO_NAME),
        isNull(repos.deletedAt),
      ),
    )
    .limit(1)
  if (existing) return { repoId: Number(existing.id), teamId: Number(existing.teamId) }
  const at = Date.now()
  await db
    .insert(repos)
    .values({
      teamId,
      name: SYSTEM_TEST_REPO_NAME,
      repoType: 'empty',
      description: 'System self-test',
      createdAt: at,
      updatedAt: at,
    })
    .onConflictDoNothing()
  const [created] = await db
    .select({ id: repos.id, teamId: repos.teamId })
    .from(repos)
    .where(
      and(
        eq(repos.teamId, teamId),
        eq(repos.repoType, 'empty'),
        eq(repos.name, SYSTEM_TEST_REPO_NAME),
        isNull(repos.deletedAt),
      ),
    )
    .limit(1)
  if (!created) throw new Error('System test repo insert returned no row')
  return { repoId: Number(created.id), teamId: Number(created.teamId) }
}
