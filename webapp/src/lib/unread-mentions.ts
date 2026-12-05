import type { TaskConfig } from '@/lib/schemas/task-events.js'

/**
 * 任务是否有「未读的直接 @」。
 *
 * 判定口径与任务卡片的蓝色 @ 标记一致：@ 水位高于已读水位，且任务未关闭。
 * 首页团队标记按同一函数计数，避免两处口径漂移。
 */
export function hasUnreadMention(
  task: Pick<TaskConfig, 'status' | 'lastMentionEventId'>,
  lastReadEventId: number,
): boolean {
  if (task.status === 'closed') return false
  return (task.lastMentionEventId ?? 0) > lastReadEventId
}
