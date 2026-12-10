import { and, eq, isNotNull, or } from 'drizzle-orm'
import { claimAttachments } from './attachment-claim.js'
import { type CommittedChangeSet, recordTaskChange } from './committed-changes.js'
import { tasks, taskUserStates } from './db/schema.js'
import { enqueueSearchRefresh } from './search/search-outbox.js'
import { upsertTaskUserState } from './task-collaboration.js'
import type { TaskCreatePlan, TaskCreatePrepared } from './task-create-transaction.js'
import { lockTaskRows, recordTaskEvent, type TaskTransaction } from './task-events.js'
import { assertValidParentLink } from './task-parent.js'

/** task/create 事务后半：系列首实例、父子关系、搜索刷新、附件认领、task_created 事件、关注状态、替代收尾。 */
export async function finishTaskCreate(
  tx: TaskTransaction,
  changes: CommittedChangeSet,
  plan: TaskCreatePlan,
  prepared: Extract<TaskCreatePrepared, { created: true }>,
): Promise<{ task: typeof tasks.$inferSelect; created: true }> {
  const { task: created, replaceTarget, mentionedUserIds } = prepared
  const { input, author, actor, actorUserId, attachmentIds, isRecurring, at, programTokenId } = plan
  // 落库与关注都按同一口径：人作者取自身，Agent 作者取代理用户。
  const createdByUserId = author.type === 'user' ? author.id : actorUserId
  // 新建重复任务：系列 ID = 自身任务 ID（系列首实例）；替代路径已在插入时继承。
  if (replaceTarget === null && isRecurring) {
    const [withSeries] = await tx
      .update(tasks)
      .set({ recurringSeriesId: created.id })
      .where(eq(tasks.id, created.id))
      .returning()
    if (!withSeries) throw new Error('Task insert returned no row')
  }
  await assertValidParentLink(
    tx,
    actor,
    created.id,
    replaceTarget === null ? (input.parentTaskId ?? null) : null,
  )
  await enqueueSearchRefresh(tx, 'task', created.id, at)
  await claimAttachments(tx, attachmentIds, Number(created.id), at)
  const createdEventId = await recordTaskEvent(
    tx,
    {
      taskId: created.id,
      type: 'task_created',
      author,
      at,
      ...(programTokenId === undefined ? {} : { programTokenId }),
    },
    changes,
  )
  const watchingUserIds = new Set<number>(mentionedUserIds)
  if (createdByUserId !== null) watchingUserIds.add(createdByUserId)
  for (const userId of watchingUserIds) {
    await upsertTaskUserState(tx, userId, created.id, {
      watching: true,
      ...(mentionedUserIds.includes(userId) ? { lastMentionEventId: createdEventId } : {}),
    })
  }
  if (replaceTarget !== null) {
    // 旧任务只停止重复，保持 open，由使用者按正常流程关闭（不自动关闭、不判断是否有活跃运行）。
    const [stopped] = await tx
      .update(tasks)
      .set({
        isRecurring: false,
        recurrenceRule: null,
        dtstart: null,
        recurringAgentIds: [],
        nextRunAt: null,
        relatedIds: replaceTarget.relatedIds.includes(created.id)
          ? replaceTarget.relatedIds
          : [...replaceTarget.relatedIds, created.id],
        updatedAt: at,
      })
      .where(eq(tasks.id, replaceTarget.id))
      .returning()
    if (!stopped) throw new Error('TaskNotFound')
    recordTaskChange(changes, 'updated', stopped)
    // 置顶/关注带到新任务；读水位重置。
    const carriedStates = await tx
      .select()
      .from(taskUserStates)
      .where(
        and(
          eq(taskUserStates.taskId, replaceTarget.id),
          or(isNotNull(taskUserStates.pinnedAt), eq(taskUserStates.watching, true)),
        ),
      )
    for (const state of carriedStates)
      await upsertTaskUserState(tx, state.userId, created.id, {
        pinnedAt: state.pinnedAt,
        watching: state.watching,
      })
    // 旧任务置顶清掉、watching 保留：与链式继任关闭旧实例时同口径。
    await tx
      .update(taskUserStates)
      .set({ pinnedAt: null, updatedAt: at })
      .where(and(eq(taskUserStates.taskId, replaceTarget.id), isNotNull(taskUserStates.pinnedAt)))
    await recordTaskEvent(
      tx,
      {
        taskId: created.id,
        type: 'tasks_linked',
        relatedTaskId: replaceTarget.id,
        author: { type: 'system', id: null, taskId: null },
        at: at + 1,
      },
      changes,
    )
    await recordTaskEvent(
      tx,
      {
        taskId: replaceTarget.id,
        type: 'tasks_linked',
        relatedTaskId: created.id,
        author: { type: 'system', id: null, taskId: null },
        at: at + 2,
      },
      changes,
    )
  }
  return { task: (await lockTaskRows(tx, [created.id]))[0] ?? created, created: true }
}
