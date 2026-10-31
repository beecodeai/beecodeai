import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { taskRow } from './business-shared.js'
import type { ServerOrm } from './db/database.js'
import { agents, computers, repos, taskEvents, taskUserStates, teams, users } from './db/schema.js'
import { enrichPullRequestLinks } from './pull-request-links.js'
import {
  ownerAccessDeniedTaskIds,
  type RepoReadActor,
  teamMemberUserIds,
} from './repo-visibility.js'
import { RpcError } from './rpc.js'
import type { TaskTransaction } from './task-events.js'
import {
  agentTaskViews,
  credentialTaskView,
  referencedRepoTaskView,
  relatedTaskView,
  sourceTaskIdOfEvent,
} from './task-reference-views.js'

/**
 * 任务协作（S1）共享判定与状态写入。
 * 单一实现：候选人过滤、@ 水位、per-user 状态 upsert 都从这里走。
 */

/** 返回 userIds 中真实存在且 active 的用户，保持输入顺序。 */
export async function activeUserIdsInOrder(
  db: Pick<ServerOrm, 'select'>,
  userIds: number[],
): Promise<number[]> {
  const unique = [...new Set(userIds)]
  if (unique.length === 0) return []
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, unique), eq(users.status, 'active')))
  const active = new Set(rows.map((row) => Number(row.id)))
  return unique.filter((id) => active.has(id))
}

/**
 * 可 @ / 可设为成员的智能体（Boss 211022：Agent 是个人资源，入任务=临时共享）：
 * 本任务已有 ∪ {库共享 agentIds 中 owner 仍是成员的} ∪ {owner == actor 的 Agent} ∪ 超管任意。
 * 违规抛 AgentNotAvailable(409)：owner 停用或不在候选范围；Agent 的 Computer 已软删抛
 * ComputerDeleted(409)（复用既有错误码）。只读校验，不改数据。
 */
export async function assertAllowedTaskAgentIds(
  db: TaskTransaction,
  params: {
    actor: RepoReadActor | null
    teamId: number
    memberIds: number[]
    agentIds: number[]
  },
): Promise<void> {
  const requested = [...new Set(params.agentIds)]
  if (requested.length === 0) return
  const actor = params.actor
  const inTask = new Set<number>(params.memberIds.map((id) => Number(id)))
  const owners = await db
    .select({
      id: agents.id,
      computerId: computers.id,
      computerDeletedAt: computers.deletedAt,
      ownerUserId: computers.ownerUserId,
      ownerStatus: users.status,
    })
    .from(agents)
    .innerJoin(computers, eq(computers.id, agents.computerId))
    .leftJoin(users, eq(users.id, computers.ownerUserId))
    .where(inArray(agents.id, requested))
  const ownerById = new Map(
    owners.map((row) => [
      Number(row.id),
      row.ownerUserId === null ? null : Number(row.ownerUserId),
    ]),
  )
  const ownerStatusById = new Map(owners.map((row) => [Number(row.id), row.ownerStatus]))
  const computerById = new Map(
    owners.map((row) => [
      Number(row.id),
      { id: Number(row.computerId), deletedAt: row.computerDeletedAt },
    ]),
  )
  // owner 停用 / Computer 已删只拦“新增”：inTask 存量豁免必须在前
  // （workflow-routes.ts 周期编辑全量传 recurringAgentIds）。
  for (const id of requested) {
    if (inTask.has(id)) continue
    if (ownerStatusById.get(id) !== 'active')
      throw new RpcError('AgentNotAvailable', '该智能体的所有者已停用', { agentId: id })
    const computer = computerById.get(id)
    if (computer && computer.deletedAt !== null)
      throw new RpcError('ComputerDeleted', '电脑已删除', {
        agentId: id,
        computerId: computer.id,
      })
  }
  if (actor?.isSuperAdmin) return
  const [team] = await db
    .select({ agentIds: teams.agentIds })
    .from(teams)
    .where(eq(teams.id, params.teamId))
    .limit(1)
  const memberUserIds = await teamMemberUserIds(db, params.teamId)
  const repoAgentIds = new Set<number>((team?.agentIds ?? []).map((id) => Number(id)))
  for (const id of requested) {
    if (inTask.has(id)) continue
    const owner = ownerById.get(id) ?? null
    if (owner !== null && actor !== null && owner === actor.userId) continue
    if (owner !== null && repoAgentIds.has(id) && memberUserIds.has(owner)) continue
    throw new RpcError('AgentNotAvailable', '该智能体不在此任务的可用范围内', { agentId: id })
  }
}

export interface TaskUserStatePatch {
  lastReadEventId?: number
  pinnedAt?: number | null
  watching?: boolean
  lastMentionEventId?: number | null
}

/** upsert 当前用户对任务的状态；未提供的列保持原值（insert 用默认值）。 */
export async function upsertTaskUserState(
  db: TaskTransaction,
  userId: number,
  taskId: number,
  patch: TaskUserStatePatch,
): Promise<void> {
  const now = Date.now()
  const base = { userId, taskId, updatedAt: now, ...patch }
  await db
    .insert(taskUserStates)
    .values(base)
    .onConflictDoUpdate({
      target: [taskUserStates.userId, taskUserStates.taskId],
      set: { ...patch, updatedAt: now },
    })
}

export type TaskUserStateRow = {
  lastReadEventId: number
  pinnedAt: number | null
  watching: boolean
  lastMentionEventId: number | null
}

export function userStateFields(state: TaskUserStateRow | undefined) {
  const lastReadEventId = state?.lastReadEventId ?? 0
  const lastMentionEventId = state?.lastMentionEventId ?? null
  return {
    lastReadEventId,
    pinnedAt: state?.pinnedAt ?? null,
    watching: state?.watching ?? false,
    lastMentionEventId,
    mentioned: lastMentionEventId !== null && lastReadEventId < lastMentionEventId,
  }
}

/** 单任务快照的 principal；Agent 的 userId 为 null。 */
export interface TaskStatePrincipal {
  userId: number | null
  agentId: number | null
}

/** 从 HandlerCtx 提取 principal（Human/Agent 二选一）。 */
export function taskStatePrincipal(ctx: {
  humanPrincipal?: { userId: number } | null
  agentPrincipal?: { agentId: number } | null
}): TaskStatePrincipal {
  return {
    userId: ctx.humanPrincipal?.userId ?? null,
    agentId: ctx.agentPrincipal?.agentId ?? null,
  }
}

/**
 * 单任务快照的 per-user 主体：Human 读自己；任务在岗 Agent 读任务 owner；
 * 其他 Agent 无个人状态。写仍由 taskPreferenceUserId 限定 executor。
 */
export function taskStateUserIdForRead(
  principal: TaskStatePrincipal,
  task: { ownerUserId: number | null; agentIds: number[] },
): number | null {
  if (principal.userId !== null) return principal.userId
  if (principal.agentId === null) return null
  if (!task.agentIds.includes(principal.agentId)) return null
  if (task.ownerUserId === null) return null
  return Number(task.ownerUserId)
}

/** 读取某用户对该任务的 per-user 状态；无记录返回 undefined。 */
export async function loadTaskUserState(
  db: ServerOrm,
  userId: number,
  taskId: number,
): Promise<TaskUserStateRow | undefined> {
  const [state] = await db
    .select({
      lastReadEventId: taskUserStates.lastReadEventId,
      pinnedAt: taskUserStates.pinnedAt,
      watching: taskUserStates.watching,
      lastMentionEventId: taskUserStates.lastMentionEventId,
    })
    .from(taskUserStates)
    .where(and(eq(taskUserStates.userId, userId), eq(taskUserStates.taskId, taskId)))
    .limit(1)
  return state
}

/**
 * 任务详情读快照：tasks 行 + 当前用户 per-user 状态。
 *
 * 所有「返回 task 且客户端会按完整 TaskResponse 合并」的 RPC 都必须走这里，
 * 否则客户端会把缺失的 watching/pinnedAt 兜成默认值、覆盖本地缓存。
 *
 * 必须在事务提交后调用：读的是连接池的连接，读不到本事务尚未提交的
 * pinnedAt=null / status='closed' 等新值。
 */
export async function taskUserSnapshot(
  db: ServerOrm,
  principal: TaskStatePrincipal,
  task: { id: number } & Record<string, unknown>,
) {
  const stateUserId = taskStateUserIdForRead(principal, {
    ownerUserId: task.ownerUserId == null ? null : Number(task.ownerUserId),
    agentIds: Array.isArray(task.agentIds) ? task.agentIds.map(Number) : [],
  })
  const state = stateUserId === null ? undefined : await loadTaskUserState(db, stateUserId, task.id)
  const [
    denied,
    [enriched],
    names,
    members,
    sourceTaskId,
    agentViews,
    credentials,
    referencedRepos,
    relatedTasks,
    [createdEvent],
  ] = await Promise.all([
    ownerAccessDeniedTaskIds(db, [
      {
        id: Number(task.id),
        teamId: Number(task.teamId),
        ownerUserId: task.ownerUserId == null ? null : Number(task.ownerUserId),
      },
    ]),
    enrichPullRequestLinks(db, [task], 'description'),
    Promise.all([
      db
        .select({ name: teams.name })
        .from(teams)
        .where(eq(teams.id, Number(task.teamId)))
        .limit(1),
      db
        .select({ name: repos.name })
        .from(repos)
        .where(eq(repos.id, Number(task.repoId)))
        .limit(1),
      db
        .select({ agentIds: teams.agentIds })
        .from(teams)
        .where(eq(teams.id, Number(task.teamId)))
        .limit(1),
    ]),
    teamMemberUserIds(db, Number(task.teamId)),
    sourceTaskIdOfEvent(db, task.sourceEventId == null ? null : Number(task.sourceEventId)),
    agentTaskViews(db, task),
    credentialTaskView(db, task.credentialIds),
    referencedRepoTaskView(db, task.referencedRepoIds),
    relatedTaskView(db, task.relatedIds),
    db
      .select({ id: taskEvents.id })
      .from(taskEvents)
      .where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'task_created')))
      .orderBy(asc(taskEvents.id))
      .limit(1),
  ])
  const allUserFields = userStateFields(state)
  const userFields =
    principal.userId !== null
      ? allUserFields
      : stateUserId === null
        ? {}
        : { pinnedAt: allUserFields.pinnedAt, watching: allUserFields.watching }
  return {
    ...taskRow({
      ...task,
      teamName: names[0][0]?.name ?? null,
      repoName: names[1][0]?.name ?? null,
    }),
    sourceTaskId,
    agents: agentViews.agents,
    recurringAgents: agentViews.recurringAgents,
    credentials,
    referencedRepos,
    relatedTasks,
    teamMemberIds: [...members].sort((a, b) => a - b),
    teamAgentIds: names[2][0]?.agentIds ?? [],
    // 任务创建事件 id：CLI 用它按区间取一条创建事件（描述正文在那里）。
    createdEventId: createdEvent ? Number(createdEvent.id) : null,
    // 描述里的显式 Markdown 变更链接与评论同源：服务端抽取并带上最新快照状态。
    ...(enriched?.pullRequestLinks ? { pullRequestLinks: enriched.pullRequestLinks } : {}),
    ownerAccessDenied: denied.has(Number(task.id)),
    ...userFields,
  }
}

/**
 * 置顶/关注接口的最小投影：任务标识 + 本人 per-user 状态。
 *
 * 这两个接口的读门是 none（任何登录用户都能按任务 id 写自己的偏好），
 * 所以不能返回 description 等任务内容；描述走 task/get 的团队读门。
 * title/repoName/ownerUserId 按负责人 2026-10-18 口径允许返回。
 *
 * 必须在事务提交后调用：读的是连接池的连接，读不到本事务尚未提交的 pin/watch。
 */
export async function taskUserPreferenceSnapshot(
  db: ServerOrm,
  userId: number,
  task: { id: number; title: string; repoId: number; ownerUserId: number | null },
) {
  const [state, [repo]] = await Promise.all([
    loadTaskUserState(db, userId, task.id),
    db.select({ name: repos.name }).from(repos).where(eq(repos.id, task.repoId)).limit(1),
  ])
  return {
    id: Number(task.id),
    title: task.title,
    repoId: Number(task.repoId),
    repoName: repo?.name ?? null,
    ownerUserId: task.ownerUserId === null ? null : Number(task.ownerUserId),
    pinnedAt: state?.pinnedAt ?? null,
    watching: state?.watching ?? false,
  }
}

/** @ 水位只增不减：取 old 与 eventId 的较大者。 */
export async function recordDirectMention(
  db: TaskTransaction,
  userId: number,
  taskId: number,
  eventId: number,
): Promise<void> {
  const now = Date.now()
  await db
    .insert(taskUserStates)
    .values({
      userId,
      taskId,
      watching: true,
      lastMentionEventId: eventId,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [taskUserStates.userId, taskUserStates.taskId],
      set: {
        watching: true,
        lastMentionEventId: sql`GREATEST(COALESCE(${taskUserStates.lastMentionEventId}, 0), ${eventId})`,
        updatedAt: now,
      },
    })
}
