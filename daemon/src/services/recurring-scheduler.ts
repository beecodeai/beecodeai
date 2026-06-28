/**
 * recurring-scheduler — 重复任务定时调度器
 *
 * 架构：
 * - 真值在 DB（next_run_at 字段）
 * - 调度器只消费 next_run_at（扫描 next_run_at <= now 的任务）
 * - 空闲判断基于 session 状态（registry 中的 turn-running/preparing/opening 视为忙）
 * - 空闲时关闭当前任务 → 链式创建下一个任务实例（与手动 close 行为一致）
 *
 * 决策实现：
 * - 错过触发：最多补偿一次（next_run_at <= now 即触发）
 * - 忙碌跳过：有 session 正在运行时推进 next_run_at 但不触发
 * - 不用 CAS：单实例 + better-sqlite3 同步事务已足够；未来多实例时再加
 * - 错误隔离：单个任务失败不影响其他任务
 * - 失败兜底：close 失败时调用 calculateNextRunAt 推进 next_run_at
 *
 * 生命周期：
 * - startRecurringScheduler：启动 setInterval
 * - stopRecurringScheduler：clearInterval
 */

import { getDatabase } from '../db/database'
import { getTask, listDueRecurringTasks, updateTaskNextRunAt } from '../db/tasks'
import { closeAndChainRecurringTask } from '../handlers/task'
import type { HandlerCtx } from '../rpc'
import { calculateNextRunAt } from './recurring-rule'
import { hasRunningSessionsForTask, triggerRecurringTask } from './recurring-task'

let timer: ReturnType<typeof setInterval> | null = null
let tickRunning = false

/**
 * 启动调度器。重复调用是幂等的（已有 timer 则跳过）。
 *
 * @param ctx Handler 上下文（triggerRecurringTask 需要 registry）
 * @param intervalMs 扫描间隔（ms），默认 30 秒
 */
export function startRecurringScheduler(ctx: HandlerCtx, intervalMs: number): void {
  if (timer) return
  timer = setInterval(() => {
    void tick(ctx).catch((e) => {
      console.error('[recurring-scheduler] tick failed:', e)
    })
  }, intervalMs)
  console.log(`[recurring-scheduler] Started (interval=${intervalMs}ms)`)
}

/**
 * 停止调度器。重复调用是幂等的。
 */
export function stopRecurringScheduler(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
    console.log('[recurring-scheduler] Stopped')
  }
}

/** 调度器是否正在运行 */
export function isRecurringSchedulerRunning(): boolean {
  return timer !== null
}

/**
 * 调度器单次 tick：扫描 + 触发。
 *
 * 防重入：如果上一次 tick 还未完成，本次直接返回。
 * 错误隔离：单个任务失败不影响其他任务。
 *
 * 导出为 runOnce 便于单元测试直接调用。
 */
export async function runOnce(ctx: HandlerCtx): Promise<void> {
  if (tickRunning) {
    console.warn('[recurring-scheduler] Previous tick still running, skip')
    return
  }
  tickRunning = true
  try {
    const db = getDatabase()
    const now = Date.now()
    const due = listDueRecurringTasks(db, now)
    if (due.length === 0) return

    for (const task of due) {
      try {
        await processDueTask(ctx, task.id, now)
      } catch (e) {
        console.error(`[recurring-scheduler] process ${task.id}:`, e)
      }
    }
  } finally {
    tickRunning = false
  }
}

/** 调度器内部 tick 别名（仅作 setInterval 回调使用） */
const tick = runOnce

/**
 * 处理单个到期任务。
 *
 * 策略（按空闲状态分两步）：
 * 1. 检查 task 是否有正在运行的 session（busy）→ 忙碌则只推进 next_run_at
 * 2. 空闲时按任务阶段分两路：
 *    a. agent_ids 为空 → 任务从未被触发过 → 调用 triggerRecurringTask 启动 Agent
 *    b. agent_ids 非空 → 任务已被触发且 Agent 已执行完毕 → close + 链式创建新实例
 *
 * 错误兜底：失败时调用 calculateNextRunAt 推进 next_run_at
 */
async function processDueTask(ctx: HandlerCtx, taskId: string, now: number): Promise<void> {
  const db = getDatabase()

  // 检查是否有 session 正在运行（忙）
  if (hasRunningSessionsForTask(ctx.registry, db, taskId)) {
    // 忙碌：只推进 next_run_at，不触发
    const task = getTask(db, taskId)
    if (task?.recurrence_rule && task.dtstart !== null && task.status === 'open') {
      const nextRunAt = calculateNextRunAt(task.recurrence_rule, task.dtstart, now)
      updateTaskNextRunAt(db, taskId, nextRunAt)
    }
    return
  }

  // 空闲：根据 agent_ids 是否为空判断任务阶段
  const task = getTask(db, taskId)
  if (!task || task.status !== 'open') return

  if (task.agent_ids.length === 0) {
    // agent_ids 为空 → 任务从未被触发 → 触发 Agent
    try {
      await triggerRecurringTask(ctx, taskId, null, 'system')
    } catch (e) {
      console.error(`[recurring-scheduler] trigger ${taskId} failed, fallback:`, e)
      fallbackAdvanceNextRunAt(taskId, now)
    }
  } else {
    // agent_ids 非空 → 任务已触发过，Agent 执行完毕 → close + 链式创建新实例
    try {
      await closeAndChainRecurringTask(ctx, taskId)
    } catch (e) {
      console.error(`[recurring-scheduler] close ${taskId} failed, fallback:`, e)
      fallbackAdvanceNextRunAt(taskId, now)
    }
  }
}

/**
 * 兜底：读取任务当前状态，计算下一个 next_run_at 并更新。
 */
function fallbackAdvanceNextRunAt(taskId: string, now: number): void {
  const db = getDatabase()
  const task = getTask(db, taskId)
  if (!task?.recurrence_rule || task.dtstart === null) return
  // 如果任务已关闭，不更新 next_run_at（让调度器跳过）
  if (task.status !== 'open') return

  const nextRunAt = calculateNextRunAt(task.recurrence_rule, task.dtstart, now)
  updateTaskNextRunAt(db, taskId, nextRunAt)
}
