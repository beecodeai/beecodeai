/**
 * 团队未关闭任务数：订阅本地完整任务表，按 teamId 聚合。
 *
 * 只用于展示/排序，不发请求；App 在 ready 前已拉完全部可见未关闭任务，
 * 重连刷新时随任务表一起更新，因此不会按分页进度重排。
 */
import { useMemo } from 'react'
import { countOpenTasksByTeam } from '@/lib/team-order.js'
import { useTaskStore } from '@/services/task-store.js'

export function useTeamOpenTaskCounts(): Map<number, number> {
  const taskById = useTaskStore((state) => state.taskById)
  return useMemo(() => countOpenTasksByTeam(taskById), [taskById])
}
