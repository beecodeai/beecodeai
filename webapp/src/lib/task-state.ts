import type { TaskConfig, TaskEvent } from '@/lib/schemas/task-events.js'

/**
 * 产品「进行中」：任务开放且已分配 Agent（含已暂停）。
 * 与任务列表分组共用同一判定，避免编辑页与列表两套口径。
 */
export function isTaskRunning(task: Pick<TaskConfig, 'agentIds' | 'pausedAgentIds'>): boolean {
  return task.agentIds.length > 0 || task.pausedAgentIds.length > 0
}

/**
 * 任务描述的修改锁因；null 表示可改。
 *
 * 只有「待办」（开放且无任何 Agent）可改描述；进行中与已关闭都锁定。
 * 服务端 task/update 是唯一强制点，这里只用于编辑页的禁用展示。
 */
export function taskDescriptionLockReason(
  task: Pick<TaskConfig, 'status' | 'agentIds' | 'pausedAgentIds'>,
): string | null {
  if (task.status !== 'open') return '任务已关闭，描述不可修改'
  if (isTaskRunning(task)) return '任务已开始运行，描述不可修改；如需变更请在任务评论中说明'
  return null
}
/**
 * 任务代码库的更换锁因；null 表示从未开始、可更换。
 *
 * 只有「从未开始」（开放、无任何 Agent、从未有过会话）可换库；进行中 / 跑过又移到待办 /
 * 已关闭都锁定。服务端 task/update 是唯一强制点，这里只用于编辑页的禁用展示。
 */
export function taskRepoLockReason(
  task: Pick<TaskConfig, 'status' | 'agentIds' | 'pausedAgentIds'>,
  hasSessions: boolean,
): string | null {
  if (task.status !== 'open') return '任务已关闭，代码库不可更换；如需更换请先重新打开任务'
  if (isTaskRunning(task) || hasSessions) return '任务已开始，代码库不可更换；如需更换请新建任务'
  return null
}

export interface TaskActivityCounts {
  comments: number
  events: number
}

/**
 * 任务记录的评论 / 事件计数。
 *
 * 评论 = 带正文的时间线事件（评论 / 自动跟进 / PR 合并 / 流程动作）；事件 = 事件总数。
 * 事件尚未完整加载时不要调用（会得到假的 0），由调用方用 loaded 门控。
 */
export function countTaskActivity(events: readonly Pick<TaskEvent, 'type'>[]): TaskActivityCounts {
  const comments = events.filter(
    (event) =>
      event.type === 'comment' ||
      event.type === 'auto_follow_up' ||
      event.type === 'pull_request_merged' ||
      event.type === 'workflow_action',
  ).length
  return { comments, events: events.length }
}
