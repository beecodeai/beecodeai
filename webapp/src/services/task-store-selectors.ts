/**
 * Task Store — 选择器与简单状态操作
 *
 * 从 task-store.ts 拆分，保持主文件低于 300 行。
 */
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { isTaskRunning } from '@/lib/task-state.js'
import { hasUnreadMention } from '@/lib/unread-mentions.js'
import { getClient } from '@/services/agent-client.js'
import type { GroupedTasks, TaskState } from '@/services/task-store-types.js'
import { mergeReadState } from '@/services/task-store-types.js'
import type { TeamConfig } from '@/services/team-store.js'
import { DEFAULT_TEAM_ID, MINE_TEAM_ID } from '@/services/team-store.js'

type SetFn = (
  partial: TaskState | Partial<TaskState> | ((state: TaskState) => TaskState | Partial<TaskState>),
) => void
type GetFn = () => TaskState

/**
 * 创建与"读取/选择/标记已读"相关的 actions。
 */
export function createSelectorActions(set: SetFn, get: GetFn) {
  const markReadThrough = (taskId: number, eventId: number) => {
    const current = get().lastReadEventId[taskId] ?? 0
    if (eventId <= current) return
    void getClient()
      ?.task.markReadThrough({ taskId, eventId })
      .then((response) => {
        set((state) =>
          mergeReadState(state, taskId, response.lastReadEventId, response.lastReadEventAt),
        )
      })
      .catch(() => undefined)
  }

  return {
    markReadThrough,

    markAsRead: (taskId: number) => {
      const task = get().taskById[taskId]
      if (!task) return
      markReadThrough(taskId, task.lastEventId ?? 0)
    },

    isUnread: (taskId: number) => {
      const task = get().taskById[taskId]
      if (!task?.lastEventId || task.status === 'closed') return false
      const lastRead = get().lastReadEventId[taskId] ?? 0
      return lastRead < task.lastEventId
    },

    isMentioned: (taskId: number) => {
      const task = get().taskById[taskId]
      if (!task) return false
      return hasUnreadMention(task, get().lastReadEventId[taskId] ?? 0)
    },

    getGroupedTasks: (
      teamId?: number,
      tasksOverride?: Record<string, TaskConfig>,
      teams?: TeamConfig[],
      mineUserId?: number,
    ): GroupedTasks => {
      const state = get()
      const tasks = tasksOverride ?? state.taskById
      if (!tasks || typeof tasks !== 'object') {
        return { pinned: [], inProgress: [], backlog: [], closed: [] }
      }
      let all = tasksOverride
        ? Object.values(tasks)
        : [...state.openTaskIds, ...state.closedPageIds]
            .map((id) => tasks[id])
            .filter((task): task is TaskConfig => task !== undefined)
      // Point mutations may populate the SSOT entity map before the first list
      // response; keep those entities visible until the authoritative indexes arrive.
      if (!tasksOverride && all.length === 0 && Object.keys(tasks).length > 0) {
        all = Object.values(tasks)
      }

      // 「我的任务」= 我创建 ∪ 我负责 ∪ 我关注；纯客户端筛选，且不含置顶口径。
      // 未取得当前用户时视为空集，避免把全部任务误当成「我的」。
      if (teamId === MINE_TEAM_ID) {
        all = all.filter(
          (task) =>
            mineUserId !== undefined &&
            (task.createdByUserId === mineUserId ||
              task.ownerUserId === mineUserId ||
              task.watching === true),
        )
      } else if (teamId && teamId !== DEFAULT_TEAM_ID) {
        // 团队 chip 按 teamId 过滤；全部任务不过滤。teams 仅为签名兼容保留。
        void teams
        all = all.filter((task) => task.teamId === teamId)
      }

      const pinned: TaskConfig[] = []
      const inProgress: TaskConfig[] = []
      const backlog: TaskConfig[] = []
      const closed: TaskConfig[] = []

      for (const task of all) {
        if ((task.pinnedAt ?? null) !== null) {
          pinned.push(task)
        } else if (task.status === 'closed') {
          closed.push(task)
        } else if (isTaskRunning(task)) {
          inProgress.push(task)
        } else {
          backlog.push(task)
        }
      }

      // 置顶 / 进行中：未读直接 @ 我的任务排最前；其余按已读水位升序，水位越低（越久没读 / 从没读过）越靠前。
      //   @ 区内也是已读水位升序（读过的往后退），水位相同按创建时间、编号。普通未读点（过程消息）不参与排序。
      //   置顶只决定进哪个组，组内不分状态，和进行中同一把尺子。
      // 待办 / 已关闭：按最后活动时间倒序，新建的和最近有动静的在前。
      //   待办是「还没开始」的清单，看的是最近有没有被碰过（新建、补充、改描述），不是读没读过。
      const readWatermark = (task: TaskConfig) => state.lastReadEventId[task.id] ?? 0
      const isMentioned = (task: TaskConfig) => hasUnreadMention(task, readWatermark(task))
      const byRead = (a: TaskConfig, b: TaskConfig) =>
        Number(isMentioned(b)) - Number(isMentioned(a)) ||
        readWatermark(a) - readWatermark(b) ||
        a.createdAt - b.createdAt ||
        a.id - b.id
      const byActivity = (a: TaskConfig, b: TaskConfig) => b.updatedAt - a.updatedAt || b.id - a.id
      pinned.sort(byRead)
      inProgress.sort(byRead)
      backlog.sort(byActivity)
      closed.sort(byActivity)

      return { pinned, inProgress, backlog, closed }
    },

    getTask: (id: number) => get().taskById[id],

    clearError: () => set({ error: null, errorDetail: null }),
  }
}
