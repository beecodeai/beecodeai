import { and, asc, sql as drizzleSql, eq, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import type { ServerOrm } from './db/database.js'
import {
  agents,
  collections,
  computers,
  credentialRepos,
  credentials,
  modelProviders,
  repoMembers,
  repos,
  repoUserPrefs,
  sessions,
  tasks,
  users,
} from './db/schema.js'
import { repoMemberUserIds } from './repo-visibility.js'
import { RpcError, type RpcHandler } from './rpc.js'
import './zod-locale.js'

export const IdSchema = z.number().int().positive().safe()
export const NameSchema = z.string().trim().min(1)
/** 可空 HTTP(S) URL：空串与 null 都归一为 null；非法 URL 走校验错误（不是抛异常）。 */
export const NullableHttpUrlSchema = z.union([
  z
    .string()
    .trim()
    .url({ protocol: /^https?$/ }),
  z.literal('').transform(() => null),
  z.null(),
])

export function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw)
  if (!result.success)
    throw new RpcError('InvalidParams', result.error.issues[0]?.message ?? '参数错误')
  return result.data
}

/** 转义 Markdown 链接可见文字中的 \\ [ ]，避免用户标题破坏链接语法。 */
export function markdownLinkText(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('[', '\\[').replaceAll(']', '\\]')
}

export function sql(ctx: Parameters<RpcHandler>[0]): ServerOrm {
  return ctx.deps.db.orm
}

const rowTables = {
  agents,
  collections,
  computers,
  credentials,
  modelProviders,
  repos,
  sessions,
  tasks,
} as const

export type RowTableName = keyof typeof rowTables

export async function getRow(
  db: ServerOrm,
  tableName: RowTableName,
  id: number,
): Promise<Record<string, unknown> | undefined> {
  const table = rowTables[tableName]
  const rows = await db.select().from(table).where(eq(table.id, id)).limit(1)
  return rows[0] as Record<string, unknown> | undefined
}

export function objectNotFound(type: string, id: string | number): never {
  throw new RpcError('ObjectNotFound', '对象不存在', {
    objectType: type,
    objectId: String(id),
  })
}
export const stamp = () => Date.now()

export function stringArray(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string'))
    throw new Error('InvalidCanonicalJson')
  return value
}

export function numberArray(value: unknown): number[] {
  if (!Array.isArray(value) || !value.every((item) => Number.isInteger(item) && item > 0))
    throw new Error('InvalidCanonicalJson')
  return value
}

export function repoRow(row: Record<string, unknown>, credentialIds: number[]) {
  const workdirCacheJson = row.workdirCacheJson
  if (workdirCacheJson !== null && typeof workdirCacheJson !== 'string')
    throw new Error('InvalidCanonicalWorkdirCacheJson')
  return {
    id: Number(row.id),
    ownerUserId: row.ownerUserId === null ? null : Number(row.ownerUserId),
    name: String(row.name),
    repoType: String(row.repoType),
    computerId: row.computerId === null ? null : Number(row.computerId),
    gitUrl: row.gitUrl === null ? null : String(row.gitUrl),
    branch: row.branch === null ? 'main' : String(row.branch),
    localPath: row.localPath === null ? null : String(row.localPath),
    description: row.description === null ? null : String(row.description),
    subdirectory: row.subdirectory === null ? null : String(row.subdirectory),
    allowInitScript: row.allowInitScript === true,
    initSh: row.initSh === null ? null : String(row.initSh),
    workdirCacheJson,
    credentialIds,
    deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  }
}

/** 事务内外都能用的查询句柄（union 上的 select 可编译，见 repo-visibility.ts 同款）。 */
type CredentialQueryDb = ServerOrm | Parameters<Parameters<ServerOrm['transaction']>[0]>[0]

export async function repoCredentialIdsMap(
  db: CredentialQueryDb,
  repoIds: number[],
): Promise<Map<number, number[]>> {
  const result = new Map<number, number[]>()
  for (const repoId of repoIds) result.set(repoId, [])
  if (repoIds.length === 0) return result
  const rows = await db
    .select({ id: credentials.id, repoId: credentialRepos.repoId })
    .from(credentialRepos)
    .innerJoin(credentials, eq(credentials.id, credentialRepos.credentialId))
    .innerJoin(repos, eq(repos.id, credentials.repoId))
    .where(
      and(
        inArray(credentialRepos.repoId, repoIds),
        eq(credentialRepos.autoMaterialize, true),
        isNull(credentials.deletedAt),
        // owner 库已删 → 凭证冻结，不再自动带上。
        isNull(repos.deletedAt),
      ),
    )
    .orderBy(asc(credentials.id))
  for (const row of rows) result.get(Number(row.repoId))?.push(Number(row.id))
  return result
}

/**
 * 当前用户对一批 repo 的置顶时间（repoUserPrefs.pinnedAt）；未置顶/无行不出现。
 * userId 为空（Agent 调用）或 repoIds 为空时返回空 Map。
 */
export async function repoPinnedAtMap(
  db: ServerOrm,
  userId: number | undefined,
  repoIds: number[],
): Promise<Map<number, number>> {
  const result = new Map<number, number>()
  if (userId === undefined || repoIds.length === 0) return result
  const rows = await db
    .select({ repoId: repoUserPrefs.repoId, pinnedAt: repoUserPrefs.pinnedAt })
    .from(repoUserPrefs)
    .where(and(eq(repoUserPrefs.userId, userId), inArray(repoUserPrefs.repoId, repoIds)))
  for (const row of rows) {
    if (row.pinnedAt !== null) result.set(Number(row.repoId), Number(row.pinnedAt))
  }
  return result
}

export function taskRow(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    repoId: Number(row.repoId),
    title: String(row.title),
    description: String(row.description),
    status: String(row.status),
    agentIds: numberArray(row.agentIds),
    pausedAgentIds: numberArray(row.pausedAgentIds),
    executorAgentId: row.executorAgentId === null ? null : Number(row.executorAgentId),
    reviewerAgentId: row.reviewerAgentId === null ? null : Number(row.reviewerAgentId),
    ownerUserId: row.ownerUserId == null ? null : Number(row.ownerUserId),
    createdByUserId: row.createdByUserId == null ? null : Number(row.createdByUserId),
    lastEventId: row.lastEventId === null ? null : Number(row.lastEventId),
    relatedIds: numberArray(row.relatedIds),
    parentTaskId: row.parentTaskId == null ? null : Number(row.parentTaskId),
    sourceEventId: row.sourceEventId == null ? null : Number(row.sourceEventId),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
    closedAt: row.closedAt === null ? null : Number(row.closedAt),
    isRecurring: row.isRecurring === true,
    // 运行时置顶语义是 per-user taskUserStates.pinnedAt（见 task-collaboration）。
    // 这里保留过渡 wire 字段恒为 false：daemon 旧版 schema 仍必填该字段，
    // 待「该部署无旧 daemon」后由独立任务删除（任务 #43993 D2-A）。
    isPinned: false,
    recurrenceRule: row.recurrenceRule === null ? null : String(row.recurrenceRule),
    dtstart: row.dtstart === null ? null : Number(row.dtstart),
    lastTriggeredAt: row.lastTriggeredAt === null ? null : Number(row.lastTriggeredAt),
    recurringAgentIds: numberArray(row.recurringAgentIds),
    nextRunAt: row.nextRunAt === null ? null : Number(row.nextRunAt),
    workflowStage: String(row.workflowStage),
    privilegedMode: row.privilegedMode === true,
    credentialIds: numberArray(row.credentialIds),
    referencedRepoIds: numberArray(row.referencedRepoIds),
    autoFollowUpEnabled: row.autoFollowUpEnabled === true,
    autoFollowUpLastActivityAt:
      row.autoFollowUpLastActivityAt === null ? null : Number(row.autoFollowUpLastActivityAt),
  }
}

/**
 * task/list 的列表投影：与 taskRow 相同但不返回 description。
 * 列表卡片不渲染描述，去掉大字段以压小分页载荷；描述只在 task/get 等详情接口返回。
 */
export function taskListRow(row: Record<string, unknown>, ownerAccessDenied: boolean) {
  const result: Record<string, unknown> = { ...taskRow(row), ownerAccessDenied }
  delete result.description
  return result
}

export async function assertComputer(db: ServerOrm, computerId: number) {
  const computer = await getRow(db, 'computers', computerId)
  if (!computer)
    throw new RpcError('ComputerNotFound', '电脑不存在', {
      computerId,
    })
  if (computer.deletedAt !== null)
    throw new RpcError('ComputerDeleted', '电脑已被删除', {
      computerId,
    })
  return computer
}

export async function assertRepo(db: ServerOrm, repoId: number) {
  const repo = await getRow(db, 'repos', repoId)
  if (!repo || repo.repoType === 'systemTest' || repo.deletedAt !== null)
    objectNotFound('repo', repoId)
  return repo
}

export interface RepoOwnerOut {
  userId: number
  displayName: string | null
  status: string | null
}

/** owner 只是 repos.ownerUserId 标记；指向的 user 不存在时 displayName/status 为 null（显式标记不完整）。 */
export async function resolveRepoOwner(
  db: ServerOrm,
  ownerUserId: unknown,
): Promise<RepoOwnerOut | null> {
  if (ownerUserId === null || ownerUserId === undefined) return null
  const userId = Number(ownerUserId)
  const [user] = await db
    .select({ displayName: users.displayName, status: users.status })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  return {
    userId,
    displayName: user ? String(user.displayName) : null,
    status: user ? String(user.status) : null,
  }
}

export interface RepoMemberOut {
  userId: number
  role: string
  displayName: string
  status: string
}

/** (repoId,userId) 唯一，按 maintainer 优先 → displayName 大小写不敏感 → userId 排序。 */
export async function repoMembersByRepo(
  db: ServerOrm,
  repoIds: number[],
): Promise<Map<number, RepoMemberOut[]>> {
  const result = new Map<number, RepoMemberOut[]>()
  for (const repoId of repoIds) result.set(repoId, [])
  if (repoIds.length === 0) return result
  const rows = await db
    .select({
      repoId: repoMembers.repoId,
      userId: repoMembers.userId,
      role: repoMembers.role,
      displayName: users.displayName,
      status: users.status,
    })
    .from(repoMembers)
    .innerJoin(users, eq(users.id, repoMembers.userId))
    .where(inArray(repoMembers.repoId, repoIds))
    .orderBy(
      asc(drizzleSql`CASE WHEN ${repoMembers.role} = 'maintainer' THEN 0 ELSE 1 END`),
      asc(drizzleSql`lower(${users.displayName})`),
      asc(repoMembers.userId),
    )
  for (const row of rows) {
    result.get(Number(row.repoId))?.push({
      userId: Number(row.userId),
      role: String(row.role),
      displayName: String(row.displayName),
      status: String(row.status),
    })
  }
  return result
}

export type RepoAgentStatus = 'active' | 'unavailable' | 'unknown'

export interface RepoAgentOut {
  agentId: number
  name: string | null
  computerId: number | null
  status: RepoAgentStatus
  /** owner 账号状态（additive）：非 active 时展示“已停用”，候选接口按此过滤。 */
  ownerStatus: 'active' | 'disabled'
}

/**
 * 只返回「owner 仍是当前库成员」的 Agent（读侧过滤非成员脏数据），保留 active/unavailable。
 * 成员集合 = repos.ownerUserId ∪ repoMembers.userId，与 assertAllowedTaskAgentIds 同口径。
 * fail-closed：agent 行不存在（dangling）或 Computer 行缺失导致 owner 不可判 → 不返回。
 * active = agent 未软删 且 其 Computer 未软删；owner 非成员 → 直接过滤。
 */
export async function repoAgentsByIds(
  db: ServerOrm,
  repoId: number,
  agentIds: number[],
): Promise<RepoAgentOut[]> {
  const unique = [...new Set(agentIds)].sort((a, b) => a - b)
  if (unique.length === 0) return []
  const [memberUserIds, rows] = await Promise.all([
    repoMemberUserIds(db, repoId),
    db
      .select({
        id: agents.id,
        name: agents.name,
        computerId: agents.computerId,
        deletedAt: agents.deletedAt,
        computerDeletedAt: computers.deletedAt,
        ownerUserId: computers.ownerUserId,
        ownerStatus: users.status,
      })
      .from(agents)
      .innerJoin(computers, eq(computers.id, agents.computerId))
      .leftJoin(users, eq(users.id, computers.ownerUserId))
      .where(inArray(agents.id, unique)),
  ])
  const rowsById = new Map(rows.map((row) => [Number(row.id), row]))
  const result: RepoAgentOut[] = []
  for (const agentId of unique) {
    const row = rowsById.get(agentId)
    if (!row) continue
    if (!memberUserIds.has(Number(row.ownerUserId))) continue
    const available = row.deletedAt === null && row.computerDeletedAt === null
    result.push({
      agentId,
      name: String(row.name),
      computerId: Number(row.computerId),
      status: available ? ('active' as const) : ('unavailable' as const),
      ownerStatus: row.ownerStatus === 'active' ? ('active' as const) : ('disabled' as const),
    })
  }
  return result
}

/** 一次查询取得全部可用 Agent ID，供 repo/list 统计 active 数量，避免 per-repo count。 */
export async function activeAgentIdSet(db: ServerOrm): Promise<Set<number>> {
  const rows = await db
    .select({ id: agents.id })
    .from(agents)
    .innerJoin(computers, eq(computers.id, agents.computerId))
    .where(and(isNull(agents.deletedAt), isNull(computers.deletedAt)))
  return new Set(rows.map((row) => Number(row.id)))
}

export type Register = (method: string, handler: RpcHandler) => void
