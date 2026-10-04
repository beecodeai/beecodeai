/**
 * Task Store — 选择器与简单状态操作
 *
 * 从 task-store.ts 拆分，保持主文件低于 300 行。
 */
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { isTaskRunning } from '@/lib/task-state.js'
import { getClient } from '@/services/agent-client.js'
import type { CollectionConfig } from '@/services/collection-store.js'
import {
  DEFAULT_COLLECTION_ID,
  MINE_COLLECTION_ID,
  useCollectionStore,
} from '@/services/collection-store.js'
import type { GroupedTasks, TaskState } from '@/services/task-store-types.js'
import { mergeReadWatermark } from '@/services/task-store-types.js'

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
        set((state) => ({
          lastReadEventId: mergeReadWatermark(
            state.lastReadEventId,
            taskId,
            response.lastReadEventId,
          ),
        }))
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
      collectionId?: number,
      tasksOverride?: Record<string, TaskConfig>,
      collections?: CollectionConfig[],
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
      if (collectionId === MINE_COLLECTION_ID) {
        all = all.filter(
          (task) =>
            mineUserId !== undefined &&
            (task.createdByUserId === mineUserId ||
              task.ownerUserId === mineUserId ||
              task.watching === true),
        )
      } else if (collectionId && collectionId !== DEFAULT_COLLECTION_ID) {
        // 自定义清单按 repoIds 过滤；默认清单不过滤。
        const list = collections ?? useCollectionStore.getState().collections
        const collection = list.find((c) => c.id === collectionId)
        if (collection && collection.repoIds.length > 0) {
          all = all.filter((task) => collection.repoIds.includes(task.repoId))
        }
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

      // 组内：待回应 @ 排最前；置顶组按置顶时间倒序，其余按更新时间倒序。
      const isMentioned = (task: TaskConfig) =>
        task.status !== 'closed' &&
        (task.lastMentionEventId ?? 0) > (get().lastReadEventId[task.id] ?? 0)
      pinned.sort(
        (a, b) =>
          Number(isMentioned(b)) - Number(isMentioned(a)) || (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0),
      )
      const byMentionThenTime = (a: TaskConfig, b: TaskConfig) =>
        Number(isMentioned(b)) - Number(isMentioned(a)) || b.updatedAt - a.updatedAt
      inProgress.sort(byMentionThenTime)
      backlog.sort(byMentionThenTime)
      closed.sort(byMentionThenTime)

      return { pinned, inProgress, backlog, closed }
    },

    getTask: (id: number) => get().taskById[id],

    clearError: () => set({ error: null, errorDetail: null }),
  }
}
