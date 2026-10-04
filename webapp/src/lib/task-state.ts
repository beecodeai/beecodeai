import type { TaskConfig } from '@/lib/schemas/task-events.js'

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
