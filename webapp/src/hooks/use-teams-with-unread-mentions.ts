/**
 * 有未读 @ 我的未关闭任务的团队集合。
 *
 * 只统计首页已加载的 open 任务（Server 下推可见性），不发请求；
 * 与任务卡片的 @ 标记共用 hasUnreadMention 判定。
 * 同时订阅已读水位：打开任务后水位推进，标记立即消失，不用等刷新。
 */
import { useMemo } from 'react'
import { hasUnreadMention } from '@/lib/unread-mentions.js'
import { useTaskStore } from '@/services/task-store.js'

export function useTeamsWithUnreadMentions(): Set<number> {
  const taskById = useTaskStore((state) => state.taskById)
  const openTaskIds = useTaskStore((state) => state.openTaskIds)
  const lastReadEventId = useTaskStore((state) => state.lastReadEventId)
  return useMemo(() => {
    const teams = new Set<number>()
    for (const taskId of openTaskIds) {
      const task = taskById[taskId]
      if (!task || !hasUnreadMention(task, lastReadEventId[taskId] ?? 0)) continue
      teams.add(task.teamId)
    }
    return teams
  }, [taskById, openTaskIds, lastReadEventId])
}
