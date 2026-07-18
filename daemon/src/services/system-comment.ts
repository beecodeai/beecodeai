/**
 * System Comment — 写系统评论到任务（通知 Agent 准备过程中的错误）
 *
 * 从 session-service.ts 提取，避免 session-service 对 handlers/task-event 的静态依赖。
 * 此模块仅供高层服务（session-service）和 handler（comment、task-agents）等调用方使用；
 * 低层模块（agent-session-starter）不应 import 此模块。
 */
import { handleTaskEvent } from '../handlers/task-event'

/**
 * 写 system comment 到任务（通知 Agent 准备过程中的错误）。
 */
export async function writeSystemComment(taskId: string, errors: string[]): Promise<void> {
  const content =
    errors.length === 1
      ? `⚠️ Agent 准备过程中遇到问题：${errors[0]}。Agent 已启动，将基于当前工作目录继续执行。`
      : `⚠️ Agent 准备过程中遇到问题：\n${errors.map((e) => `- ${e}`).join('\n')}\nAgent 已启动，将基于当前工作目录继续执行。`

  await handleTaskEvent({
    id: 0,
    task_id: taskId,
    type: 'comment',
    author_id: null,
    author_type: 'system',
    author_task_id: null,
    created_at: Date.now(),
    content,
  })
}

const DISK_WARNING_PREFIX = '⚠️ 磁盘空间告警：'

/** 同一任务每天至多写入一次磁盘容量告警，避免多 Agent 启动刷屏。 */
export async function writeDiskCapacityWarning(taskId: string, usedPercent: number): Promise<void> {
  const { getDatabase } = await import('../db/database')
  const { listCommentEvents } = await import('../handlers/task-event')
  const now = Date.now()
  const startOfDay = new Date(now)
  startOfDay.setHours(0, 0, 0, 0)
  const alreadyWarned = listCommentEvents(getDatabase(), taskId).some(
    (comment) =>
      comment.created_at >= startOfDay.getTime() && comment.content.startsWith(DISK_WARNING_PREFIX),
  )
  if (alreadyWarned) return

  await handleTaskEvent({
    id: 0,
    task_id: taskId,
    type: 'comment',
    author_id: null,
    author_type: 'system',
    author_task_id: null,
    created_at: now,
    content: `${DISK_WARNING_PREFIX}工作目录所在磁盘已使用 ${usedPercent}%，请尽快清理空间。`,
  })
}
