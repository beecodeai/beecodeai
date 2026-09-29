/**
 * 存量 Repo 成员映射回填（BASE-02 D5）。
 *
 * 只执行显式 map artifact，不猜、不按 Computer owner 推导：
 *   --map <path>   必填，JSON（见 backfill-repo-membership-map.json）
 *   --apply        默认 dry-run 只打印计划；显式传入才在单事务内写入
 *
 * 规则：未列出的 Repo 一律不动；默认跳过软删 Repo；删除态 Agent 作为坏引用保留（不过滤 active）；
 * 已存在的成员关系保留，可重复执行（幂等）。
 */

import { readFile } from 'node:fs/promises'
import { eq, inArray } from 'drizzle-orm'
import { openDatabase, type ServerOrm } from '../src/db/database.js'
import { repoMembers, repos } from '../src/db/schema.js'

export type MembershipRole = 'maintainer' | 'member'

export interface MembershipMapUser {
  userId: number
  role: MembershipRole
}

export interface MembershipMapEntry {
  repoId: number
  repoName?: string
  deleted?: boolean
  users?: MembershipMapUser[]
  agentIds?: number[]
}

export interface MembershipMap {
  humanUserId?: number
  humanRole?: MembershipRole
  entries: MembershipMapEntry[]
}

export interface RepoMembershipState {
  repoId: number
  repoName: string
  deletedAt: number | null
  memberUserIds: number[]
  agentIds: number[]
}

export interface RepoMembershipPlan {
  repoId: number
  repoName: string
  skipped: 'repo-not-found' | 'repo-deleted' | null
  addMembers: MembershipMapUser[]
  /** null = 该 Repo 的 agentIds 无变化；数组 = 去重升序后的目标整数组 */
  agentIds: number[] | null
}

export interface BackfillPlan {
  repos: RepoMembershipPlan[]
  memberAdds: number
  agentAdds: number
}

function sortedUnique(values: number[]): number[] {
  return [...new Set(values)].sort((a, b) => a - b)
}

function entryUsers(entry: MembershipMapEntry, map: MembershipMap): MembershipMapUser[] {
  if (entry.users && entry.users.length > 0) return entry.users
  if (map.humanUserId !== undefined)
    return [{ userId: map.humanUserId, role: map.humanRole ?? 'member' }]
  return []
}

/** 纯计划函数：输入当前状态与 map，输出确定性回填计划；不触库、不写库。 */
export function planRepoMembership(
  map: MembershipMap,
  state: Map<number, RepoMembershipState>,
  options: { skipDeleted?: boolean } = {},
): BackfillPlan {
  const skipDeleted = options.skipDeleted ?? true
  const result: BackfillPlan = { repos: [], memberAdds: 0, agentAdds: 0 }
  const seen = new Set<number>()
  for (const entry of map.entries) {
    if (seen.has(entry.repoId)) continue
    seen.add(entry.repoId)
    const current = state.get(entry.repoId)
    if (!current) {
      result.repos.push({
        repoId: entry.repoId,
        repoName: entry.repoName ?? '',
        skipped: 'repo-not-found',
        addMembers: [],
        agentIds: null,
      })
      continue
    }
    if (skipDeleted && current.deletedAt !== null) {
      result.repos.push({
        repoId: entry.repoId,
        repoName: current.repoName,
        skipped: 'repo-deleted',
        addMembers: [],
        agentIds: null,
      })
      continue
    }
    const existingMembers = new Set(current.memberUserIds)
    const addMembers = entryUsers(entry, map).filter((user) => !existingMembers.has(user.userId))
    const targetAgents = sortedUnique([...current.agentIds, ...(entry.agentIds ?? [])])
    const changed =
      targetAgents.length !== current.agentIds.length ||
      targetAgents.some((value, index) => value !== current.agentIds[index])
    result.repos.push({
      repoId: entry.repoId,
      repoName: current.repoName,
      skipped: null,
      addMembers,
      agentIds: changed ? targetAgents : null,
    })
    result.memberAdds += addMembers.length
    if (changed) result.agentAdds += targetAgents.length - current.agentIds.length
  }
  return result
}

export async function loadRepoMembershipState(
  orm: ServerOrm,
  repoIds: number[],
): Promise<Map<number, RepoMembershipState>> {
  const state = new Map<number, RepoMembershipState>()
  if (repoIds.length === 0) return state
  const repoRows = await orm
    .select({
      id: repos.id,
      name: repos.name,
      deletedAt: repos.deletedAt,
      agentIds: repos.agentIds,
    })
    .from(repos)
    .where(inArray(repos.id, repoIds))
  const memberRows = await orm
    .select({ repoId: repoMembers.repoId, userId: repoMembers.userId })
    .from(repoMembers)
    .where(inArray(repoMembers.repoId, repoIds))
  const membersByRepo = new Map<number, number[]>()
  for (const row of memberRows) {
    const list = membersByRepo.get(Number(row.repoId)) ?? []
    list.push(Number(row.userId))
    membersByRepo.set(Number(row.repoId), list)
  }
  for (const row of repoRows) {
    const repoId = Number(row.id)
    state.set(repoId, {
      repoId,
      repoName: String(row.name),
      deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
      memberUserIds: membersByRepo.get(repoId) ?? [],
      agentIds: Array.isArray(row.agentIds) ? [...row.agentIds].sort((a, b) => a - b) : [],
    })
  }
  return state
}

/** 单事务写入整个计划；任一步失败整体回滚。已存在成员用 on conflict do nothing 保证幂等。 */
export async function applyRepoMembershipPlan(
  orm: ServerOrm,
  plan: BackfillPlan,
  at: number,
): Promise<void> {
  await orm.transaction(async (tx) => {
    for (const repo of plan.repos) {
      if (repo.skipped !== null) continue
      const [locked] = await tx.select().from(repos).where(eq(repos.id, repo.repoId)).for('update')
      if (!locked || locked.deletedAt !== null) continue
      for (const member of repo.addMembers) {
        await tx
          .insert(repoMembers)
          .values({
            repoId: repo.repoId,
            userId: member.userId,
            role: member.role,
            createdAt: at,
            updatedAt: at,
          })
          .onConflictDoNothing({ target: [repoMembers.repoId, repoMembers.userId] })
      }
      if (repo.agentIds !== null)
        await tx
          .update(repos)
          .set({ agentIds: repo.agentIds, updatedAt: at })
          .where(eq(repos.id, repo.repoId))
    }
  })
}

function formatReport(plan: BackfillPlan, apply: boolean): string {
  const lines: string[] = []
  lines.push(`backfill-repo-membership ${apply ? 'APPLY' : 'DRY-RUN'}`)
  lines.push(`repos=${plan.repos.length} memberAdds=${plan.memberAdds} agentAdds=${plan.agentAdds}`)
  for (const repo of plan.repos) {
    if (repo.skipped !== null) {
      lines.push(`  repo ${repo.repoId} ${repo.repoName}: skip (${repo.skipped})`)
      continue
    }
    lines.push(
      `  repo ${repo.repoId} ${repo.repoName}: +${repo.addMembers.length} members, agentIds=${repo.agentIds === null ? 'unchanged' : JSON.stringify(repo.agentIds)}`,
    )
  }
  if (!apply) lines.push('(dry-run：未写入；加 --apply 执行)')
  return lines.join('\n')
}

export async function runBackfillRepoMembership(options: {
  orm: ServerOrm
  map: MembershipMap
  apply: boolean
  at?: number
  write?: (value: string) => void
}): Promise<BackfillPlan> {
  const write = options.write ?? ((value: string) => process.stdout.write(`${value}\n`))
  const repoIds = options.map.entries.map((entry) => entry.repoId)
  const state = await loadRepoMembershipState(options.orm, repoIds)
  const plan = planRepoMembership(options.map, state)
  write(formatReport(plan, options.apply))
  if (options.apply) await applyRepoMembershipPlan(options.orm, plan, options.at ?? Date.now())
  return plan
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const noMigrate = args.includes('--no-migrate')
  const mapIndex = args.indexOf('--map')
  const mapPath = mapIndex >= 0 ? args[mapIndex + 1] : undefined
  if (!mapPath)
    throw new Error('Usage: backfill-repo-membership --map <path> [--apply] [--no-migrate]')
  const map = JSON.parse(await readFile(mapPath, 'utf8')) as MembershipMap
  const database = await openDatabase(undefined, { migrate: !noMigrate })
  try {
    await runBackfillRepoMembership({ orm: database.orm, map, apply })
  } finally {
    await database.close()
  }
}

if (
  process.argv[1]?.endsWith('backfill-repo-membership.ts') ||
  process.argv[1]?.endsWith('backfill-repo-membership.js')
)
  await main()
