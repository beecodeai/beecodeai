import { inArray } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { users } from './db/schema.js'
import { ensureBudget, recordFailure } from './gitea-call-policy.js'
import * as gitea from './gitea-repo.js'
import { teamMemberUserIds } from './repo-visibility.js'

export type GiteaPendingLogin = { userId: number; name: string }
export type DesiredMembers = { ids: number[]; names: Map<number, string> }
export type MemberReconcile = {
  pendingLogins: GiteaPendingLogin[]
  membersAdded: number
  membersRemoved: number
}

export function pendingOf(userId: number, desired: DesiredMembers): GiteaPendingLogin {
  return { userId, name: desired.names.get(userId) ?? `用户 ${String(userId)}` }
}

/** Gitea 里我们写入的成员 login 是本地用户 id（稳定）；其它账号返回 null。 */
export function parseStableLoginName(value: string | null): number | null {
  if (value === null || !/^[1-9][0-9]*$/.test(value)) return null
  const id = Number(value)
  return Number.isSafeInteger(id) ? id : null
}

export async function loadDesiredMembers(orm: ServerOrm, teamId: number): Promise<DesiredMembers> {
  const ids = [...(await teamMemberUserIds(orm, teamId))]
  const names = new Map<number, string>()
  if (ids.length > 0) {
    const rows = await orm
      .select({ id: users.id, displayName: users.displayName, account: users.account })
      .from(users)
      .where(inArray(users.id, ids))
    for (const row of rows) {
      names.set(Number(row.id), row.displayName.trim() || row.account)
    }
  }
  for (const id of ids) if (!names.has(id)) names.set(id, `用户 ${String(id)}`)
  return { ids, names }
}

/**
 * 团队成员对账：按 DB 当前成员集合「加缺失、删多余」。
 * 仓库收敛和团队收敛共用这一份，避免一边只加不减把撤权的人加回去。
 */
export async function reconcileTeamMembers(
  ctx: gitea.GiteaCallContext,
  giteaTeamId: number,
  desired: DesiredMembers,
  result: MemberReconcile,
  failures: gitea.GiteaRepoError[],
): Promise<void> {
  const current = await gitea.listTeamMembers(ctx, giteaTeamId)
  const currentById = new Map<number, string>()
  for (const member of current) {
    if (member.sourceId === 0) continue
    const userId = parseStableLoginName(member.loginName)
    if (userId === null) continue
    currentById.set(userId, member.login)
  }

  const desiredIds = new Set(desired.ids)
  // 先加后删：新负责人/新成员先拿到访问，旧成员在同一轮末尾撤销。
  for (const userId of desired.ids) {
    if (currentById.has(userId)) continue
    try {
      ensureBudget(ctx)
      const username = await gitea.resolveGiteaUsername(ctx, userId)
      if (username === null) {
        result.pendingLogins.push(pendingOf(userId, desired))
        continue
      }
      await gitea.addTeamMember(ctx, giteaTeamId, username)
      result.membersAdded += 1
    } catch (error) {
      recordFailure(failures, error)
    }
  }

  for (const [userId, login] of currentById) {
    if (desiredIds.has(userId)) continue
    try {
      ensureBudget(ctx)
      await gitea.removeTeamMember(ctx, giteaTeamId, login)
      result.membersRemoved += 1
    } catch (error) {
      recordFailure(failures, error)
    }
  }
}
