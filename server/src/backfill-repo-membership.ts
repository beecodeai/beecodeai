/**
 * 存量 Repo owner/成员/Agent 映射回填（BASE-02 D5 / 任务 43849）。
 *
 * 只执行显式 map artifact，不猜、不按 Computer owner 推导：
 *   --map <path|->  必填，JSON（见 scripts/backfill-repo-membership-map.json）；'-' 从 stdin 读
 *   --apply         默认 dry-run 只打印计划；显式传入才在单事务内写入
 *   --no-migrate    连接时不应用迁移（发布前对生产库用）
 *
 * 规则：未列出的 Repo 一律不动；默认跳过软删 Repo；仅填 NULL owner（不覆盖已有归属）；
 * 已存在成员保留；删除态 Agent 作为坏引用保留（不过滤 active）；冲突只报告不阻断，可重复执行（幂等）。
 * 放 src/ 是为了进生产镜像（scripts/ 不参与 server 构建），由运维在容器内手工执行。
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { eq, inArray } from 'drizzle-orm'
import { openDatabase, type ServerOrm } from './db/database.js'
import { repoMembers, repos, users } from './db/schema.js'

export type MembershipRole = 'maintainer' | 'member'

export interface MembershipMapUser {
  userId: number
  role: MembershipRole
}

export interface MembershipMapEntry {
  repoId: number
  repoName?: string
  deleted?: boolean
  /** 该库现负责人；仅当 repos.ownerUserId 为 NULL 时写入。缺省 = 不回填 owner。 */
  ownerUserId?: number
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
  ownerUserId: number | null
  memberUserIds: number[]
  agentIds: number[]
}

export type MembershipSkip = 'repo-not-found' | 'repo-deleted' | null

export type MembershipConflict =
  | { kind: 'repo-not-found'; repoId: number }
  | { kind: 'repo-deleted'; repoId: number; repoName: string }
  | { kind: 'duplicate-entry'; repoId: number }
  | { kind: 'repo-name-missing'; repoId: number; repoName: string }
  | { kind: 'repo-name-mismatch'; repoId: number; repoName: string; mapRepoName: string }
  | { kind: 'owner-unspecified'; repoId: number; repoName: string }
  | {
      kind: 'owner-mismatch'
      repoId: number
      repoName: string
      currentOwnerUserId: number
      mapOwnerUserId: number
    }
  | { kind: 'owner-user-not-found'; repoId: number; repoName: string; userId: number }
  | { kind: 'member-user-not-found'; repoId: number; repoName: string; userId: number }

export interface RepoMembershipPlan {
  repoId: number
  repoName: string
  skipped: MembershipSkip
  addMembers: MembershipMapUser[]
  /** null = 不改 owner；否则目标 owner（仅当前为 NULL 时写入） */
  setOwnerUserId: number | null
  /** null = 该 Repo 的 agentIds 无变化；数组 = 去重升序后的目标整数组 */
  agentIds: number[] | null
}

export interface BackfillPlan {
  repos: RepoMembershipPlan[]
  conflicts: MembershipConflict[]
  memberAdds: number
  ownerSets: number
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

function dedupeUsers(values: MembershipMapUser[]): MembershipMapUser[] {
  const seen = new Set<number>()
  const result: MembershipMapUser[] = []
  for (const user of values) {
    if (seen.has(user.userId)) continue
    seen.add(user.userId)
    result.push(user)
  }
  return result
}

/** map 的 repoName 允许是库名，或库名 + ' #<repoId>' 标签（生产 map 生成器的格式）。 */
function matchesRepoName(entry: MembershipMapEntry, state: RepoMembershipState): boolean {
  if (entry.repoName === undefined) return false
  return (
    entry.repoName === state.repoName || entry.repoName === state.repoName + ' #' + entry.repoId
  )
}

/** 纯计划函数：输入当前状态与 map，输出确定性回填计划；不触库、不写库。 */
export function planRepoMembership(
  map: MembershipMap,
  state: Map<number, RepoMembershipState>,
  options: { skipDeleted?: boolean; knownUserIds?: ReadonlySet<number> } = {},
): BackfillPlan {
  const skipDeleted = options.skipDeleted ?? true
  const knownUserIds = options.knownUserIds
  const result: BackfillPlan = {
    repos: [],
    conflicts: [],
    memberAdds: 0,
    ownerSets: 0,
    agentAdds: 0,
  }
  const seen = new Set<number>()
  for (const entry of map.entries) {
    if (seen.has(entry.repoId)) {
      result.conflicts.push({ kind: 'duplicate-entry', repoId: entry.repoId })
      continue
    }
    seen.add(entry.repoId)
    const current = state.get(entry.repoId)
    if (!current) {
      result.conflicts.push({ kind: 'repo-not-found', repoId: entry.repoId })
      result.repos.push({
        repoId: entry.repoId,
        repoName: entry.repoName ?? '',
        skipped: 'repo-not-found',
        addMembers: [],
        setOwnerUserId: null,
        agentIds: null,
      })
      continue
    }
    if (skipDeleted && current.deletedAt !== null) {
      result.conflicts.push({
        kind: 'repo-deleted',
        repoId: entry.repoId,
        repoName: current.repoName,
      })
      result.repos.push({
        repoId: entry.repoId,
        repoName: current.repoName,
        skipped: 'repo-deleted',
        addMembers: [],
        setOwnerUserId: null,
        agentIds: null,
      })
      continue
    }

    // map 身份校验：只报告，提示可能传了错库的 map
    if (entry.repoName === undefined) {
      result.conflicts.push({
        kind: 'repo-name-missing',
        repoId: entry.repoId,
        repoName: current.repoName,
      })
    } else if (!matchesRepoName(entry, current)) {
      result.conflicts.push({
        kind: 'repo-name-mismatch',
        repoId: entry.repoId,
        repoName: current.repoName,
        mapRepoName: entry.repoName,
      })
    }

    // owner：仅填 NULL，不覆盖；来源必须是 map 显式声明
    let setOwnerUserId: number | null = null
    if (entry.ownerUserId === undefined) {
      result.conflicts.push({
        kind: 'owner-unspecified',
        repoId: entry.repoId,
        repoName: current.repoName,
      })
    } else if (knownUserIds !== undefined && !knownUserIds.has(entry.ownerUserId)) {
      result.conflicts.push({
        kind: 'owner-user-not-found',
        repoId: entry.repoId,
        repoName: current.repoName,
        userId: entry.ownerUserId,
      })
    } else if (current.ownerUserId === null) {
      setOwnerUserId = entry.ownerUserId
    } else if (current.ownerUserId !== entry.ownerUserId) {
      result.conflicts.push({
        kind: 'owner-mismatch',
        repoId: entry.repoId,
        repoName: current.repoName,
        currentOwnerUserId: current.ownerUserId,
        mapOwnerUserId: entry.ownerUserId,
      })
    }

    // 成员：只新增；已存在的成员关系保留
    const existing = new Set(current.memberUserIds)
    const addMembers: MembershipMapUser[] = []
    for (const user of dedupeUsers(entryUsers(entry, map))) {
      if (existing.has(user.userId)) continue
      if (knownUserIds !== undefined && !knownUserIds.has(user.userId)) {
        result.conflicts.push({
          kind: 'member-user-not-found',
          repoId: entry.repoId,
          repoName: current.repoName,
          userId: user.userId,
        })
        continue
      }
      addMembers.push(user)
    }

    const targetAgents = sortedUnique([...current.agentIds, ...(entry.agentIds ?? [])])
    const changed =
      targetAgents.length !== current.agentIds.length ||
      targetAgents.some((value, index) => value !== current.agentIds[index])
    result.repos.push({
      repoId: entry.repoId,
      repoName: current.repoName,
      skipped: null,
      addMembers,
      setOwnerUserId,
      agentIds: changed ? targetAgents : null,
    })
    result.memberAdds += addMembers.length
    if (setOwnerUserId !== null) result.ownerSets += 1
    if (changed) result.agentAdds += targetAgents.length - current.agentIds.length
  }
  return result
}

/** 读取回填所需的最小状态（不做任何写）。 */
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
      ownerUserId: repos.ownerUserId,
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
      ownerUserId: row.ownerUserId === null ? null : Number(row.ownerUserId),
      memberUserIds: membersByRepo.get(repoId) ?? [],
      agentIds: Array.isArray(row.agentIds) ? [...row.agentIds].sort((a, b) => a - b) : [],
    })
  }
  return state
}

/** map 引用的用户 id（owner + members），用于校验是否真实存在。 */
export function collectReferencedUserIds(map: MembershipMap): number[] {
  const ids = new Set<number>()
  for (const entry of map.entries) {
    if (entry.ownerUserId !== undefined) ids.add(entry.ownerUserId)
    for (const user of entryUsers(entry, map)) ids.add(user.userId)
  }
  return [...ids]
}

export async function loadKnownUserIds(orm: ServerOrm, userIds: number[]): Promise<Set<number>> {
  const ids = [...new Set(userIds)].filter((id) => Number.isSafeInteger(id) && id > 0)
  if (ids.length === 0) return new Set()
  const rows = await orm.select({ id: users.id }).from(users).where(inArray(users.id, ids))
  return new Set(rows.map((row) => Number(row.id)))
}

/** 单事务写入整个计划；任一步失败整体回滚。owner 二次确认为 NULL 才写，保证只填空且并发安全。 */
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
      const setOwner =
        repo.setOwnerUserId !== null && locked.ownerUserId === null ? repo.setOwnerUserId : null
      if (repo.agentIds !== null || setOwner !== null) {
        await tx
          .update(repos)
          .set({
            ...(setOwner !== null ? { ownerUserId: setOwner } : {}),
            ...(repo.agentIds !== null ? { agentIds: repo.agentIds } : {}),
            updatedAt: at,
          })
          .where(eq(repos.id, repo.repoId))
      }
    }
  })
}

function formatConflict(conflict: MembershipConflict): string {
  switch (conflict.kind) {
    case 'repo-not-found':
      return 'repo-not-found repo=' + conflict.repoId
    case 'repo-deleted':
      return 'repo-deleted repo=' + conflict.repoId + ' ' + conflict.repoName
    case 'duplicate-entry':
      return 'duplicate-entry repo=' + conflict.repoId
    case 'repo-name-missing':
      return 'repo-name-missing repo=' + conflict.repoId + ' ' + conflict.repoName
    case 'repo-name-mismatch':
      return (
        'repo-name-mismatch repo=' +
        conflict.repoId +
        ' db=' +
        conflict.repoName +
        ' map=' +
        conflict.mapRepoName
      )
    case 'owner-unspecified':
      return 'owner-unspecified repo=' + conflict.repoId + ' ' + conflict.repoName
    case 'owner-mismatch':
      return (
        'owner-mismatch repo=' +
        conflict.repoId +
        ' ' +
        conflict.repoName +
        ' current=' +
        conflict.currentOwnerUserId +
        ' map=' +
        conflict.mapOwnerUserId
      )
    case 'owner-user-not-found':
      return (
        'owner-user-not-found repo=' +
        conflict.repoId +
        ' ' +
        conflict.repoName +
        ' userId=' +
        conflict.userId
      )
    case 'member-user-not-found':
      return (
        'member-user-not-found repo=' +
        conflict.repoId +
        ' ' +
        conflict.repoName +
        ' userId=' +
        conflict.userId
      )
  }
}

function formatReport(plan: BackfillPlan, apply: boolean): string {
  const lines: string[] = []
  lines.push('backfill-repo-membership ' + (apply ? 'APPLY' : 'DRY-RUN'))
  lines.push(
    'repos=' +
      plan.repos.length +
      ' memberAdds=' +
      plan.memberAdds +
      ' ownerSets=' +
      plan.ownerSets +
      ' agentAdds=' +
      plan.agentAdds +
      ' conflicts=' +
      plan.conflicts.length,
  )
  for (const repo of plan.repos) {
    if (repo.skipped !== null) {
      lines.push('  repo ' + repo.repoId + ' ' + repo.repoName + ': skip (' + repo.skipped + ')')
      continue
    }
    lines.push(
      '  repo ' +
        repo.repoId +
        ' ' +
        repo.repoName +
        ': +' +
        repo.addMembers.length +
        ' members, owner=' +
        (repo.setOwnerUserId === null ? 'unchanged' : String(repo.setOwnerUserId)) +
        ', agentIds=' +
        (repo.agentIds === null ? 'unchanged' : JSON.stringify(repo.agentIds)),
    )
  }
  if (plan.conflicts.length > 0) {
    lines.push('conflicts (' + plan.conflicts.length + '):')
    for (const conflict of plan.conflicts) lines.push('  ' + formatConflict(conflict))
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
  const write = options.write ?? ((value: string) => process.stdout.write(value + '\n'))
  const repoIds = options.map.entries.map((entry) => entry.repoId)
  const state = await loadRepoMembershipState(options.orm, repoIds)
  const knownUserIds = await loadKnownUserIds(options.orm, collectReferencedUserIds(options.map))
  const plan = planRepoMembership(options.map, state, { knownUserIds })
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
    throw new Error('Usage: backfill-repo-membership --map <path|-> [--apply] [--no-migrate]')
  const raw = readFileSync(mapPath === '-' ? 0 : mapPath, 'utf8')
  const map = JSON.parse(raw) as MembershipMap
  const database = await openDatabase(undefined, noMigrate ? { migrate: false } : {})
  try {
    await runBackfillRepoMembership({ orm: database.orm, map, apply })
  } finally {
    await database.close()
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
