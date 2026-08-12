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
import { createTask, getTask } from '../db/tasks'
import type { HandlerCtx, RpcHandler } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import { TaskTriggerParamsSchema } from '../schemas/wire-inbound/task'
import { TaskRowSchema } from '../schemas/wire-outbound/tasks'
import { calculateNextRunAt } from '../services/recurring-rule'
import { hasRunningSessionsForTask, triggerRecurringTask } from '../services/recurring-task'
import { getTaskSessionCoordinator } from '../services/task-session-coordinator'
import { assertTaskStorageCanCreate } from '../services/task-storage-capacity'
import { broadcastTaskCreated, broadcastTaskEvent } from './broadcast'
import { handleTaskEventSync } from './task-event'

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
 */
export function createNextRecurringInstance(
  tx: DrizzleDb,
  task: ReturnType<typeof getTask> & {},
  closeEvent: TaskEvent,
  eventsToBroadcast: TaskEvent[],
): ReturnType<typeof getTask> & {} {
  const createdAt = closeEvent.created_at

  // 1. 创建新任务（继承模板配置，含 description，agent_ids 默认为空等待触发）
  const newTask = createTask(tx, {
    repo_id: task.repo_id,
    title: task.title,
    description: task.description || undefined,
    is_recurring: task.is_recurring,
    recurrence_rule: task.recurrence_rule,
    dtstart: task.dtstart,
    recurring_agent_ids: task.recurring_agent_ids,
    next_run_at: task.next_run_at,
  })

  // 2. task_created 事件（description 不写入事件——是任务状态从 TaskConfig 读）
  const createdEvent: TaskEvent = {
    id: 0,
    task_id: newTask.id,
    type: 'task_created',
    author_id: null,
    author_type: 'system',
    author_task_id: null,
    created_at: createdAt + 1,
    title: newTask.title,
    repo_id: newTask.repo_id,
  }
  eventsToBroadcast.push(handleTaskEventSync(createdEvent, tx))

  // 3. 双向 tasks_linked 事件
  const linkEvent1: TaskEvent = {
    id: 0,
    task_id: task.id,
    type: 'tasks_linked',
    author_id: null,
    author_type: 'system',
    author_task_id: null,
    created_at: createdAt + 2,
    related_task_id: newTask.id,
  }
  eventsToBroadcast.push(handleTaskEventSync(linkEvent1, tx))

  const linkEvent2: TaskEvent = {
    id: 0,
    task_id: newTask.id,
    type: 'tasks_linked',
    author_id: null,
    author_type: 'system',
    author_task_id: null,
    created_at: createdAt + 3,
    related_task_id: task.id,
  }
  eventsToBroadcast.push(handleTaskEventSync(linkEvent2, tx))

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
 * @param ctx Handler 上下文（需要 registry 关闭 session）
 * @param taskId 要关闭的任务 ID
 */
export async function closeAndChainRecurringTask(
  ctx: HandlerCtx,
  taskId: string,
): Promise<ReturnType<typeof getTask>> {
  const db = getDatabase()
  const task = getTask(db, taskId)
  if (!task?.is_recurring || task.status !== 'open') return undefined

  // 1. 事件写入（task_closed + 链式创建）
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
    const evt = handleTaskEventSync(closeEvent, txa)
    eventsToBroadcast[0] = evt
    return createNextRecurringInstance(txa, task, evt, eventsToBroadcast)
  })

  const sessionSync = getTaskSessionCoordinator(ctx.registry).onTaskEventsCommitted(
    eventsToBroadcast,
  )
  // 2. 事务提交后统一广播
  for (const event of eventsToBroadcast) {
    broadcastTaskEvent(event)
  }
  if (newTask) {
    broadcastTaskCreated(TaskRowSchema.parse(newTask))
  }
  await sessionSync

  // 注：task 数据不在 close/滚动时清理，由 TTL 清理器统一按 closed_at + TTL 删除。
  return newTask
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
  const db = getDatabase()
  const currentTask = getTask(db, params.id)
  const isBusy = currentTask ? hasRunningSessionsForTask(ctx.registry, db, currentTask.id) : false

  if (
    !currentTask?.is_recurring ||
    currentTask.status !== 'open' ||
    currentTask.agent_ids.length === 0 ||
    isBusy
  ) {
    const task = await triggerRecurringTask(
      ctx,
      params.id,
      params.author_id,
      params.author_type,
      params.author_task_id ?? null,
    )
    return TaskRowSchema.parse(task)
  }

  await assertTaskStorageCanCreate(db, currentTask.id)
  const nextTask = await closeAndChainRecurringTask(ctx, currentTask.id)
  if (!nextTask) {
    throw new Error(`重复任务滚动失败: ${currentTask.id}`)
  }
  const task = await triggerRecurringTask(
    ctx,
    nextTask.id,
    params.author_id,
    params.author_type,
    params.author_task_id ?? null,
  )
  return TaskRowSchema.parse(task)
}
