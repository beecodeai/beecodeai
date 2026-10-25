import { and, eq } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { teams, users } from './db/schema.js'
import { RpcError } from './rpc.js'

export const SYSTEM_TEST_TEAM_NAME = 'systemtest'

/**
 * 懒建隐藏 system 团队：owner 取第一个 active 超管；并发用 ON CONFLICT 后回查。
 * 自检任务挂在 system 团队下的 empty 自检库（system-test-repo.ts）。
 */
export async function ensureSystemTeam(db: ServerOrm): Promise<number> {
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
  // 首个超管由 bootstrap 创建、必然早于任何自检；没有 active 超管时不能拿空 owner 兜底
  if (!admin)
    throw new RpcError('SystemTeamUnavailable', '系统自检团队不可用：没有可用的超级管理员')
  const owner = Number(admin.id)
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
