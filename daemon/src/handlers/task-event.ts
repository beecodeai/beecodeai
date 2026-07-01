/**
 * Task Event Sourcing — 事件处理函数（门面模块）
 *
 * 所有 Task 变更都建模为不可变事件，存储在 task_events 表。
 * 事件实时投影到 tasks 表（快照），保证查询性能。
 *
 * 本文件是门面模块，实际逻辑拆分到：
 * - task-event-projection.ts  — 投影逻辑（纯函数）
 * - task-event-dualwrite.ts   — 双写 push 到各 session
 * - task-event-query.ts       — 事件查询 + DB 行转换
 */
import { eq } from 'drizzle-orm'
import type { DrizzleDb } from '../db/database'
import { getDatabase } from '../db/database'
import { taskEvents, tasks } from '../db/schema'
import type { TaskEvent } from '../schemas/task-events'
import { broadcastTaskEvent } from './broadcast'
import { pushEventToActiveSessions } from './task-event-dualwrite'
import { applyEventToTask } from './task-event-projection'

export { getFirstTaskEventId, listCommentEvents, listTaskEvents } from './task-event-query'

/**
 * 同步处理 Task 事件：写入事件表 + 投影到 tasks 表 + 双写 push 到各 session
 *
 * 不含广播，用于事务内调用（广播在事务提交后统一做）。
 */
export function handleTaskEventSync(event: TaskEvent, db: DrizzleDb = getDatabase()): void {
  // agent 事件必须显式设置 author_task_id（CLI 从 env/CWD 传入，handler 设到 event 上）
  // 不提供 fallback：静默填错值（=event.task_id）会导致跨 task 场景误过滤
  // null 是合法值（历史事件显式设为无 session 上下文），仅 undefined 表示遗漏
  if (event.author_type === 'agent' && event.author_task_id === undefined) {
    throw new Error(
      'author_task_id is required for agent events. ' +
        'Ensure BEECODEAI_TASK_ID env is set or CLI can resolve CWD.',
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
      oldTitle: 'old_title' in event ? event.old_title : null,
      newTitle: 'new_title' in event ? event.new_title : null,
      agentsAdded:
        event.type === 'agents_updated' || event.type === 'agents_paused'
          ? JSON.stringify(event.add)
          : event.type === 'stage_changed' && event.add_agents
            ? JSON.stringify(event.add_agents)
            : null,
      agentsRemoved:
        event.type === 'agents_updated' || event.type === 'agents_paused'
          ? JSON.stringify(event.remove)
          : null,
      relatedTaskId: 'related_task_id' in event ? event.related_task_id : null,
      oldStage: event.type === 'stage_changed' ? event.old_stage : null,
      newStage: event.type === 'stage_changed' ? event.new_stage : null,
    })
    .returning()
    .all()

  // 更新事件 ID（写表后才有自增 id）
  event.id = inserted.id

  // 2. 实时投影到 tasks 表
  const task = db.select().from(tasks).where(eq(tasks.id, event.task_id)).get()

  if (task) {
    const updated = applyEventToTask(event, task)
    db.update(tasks).set(updated).where(eq(tasks.id, event.task_id)).run()
  }

  // 3. 双写：push TaskEvent 到该 task 所有已有 TurnQueue 的 session（不过滤）
  pushEventToActiveSessions(db, event)
}

/**
 * 处理 Task 事件（async 版本，含广播）
 *
 * 普通场景使用此函数；事务内请用 handleTaskEventSync。
 */
export async function handleTaskEvent(event: TaskEvent): Promise<void> {
  handleTaskEventSync(event)
  // 4. 广播 WebSocket 事件
  broadcastTaskEvent(event)
}
