import { and, asc, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm'
import { RRule } from 'rrule'
import { assertActiveAgentIds } from './active-agents.js'
import { type CommittedChangeSet, recordTaskChange } from './committed-changes.js'
import {
  agents,
  credentials,
  repos,
  sessions,
  taskEvents,
  tasks,
  taskUserStates,
} from './db/schema.js'
import { RpcError } from './rpc.js'
import { enqueueSearchRefresh } from './search/search-outbox.js'
import { planAgentChanges } from './task-agent-changes.js'
import {
  type Author,
  lockTaskRows,
  recordTaskEvent,
  type TaskTransaction,
  taskEventAuthor,
} from './task-events.js'

/**
 * 继任实例沿用当前实例的创建者：拷贝当前实例 task_created 事件的作者（用户 / Agent）。
 * 存量实例的 system 作者由 0015 迁移按链回填；没有创建事件的任务保持 system。
 */
async function taskCreatorAuthor(tx: TaskTransaction, taskId: number): Promise<Author> {
  const [created] = await tx
    .select({
      authorType: taskEvents.authorType,
      authorId: taskEvents.authorId,
      authorTaskId: taskEvents.authorTaskId,
    })
    .from(taskEvents)
    .where(and(eq(taskEvents.taskId, taskId), eq(taskEvents.type, 'task_created')))
    .orderBy(asc(taskEvents.id))
    .limit(1)
  return created ? taskEventAuthor(created) : { type: 'system', id: null, taskId: null }
}

/**
 * 旧实例关闭后变成普通任务：只摘掉重复标记和下一次触发时间，
 * recurrence 配置保留作历史，不再参与调度。
 */
async function detachRecurringInstance(
  tx: TaskTransaction,
  changes: CommittedChangeSet,
  taskId: number,
  at: number,
): Promise<void> {
  const [updated] = await tx
    .update(tasks)
    .set({ isRecurring: false, nextRunAt: null, updatedAt: at })
    .where(eq(tasks.id, taskId))
    .returning()
  if (!updated) throw new Error('TaskNotFound')
  recordTaskChange(changes, 'updated', updated)
}

/** 新实例第一次触发时给 Agent 的跟进提示；上一实例写成任务链接。 */
function recurringFollowUpContent(previousTaskId: number): string {
  return `提示：先检查[上一任务实例](mention://task/${previousTaskId})的遗留事项，纳入当前任务一并处理；需要负责人决定的，在本任务重新呈报；`
}

/**
 * 找出当前实例的上一实例：关闭滚动时 relatedIds 的第一条就是旧实例。
 * 手动关闭后的新实例在第一次触发时用它补跟进提示；找不到就不写，不阻塞触发。
 */
async function previousRecurringInstanceId(
  tx: TaskTransaction,
  task: { relatedIds: number[] },
): Promise<number | null> {
  if (task.relatedIds.length === 0) return null
  const rows = await tx
    .select({ id: tasks.id, status: tasks.status })
    .from(tasks)
    .where(inArray(tasks.id, task.relatedIds))
  const closedIds = new Set(
    rows.filter((row) => row.status === 'closed').map((row) => Number(row.id)),
  )
  for (const relatedId of task.relatedIds) {
    const id = Number(relatedId)
    if (closedIds.has(id)) return id
  }
  return null
}

export async function closeTaskAndChainRecurring(
  tx: TaskTransaction,
  changes: CommittedChangeSet,
  taskId: number,
  at: number,
  author: Author,
  permanent = false,
  programTokenId?: number,
): Promise<number | null> {
  const [task] = await lockTaskRows(tx, [taskId])
  if (!task) throw new Error('TaskNotFound')
  if (task.status !== 'open') return null
  // 关闭前捕获需要延续到继任实例的 per-user 状态（置顶/关注），
  // 因为下面的关闭会清空本实例的 pinnedAt。
  const carriedStates =
    task.isRecurring && !permanent
      ? await tx
          .select()
          .from(taskUserStates)
          .where(
            and(
              eq(taskUserStates.taskId, taskId),
              or(isNotNull(taskUserStates.pinnedAt), eq(taskUserStates.watching, true)),
            ),
          )
      : []
  await recordTaskEvent(
    tx,
    {
      taskId,
      type: 'task_closed',
      author,
      at,
      ...(programTokenId === undefined ? {} : { programTokenId }),
    },
    changes,
  )
  // 任务关闭即取消 per-user 置顶（watching 保留）；重复任务的置顶已在上方捕获。
  await tx
    .update(taskUserStates)
    .set({ pinnedAt: null, updatedAt: at })
    .where(and(eq(taskUserStates.taskId, taskId), isNotNull(taskUserStates.pinnedAt)))
  if (!task.isRecurring) return null
  // 永久关闭：旧实例变普通，不再产生继任实例。
  if (permanent) {
    await detachRecurringInstance(tx, changes, taskId, at)
    return null
  }
  // 归档库不产生继任实例：旧实例变普通，系列停止；恢复后由用户新建。
  if (await repoIsArchived(tx, Number(task.repoId))) {
    await detachRecurringInstance(tx, changes, taskId, at)
    return null
  }
  // 正常关闭滚动：旧实例变成普通任务，recurrence 配置保留作历史。
  await detachRecurringInstance(tx, changes, taskId, at)
  const creator = await taskCreatorAuthor(tx, taskId)

  // 继任实例只继承存活、非任务作用域的凭证：已删凭证不复制，任务临时凭证随原任务关闭清理。
  const liveCredentialIds = task.credentialIds.length
    ? new Set(
        (
          await tx
            .select({ id: credentials.id })
            .from(credentials)
            .where(
              and(
                inArray(credentials.id, task.credentialIds),
                isNull(credentials.deletedAt),
                isNull(credentials.taskId),
              ),
            )
        ).map((row) => Number(row.id)),
      )
    : new Set<number>()
  const [next] = await tx
    .insert(tasks)
    .values({
      repoId: task.repoId,
      teamId: task.teamId,
      title: task.title,
      description: task.description,
      status: 'open',
      agentIds: [],
      pausedAgentIds: [],
      relatedIds: [taskId],
      createdAt: at,
      updatedAt: at,
      isRecurring: true,
      // 继任实例沿用同一系列；旧实例没有系列标识时，它自己就是系列首实例。
      recurringSeriesId: task.recurringSeriesId ?? Number(task.id),
      ownerUserId: task.ownerUserId,
      createdByUserId: task.createdByUserId,
      recurrenceRule: task.recurrenceRule,
      dtstart: task.dtstart,
      recurringAgentIds: (() => {
        // 继任只继承有角色的执行者 / 审查者；两者都没有（例如刚被移至待办）才沿用旧系列。
        const roles = [task.executorAgentId, task.reviewerAgentId].filter(
          (id): id is number => id !== null,
        )
        return roles.length > 0 ? [...new Set(roles)] : task.recurringAgentIds
      })(),
      nextRunAt: task.nextRunAt,
      credentialIds: task.credentialIds.filter((id) => liveCredentialIds.has(Number(id))),
      referencedRepoIds: task.referencedRepoIds,
    })
    .returning()
  if (!next) throw new Error('Recurring task insert returned no row')
  // 新实例延续关闭前捕获的 per-user 置顶/关注；读水位重置、@ 水位不延续。
  if (carriedStates.length > 0) {
    await tx.insert(taskUserStates).values(
      carriedStates.map((state) => ({
        userId: state.userId,
        taskId: next.id,
        lastReadEventId: 0,
        pinnedAt: state.pinnedAt,
        watching: state.watching,
        lastMentionEventId: null,
        updatedAt: at,
      })),
    )
  }
  await enqueueSearchRefresh(tx, 'task', next.id, at)
  recordTaskChange(changes, 'created', next)
  await recordTaskEvent(
    tx,
    {
      taskId: next.id,
      type: 'task_created',
      author: creator,
      at: at + 1,
      ...(programTokenId === undefined ? {} : { programTokenId }),
    },
    changes,
  )
  await recordTaskEvent(
    tx,
    {
      taskId,
      type: 'tasks_linked',
      relatedTaskId: next.id,
      author: { type: 'system', id: null, taskId: null },
      at: at + 2,
    },
    changes,
  )
  await recordTaskEvent(
    tx,
    {
      taskId: next.id,
      type: 'tasks_linked',
      relatedTaskId: taskId,
      author: { type: 'system', id: null, taskId: null },
      at: at + 3,
    },
    changes,
  )
  return next.id
}

/** 代码库是否已归档：归档库不产生重复任务新实例。 */
async function repoIsArchived(tx: TaskTransaction, repoId: number): Promise<boolean> {
  const [row] = await tx
    .select({ archivedAt: repos.archivedAt })
    .from(repos)
    .where(eq(repos.id, repoId))
    .limit(1)
  return row?.archivedAt != null
}

/** 下一次触发时间；手动重复任务（无规则）为 null。 */
function nextRunAtOf(
  task: { recurrenceRule: string | null; dtstart: number | null },
  at: number,
): number | null {
  if (task.recurrenceRule === null) return null
  try {
    return (
      new RRule({
        ...RRule.parseString(task.recurrenceRule),
        dtstart: new Date(task.dtstart as number),
      })
        .after(new Date(at), false)
        ?.getTime() ?? null
    )
  } catch {
    throw new RpcError('InvalidParams', 'RRULE 无效')
  }
}

async function hasActiveRun(tx: TaskTransaction, taskId: number): Promise<boolean> {
  return (
    (
      await tx
        .select({ id: sessions.id })
        .from(sessions)
        .where(
          and(
            eq(sessions.taskId, taskId),
            eq(sessions.desiredState, 'active'),
            inArray(sessions.lastStatus, ['preparing', 'turn_running']),
          ),
        )
        .limit(1)
    ).length > 0
  )
}

export async function triggerRecurringTask(
  tx: TaskTransaction,
  changes: CommittedChangeSet,
  taskId: number,
  at: number,
  author: Author,
  content?: string,
): Promise<boolean> {
  const [task] = await lockTaskRows(tx, [taskId])
  if (!task) throw new RpcError('ObjectNotFound', '任务不存在')
  if (!task.isRecurring) throw new RpcError('InvalidParams', '任务不是重复任务')
  if (task.status !== 'open') throw new RpcError('InvalidParams', '任务已关闭')
  if (task.recurringAgentIds.length === 0)
    throw new RpcError('InvalidParams', '重复任务必须指定智能体')
  await assertActiveAgentIds(tx, task.recurringAgentIds)
  if ((task.recurrenceRule === null) !== (task.dtstart === null))
    throw new RpcError('InvalidParams', '定时重复任务必须提供 recurrenceRule 和 dtstart')

  const nextRunAt = nextRunAtOf(task, at)
  if (await hasActiveRun(tx, taskId)) {
    if (author.type !== 'system') throw new RpcError('RunAlreadyActive', '任务已有进行中的运行')
    const [updated] = await tx
      .update(tasks)
      .set({ nextRunAt, updatedAt: at })
      .where(eq(tasks.id, taskId))
      .returning()
    if (!updated) throw new Error('TaskNotFound')
    recordTaskChange(changes, 'updated', updated)
    return false
  }
  const planned = planAgentChanges(
    {
      agentIds: task.agentIds,
      pausedAgentIds: task.pausedAgentIds,
      executorAgentId: task.executorAgentId,
      reviewerAgentId: task.reviewerAgentId,
    },
    task.recurringAgentIds.map((agentId) =>
      task.pausedAgentIds.includes(agentId)
        ? ({ action: 'resume_agent', agentId } as const)
        : ({ action: 'assign_agent', agentId } as const),
    ),
  )
  const [updated] = await tx
    .update(tasks)
    // 重复任务的描述就是常设提案：触发即执行。
    // 历史 43603 曾只把默认 discussing 切成 developing，是为了不覆盖显式
    // reviewing/acceptance；现在产品规则改为触发统一 developing。
    .set({ nextRunAt, workflowStage: 'developing' })
    .where(eq(tasks.id, taskId))
    .returning()
  if (!updated) throw new Error('TaskNotFound')
  recordTaskChange(changes, 'updated', updated)
  await recordTaskEvent(
    tx,
    {
      taskId,
      type: 'task_triggered',
      author,
      at,
      ...(content === undefined ? {} : { content }),
      // 成员变更并进触发事件：只规划一次会话，事件流少一条 agents_updated。
      ...(planned.changes.length === 0
        ? {}
        : { agentUpdate: { changes: planned.changes, task: planned.task } }),
    },
    changes,
  )
  return true
}

/**
 * 到期实例的统一触发入口（定时调度与手动触发共用）。
 *
 * - 本实例从未触发过（lastTriggeredAt 为空），或当前有运行中的 Session：
 *   沿用 triggerRecurringTask 原语义（空闲触发本实例；系统触发遇忙只推进 nextRunAt，
 *   人工触发遇忙抛 RunAlreadyActive）。
 * - 本实例已触发过且空闲：关闭本实例，链式创建并触发下一实例，返回新实例 id。
 * - 遇忙跳过或不满足滚动条件时返回 null。
 */
export async function triggerRecurringOccurrence(
  tx: TaskTransaction,
  changes: CommittedChangeSet,
  taskId: number,
  at: number,
  author: Author,
): Promise<number | null> {
  const [task] = await lockTaskRows(tx, [taskId])
  if (!task) throw new RpcError('ObjectNotFound', '任务不存在')
  if (!task.isRecurring) throw new RpcError('InvalidParams', '任务不是重复任务')
  if (task.status !== 'open') throw new RpcError('InvalidParams', '任务已关闭')
  // 系列为空 / 执行者已删：系统触发一次「暂停 + 可见事件」，之后不再到点；人工触发明确报错。
  // 只删审查者：去掉审查者，执行者兼任，本轮照常触发。
  const liveSeries = new Set(
    (
      await tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(inArray(agents.id, task.recurringAgentIds), isNull(agents.deletedAt)))
    ).map((row) => Number(row.id)),
  )
  const seriesExecutor = task.recurringAgentIds[0]
  const seriesReviewer = task.recurringAgentIds[1]
  const executorMissing =
    task.recurringAgentIds.length === 0 ||
    (seriesExecutor !== undefined && !liveSeries.has(seriesExecutor))
  if (executorMissing) {
    if (author.type !== 'system') throw new RpcError('InvalidParams', '执行者不可用')
    const [paused] = await tx
      .update(tasks)
      .set({ recurringAgentIds: [], nextRunAt: null, updatedAt: at })
      .where(eq(tasks.id, taskId))
      .returning()
    if (!paused) throw new Error('TaskNotFound')
    recordTaskChange(changes, 'updated', paused)
    await recordTaskEvent(
      tx,
      {
        taskId,
        type: 'agents_updated',
        author: { type: 'system', id: null, taskId: null },
        changes: [],
        task: {
          agentIds: task.agentIds,
          pausedAgentIds: task.pausedAgentIds,
          executorAgentId: task.executorAgentId,
          reviewerAgentId: task.reviewerAgentId,
        },
        content: '执行者已删除，重复已暂停',
        at,
      },
      changes,
    )
    return null
  }
  if (
    seriesExecutor !== undefined &&
    seriesReviewer !== undefined &&
    !liveSeries.has(seriesReviewer)
  ) {
    const [updated] = await tx
      .update(tasks)
      .set({ recurringAgentIds: [seriesExecutor], updatedAt: at })
      .where(eq(tasks.id, taskId))
      .returning()
    if (!updated) throw new Error('TaskNotFound')
    recordTaskChange(changes, 'updated', updated)
    await recordTaskEvent(
      tx,
      {
        taskId,
        type: 'agents_updated',
        author: { type: 'system', id: null, taskId: null },
        changes: [],
        task: {
          agentIds: task.agentIds,
          pausedAgentIds: task.pausedAgentIds,
          executorAgentId: task.executorAgentId,
          reviewerAgentId: task.reviewerAgentId,
        },
        content: '审查者已删除，执行者兼任审查',
        at,
      },
      changes,
    )
  }
  // 归档库不产生新任务：系统触发只把下次时间点前移（不堆积、不补发），人工触发明确报错。
  if (await repoIsArchived(tx, Number(task.repoId))) {
    if (author.type !== 'system')
      throw new RpcError('RepoArchived', '代码库已归档，不能触发重复任务')
    const [updated] = await tx
      .update(tasks)
      .set({ nextRunAt: nextRunAtOf(task, at), updatedAt: at })
      .where(eq(tasks.id, taskId))
      .returning()
    if (!updated) throw new Error('TaskNotFound')
    recordTaskChange(changes, 'updated', updated)
    return null
  }

  if (task.lastTriggeredAt === null || (await hasActiveRun(tx, taskId))) {
    // 手动关闭后的新实例第一次触发：补上上一实例的跟进提示。
    const previousId =
      task.lastTriggeredAt === null ? await previousRecurringInstanceId(tx, task) : null
    const emitted = await triggerRecurringTask(
      tx,
      changes,
      taskId,
      at,
      author,
      previousId === null ? undefined : recurringFollowUpContent(previousId),
    )
    return emitted ? taskId : null
  }

  const nextId = await closeTaskAndChainRecurring(tx, changes, taskId, at, author)
  if (nextId === null) return null
  await triggerRecurringTask(tx, changes, nextId, at, author, recurringFollowUpContent(taskId))
  return nextId
}
