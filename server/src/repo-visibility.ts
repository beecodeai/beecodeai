import { and, eq, exists, inArray, isNull, or } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { computers, repos, taskEvents, tasks, teamMembers, teams, users } from './db/schema.js'
import { resolvePrivilegedExecutorState } from './privileged-executor.js'
import { type HandlerCtx, RpcError } from './rpc.js'

/**
 * 权限的唯一判定：团队是业务与权限实体，代码库只是团队资源。
 * actor = { userId, isSuperAdmin }：Human 取本人；普通 Agent 取其 Computer owner（不继承超管）；
 * 特权执行者镜像任务负责人。可见团队 = owner ∪ teamMembers；system 团队对任何 actor 都不可见。
 */
export type RepoReadActor = { userId: number; isSuperAdmin: boolean }

/**
 * 允许在事务内做团队/库读/管理判定的 db 类型：ServerOrm 或事务句柄。
 * 与 active-agents.ts 的 ServerOrm | TaskTransaction 同构（union 上的 select 可编译）。
 */
type TransactionOrm = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]
export type RepoPermissionDb = ServerOrm | TransactionOrm

/** 可见集缓存 TTL（毫秒）：撤权/加权限/新建团队最多 1s 生效。 */
export const REPO_VISIBILITY_TTL_MS = 1000
/** 可见集缓存 LRU 上限（条）；正确性不依赖上限，只是内存硬边界。 */
export const REPO_VISIBILITY_CACHE_MAX_ENTRIES = 1024

type VisibilityCacheEntry = { ids: Set<number>; fetchedAt: number }
const visibilityCache = new Map<number, VisibilityCacheEntry>()

/** 仅测试用：清空可见集缓存，避免同进程内 TTL 窗口造成串扰。 */
export function clearRepoVisibilityCache(userId?: number): void {
  if (userId === undefined) visibilityCache.clear()
  else visibilityCache.delete(userId)
}

function cacheRead(userId: number): Set<number> | undefined {
  const entry = visibilityCache.get(userId)
  if (!entry) return undefined
  if (Date.now() - entry.fetchedAt > REPO_VISIBILITY_TTL_MS) {
    visibilityCache.delete(userId)
    return undefined
  }
  // LRU：命中即移到队尾（Map 保持插入顺序）。
  visibilityCache.delete(userId)
  visibilityCache.set(userId, entry)
  return entry.ids
}

function cacheWrite(userId: number, ids: Set<number>): void {
  visibilityCache.delete(userId)
  visibilityCache.set(userId, { ids, fetchedAt: Date.now() })
  while (visibilityCache.size > REPO_VISIBILITY_CACHE_MAX_ENTRIES) {
    const oldest = visibilityCache.keys().next().value
    if (oldest === undefined) break
    visibilityCache.delete(oldest)
  }
}

export function repoReadActorForHuman(userId: number, isSuperAdmin: boolean): RepoReadActor {
  return { userId, isSuperAdmin }
}

/** 读取用户的登录态行；不存在返回 undefined。active 语义的单一来源。 */
async function loadUserAuthState(db: RepoPermissionDb, userId: number) {
  const [row] = await db
    .select({ isSuperAdmin: users.isSuperAdmin, status: users.status })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  return row
}

/**
 * userId -> 当前 actor 的唯一实现（单真源）。
 * 现查 users，不复用 principal 快照：HTTP 可信任 authenticateHumanToken 的会话校验，
 * 而 WS 连接寿命长于认证时刻，必须现查，否则超管被降级后会假通过。
 * 账号不存在 -> AccountNotFound(404)；非 active -> AccountDisabled(401)，fail-closed。
 */
export async function resolveRepoReadActorForUser(
  db: RepoPermissionDb,
  userId: number,
): Promise<RepoReadActor> {
  const row = await loadUserAuthState(db, userId)
  if (!row) throw new RpcError('AccountNotFound', '账号不存在', undefined, 404)
  if (row.status !== 'active') throw new RpcError('AccountDisabled', '账号已停用', undefined, 401)
  return { userId, isSuperAdmin: row.isSuperAdmin === true }
}

export async function resolveRepoReadActor(ctx: HandlerCtx): Promise<RepoReadActor | null> {
  if (ctx.humanPrincipal)
    return repoReadActorForHuman(ctx.humanPrincipal.userId, ctx.humanPrincipal.isSuperAdmin)
  const agent = ctx.agentPrincipal
  // Agent 的业务身份取电脑 owner；普通 Agent 不继承 owner 的 isSuperAdmin。
  // 特权执行者镜像任务负责人（负责人 2026-10-13 口径），不再是全局超管等价。
  if (agent) {
    const state = await resolvePrivilegedExecutorState(ctx.deps.db.orm, agent.agentId, agent.taskId)
    if (state.privileged) {
      const owner = await resolveRepoReadActorForUser(ctx.deps.db.orm, state.ownerUserId)
      return { userId: owner.userId, isSuperAdmin: owner.isSuperAdmin }
    }
    const [row] = await ctx.deps.db.orm
      .select({ ownerUserId: computers.ownerUserId })
      .from(computers)
      .where(eq(computers.id, agent.computerId))
      .limit(1)
    if (!row) return null
    const owner = await resolveRepoReadActorForUser(ctx.deps.db.orm, Number(row.ownerUserId))
    // 普通 Agent 不继承电脑 owner 的 isSuperAdmin（既有口径，保持不变）。
    return { userId: owner.userId, isSuperAdmin: false }
  }
  const computerId = ctx.computerPrincipal?.computerId
  if (computerId !== undefined) {
    const [row] = await ctx.deps.db.orm
      .select({ ownerUserId: computers.ownerUserId })
      .from(computers)
      .where(eq(computers.id, computerId))
      .limit(1)
    if (!row) return null
    return resolveRepoReadActorForUser(ctx.deps.db.orm, Number(row.ownerUserId))
  }
  return null
}

export async function requireRepoReadActor(ctx: HandlerCtx): Promise<RepoReadActor> {
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  return actor
}

/**
 * 全量可见团队集合（fail-closed）：查询失败向上抛（不静默当空集）。
 * system 团队与软删团队对任何人（含超管）不可见。
 */
export async function visibleTeamIds(
  db: RepoPermissionDb,
  actor: RepoReadActor,
): Promise<Set<number>> {
  if (actor.isSuperAdmin) {
    const rows = await db
      .select({ id: teams.id })
      .from(teams)
      .where(and(isNull(teams.deletedAt), eq(teams.isSystem, false)))
    return new Set(rows.map((row) => Number(row.id)))
  }
  const cached = cacheRead(actor.userId)
  if (cached) return cached
  const rows = await db
    .select({ id: teams.id })
    .from(teams)
    .where(
      and(
        isNull(teams.deletedAt),
        eq(teams.isSystem, false),
        or(
          eq(teams.ownerUserId, actor.userId),
          exists(
            db
              .select({ id: teamMembers.id })
              .from(teamMembers)
              .where(and(eq(teamMembers.teamId, teams.id), eq(teamMembers.userId, actor.userId))),
          ),
        ),
      ),
    )
  const ids = new Set(rows.map((row) => Number(row.id)))
  cacheWrite(actor.userId, ids)
  return ids
}

/** 团队成员或超管；system/软删团队一律不可读。 */
export async function canReadTeam(
  db: RepoPermissionDb,
  actor: RepoReadActor | null,
  teamId: number,
): Promise<boolean> {
  if (!actor) return false
  if (actor.isSuperAdmin) {
    const [row] = await db
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.id, teamId), isNull(teams.deletedAt), eq(teams.isSystem, false)))
      .limit(1)
    return row !== undefined
  }
  return (await visibleTeamIds(db, actor)).has(teamId)
}

/** 团队 owner 或超管；system/软删团队一律不可治理。 */
export async function canGovernTeam(
  db: RepoPermissionDb,
  actor: RepoReadActor | null,
  teamId: number,
): Promise<boolean> {
  if (!actor) return false
  const [row] = await db
    .select({ ownerUserId: teams.ownerUserId, isSystem: teams.isSystem })
    .from(teams)
    .where(and(eq(teams.id, teamId), isNull(teams.deletedAt)))
    .limit(1)
  if (!row || row.isSystem) return false
  if (actor.isSuperAdmin) return true
  return Number(row.ownerUserId) === actor.userId
}

/** 可见库集合：由可见团队派生；软删库不入集。 */
export async function visibleRepoIds(
  db: RepoPermissionDb,
  actor: RepoReadActor,
): Promise<Set<number>> {
  const teamIds = [...(await visibleTeamIds(db, actor))]
  if (teamIds.length === 0) return new Set()
  const rows = await db
    .select({ id: repos.id })
    .from(repos)
    .where(and(inArray(repos.teamId, teamIds), isNull(repos.deletedAt)))
  return new Set(rows.map((row) => Number(row.id)))
}

/** 库所属团队（未软删）；库不存在/软删返回 undefined。 */
async function loadRepoTeamId(db: RepoPermissionDb, repoId: number): Promise<number | undefined> {
  const [row] = await db
    .select({ teamId: repos.teamId })
    .from(repos)
    .where(and(eq(repos.id, repoId), isNull(repos.deletedAt)))
    .limit(1)
  return row === undefined ? undefined : Number(row.teamId)
}

/** 库读/日常使用 = 库所属团队的成员；systemTest 库（system 团队）与软删库一律 false。 */
export async function canReadRepo(
  db: RepoPermissionDb,
  actor: RepoReadActor | null,
  repoId: number,
): Promise<boolean> {
  if (!actor) return false
  const teamId = await loadRepoTeamId(db, repoId)
  if (teamId === undefined) return false
  return canReadTeam(db, actor, teamId)
}

/** 成员级「使用」：委托 canReadRepo，保持调用点语义不变（凭证/记忆等日常协作）。 */
export async function canUseRepo(
  db: RepoPermissionDb,
  actor: RepoReadActor | null,
  repoId: number,
): Promise<boolean> {
  return canReadRepo(db, actor, repoId)
}

/**
 * 引用代码库写入闸：逐 id 要求 actor 当前可读（存在、未软删、团队成员/超管）。
 * 与 canReadRepo 同源；不可读一律 PermissionDenied，不静默忽略、不泄漏存在性。
 * 调用方只传"本次新增"的 id（存量 ref 不重复校验）。
 */
export async function resolveReferencedRepoIds(
  db: RepoPermissionDb,
  actor: RepoReadActor | null,
  ids: number[],
): Promise<number[]> {
  const unique = [...new Set(ids.map((id) => Number(id)))]
  if (unique.length === 0) return []
  for (const repoId of unique) {
    if (!(await canReadRepo(db, actor, repoId))) repoPermissionDenied()
  }
  return unique
}

/** 用户对某团队的访问事实（任务负责人资格 / 失权投影的判定输入）。 */
export interface TeamUserAccessFacts {
  userActive: boolean
  isSuperAdmin: boolean
  isTeamOwner: boolean
  isMember: boolean
}

/** 纯判定：active ∧（超管 ∨ 团队 owner ∨ 团队成员）。 */
export function isTeamAccessAllowed(facts: TeamUserAccessFacts): boolean {
  return facts.userActive && (facts.isSuperAdmin || facts.isTeamOwner || facts.isMember)
}

/** 单点加载 (teamId, userId) 的访问事实；团队不存在/软删/system 返回 null。 */
async function loadTeamUserAccessFacts(
  db: RepoPermissionDb,
  teamId: number,
  userId: number,
): Promise<TeamUserAccessFacts | null> {
  const [user, teamRows, memberRows] = await Promise.all([
    loadUserAuthState(db, userId),
    db
      .select({ ownerUserId: teams.ownerUserId, isSystem: teams.isSystem })
      .from(teams)
      .where(and(eq(teams.id, teamId), isNull(teams.deletedAt)))
      .limit(1),
    db
      .select({ id: teamMembers.id })
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
      .limit(1),
  ])
  const team = teamRows[0]
  if (!team || team.isSystem) return null
  return {
    userActive: user?.status === 'active',
    isSuperAdmin: user?.isSuperAdmin === true,
    isTeamOwner: Number(team.ownerUserId) === userId,
    isMember: memberRows.length > 0,
  }
}

/**
 * Task 负责人资格（AUTH-04）：目标用户存在 ∧ active ∧ 可见该团队（owner ∪ 成员 ∪ 超管）。
 * 直查不读可见集 1s 缓存——写入必须即时反映刚加入/刚移除的成员关系。
 */
export async function isTaskOwnerCandidate(
  db: RepoPermissionDb,
  teamId: number,
  userId: number,
): Promise<boolean> {
  const facts = await loadTeamUserAccessFacts(db, teamId, userId)
  return facts !== null && isTeamAccessAllowed(facts)
}

/**
 * 批量投影：这些任务行里，负责人已失去该团队访问权的任务 id。
 * 读时派生、不落库；判定与 isTaskOwnerCandidate 同源（isTeamAccessAllowed）。
 * 团队缺失/软删与 canReadTeam 一致地视为不可用；system 团队仅超管可访问。
 */
export async function ownerAccessDeniedTaskIds(
  db: RepoPermissionDb,
  rows: ReadonlyArray<{ id: number; teamId: number; ownerUserId: number | null }>,
): Promise<Set<number>> {
  const denied = new Set<number>()
  const scoped = rows.filter((row) => row.ownerUserId !== null)
  if (scoped.length === 0) return denied
  const userIds = [...new Set(scoped.map((row) => Number(row.ownerUserId)))]
  const teamIds = [...new Set(scoped.map((row) => Number(row.teamId)))]
  const [userRows, teamRows, memberRows] = await Promise.all([
    db
      .select({ id: users.id, status: users.status, isSuperAdmin: users.isSuperAdmin })
      .from(users)
      .where(inArray(users.id, userIds)),
    db
      .select({
        id: teams.id,
        ownerUserId: teams.ownerUserId,
        isSystem: teams.isSystem,
        deletedAt: teams.deletedAt,
      })
      .from(teams)
      .where(inArray(teams.id, teamIds)),
    db
      .select({ teamId: teamMembers.teamId, userId: teamMembers.userId })
      .from(teamMembers)
      .where(and(inArray(teamMembers.teamId, teamIds), inArray(teamMembers.userId, userIds))),
  ])
  const userById = new Map(userRows.map((row) => [Number(row.id), row]))
  const teamById = new Map(teamRows.map((row) => [Number(row.id), row]))
  const memberKeys = new Set(memberRows.map((row) => `${Number(row.teamId)}:${Number(row.userId)}`))
  for (const row of scoped) {
    const userId = Number(row.ownerUserId)
    const teamId = Number(row.teamId)
    const team = teamById.get(teamId)
    const user = userById.get(userId)
    const facts: TeamUserAccessFacts | null =
      team && team.deletedAt === null
        ? {
            userActive: user?.status === 'active',
            isSuperAdmin: user?.isSuperAdmin === true,
            isTeamOwner: Number(team.ownerUserId) === userId,
            isMember: memberKeys.has(`${teamId}:${userId}`),
          }
        : null
    // system 团队没有成员语义：除超管外一律失权。
    if (
      facts === null ||
      (team?.isSystem === true && !facts.isSuperAdmin) ||
      !isTeamAccessAllowed(facts)
    )
      denied.add(Number(row.id))
  }
  return denied
}

/**
 * 团队成员集合（owner ∪ teamMembers），供「读侧展示」与「使用准入」共用同一判定来源。
 * owner 与成员解耦：负责人不在 teamMembers 里，必须显式并入；重复行按 userId 去重。
 */
export async function teamMemberUserIds(
  db: RepoPermissionDb,
  teamId: number,
): Promise<Set<number>> {
  const [team] = await db
    .select({ ownerUserId: teams.ownerUserId })
    .from(teams)
    .where(and(eq(teams.id, teamId), isNull(teams.deletedAt)))
    .limit(1)
  if (!team) return new Set()
  const ids = new Set<number>([Number(team.ownerUserId)])
  const members = await db
    .select({ userId: teamMembers.userId })
    .from(teamMembers)
    .where(eq(teamMembers.teamId, teamId))
  for (const row of members) ids.add(Number(row.userId))
  return ids
}

/** 纯判定：actor 是否为团队 owner 或超管。供已持有 team 行的返回处使用。 */
export function isRepoGovernor(actor: RepoReadActor | null, ownerUserId: unknown): boolean {
  if (!actor) return false
  if (actor.isSuperAdmin) return true
  return ownerUserId !== null && ownerUserId !== undefined && Number(ownerUserId) === actor.userId
}

/** 团队级「治理」：owner 或超管。 */
export async function canGovernRepo(
  db: RepoPermissionDb,
  actor: RepoReadActor | null,
  repoId: number,
): Promise<boolean> {
  if (!actor) return false
  const teamId = await loadRepoTeamId(db, repoId)
  if (teamId === undefined) return false
  return canGovernTeam(db, actor, teamId)
}

/** 「我治理/参与的团队」= 我是 owner ∪ 成员；超管 = 全部非 system 团队。 */
export async function manageableTeamIds(
  db: RepoPermissionDb,
  actor: RepoReadActor,
): Promise<Set<number>> {
  if (actor.isSuperAdmin) {
    const rows = await db
      .select({ id: teams.id })
      .from(teams)
      .where(and(isNull(teams.deletedAt), eq(teams.isSystem, false)))
    return new Set(rows.map((row) => Number(row.id)))
  }
  const [memberRows, ownedRows] = await Promise.all([
    db
      .select({ teamId: teamMembers.teamId })
      .from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.teamId))
      .where(
        and(
          eq(teamMembers.userId, actor.userId),
          isNull(teams.deletedAt),
          eq(teams.isSystem, false),
        ),
      ),
    db
      .select({ id: teams.id })
      .from(teams)
      .where(
        and(
          eq(teams.ownerUserId, actor.userId),
          isNull(teams.deletedAt),
          eq(teams.isSystem, false),
        ),
      ),
  ])
  return new Set([
    ...memberRows.map((row) => Number(row.teamId)),
    ...ownedRows.map((row) => Number(row.id)),
  ])
}

/** 「我参与/负责的团队的库」= 我是成员 ∪ 我是 owner。用于全局列表与 canManage 判定。 */
export async function manageableRepoIds(
  db: RepoPermissionDb,
  actor: RepoReadActor,
): Promise<Set<number>> {
  const teamIds = [...(await manageableTeamIds(db, actor))]
  if (teamIds.length === 0) return new Set()
  const rows = await db
    .select({ id: repos.id })
    .from(repos)
    .where(and(inArray(repos.teamId, teamIds), isNull(repos.deletedAt)))
  return new Set(rows.map((row) => Number(row.id)))
}

export function repoPermissionDenied(): never {
  throw new RpcError('PermissionDenied', '你没有访问该代码库的权限，请联系团队负责人')
}

export function teamPermissionDenied(): never {
  throw new RpcError('PermissionDenied', '团队不存在或你没有权限')
}

/**
 * systemTest 自检库是 Server 懒建的全局隐藏库，没有 owner/成员（system-test-repo.ts）。
 * 它对库成员判定的豁免是同一个规则：会话 RPC（allowSystemTest）、task 读门、task 写判定
 * 共用这一处定义，避免三处各写一份字符串判断而漂移。
 */
export function isSystemTestRepoType(repoType: string | null | undefined): boolean {
  return repoType === 'systemTest'
}

/** 库存在且未软删；软删库按不存在交给原 handler 返回 404（不泄漏存在性）。 */
export async function repoExists(db: ServerOrm, repoId: number): Promise<boolean> {
  const [row] = await db
    .select({ id: repos.id })
    .from(repos)
    .where(and(eq(repos.id, repoId), isNull(repos.deletedAt)))
    .limit(1)
  return row !== undefined
}

export interface TaskReadTarget {
  id: number
  teamId: number
  /** system 团队：任务 ACL 的固定豁免（与旧 repoType='systemTest' 同一语义）。 */
  teamIsSystem: boolean
  teamDeleted: boolean
  repoId: number
  /** leftJoin 的库类型；仅在悬空 repoId 时为 null。 */
  repoType: string | null
  repoDeleted: boolean
}

export async function taskReadTarget(
  db: RepoPermissionDb,
  taskId: number,
): Promise<TaskReadTarget | undefined> {
  const [row] = await db
    .select({
      id: tasks.id,
      teamId: tasks.teamId,
      teamIsSystem: teams.isSystem,
      teamDeletedAt: teams.deletedAt,
      repoId: tasks.repoId,
      repoType: repos.repoType,
      repoDeletedAt: repos.deletedAt,
    })
    .from(tasks)
    .leftJoin(teams, eq(teams.id, tasks.teamId))
    .leftJoin(repos, eq(repos.id, tasks.repoId))
    .where(eq(tasks.id, taskId))
    .limit(1)
  if (!row) return undefined
  return {
    id: Number(row.id),
    teamId: Number(row.teamId),
    teamIsSystem: row.teamIsSystem === true,
    teamDeleted: row.teamDeletedAt !== null,
    repoId: Number(row.repoId),
    repoType: row.repoType,
    repoDeleted: row.repoDeletedAt !== null,
  }
}
