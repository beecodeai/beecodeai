/**
 * recurring-task — 重复任务触发的单一入口
 *
 * 设计原则：
 * 1. 单一入口：手动触发（task/trigger handler）和定时触发（调度器）共用此函数
 * 2. 基于 session 状态判断空闲：检查该 task 所有 session 的 registry 状态，
 *    turn-running / preparing / opening 视为"忙"，其余视为"空闲"
 * 3. 原子性：前置检查 + 写事件 + 更新 dtstart/next_run_at 在一个事务内
 * 4. 统一推进：无论何种触发方式，dtstart 和 next_run_at 都正确推进
 * 5. 错误隔离：触发失败不影响 next_run_at（事务内已提交），调度器下次不会重复扫描
 * 6. dtstart 自维护：每次触发后推进 dtstart 到上次 occurrence（性能保证）
 *
 * 触发逻辑：
 * - 空闲（无 running session）：写 task_triggered + agents_updated 事件（重置 agent_ids），启动 agent
 * - 执行中（有 running session）：幂等返回，不写事件不启动 agent，但仍推进 next_run_at
 */

import { eq } from 'drizzle-orm'
import type { DrizzleDb } from '../db/database'
import { getDatabase } from '../db/database'
import { tasks } from '../db/schema'
import { listSessions } from '../db/sessions'
import { getTask, type TaskRow } from '../db/tasks'
import { handleTaskEventSync } from '../handlers/task-event'
import type { HandlerCtx } from '../rpc'
import { RpcError } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import type { SessionRegistry } from '../session/registry'
import { advanceAndCalcNext } from './recurring-rule'
import { ensureAgentSessionsStarted } from './session-service'
import { writeSystemComment } from './system-comment'
import { planAgentChanges } from './task-agent-changes'
import { assertTaskStorageCanCreate } from './task-storage-capacity'

/**
 * 检查 task 是否有正在运行的 session（busy 状态）。
 *
 * "运行中"定义：registry entry 状态为 turn-running（Agent 正在处理 turn）、
 * preparing（正在准备 workdir）或 opening（正在启动 SDK 进程）。
 *
 * idle / turn-error / closing 状态或 registry 中没有 entry 均视为"空闲"。
 *
 * @param registry SessionRegistry 实例（in-memory 状态源）
 * @param db 数据库连接
 * @param taskId 任务 ID
 * @returns true 表示有 session 正在运行（忙），不应触发
 */
export function hasRunningSessionsForTask(
  registry: SessionRegistry,
  db: DrizzleDb,
  taskId: string,
): boolean {
  const sessions = listSessions(db, { taskId }).filter((s) => s.ended_at === null)
  for (const session of sessions) {
    const entry = registry.get(session.id)
    if (!entry) continue
    if (
      entry.status === 'turn-running' ||
      entry.status === 'preparing' ||
      entry.status === 'opening'
    ) {
      return true
    }
  }
  return false
}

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
  authorTaskId: string | null,
): Promise<TaskRow> {
  const db = getDatabase()
  const now = Date.now()

  // 事务前检查：是否有 session 正在运行（in-memory registry 状态）
  const isBusy = hasRunningSessionsForTask(ctx.registry, db, taskId)

  // 新一轮会创建 Agent workdir 时，先在写 task_triggered/agents_updated 前预检。
  if (!isBusy) await assertTaskStorageCanCreate(db, taskId)

  // 同步事务：检查 + 写事件（如有）+ 推进 dtstart/next_run_at
  const { shouldStartAgents, recurringAgentIds } = db.transaction((tx) => {
    const txa = tx as unknown as DrizzleDb
    return triggerInTransaction(txa, taskId, authorId, authorType, now, isBusy, authorTaskId)
  })

  // 异步启动 agent（事务外，不阻塞 RPC；幂等场景跳过）
  if (shouldStartAgents) {
    void ensureAgentSessionsStarted(ctx.registry, db, taskId, recurringAgentIds, {
      onPrepareErrors: writeSystemComment,
    }).catch((e) => {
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
 * 2. 根据 isBusy（事务前已检查 session 状态）判断空闲/执行中
 * 3. 空闲：写 task_triggered + agents_updated 事件（重置 agent_ids）
 * 4. 推进 dtstart + 更新 next_run_at + last_triggered_at
 */
function triggerInTransaction(
  db: DrizzleDb,
  taskId: string,
  authorId: string | null,
  authorType: 'human' | 'agent' | 'system',
  now: number,
  isBusy: boolean,
  authorTaskId: string | null,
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

  if (isBusy) {
    // 执行中 → 只推进 next_run_at，不写事件不启动 agent
    advanceNextRunAtInTx(db, task, now)
    return { shouldStartAgents: false, recurringAgentIds: task.recurring_agent_ids }
  }

  // 空闲 → 真触发：写 task_triggered + agents_updated 事件（重置 agent_ids）
  const triggeredEvent: TaskEvent = {
    id: 0,
    task_id: taskId,
    type: 'task_triggered',
    author_id: authorId,
    author_type: authorType,
    author_task_id: authorTaskId ?? null,
    created_at: now,
  }
  handleTaskEventSync(triggeredEvent, db)

  const plan = planAgentChanges(
    task,
    task.recurring_agent_ids.map((agent_id) =>
      task.paused_agent_ids.includes(agent_id)
        ? { action: 'resume_agent' as const, agent_id }
        : { action: 'assign_agent' as const, agent_id },
    ),
  )
  if (plan.changes.length > 0) {
    const agentsEvent: TaskEvent = {
      id: 0,
      task_id: taskId,
      type: 'agents_updated',
      author_id: authorId,
      author_type: authorType,
      author_task_id: authorTaskId ?? null,
      created_at: now + 1,
      changes: plan.changes,
    }
    handleTaskEventSync(agentsEvent, db)
  }

  // 推进 dtstart + 更新 next_run_at + last_triggered_at
  advanceNextRunAtInTx(db, task, now)

  return { shouldStartAgents: true, recurringAgentIds: task.recurring_agent_ids }
}

/**
 * 在事务内推进 dtstart 和 next_run_at（公共子函数）。
 *
 * 定时触发模式（有 recurrence_rule）：推进 dtstart 到 next occurrence
 * 手动触发模式（无 recurrence_rule）：next_run_at 保持 null
 */
function advanceNextRunAtInTx(db: DrizzleDb, task: TaskRow, now: number): void {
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
    .where(eq(tasks.id, task.id))
    .run()
}
