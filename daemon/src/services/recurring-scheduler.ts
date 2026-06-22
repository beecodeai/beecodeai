/**
 * recurring-scheduler — 重复任务定时调度器
 *
 * 架构：
 * - 真值在 DB（next_run_at 字段）
 * - 调度器只消费 next_run_at（扫描 next_run_at <= now 的任务）
 * - 触发委托给 triggerRecurringTask（单一入口，内部推进 dtstart/next_run_at）
 *
 * 决策实现：
 * - 错过触发：最多补偿一次（next_run_at <= now 即触发，触发后 next_run_at 跳到未来）
 * - 不用 CAS：单实例 + better-sqlite3 同步事务已足够；未来多实例时再加
 * - 错误隔离：单个任务失败不影响其他任务
 * - 失败兜底：triggerRecurringTask 抛异常时，调度器直接调用 calculateNextRunAt 推进 next_run_at
 *
 * 生命周期：
 * - startRecurringScheduler：启动 setInterval
 * - stopRecurringScheduler：clearInterval
 */

import { getDatabase } from '../db/database'
import { getTask, listDueRecurringTasks, updateTaskNextRunAt } from '../db/tasks'
import type { HandlerCtx } from '../rpc'
import { calculateNextRunAt } from './recurring-rule'
import { triggerRecurringTask } from './recurring-task'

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
 * 策略：调用 triggerRecurringTask（内部推进 next_run_at）。
 * 如果 triggerRecurringTask 抛异常（事务已提交但 ensureAgentSessionsStarted 失败等情况），
 * 调度器兜底直接计算下一个 next_run_at，避免死循环。
 *
 * 注意：triggerRecurringTask 内部用事务保证 next_run_at 总是被推进（无论成功失败）。
 * 这里的兜底是处理 triggerInTransaction 本身抛异常（前置检查失败等）的边缘场景。
 */
async function processDueTask(ctx: HandlerCtx, taskId: string, now: number): Promise<void> {
  try {
    await triggerRecurringTask(ctx, taskId, null, 'system')
  } catch (e) {
    console.error(`[recurring-scheduler] trigger ${taskId} failed, fallback:`, e)
    // 兜底：triggerRecurringTask 在前置检查阶段失败（如任务已被 close）
    // 直接推进 next_run_at 到下次，避免调度器死循环
    fallbackAdvanceNextRunAt(taskId, now)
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
