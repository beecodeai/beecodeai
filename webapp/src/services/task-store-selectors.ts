/**
 * Task Store — 选择器与简单状态操作
 *
 * 从 task-store.ts 拆分，保持主文件低于 300 行。
 */
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import type { CollectionConfig } from '@/services/collection-store.js'
import { DEFAULT_COLLECTION_ID, useCollectionStore } from '@/services/collection-store.js'
import { saveLastRead } from '@/services/task-last-read.js'
import type { GroupedTasks, TaskState } from '@/services/task-store-types.js'

type SetFn = (
  partial: TaskState | Partial<TaskState> | ((state: TaskState) => TaskState | Partial<TaskState>),
) => void
type GetFn = () => TaskState

/**
 * 创建与"读取/选择/标记已读"相关的 actions。
 */
export function createSelectorActions(set: SetFn, get: GetFn) {
  return {
    markAsRead: (taskId: number) => {
      const task = get().tasks[taskId]
      if (!task) return
      const lastEventId = task.lastEventId ?? 0
      const lastRead = { ...get().lastReadEventId, [taskId]: lastEventId }
      saveLastRead(lastRead)
      set({ lastReadEventId: lastRead })
    },

    isUnread: (taskId: number) => {
      const task = get().tasks[taskId]
      if (!task?.lastEventId) return false
      const lastRead = get().lastReadEventId[taskId] ?? 0
      return lastRead < task.lastEventId
    },

    getGroupedTasks: (
      collectionId?: number,
      tasksOverride?: Record<string, TaskConfig>,
      collections?: CollectionConfig[],
    ): GroupedTasks => {
      const tasks = tasksOverride ?? get().tasks
      if (!tasks || typeof tasks !== 'object') {
        return { recurring: [], inProgress: [], backlog: [], closed: [] }
      }
      let all = Object.values(tasks)

      // 按清单过滤：默认清单（DEFAULT_COLLECTION_ID）不过滤，其他按 repoIds 过滤
      if (collectionId && collectionId !== DEFAULT_COLLECTION_ID) {
        const list = collections ?? useCollectionStore.getState().collections
        const collection = list.find((c) => c.id === collectionId)
        if (collection && collection.repoIds.length > 0) {
          all = all.filter((task) => collection.repoIds.includes(task.repoId))
        }
      }

      const recurring: TaskConfig[] = []
      const inProgress: TaskConfig[] = []
      const backlog: TaskConfig[] = []
      const closed: TaskConfig[] = []

      for (const task of all) {
        if (task.status === 'closed') {
          closed.push(task)
        } else if (task.isRecurring) {
          recurring.push(task)
        } else if (task.agentIds.length > 0 || task.pausedAgentIds.length > 0) {
          inProgress.push(task)
        } else {
          backlog.push(task)
        }
      }

      const sortByTime = (a: TaskConfig, b: TaskConfig) => b.updatedAt - a.updatedAt
      recurring.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'))
      inProgress.sort(sortByTime)
      backlog.sort(sortByTime)
      closed.sort(sortByTime)

      return { recurring, inProgress, backlog, closed }
    },

    getTask: (id: number) => get().tasks[id],

    clearError: () => set({ error: null, errorDetail: null }),
  }
}
