import type { TaskConfig, TaskEvent } from '@/lib/schemas/task-events.js'

/**
 * 产品「进行中」：任务开放且已分配 Agent（含已暂停）。
 * 与任务列表分组共用同一判定，避免编辑页与列表两套口径。
 */
export function isTaskRunning(task: Pick<TaskConfig, 'agentIds' | 'pausedAgentIds'>): boolean {
  return task.agentIds.length > 0 || task.pausedAgentIds.length > 0
}

/** 卡片时间的口径：按已读水位（置顶 / 进行中）或按最后活动（待办 / 已关闭）。 */
export type TaskCardTimeBasis = 'read' | 'activity'

/**
 * 卡片上显示的时间 = 该任务所在分组的排序键的时间值，看到的顺序和看到的时间一致。
 *
 * - read：已读水位那条事件的时间；未读（水位 0）用创建时间。用于置顶、进行中。
 * - activity：最后活动时间，用于待办、已关闭。没有活动时 updatedAt 就等于创建时间。
 */
export function taskCardTime(
  task: Pick<TaskConfig, 'createdAt' | 'updatedAt'>,
  basis: TaskCardTimeBasis,
  read: { watermark: number; readAt: number | undefined },
): number {
  if (basis === 'activity') return task.updatedAt
  return read.watermark === 0 ? task.createdAt : (read.readAt ?? task.updatedAt)
}

export type TaskLifecycle = 'pending' | 'running' | 'closed'

/**
 * 任务生命周期：待办（开放且无 Agent）/ 进行中（开放且有 Agent）/ 已关闭。
 * 编辑页的可编辑面由它决定；流程阶段不改变可编辑面。
 */
export function taskLifecycle(
  task: Pick<TaskConfig, 'status' | 'agentIds' | 'pausedAgentIds'>,
): TaskLifecycle {
  if (task.status === 'closed') return 'closed'
  return isTaskRunning(task) ? 'running' : 'pending'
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
  if (task.status !== 'open') return '任务已关闭，设置不可修改；如需更换代码库请先重新打开任务'
  if (isTaskRunning(task) || hasSessions)
    return '任务已开始运行，设置不可修改；如需更换代码库请新建任务'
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
