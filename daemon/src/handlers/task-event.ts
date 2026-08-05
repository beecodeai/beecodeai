/**
 * Task Event Sourcing — 事件处理函数（门面模块）
 *
 * 所有 Task 变更都建模为不可变事件，存储在 task_events 表。
 * 事件实时投影到 tasks 表（快照），保证查询性能。
 *
 * 本文件是门面模块，实际逻辑拆分到：
 * - task-event-projection.ts  — 投影逻辑（纯函数）
 * - TaskSessionCoordinator    — 提交后投递与 session 生命周期收敛
 * - task-event-query.ts       — 事件查询 + DB 行转换
 */
import { eq } from 'drizzle-orm'
import type { DrizzleDb } from '../db/database'
import { getDatabase } from '../db/database'
import { taskEvents, tasks } from '../db/schema'
import type { TaskEvent } from '../schemas/task-events'
import {
  coordinateCommittedTaskEvents,
  getTaskSessionCoordinator,
} from '../services/task-session-coordinator'
import { assertTaskStorageCanCreate } from '../services/task-storage-capacity'
import type { SessionRegistry } from '../session/registry'
import { broadcastTaskEvent } from './broadcast'
import { applyEventToTask, type TaskProjectionState } from './task-event-projection'

export {
  getFirstTaskEventId,
  listCommentEvents,
  listCommentEventsForWire,
  listTaskEvents,
  listTaskEventsForWire,
} from './task-event-query'

/**
 * 同步处理 Task 事件：写入事件表 + 投影到 tasks 表 + 双写 push 到各 session
 *
 * 不含广播，用于事务内调用（广播在事务提交后统一做）。
 *
 * @returns 写入数据库后的事件（id 已填充为自增主键），不突变入参
 */
export function handleTaskEventSync(
  event: TaskEvent,
  db: DrizzleDb = getDatabase(),
  opts?: {
    /** 调用者已有的 tasks 表行（camelCase），传入后跳过投影前的 SELECT */
    existingTask?: TaskProjectionState
  },
): TaskEvent {
  // 安全网：agent 事件必须有 author_task_id（内部路径兜底）
  // human/system 事件不需要，null/undefined 都合法
  if (event.author_type === 'agent' && event.author_task_id === undefined) {
    throw new Error(
      `handleTaskEventSync: agent 事件缺少 author_task_id ` +
        `(type=${event.type}, task_id=${event.task_id}, author_id=${event.author_id})`,
    )
  }

  // 1. 写入事件表
  const [inserted] = db
    .insert(taskEvents)
    .values({
      taskId: event.task_id,
      type: event.type,
      authorId: event.author_id,
      authorType: event.author_type,
      authorTaskId: event.author_task_id ?? null,
      createdAt: event.created_at,
      content: 'content' in event ? event.content : null,
      oldTitle: null,
      newTitle: event.type === 'task_created' ? event.title : null,
      agentsAdded:
        event.type === 'agents_updated'
          ? 'changes' in event
            ? null
            : JSON.stringify(event.added)
          : event.type === 'stage_changed' && event.add_agents
            ? JSON.stringify(event.add_agents)
            : null,
      agentsPaused:
        event.type === 'agents_updated' && !('changes' in event)
          ? JSON.stringify(event.paused)
          : null,
      agentsRemoved:
        event.type === 'agents_updated' && !('changes' in event)
          ? JSON.stringify(event.removed)
          : null,
      changesJson:
        event.type === 'agents_updated' && 'changes' in event
          ? JSON.stringify(event.changes)
          : null,
      relatedTaskId: 'related_task_id' in event ? event.related_task_id : null,
      oldStage: event.type === 'stage_changed' ? event.old_stage : null,
      newStage: event.type === 'stage_changed' ? event.new_stage : null,
      workflowAction: event.type === 'workflow_action' ? event.workflow_action : null,
      ...(event.type === 'workflow_action'
        ? { oldStage: event.old_stage, newStage: event.new_stage }
        : {}),
    })
    .returning()
    .all()

  // 使用返回的自增 ID，不突变入参
  const eventWithId: TaskEvent = { ...event, id: inserted.id }

  // 2. 实时投影到 tasks 表
  const task =
    opts?.existingTask ?? db.select().from(tasks).where(eq(tasks.id, eventWithId.task_id)).get()

  if (task) {
    const updated = applyEventToTask(eventWithId, task)
    db.update(tasks).set(updated).where(eq(tasks.id, eventWithId.task_id)).run()
  }

  return eventWithId
}

/**
 * 处理 Task 事件（async 版本，含广播）
 *
 * 普通场景使用此函数；事务内请用 handleTaskEventSync。
 */
export async function handleTaskEvent(
  event: TaskEvent,
  opts?: { wakeAgents?: boolean; registry?: SessionRegistry },
): Promise<TaskEvent> {
  const createsAgentWorkdir =
    (event.type === 'agents_updated' &&
      ('changes' in event
        ? event.changes.some((change) => change.action === 'assign_agent')
        : event.added.length > 0)) ||
    (event.type === 'stage_changed' && (event.add_agents?.length ?? 0) > 0)
  if (createsAgentWorkdir) {
    await assertTaskStorageCanCreate(getDatabase(), event.task_id)
  }
  const eventWithId = handleTaskEventSync(event)
  const sessionSync = opts?.registry
    ? getTaskSessionCoordinator(opts.registry).onTaskEventsCommitted([eventWithId], opts)
    : coordinateCommittedTaskEvents([eventWithId], opts)
  // Broadcast after delivery has started, without waiting for session preparation.
  broadcastTaskEvent(eventWithId)
  await sessionSync
  return eventWithId
}
