import { getDatabase } from '../db/database'
import {
  getTask,
  isTaskAutoFollowUpObservable,
  listAutoFollowUpCandidates,
  updateTaskAutoFollowUpActivityAt,
} from '../db/tasks'
import { broadcastTaskEvent } from '../handlers/broadcast'
import { handleTaskEventSync } from '../handlers/task-event'
import type { HandlerCtx } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import { getTaskSessionCoordinator } from './task-session-coordinator'

export const AUTO_FOLLOW_UP_PROMPT =
  '[@{executor}](mention://agent/{executor}) 请回顾任务目标、最近进展和未完成事项，继续推进任务，及时评论汇报进度。若在等待外部结果，请立即检查并持续跟进；若是协调任务，请检查并推动相关任务。不要只汇报现状后结束，有阻塞请处理或明确上报。若已无任何 Agent 可执行的事项，只剩 Boss 处理，请说明工作已完成；reviewer 可以在核验后执行关闭自动跟进。'

let timer: ReturnType<typeof setInterval> | null = null
let tickRunning = false

export function startAutoFollowUpScheduler(
  ctx: HandlerCtx,
  scanIntervalMs: number,
  followUpIntervalMs: number,
): void {
  if (timer) return
  timer = setInterval(() => {
    void runAutoFollowUpOnce(ctx, followUpIntervalMs).catch((error) => {
      console.error('[auto-follow-up-scheduler] tick failed:', error)
    })
  }, scanIntervalMs)
  console.log(
    `[auto-follow-up-scheduler] Started (scan=${scanIntervalMs}ms, interval=${followUpIntervalMs}ms)`,
  )
}

export function stopAutoFollowUpScheduler(): void {
  if (!timer) return
  clearInterval(timer)
  timer = null
  console.log('[auto-follow-up-scheduler] Stopped')
}

export function isAutoFollowUpSchedulerRunning(): boolean {
  return timer !== null
}

export async function runAutoFollowUpOnce(
  ctx: HandlerCtx,
  followUpIntervalMs: number,
): Promise<void> {
  if (tickRunning) return
  tickRunning = true
  try {
    const db = getDatabase()
    const now = Date.now()
    const cutoff = now - followUpIntervalMs
    for (const candidate of listAutoFollowUpCandidates(db, cutoff)) {
      try {
        const event = db.transaction((tx) => {
          const txDb = tx as unknown as typeof db
          const task = getTask(txDb, candidate.id)
          if (!task?.auto_follow_up_enabled) return null
          if (!isTaskAutoFollowUpObservable(task)) {
            if (task.auto_follow_up_last_activity_at !== null) {
              updateTaskAutoFollowUpActivityAt(txDb, task.id, null)
            }
            return null
          }
          if (task.auto_follow_up_last_activity_at === null) {
            updateTaskAutoFollowUpActivityAt(txDb, task.id, now)
            return null
          }
          if (task.auto_follow_up_last_activity_at > cutoff) return null

          const executor = task.executor_agent_id
          if (!executor) return null
          const committed = handleTaskEventSync(
            {
              id: 0,
              task_id: task.id,
              type: 'comment',
              author_id: null,
              author_type: 'system',
              author_task_id: null,
              created_at: now,
              content: AUTO_FOLLOW_UP_PROMPT.replaceAll('{executor}', executor),
            },
            txDb,
          )
          updateTaskAutoFollowUpActivityAt(txDb, task.id, now)
          return committed
        }) as TaskEvent | null

        if (!event) continue
        const sessionSync = getTaskSessionCoordinator(ctx.registry).onTaskEventsCommitted([event])
        broadcastTaskEvent(event)
        await sessionSync
      } catch (error) {
        console.error(`[auto-follow-up-scheduler] process ${candidate.id}:`, error)
      }
    }
  } finally {
    tickRunning = false
  }
}
