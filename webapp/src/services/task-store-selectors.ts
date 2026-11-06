/**
 * Task Store — 选择器与简单状态操作
 *
 * 从 task-store.ts 拆分，保持主文件低于 300 行。
 */
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { isTaskRunning } from '@/lib/task-state.js'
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
      if (!task || task.status === 'closed') return false
      return (task.lastMentionEventId ?? 0) > (get().lastReadEventId[taskId] ?? 0)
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

      // 开放任务按已读水位升序：水位越低（越久没读 / 从没读过）越靠前。
      // 水位为 0 的任务按创建时间；同一水位按创建时间、编号兜底。
      // 已关闭任务按最后活动倒序，不依赖已读状态；置顶组里混入的已关闭任务同样走已关闭口径。
      const readWatermark = (task: TaskConfig) => state.lastReadEventId[task.id] ?? 0
      const byRead = (a: TaskConfig, b: TaskConfig) =>
        readWatermark(a) - readWatermark(b) || a.createdAt - b.createdAt || a.id - b.id
      const byTime = (a: TaskConfig, b: TaskConfig) => b.updatedAt - a.updatedAt || b.id - a.id
      const byStatusThenTime = (a: TaskConfig, b: TaskConfig) => {
        const aClosed = a.status === 'closed'
        const bClosed = b.status === 'closed'
        if (aClosed !== bClosed) return aClosed ? 1 : -1
        return aClosed ? byTime(a, b) : byRead(a, b)
      }
      pinned.sort(byStatusThenTime)
      inProgress.sort(byRead)
      backlog.sort(byRead)
      closed.sort(byTime)

      return { pinned, inProgress, backlog, closed }
    },

    getTask: (id: number) => get().taskById[id],

    clearError: () => set({ error: null, errorDetail: null }),
  }
}
