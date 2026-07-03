/**
 * Task Recurring — 重复任务相关逻辑
 *
 * 包含：computeInitialNextRunAt、createNextRecurringInstance、
 *       closeAndChainRecurringTask、handleTaskTrigger
 *
 * 注意：closeAndChainRecurringTask 内联 session 关闭逻辑（~15行），
 * 避免与 task-lifecycle.ts 循环依赖。
 */
import { parseInbound } from '../api-helpers'
import type { DrizzleDb } from '../db/database'
import { getDatabase } from '../db/database'
import { closeSession, listUnfinishedSessions } from '../db/sessions'
import { createTask, getTask } from '../db/tasks'
import type { HandlerCtx, RpcHandler } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import { TaskTriggerParamsSchema } from '../schemas/wire-inbound/task'
import { TaskRowSchema } from '../schemas/wire-outbound/tasks'
import { calculateNextRunAt } from '../services/recurring-rule'
import { triggerRecurringTask } from '../services/recurring-task'
import { toSessionRowOut } from '../services/session-status'
import { broadcastSessionUpdated, broadcastTaskCreated, broadcastTaskEvent } from './broadcast'
import { handleTaskEventSync, listTaskEvents } from './task-event'

/**
 * 计算重复任务的初始 next_run_at。
 *
 * - recurrence_rule + dtstart 都存在：返回下次 occurrence
 * - 否则（手动触发模式 / 非重复任务）：返回 null
 */
export function computeInitialNextRunAt(
  recurrenceRule: string | null,
  dtstart: number | null | undefined,
): number | null {
  if (!recurrenceRule || dtstart == null) return null
  return calculateNextRunAt(recurrenceRule, dtstart, Date.now())
}

/**
 * close 重复任务时，在事务中创建下一个实例并建立双向关联。
 *
 * 在调用方的事务内执行：创建新任务 + 写入事件。
 * 广播由调用方在事务提交后统一做。
 *
 * @param description 预收集的用户评论（调用方在事务外收集，避免跨连接读问题）
 */
export function createNextRecurringInstance(
  tx: DrizzleDb,
  task: ReturnType<typeof getTask> & {},
  closeEvent: TaskEvent,
  description: string | undefined,
  eventsToBroadcast: TaskEvent[],
): ReturnType<typeof getTask> & {} {
  const createdAt = closeEvent.created_at

  // 1. 创建新任务（继承模板配置，agent_ids 默认为空等待触发）
  const newTask = createTask(tx, {
    repo_id: task.repo_id,
    title: task.title,
    is_recurring: task.is_recurring,
    recurrence_rule: task.recurrence_rule,
    dtstart: task.dtstart,
    recurring_agent_ids: task.recurring_agent_ids,
    next_run_at: task.next_run_at,
  })

  // 2. task_created 事件（系统自动创建，author 为 system）
  const createdEvent: TaskEvent = {
    id: 0,
    task_id: newTask.id,
    type: 'task_created',
    author_id: null,
    author_type: 'system',
    author_task_id: null,
    created_at: createdAt + 1,
    new_title: newTask.title,
    repo_id: newTask.repo_id,
    ...(newTask.is_recurring !== undefined ? { is_recurring: newTask.is_recurring } : {}),
    ...(newTask.recurrence_rule !== undefined ? { recurrence_rule: newTask.recurrence_rule } : {}),
    ...(newTask.dtstart !== undefined ? { dtstart: newTask.dtstart } : {}),
    ...(newTask.recurring_agent_ids !== undefined
      ? { recurring_agent_ids: newTask.recurring_agent_ids }
      : {}),
  }
  handleTaskEventSync(createdEvent, tx)
  eventsToBroadcast.push(createdEvent)

  // 3. 如果有 description，发 comment 事件（系统自动迁移）
  if (description) {
    const commentEvent: TaskEvent = {
      id: 0,
      task_id: newTask.id,
      type: 'comment',
      author_id: null,
      author_type: 'system',
      author_task_id: null,
      created_at: createdAt + 2,
      content: description,
    }
    handleTaskEventSync(commentEvent, tx)
    eventsToBroadcast.push(commentEvent)
  }

  // 4. 双向 tasks_linked 事件
  const linkEvent1: TaskEvent = {
    id: 0,
    task_id: task.id,
    type: 'tasks_linked',
    author_id: null,
    author_type: 'system',
    author_task_id: null,
    created_at: createdAt + 3,
    related_task_id: newTask.id,
  }
  handleTaskEventSync(linkEvent1, tx)
  eventsToBroadcast.push(linkEvent1)

  const linkEvent2: TaskEvent = {
    id: 0,
    task_id: newTask.id,
    type: 'tasks_linked',
    author_id: null,
    author_type: 'system',
    author_task_id: null,
    created_at: createdAt + 4,
    related_task_id: task.id,
  }
  handleTaskEventSync(linkEvent2, tx)
  eventsToBroadcast.push(linkEvent2)

  return newTask
}

/**
 * 供调度器调用的内部函数：关闭当前重复任务并链式创建下一个实例。
 *
 * 与 handleTaskClose 的区别：
 * - 不走 RPC 层（无 parseInbound / Zod 校验）
 * - author 固定为 system（系统自动触发）
 * - 仅处理重复任务（非重复任务应由用户手动 close）
 *
 * 注意：session 关闭逻辑内联在此，避免与 task-lifecycle.ts 循环依赖。
 *
 * @param ctx Handler 上下文（需要 registry 关闭 session）
 * @param taskId 要关闭的任务 ID
 */
export async function closeAndChainRecurringTask(ctx: HandlerCtx, taskId: string): Promise<void> {
  const db = getDatabase()
  const task = getTask(db, taskId)
  if (!task?.is_recurring || task.status !== 'open') return

  // 1. 关闭所有关联的未结束 session（内联逻辑，避免循环依赖）
  const unfinishedSessions = listUnfinishedSessions(db).filter((s) => s.task_id === taskId)
  for (const session of unfinishedSessions) {
    try {
      await ctx.registry.close(session.id)
    } catch {
      // session 可能已关闭，忽略
    }
    const updated = closeSession(db, session.id)
    if (updated) {
      broadcastSessionUpdated(toSessionRowOut(ctx.registry, updated))
    }
  }

  // 2. 事务前收集用户评论（避免跨连接读问题，与 handleTaskClose 一致）
  const description = collectUserCommentsBeforeAgent(taskId)

  // 3. 事件写入（task_closed + 链式创建）
  const createdAt = Date.now()
  const closeEvent: TaskEvent = {
    id: 0,
    task_id: taskId,
    type: 'task_closed',
    author_id: null,
    author_type: 'system',
    author_task_id: null,
    created_at: createdAt,
  }
  const eventsToBroadcast: TaskEvent[] = [closeEvent]

  const newTask = db.transaction((tx) => {
    const txa = tx as unknown as DrizzleDb
    handleTaskEventSync(closeEvent, txa)
    return createNextRecurringInstance(txa, task, closeEvent, description, eventsToBroadcast)
  })

  // 3. 事务提交后统一广播
  for (const event of eventsToBroadcast) {
    broadcastTaskEvent(event)
  }
  if (newTask) {
    broadcastTaskCreated(TaskRowSchema.parse(newTask))
  }
}

/**
 * 收集第一条 Agent 评论前的所有用户评论，合并为 description。
 * 用于 close 重复任务时复制到新实例。
 */
function collectUserCommentsBeforeAgent(taskId: string): string | undefined {
  const events = listTaskEvents(taskId)
  const userComments: string[] = []
  for (const event of events) {
    if (event.type !== 'comment') continue
    if (event.author_type === 'agent') break
    if ('content' in event && event.content) {
      userComments.push(event.content)
    }
  }
  return userComments.length > 0 ? userComments.join('\n\n') : undefined
}

/**
 * 手动触发重复任务
 *
 * 调用 triggerRecurringTask 公共函数（与调度器共用）。
 * 行为：
 * - 空闲任务（agent_ids=[]）：启动 agent 执行
 * - 执行中任务（agent_ids 非空）：幂等返回当前状态
 *
 * 无论何种触发方式，都会推进 dtstart + 更新 next_run_at（避免调度器重复触发）。
 */
export const handleTaskTrigger: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('task/trigger', TaskTriggerParamsSchema, rawParams)
  const task = await triggerRecurringTask(
    ctx,
    params.id,
    params.author_id,
    params.author_type,
    params.author_task_id ?? null,
  )
  return TaskRowSchema.parse(task)
}
