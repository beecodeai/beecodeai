import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { recordAudit, requireAuditActor } from './audit.js'
import { IdSchema, objectNotFound, parse } from './business-shared.js'
import { recordTaskChange } from './committed-changes.js'
import { taskEvents as taskEventsTable, tasks, taskUserStates, users } from './db/schema.js'
import { isTaskOwnerCandidate, taskReadTarget } from './repo-visibility.js'
import { assertTaskAccess, requireResourceActor } from './resource-access.js'
import { type HandlerCtx, RpcError, type RpcHandler } from './rpc.js'
import {
  taskStatePrincipal,
  taskUserPreferenceSnapshot,
  taskUserSnapshot,
  upsertTaskUserState,
} from './task-collaboration.js'
import { assertValidParentLink } from './task-parent.js'
import { requiredTask, type ServerDb } from './task-route-shared.js'

/** 偏好类写接口只写 per-user 状态，但软删库/团队的任务仍按「不存在」处理，与 task/get 一致。 */
async function assertTaskPreferenceTarget(db: ServerDb, taskId: number): Promise<void> {
  const target = await taskReadTarget(db, taskId)
  if (!target || target.repoDeleted || target.teamDeleted) objectNotFound('task', taskId)
}
export const taskMarkReadThrough: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ taskId: IdSchema, eventId: z.number().int().positive() }), raw)
  const userId = ctx.humanPrincipal?.userId
  if (!userId) throw new RpcError('AuthenticationRequired', '需要用户账号登录')
  await assertTaskPreferenceTarget(ctx.deps.db.orm, input.taskId)
  const [task] = await ctx.deps.db.orm
    .select({ lastEventId: tasks.lastEventId })
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .limit(1)
  if (!task) objectNotFound('task', input.taskId)
  const [event] = await ctx.deps.db.orm
    .select({ id: taskEventsTable.id, createdAt: taskEventsTable.createdAt })
    .from(taskEventsTable)
    .where(and(eq(taskEventsTable.id, input.eventId), eq(taskEventsTable.taskId, input.taskId)))
    .limit(1)
  if (!event || input.eventId > (task.lastEventId ?? 0))
    throw new RpcError('InvalidParams', 'eventId 不属于该任务')
  const [row] = await ctx.deps.db.orm
    .insert(taskUserStates)
    .values({ userId, taskId: input.taskId, lastReadEventId: input.eventId, updatedAt: Date.now() })
    .onConflictDoUpdate({
      target: [taskUserStates.userId, taskUserStates.taskId],
      set: {
        lastReadEventId: sql`GREATEST(${taskUserStates.lastReadEventId}, ${input.eventId})`,
        updatedAt: Date.now(),
      },
    })
    .returning({ lastReadEventId: taskUserStates.lastReadEventId })
  const lastReadEventId = row?.lastReadEventId ?? input.eventId
  // GREATEST 可能保留了更早的并发读取结果；时间必须跟随最终胜出的那条水位。
  const lastReadEventAt =
    lastReadEventId === event.id
      ? event.createdAt
      : ((
          await ctx.deps.db.orm
            .select({ createdAt: taskEventsTable.createdAt })
            .from(taskEventsTable)
            .where(eq(taskEventsTable.id, lastReadEventId))
            .limit(1)
        )[0]?.createdAt ?? null)
  return { taskId: input.taskId, lastReadEventId, lastReadEventAt }
}
export const taskSetParent: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      id: z.number().int().positive(),
      parentTaskId: z.number().int().positive().nullable(),
    }),
    raw,
  )
  // actor 与事务内容无关：必须在开事务前解析。主机版单连接下，事务内再走池查身份会占满唯一连接。
  const actor = await requireResourceActor(ctx)
  const task = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx) => {
    await assertTaskAccess(tx, actor, input.id)
    await assertValidParentLink(tx, actor, input.id, input.parentTaskId)
    const [updated] = await tx
      .update(tasks)
      .set({ parentTaskId: input.parentTaskId })
      .where(eq(tasks.id, input.id))
      .returning()
    if (!updated) objectNotFound('task', input.id)
    return updated
  })
  return { id: task.id, parentTaskId: task.parentTaskId }
}
/**
 * 置顶/关注的写入身份：Human 写自己；Agent 必须是该任务的 executor，写任务负责人。
 * 与用户级记忆的写入口径一致：任务内、服务个人数据只允许 executor 写。
 */
function taskPreferenceUserId(
  ctx: HandlerCtx,
  task: Pick<typeof tasks.$inferSelect, 'ownerUserId' | 'executorAgentId' | 'agentIds'>,
): number {
  if (ctx.humanPrincipal) return ctx.humanPrincipal.userId
  if (!ctx.agentPrincipal) throw new RpcError('AuthenticationRequired', '需要登录')
  const agentId = ctx.agentPrincipal.agentId
  if (task.executorAgentId !== agentId || !task.agentIds.includes(agentId))
    throw new RpcError('PermissionDenied', '只有该任务的执行者可以设置置顶/关注')
  if (task.ownerUserId === null)
    throw new RpcError('InvalidParams', '任务没有负责人，不能置顶/关注')
  return Number(task.ownerUserId)
}

export const taskPinned: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive(), pinned: z.boolean() }), raw)
  if (!ctx.humanPrincipal && !ctx.agentPrincipal)
    throw new RpcError('AuthenticationRequired', '需要登录')
  const { task, userId } = await ctx.deps.committedChanges.transaction(
    ctx.deps.db.orm,
    async (tx, changes) => {
      await assertTaskPreferenceTarget(tx, input.id)
      const current = await requiredTask(tx, input.id)
      const preferenceUserId = taskPreferenceUserId(ctx, current)
      const [existing] = await tx
        .select({ pinnedAt: taskUserStates.pinnedAt })
        .from(taskUserStates)
        .where(
          and(eq(taskUserStates.userId, preferenceUserId), eq(taskUserStates.taskId, input.id)),
        )
        .limit(1)
      const alreadyPinned = existing?.pinnedAt != null
      if (input.pinned !== alreadyPinned) {
        await upsertTaskUserState(tx, preferenceUserId, input.id, {
          pinnedAt: input.pinned ? Date.now() : null,
        })
        recordTaskChange(changes, 'updated', current)
      }
      return { task: current, userId: preferenceUserId }
    },
  )
  return taskUserPreferenceSnapshot(ctx.deps.db.orm, userId, task)
}

export const taskWatching: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive(), watching: z.boolean() }), raw)
  if (!ctx.humanPrincipal && !ctx.agentPrincipal)
    throw new RpcError('AuthenticationRequired', '需要登录')
  const { task, userId } = await ctx.deps.committedChanges.transaction(
    ctx.deps.db.orm,
    async (tx, changes) => {
      await assertTaskPreferenceTarget(tx, input.id)
      const current = await requiredTask(tx, input.id)
      const preferenceUserId = taskPreferenceUserId(ctx, current)
      const [existing] = await tx
        .select({ watching: taskUserStates.watching })
        .from(taskUserStates)
        .where(
          and(eq(taskUserStates.userId, preferenceUserId), eq(taskUserStates.taskId, input.id)),
        )
        .limit(1)
      if (input.watching !== (existing?.watching ?? false)) {
        await upsertTaskUserState(tx, preferenceUserId, input.id, { watching: input.watching })
        recordTaskChange(changes, 'updated', current)
      }
      return { task: current, userId: preferenceUserId }
    },
  )
  return taskUserPreferenceSnapshot(ctx.deps.db.orm, userId, task)
}
export const taskSetOwner: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({ id: z.number().int().positive(), userId: z.number().int().positive().nullable() }),
    raw,
  )
  const ownerUserId = input.userId
  const auditActor = await requireAuditActor(ctx)
  const task = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
    const current = await requiredTask(tx, input.id)
    if (ownerUserId === null && (current.agentIds.length > 0 || current.pausedAgentIds.length > 0))
      throw new RpcError('InvalidParams', '进行中任务不能移除负责人，只能转交')
    if (ownerUserId !== null) {
      const [user] = await tx
        .select({ id: users.id, status: users.status })
        .from(users)
        .where(eq(users.id, ownerUserId))
        .limit(1)
      if (!user) objectNotFound('user', ownerUserId)
      if (user.status !== 'active') throw new RpcError('InvalidParams', '负责人必须是 active 用户')
      if (!(await isTaskOwnerCandidate(tx, Number(current.teamId), ownerUserId)))
        throw new RpcError('InvalidParams', '负责人必须是可见该代码库的 active 用户')
    }
    const previousOwnerUserId = current.ownerUserId == null ? null : Number(current.ownerUserId)
    // 换负责人会改变特权的权限来源：关闭特权，需新负责人重新开启，
    // 避免「成员先把自己设为负责人开特权、再把负责人转交超管」的提权链。
    const ownerChanged = previousOwnerUserId !== ownerUserId
    const [updated] = await tx
      .update(tasks)
      .set(ownerChanged ? { ownerUserId, privilegedMode: false } : { ownerUserId })
      .where(eq(tasks.id, input.id))
      .returning()
    if (!updated) objectNotFound('task', input.id)
    if (ownerUserId !== null)
      await upsertTaskUserState(tx, ownerUserId, input.id, { watching: true })
    if (previousOwnerUserId !== ownerUserId)
      await recordAudit(tx, {
        action: 'task/setOwner',
        targetType: 'task',
        targetId: current.id,
        targetName: current.title,
        actor: auditActor,
        before: { ownerUserId: previousOwnerUserId },
        after: { ownerUserId },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
    recordTaskChange(changes, 'updated', updated)
    return updated
  })
  return taskUserSnapshot(ctx.deps.db.orm, taskStatePrincipal(ctx), task)
}
