/**
 * recurring-task — 重复任务触发的单一入口
 *
 * 设计原则：
 * 1. 单一入口：手动触发（task/trigger handler）和定时触发（调度器）共用此函数
 * 2. 幂等：同一任务正在执行中（agent_ids 非空）时，跳过启动 agent，但仍推进 next_run_at
 * 3. 原子性：前置检查 + 写事件 + 更新 dtstart/next_run_at 在一个事务内
 * 4. 统一推进：无论何种触发方式，dtstart 和 next_run_at 都正确推进
 * 5. 错误隔离：触发失败不影响 next_run_at（事务内已提交），调度器下次不会重复扫描
 * 6. dtstart 自维护：每次触发后推进 dtstart 到上次 occurrence（性能保证）
 *
 * 触发逻辑：
 * - 空闲（agent_ids=[]）：真触发，写 task_triggered + agents_updated 事件，启动 agent
 * - 执行中（agent_ids 非空）：幂等返回，不启动 agent，但仍推进 next_run_at
 */

import { eq } from 'drizzle-orm'
import type { DrizzleDb } from '../db/database'
import { getDatabase } from '../db/database'
import { tasks } from '../db/schema'
import { getTask, type TaskRow } from '../db/tasks'
import { handleTaskEventSync } from '../handlers/task-event'
import type { HandlerCtx } from '../rpc'
import { RpcError } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import { advanceAndCalcNext } from './recurring-rule'
import { ensureAgentSessionsStarted } from './session-service'

/**
 * 触发重复任务（幂等）。
 *
 * @param ctx Handler 上下文（需要 registry 启动 agent）
 * @param taskId 任务 ID
 * @param authorId 触发者 ID（system 触发为 null）
 * @param authorType 触发者类型
 * @returns 触发后的 task
 *
 * @throws RpcError 任务不存在、不是重复任务、已关闭、未配置 agent
 */
export async function triggerRecurringTask(
  ctx: HandlerCtx,
  taskId: string,
  authorId: string | null,
  authorType: 'human' | 'agent' | 'system',
): Promise<TaskRow> {
  const db = getDatabase()
  const now = Date.now()

  // 同步事务：检查 + 写事件（如有）+ 推进 dtstart/next_run_at
  const { shouldStartAgents, recurringAgentIds } = db.transaction((tx) => {
    const txa = tx as unknown as DrizzleDb
    return triggerInTransaction(txa, taskId, authorId, authorType, now)
  })

  // 异步启动 agent（事务外，不阻塞 RPC；幂等场景跳过）
  if (shouldStartAgents) {
    void ensureAgentSessionsStarted(ctx.registry, db, taskId, recurringAgentIds).catch((e) => {
      console.error(`[recurring-task] Failed to start agents for ${taskId}:`, e)
    })
  }

  return getTask(db, taskId)!
}

/**
 * 在事务内执行触发逻辑。返回是否需要启动 agent + 需要启动的 agent ID 列表。
 *
 * 步骤：
 * 1. 读取 task，前置检查
 * 2. 判断空闲/执行中
 * 3. 空闲：写 task_triggered + agents_updated 事件
 * 4. 推进 dtstart + 更新 next_run_at + last_triggered_at
 */
function triggerInTransaction(
  db: DrizzleDb,
  taskId: string,
  authorId: string | null,
  authorType: 'human' | 'agent' | 'system',
  now: number,
): { shouldStartAgents: boolean; recurringAgentIds: string[] } {
  const task = getTask(db, taskId)
  if (!task) {
    throw new RpcError('TaskNotFound', `任务 ${taskId} 不存在`)
  }
  if (!task.is_recurring) {
    throw new RpcError('InvalidParams', '任务不是重复任务')
  }
  if (task.status !== 'open') {
    throw new RpcError('InvalidParams', '任务已关闭')
  }
  if (task.recurring_agent_ids.length === 0) {
    throw new RpcError('InvalidParams', '重复任务未配置 agent')
  }

  const isIdle = task.agent_ids.length === 0

  if (isIdle) {
    // 空闲 → 真触发：写 task_triggered + agents_updated 事件
    const triggeredEvent: TaskEvent = {
      id: 0,
      task_id: taskId,
      type: 'task_triggered',
      author_id: authorId,
      author_type: authorType,
      created_at: now,
    }
    handleTaskEventSync(triggeredEvent, db)

    const agentsEvent: TaskEvent = {
      id: 0,
      task_id: taskId,
      type: 'agents_updated',
      author_id: authorId,
      author_type: authorType,
      created_at: now + 1,
      add: task.recurring_agent_ids,
      remove: [],
    }
    handleTaskEventSync(agentsEvent, db)
  }
  // 幂等场景：不写事件，但仍推进 next_run_at

  // 推进 dtstart + 更新 next_run_at + last_triggered_at
  // 定时触发模式（有 recurrence_rule）：推进 dtstart 到 next occurrence
  // 手动触发模式（无 recurrence_rule）：next_run_at 保持 null
  let newDtstart = task.dtstart
  let nextRunAt: number | null = null

  if (task.recurrence_rule && task.dtstart !== null) {
    const advanced = advanceAndCalcNext(task.recurrence_rule, task.dtstart, now)
    if (advanced) {
      newDtstart = advanced.newDtstart
      nextRunAt = advanced.nextRunAt
    }
  }

  db.update(tasks)
    .set({
      dtstart: newDtstart,
      nextRunAt: nextRunAt,
      lastTriggeredAt: now,
      updatedAt: now,
    })
    .where(eq(tasks.id, taskId))
    .run()

  return { shouldStartAgents: isIdle, recurringAgentIds: task.recurring_agent_ids }
}
