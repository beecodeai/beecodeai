import { and, eq, exists, inArray, isNull, or } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { computers, repoMembers, repos, tasks, users } from './db/schema.js'
import { resolvePrivilegedExecutorState } from './privileged-executor.js'
import { type HandlerCtx, RpcError } from './rpc.js'

/**
 * 代码库读权限的唯一判定（S2a 最小版：只覆盖 task / repo 两类资源）。
 * actor = { userId, isSuperAdmin }：Human 取本人；普通 Agent 取其 Computer owner（不继承超管）；
 * 特权执行者镜像任务负责人。visible = owner ∪ member；超管 = 全部存活库；软删库视为不存在。
 */
export type RepoReadActor = { userId: number; isSuperAdmin: boolean }

/**
 * 允许在事务内做库读/管理判定的 db 类型：ServerOrm 或事务句柄。
 * 与 active-agents.ts 的 ServerOrm | TaskTransaction 同构（union 上的 select 可编译）。
 */
type TransactionOrm = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]
export type RepoPermissionDb = ServerOrm | TransactionOrm

/** 可见集缓存 TTL（毫秒）：撤权/加权限/新建库最多 1s 生效。 */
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
  // 特权执行者改为镜像任务负责人（负责人 2026-10-13 口径），不再是全局超管等价。
  if (agent) {
    const state = await resolvePrivilegedExecutorState(ctx.deps.db.orm, agent.agentId, agent.taskId)
    // 特权执行者镜像任务负责人本人：业务身份与是否超管都取负责人，而不是电脑 owner，
    // 也不再无条件等同全局超管（负责人 2026-10-13 口径）。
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
 * 全量可见集白名单（fail-closed）：查询失败向上抛（不静默当空集）。
 * 软删库视为不存在，不入可见集。
 */
export async function visibleRepoIds(
  db: RepoPermissionDb,
  actor: RepoReadActor,
): Promise<Set<number>> {
  if (actor.isSuperAdmin) {
    const rows = await db.select({ id: repos.id }).from(repos).where(isNull(repos.deletedAt))
    return new Set(rows.map((row) => Number(row.id)))
  }
  const cached = cacheRead(actor.userId)
  if (cached) return cached
  const rows = await db
    .select({ id: repos.id })
    .from(repos)
    .where(
      and(
        isNull(repos.deletedAt),
        or(
          eq(repos.ownerUserId, actor.userId),
          exists(
            db
              .select({ id: repoMembers.id })
              .from(repoMembers)
              .where(and(eq(repoMembers.repoId, repos.id), eq(repoMembers.userId, actor.userId))),
          ),
        ),
      ),
    )
  const ids = new Set(rows.map((row) => Number(row.id)))
  cacheWrite(actor.userId, ids)
  return ids
}

export async function canReadRepo(
  db: RepoPermissionDb,
  actor: RepoReadActor | null,
  repoId: number,
): Promise<boolean> {
  if (!actor) return false
  const visible = await visibleRepoIds(db, actor)
  return visible.has(repoId)
}

/**
 * 引用代码库写入闸：逐 id 要求 actor 当前可读（存在、未软删、owner/成员/超管）。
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

/**
 * 引用库物化主体（任务负责人，缺失回退创建人）的可见库集合。
 * 主体缺失/停用 -> 空集（fail-closed，不抛错、不影响主库会话）。
 * 与 canReadRepo 同源（visibleRepoIds），不新增第二套判定。
 */
export async function referencedRepoSubjectVisibleIds(
  db: RepoPermissionDb,
  subjectUserId: number | null,
): Promise<Set<number>> {
  if (subjectUserId === null) return new Set()
  const row = await loadUserAuthState(db, subjectUserId)
  if (row?.status !== 'active') return new Set()
  return visibleRepoIds(db, { userId: subjectUserId, isSuperAdmin: row.isSuperAdmin === true })
}

/**
 * 库级「管理」：负责库成员（任意角色）或超管。用于库内凭证的建/改/删/共享、
 * 「自动带上」开关与共享 self-exit——这些是日常协作，不涉及库的治理。
 */
export async function canUseRepo(
  db: RepoPermissionDb,
  actor: RepoReadActor | null,
  repoId: number,
): Promise<boolean> {
  if (!actor) return false
  const [row] = await db
    .select({ ownerUserId: repos.ownerUserId })
    .from(repos)
    .where(and(eq(repos.id, repoId), isNull(repos.deletedAt)))
    .limit(1)
  if (!row) return false
  if (actor.isSuperAdmin) return true
  if (row.ownerUserId !== null && Number(row.ownerUserId) === actor.userId) return true
  const [member] = await db
    .select({ id: repoMembers.id })
    .from(repoMembers)
    .where(and(eq(repoMembers.repoId, repoId), eq(repoMembers.userId, actor.userId)))
    .limit(1)
  return member !== undefined
}

/** 用户对某库的访问事实（AUTH-04 判定输入）。 */
export interface RepoUserAccessFacts {
  userActive: boolean
  isSuperAdmin: boolean
  isRepoOwner: boolean
  isMember: boolean
}

/**
 * 纯判定：active ∧（超管 ∨ 库负责人 ∨ 库成员）。
 * 「负责人资格」与「任务负责人失权投影」共用这一份规则，避免两套口径漂移。
 */
export function isRepoAccessAllowed(facts: RepoUserAccessFacts): boolean {
  return facts.userActive && (facts.isSuperAdmin || facts.isRepoOwner || facts.isMember)
}

/** 单点加载 (repoId, userId) 的访问事实；库不存在/软删返回 null。 */
async function loadRepoUserAccessFacts(
  db: RepoPermissionDb,
  repoId: number,
  userId: number,
): Promise<RepoUserAccessFacts | null> {
  const [user, repoRows, memberRows] = await Promise.all([
    loadUserAuthState(db, userId),
    db
      .select({ ownerUserId: repos.ownerUserId })
      .from(repos)
      .where(and(eq(repos.id, repoId), isNull(repos.deletedAt)))
      .limit(1),
    db
      .select({ id: repoMembers.id })
      .from(repoMembers)
      .where(and(eq(repoMembers.repoId, repoId), eq(repoMembers.userId, userId)))
      .limit(1),
  ])
  const repo = repoRows[0]
  if (!repo) return null
  return {
    userActive: user?.status === 'active',
    isSuperAdmin: user?.isSuperAdmin === true,
    isRepoOwner: repo.ownerUserId !== null && Number(repo.ownerUserId) === userId,
    isMember: memberRows.length > 0,
  }
}

/**
 * Task 负责人资格（AUTH-04）：目标用户存在 ∧ active ∧ 可见该 Repo（owner ∪ 成员 ∪ 超管）。
 * 直查不读可见集 1s 缓存——写入必须即时反映刚加入/刚移除的成员关系。
 */
export async function isRepoOwnerCandidate(
  db: RepoPermissionDb,
  repoId: number,
  userId: number,
): Promise<boolean> {
  const facts = await loadRepoUserAccessFacts(db, repoId, userId)
  return facts !== null && isRepoAccessAllowed(facts)
}

/**
 * 批量投影：这些任务行里，负责人已失去该库访问权的任务 id。
 * 读时派生、不落库；判定与 isRepoOwnerCandidate 同源（isRepoAccessAllowed）。
 * 库缺失/软删与 canUseRepo 一致地视为不可用。
 */
export async function ownerAccessDeniedTaskIds(
  db: RepoPermissionDb,
  rows: ReadonlyArray<{ id: number; repoId: number; ownerUserId: number | null }>,
): Promise<Set<number>> {
  const denied = new Set<number>()
  const scoped = rows.filter((row) => row.ownerUserId !== null)
  if (scoped.length === 0) return denied
  const userIds = [...new Set(scoped.map((row) => Number(row.ownerUserId)))]
  const repoIds = [...new Set(scoped.map((row) => Number(row.repoId)))]
  const [userRows, repoRows, memberRows] = await Promise.all([
    db
      .select({ id: users.id, status: users.status, isSuperAdmin: users.isSuperAdmin })
      .from(users)
      .where(inArray(users.id, userIds)),
    db
      .select({ id: repos.id, ownerUserId: repos.ownerUserId })
      .from(repos)
      .where(and(inArray(repos.id, repoIds), isNull(repos.deletedAt))),
    db
      .select({ repoId: repoMembers.repoId, userId: repoMembers.userId })
      .from(repoMembers)
      .where(and(inArray(repoMembers.repoId, repoIds), inArray(repoMembers.userId, userIds))),
  ])
  const userById = new Map(userRows.map((row) => [Number(row.id), row]))
  const repoById = new Map(repoRows.map((row) => [Number(row.id), row]))
  const memberKeys = new Set(memberRows.map((row) => `${Number(row.repoId)}:${Number(row.userId)}`))
  for (const row of scoped) {
    const userId = Number(row.ownerUserId)
    const repoId = Number(row.repoId)
    const repo = repoById.get(repoId)
    const user = userById.get(userId)
    const facts: RepoUserAccessFacts | null = repo
      ? {
          userActive: user?.status === 'active',
          isSuperAdmin: user?.isSuperAdmin === true,
          isRepoOwner: repo.ownerUserId !== null && Number(repo.ownerUserId) === userId,
          isMember: memberKeys.has(`${repoId}:${userId}`),
        }
      : null
    if (facts === null || !isRepoAccessAllowed(facts)) denied.add(Number(row.id))
  }
  return denied
}

/**
 * 库成员集合（负责人 ∪ repoMembers.userId），供「读侧展示」与「使用准入」共用同一判定来源。
 * owner 与成员解耦：负责人不在 repoMembers 里，必须显式并入。
 */
export async function repoMemberUserIds(
  db: RepoPermissionDb,
  repoId: number,
): Promise<Set<number>> {
  const [repo] = await db
    .select({ ownerUserId: repos.ownerUserId })
    .from(repos)
    .where(eq(repos.id, repoId))
    .limit(1)
  const ids = new Set<number>()
  if (repo?.ownerUserId !== null && repo?.ownerUserId !== undefined)
    ids.add(Number(repo.ownerUserId))
  const members = await db
    .select({ userId: repoMembers.userId })
    .from(repoMembers)
    .where(eq(repoMembers.repoId, repoId))
  for (const row of members) ids.add(Number(row.userId))
  return ids
}

/**
 * 纯判定：actor 是否为「该行的负责人」或超管。供已持有 repo 行的返回处使用，
 * 避免为每个 list 行再查一次库；语义与 canGovernRepo 完全一致。
 */
export function isRepoGovernor(actor: RepoReadActor | null, ownerUserId: unknown): boolean {
  if (!actor) return false
  if (actor.isSuperAdmin) return true
  return ownerUserId !== null && ownerUserId !== undefined && Number(ownerUserId) === actor.userId
}

/**
 * 库级「治理」：仅现负责人（repos.ownerUserId）或超管。用于改负责人、加删成员、删库。
 * owner 为空时只有超管可操作（避免任一可读者把自己提为负责人）。
 */
export async function canGovernRepo(
  db: ServerOrm,
  actor: RepoReadActor | null,
  repoId: number,
): Promise<boolean> {
  if (!actor) return false
  if (actor.isSuperAdmin) return true
  const [row] = await db
    .select({ ownerUserId: repos.ownerUserId })
    .from(repos)
    .where(eq(repos.id, repoId))
    .limit(1)
  return row !== undefined && isRepoGovernor(actor, row.ownerUserId)
}

/** 「我参与/负责的库」= 我是成员 ∪ 我是负责人。用于全局列表与 canManage 判定。 */
export async function manageableRepoIds(
  db: RepoPermissionDb,
  actor: RepoReadActor,
): Promise<Set<number>> {
  const [memberRows, ownedRows] = await Promise.all([
    db
      .select({ repoId: repoMembers.repoId })
      .from(repoMembers)
      .innerJoin(repos, eq(repos.id, repoMembers.repoId))
      .where(and(eq(repoMembers.userId, actor.userId), isNull(repos.deletedAt))),
    db
      .select({ id: repos.id })
      .from(repos)
      .where(and(eq(repos.ownerUserId, actor.userId), isNull(repos.deletedAt))),
  ])
  return new Set([
    ...memberRows.map((row) => Number(row.repoId)),
    ...ownedRows.map((row) => Number(row.id)),
  ])
}

export function repoPermissionDenied(): never {
  throw new RpcError('PermissionDenied', '你没有访问该代码库的权限，请联系负责人')
}

/**
 * systemTest 自检库是 Server 启动时创建的全局隐藏库，没有 owner/成员（system-test-repo.ts）。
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
  repoId: number
  /** leftJoin 的库类型；仅在悬空 repoId 时为 null。 */
  repoType: string | null
  repoDeleted: boolean
}

export async function taskReadTarget(
  db: ServerOrm,
  taskId: number,
): Promise<TaskReadTarget | undefined> {
  const [row] = await db
    .select({
      id: tasks.id,
      repoId: tasks.repoId,
      repoType: repos.repoType,
      repoDeletedAt: repos.deletedAt,
    })
    .from(tasks)
    .leftJoin(repos, eq(repos.id, tasks.repoId))
    .where(eq(tasks.id, taskId))
    .limit(1)
  if (!row) return undefined
  return {
    id: Number(row.id),
    repoId: Number(row.repoId),
    repoType: row.repoType,
    repoDeleted: row.repoDeletedAt !== null,
  }
}
