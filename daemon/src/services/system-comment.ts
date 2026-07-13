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
