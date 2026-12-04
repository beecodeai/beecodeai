import { and, asc, sql as drizzleSql, eq, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import type { ServerOrm } from './db/database.js'
import {
  agents,
  computers,
  credentials,
  modelProviders,
  repos,
  sessions,
  tasks,
  teamMembers,
  teams,
  users,
} from './db/schema.js'
import { teamMemberUserIds } from './repo-visibility.js'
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
  computers,
  credentials,
  modelProviders,
  repos,
  sessions,
  tasks,
  teams,
} as const

export type RowTableName = keyof typeof rowTables

export async function getRow(
  db: ServerOrm,
  tableName: RowTableName,
  id: number,
): Promise<Record<string, unknown> | undefined> {
  if (tableName === 'computers') {
    const rows = await db.select().from(computers).where(eq(computers.id, id)).limit(1)
    return rows[0] as Record<string, unknown> | undefined
  }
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

export function numberArray(value: unknown): number[] {
  if (!Array.isArray(value) || !value.every((item) => Number.isInteger(item) && item > 0))
    throw new Error('InvalidCanonicalJson')
  return value
}

export function repoRow(row: Record<string, unknown>) {
  const workdirCacheJson = row.workdirCacheJson
  if (workdirCacheJson !== null && typeof workdirCacheJson !== 'string')
    throw new Error('InvalidCanonicalWorkdirCacheJson')
  return {
    id: Number(row.id),
    teamId: Number(row.teamId),
    name: String(row.name),
    repoType: String(row.repoType),
    computerId: row.computerId === null ? null : Number(row.computerId),
    gitUrl: row.gitUrl === null ? null : String(row.gitUrl),
    branch: row.branch === null ? 'main' : String(row.branch),
    giteaRepoName: row.giteaRepoName == null ? null : String(row.giteaRepoName),
    giteaSyncError: row.giteaSyncError == null ? null : String(row.giteaSyncError),
    localPath: row.localPath === null ? null : String(row.localPath),
    description: row.description === null ? null : String(row.description),
    subdirectory: row.subdirectory === null ? null : String(row.subdirectory),
    allowInitScript: row.allowInitScript === true,
    initSh: row.initSh === null ? null : String(row.initSh),
    workdirCacheJson,
    pinnedAt: row.pinnedAt == null ? null : Number(row.pinnedAt),
    archivedAt: row.archivedAt == null ? null : Number(row.archivedAt),
    deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  }
}

export function taskRow(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    repoId: Number(row.repoId),
    teamId: Number(row.teamId),
    ...(row.teamName == null ? {} : { teamName: String(row.teamName) }),
    ...(row.repoName == null ? {} : { repoName: String(row.repoName) }),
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
    // 外部对象键（来源 + 幂等）：不一定像 URL，原样返回。
    externalSourceKey: row.externalSourceKey == null ? null : String(row.externalSourceKey),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
    closedAt: row.closedAt === null ? null : Number(row.closedAt),
    isRecurring: row.isRecurring === true,
    // 重复任务系列 ID；普通任务为 null。
    recurringSeriesId: row.recurringSeriesId == null ? null : Number(row.recurringSeriesId),
    recurrenceRule: row.recurrenceRule === null ? null : String(row.recurrenceRule),
    dtstart: row.dtstart === null ? null : Number(row.dtstart),
    timezone: String(row.timezone),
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
  // 软删=删除：与 assertComputerControl 同口径，已删对象按不存在处理，不泄漏存在性。
  if (!computer || computer.deletedAt !== null)
    throw new RpcError('ComputerNotFound', '电脑不存在', {
      computerId,
    })
  return computer
}

export async function assertRepo(db: ServerOrm, repoId: number) {
  const repo = await getRow(db, 'repos', repoId)
  if (!repo || repo.deletedAt !== null) objectNotFound('repo', repoId)
  return repo
}

export interface TeamOwnerOut {
  userId: number
  displayName: string | null
  account: string | null
  status: string | null
}

/** owner 指向的 user 不存在时 displayName/account/status 为 null（显式标记不完整）。 */
export async function resolveTeamOwner(
  db: ServerOrm,
  ownerUserId: unknown,
): Promise<TeamOwnerOut | null> {
  if (ownerUserId === null || ownerUserId === undefined) return null
  const userId = Number(ownerUserId)
  const [user] = await db
    .select({ displayName: users.displayName, account: users.account, status: users.status })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  return {
    userId,
    displayName: user ? String(user.displayName) : null,
    account: user ? String(user.account) : null,
    status: user ? String(user.status) : null,
  }
}

export interface TeamMemberOut {
  userId: number
  displayName: string
  account: string
  status: string
}

/** (teamId,userId) 唯一，按 displayName 大小写不敏感 → userId 排序；不含 owner。 */
export async function teamMembersByTeam(
  db: ServerOrm,
  teamIds: number[],
): Promise<Map<number, TeamMemberOut[]>> {
  const result = new Map<number, TeamMemberOut[]>()
  for (const teamId of teamIds) result.set(teamId, [])
  if (teamIds.length === 0) return result
  const rows = await db
    .select({
      teamId: teamMembers.teamId,
      userId: teamMembers.userId,
      displayName: users.displayName,
      account: users.account,
      status: users.status,
    })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(
      and(
        inArray(teamMembers.teamId, teamIds),
        drizzleSql`${teamMembers.userId} <> ${teams.ownerUserId}`,
      ),
    )
    .orderBy(asc(drizzleSql`lower(${users.displayName})`), asc(teamMembers.userId))
  for (const row of rows) {
    result.get(Number(row.teamId))?.push({
      userId: Number(row.userId),
      displayName: String(row.displayName),
      account: String(row.account),
      status: String(row.status),
    })
  }
  return result
}

export type TeamAgentStatus = 'active' | 'unavailable' | 'unknown'

export interface TeamAgentOut {
  agentId: number
  name: string | null
  computerId: number | null
  ownerUserId: number | null
  status: TeamAgentStatus
  /** owner 账号状态（additive）：非 active 时展示“已停用”。 */
  ownerStatus: 'active' | 'disabled'
}

/**
 * 只返回「owner 仍是当前团队成员」且 Agent/Computer 未软删的 Agent（读侧过滤历史脏数据）。
 * 成员集合 = teams.ownerUserId ∪ teamMembers.userId，与 assertAllowedTaskAgentIds 同口径。
 * fail-closed：agent 行不存在（dangling）或 Computer 行缺失导致 owner 不可判 → 不返回。
 */
export async function teamAgentsByIds(
  db: ServerOrm,
  teamId: number,
  agentIds: number[],
): Promise<TeamAgentOut[]> {
  const unique = [...new Set(agentIds)].sort((a, b) => a - b)
  if (unique.length === 0) return []
  const [memberUserIds, rows] = await Promise.all([
    teamMemberUserIds(db, teamId),
    db
      .select({
        id: agents.id,
        name: agents.name,
        computerId: agents.computerId,
        ownerUserId: computers.ownerUserId,
        ownerStatus: users.status,
      })
      .from(agents)
      .innerJoin(computers, eq(computers.id, agents.computerId))
      .leftJoin(users, eq(users.id, computers.ownerUserId))
      .where(
        and(inArray(agents.id, unique), isNull(agents.deletedAt), isNull(computers.deletedAt)),
      ),
  ])
  const rowsById = new Map(rows.map((row) => [Number(row.id), row]))
  const result: TeamAgentOut[] = []
  for (const agentId of unique) {
    const row = rowsById.get(agentId)
    if (!row) continue
    if (!memberUserIds.has(Number(row.ownerUserId))) continue
    result.push({
      agentId,
      name: String(row.name),
      computerId: Number(row.computerId),
      ownerUserId: row.ownerUserId === null ? null : Number(row.ownerUserId),
      status: 'active',
      ownerStatus: row.ownerStatus === 'active' ? ('active' as const) : ('disabled' as const),
    })
  }
  return result
}

export type Register = (method: string, handler: RpcHandler) => void
