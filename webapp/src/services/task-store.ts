/**
 * Task Store — Event Sourcing 内存缓存
 *
 * Task 数据由 Server 中心持有，本 store 作为前端缓存。
 * 通过 SDK client.task.* 读写；启动时只同步 open Task 和一页 closed Task 摘要。
 * 未读状态持久化到 localStorage。
 *
 * Event Sourcing：
 * - 所有 Task 变更都建模为不可变事件
 * - 前端状态机实时处理所有事件
 * - 支持增量同步
 */
import { create, type StoreApi } from 'zustand'
import type { TaskConfig, TaskEvent } from '@/lib/schemas/task-events.js'
import type { CreateTaskParams, TaskResponse } from '@/lib/schemas/tasks-api.js'
import { SdkError } from '@/lib/sdk/errors.js'
import { getClient } from '@/services/agent-client.js'
import { useAgentStore } from '@/services/agent-store.js'
import { executeCentralMutation } from '@/services/central-mutation.js'
import {
  collectPullRequestProjections,
  pullRequestProjectionKey,
} from '@/services/pull-request-projection.js'
import { useRepoStore } from '@/services/repo-store.js'
import {
  applyTaskAgentChanges,
  validateTaskAgentComputerConstraint,
} from '@/services/task-computer-constraint.js'
import { loadLastRead } from '@/services/task-last-read.js'
import { applyEvent } from '@/services/task-state-machine.js'
import { createOptimisticActions } from '@/services/task-store-optimistic.js'
import { createSelectorActions } from '@/services/task-store-selectors.js'
import { fromApi, type TaskActions, type TaskState } from '@/services/task-store-types.js'

// Re-export types so external consumers can import from task-store
export type { GroupedTasks, TaskStore } from '@/services/task-store-types.js'

// ---------------------------------------------------------------------------
// Store 实现
// ---------------------------------------------------------------------------

function applyTaskResponseIfFresh(
  set: StoreApi<TaskState & TaskActions>['setState'],
  id: number,
  response: TaskResponse,
) {
  const config = fromApi(response)
  set((state) => {
    const currentEventId = state.taskById[id]?.lastEventId ?? -1
    const responseEventId = config.lastEventId ?? -1
    if (currentEventId >= responseEventId) return state
    return mergeTaskState(state, config)
  })
}

function sortTaskIds(ids: number[], taskById: Record<string, TaskConfig>): number[] {
  return [...new Set(ids)].sort((leftId, rightId) => {
    const left = taskById[leftId]
    const right = taskById[rightId]
    return (right?.updatedAt ?? 0) - (left?.updatedAt ?? 0) || rightId - leftId
  })
}

function matchesClosedQuery(task: TaskConfig, repoIds: number[] | null): boolean {
  return repoIds === null || repoIds.includes(task.repoId)
}

function mergeTaskState(state: TaskState, config: TaskConfig): Partial<TaskState> | TaskState {
  const current = state.taskById[config.id]
  if ((current?.lastEventId ?? -1) > (config.lastEventId ?? -1)) return state
  const taskById = { ...state.taskById, [config.id]: config }
  let openTaskIds = state.openTaskIds
  let closedPageIds = state.closedPageIds
  let closedTotal = state.closedTotal
  const wasOpen = state.openTaskIds.includes(config.id)
  const wasClosed = state.closedPageIds.includes(config.id)
  if (config.status === 'closed') {
    openTaskIds = state.openTaskIds.filter((id) => id !== config.id)
    const shouldBeClosed = matchesClosedQuery(config, state.closedQueryRepoIds)
    closedPageIds = shouldBeClosed
      ? sortTaskIds([...state.closedPageIds, config.id], taskById)
      : state.closedPageIds.filter((id) => id !== config.id)
    if (shouldBeClosed && !wasClosed) closedTotal += 1
    if (!shouldBeClosed && wasClosed) closedTotal = Math.max(0, closedTotal - 1)
  } else {
    openTaskIds = sortTaskIds([...state.openTaskIds, config.id], taskById)
    closedPageIds = state.closedPageIds.filter((id) => id !== config.id)
    if (wasClosed) closedTotal = Math.max(0, closedTotal - 1)
  }
  if (
    current === config &&
    openTaskIds === state.openTaskIds &&
    closedPageIds === state.closedPageIds &&
    closedTotal === state.closedTotal &&
    wasOpen === openTaskIds.includes(config.id)
  )
    return state
  return { taskById, openTaskIds, closedPageIds, closedTotal }
}

function mergeTaskEvents(current: TaskEvent[], incoming: TaskEvent[]): TaskEvent[] {
  const merged = [...current]
  for (const event of incoming) {
    const existingIndex = merged.findIndex((candidate) => candidate.id === event.id)
    if (existingIndex >= 0) {
      merged[existingIndex] = event
      continue
    }
    const optimisticIndex = merged.findIndex(
      (candidate) =>
        'optimisticStatus' in candidate &&
        candidate.optimisticStatus === 'pending' &&
        candidate.authorType === event.authorType &&
        candidate.taskId === event.taskId,
    )
    if (optimisticIndex >= 0) merged[optimisticIndex] = event
    else merged.push(event)
  }
  return merged.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)
}

const taskMutationQueues = new Map<number, Promise<void>>()

function enqueueTaskMutation<T>(taskId: number, operation: () => Promise<T>): Promise<T> {
  const previous = taskMutationQueues.get(taskId) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(operation)
  const settled = current.then(
    () => undefined,
    () => undefined,
  )
  taskMutationQueues.set(taskId, settled)
  void settled.finally(() => {
    if (taskMutationQueues.get(taskId) === settled) taskMutationQueues.delete(taskId)
  })
  return current
}

function assertTaskAgentChangesAllowed(
  taskId: number,
  changes: import('@/lib/sdk/modules/task.js').TaskAgentChange[],
) {
  const task = useTaskStore.getState().taskById[taskId]
  if (!task) throw new SdkError(`Task not found: ${taskId}`, 404, 'ObjectNotFound')
  const repo = useRepoStore.getState().repos.find((item) => item.id === task.repoId)
  if (!repo) throw new SdkError(`Repo not found: ${task.repoId}`, 404, 'ObjectNotFound')
  const finalMembership = applyTaskAgentChanges(
    {
      activeAgentIds: task.agentIds,
      pausedAgentIds: task.pausedAgentIds,
      executorAgentId: task.executorAgentId,
      reviewerAgentId: task.reviewerAgentId,
    },
    changes,
  )
  const violation = validateTaskAgentComputerConstraint({
    repo,
    agents: useAgentStore.getState().agents,
    ...finalMembership,
  })
  if (violation) {
    throw new SdkError(
      `Agent ${violation.agentId} does not belong to Repo Computer ${violation.repoComputerId}`,
      409,
      'RepoComputerMismatch',
      violation,
    )
  }
}

export const useTaskStore = create<TaskState & TaskActions>((set, get) => ({
  taskById: {},
  openTaskIds: [],
  closedPageIds: [],
  closedPageCursor: null,
  closedHasMore: false,
  closedTotal: 0,
  closedQueryRepoIds: null,
  eventLogs: {},
  pullRequestStates: {},
  lastReadEventId: loadLastRead(),
  loading: false,
  error: null,
  errorDetail: null,
  sending: false,

  ...createSelectorActions(
    set as Parameters<typeof createSelectorActions>[0],
    get as Parameters<typeof createSelectorActions>[1],
  ),
  ...createOptimisticActions(
    set as Parameters<typeof createOptimisticActions>[0],
    get as Parameters<typeof createOptimisticActions>[1],
  ),

  refreshTaskLists: async (repoIds, options) => {
    const client = getClient()
    if (!client) {
      if (options?.throwOnError) throw new Error('未连接 Server')
      return
    }
    set({ loading: true, error: null, errorDetail: null })
    try {
      const previousOpenIds = get().openTaskIds
      const openIds: number[] = []
      const incoming: TaskConfig[] = []
      let openCursor: string | undefined
      do {
        const page = await client.task.listPage({ status: 'open', cursor: openCursor })
        incoming.push(...page.items.map(fromApi))
        openIds.push(...page.items.map((task) => task.id))
        openCursor = page.nextCursor ?? undefined
      } while (openCursor)
      const normalizedRepoIds = repoIds?.length ? [...new Set(repoIds)].sort() : null
      const closedPage = await client.task.listPage({
        status: 'closed',
        ...(normalizedRepoIds ? { repoIds: normalizedRepoIds } : {}),
      })
      incoming.push(...closedPage.items.map(fromApi))
      set((state) => {
        let taskById = state.taskById
        for (const task of incoming) {
          const current = taskById[task.id]
          if ((current?.lastEventId ?? -1) > (task.lastEventId ?? -1)) continue
          taskById = { ...taskById, [task.id]: task }
        }
        return {
          taskById,
          openTaskIds: sortTaskIds(openIds, taskById),
          closedPageIds: closedPage.items.map((task) => task.id),
          closedPageCursor: closedPage.nextCursor,
          closedHasMore: closedPage.hasMore,
          closedTotal: closedPage.total,
          closedQueryRepoIds: normalizedRepoIds,
          loading: false,
        }
      })
      const knownRepoIds = new Set(useRepoStore.getState().repos.map((repo) => repo.id))
      const historicalRepoIds = [...new Set(incoming.map((task) => task.repoId))].filter(
        (repoId) => !knownRepoIds.has(repoId),
      )
      await Promise.all(
        historicalRepoIds.map((repoId) => useRepoStore.getState().fetchRepo(repoId)),
      )
      const missingOpenIds = previousOpenIds.filter((id) => !openIds.includes(id))
      for (const id of missingOpenIds) {
        await get().refreshTaskMetadata(id, options)
      }
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : '加载失败'
      const detail = e instanceof Error ? e.stack || e.message : String(e)
      set({ error: message, errorDetail: detail, loading: false })
      if (options?.throwOnError) throw e
    }
  },

  loadMoreClosedTasks: async () => {
    const client = getClient()
    const cursor = get().closedPageCursor
    if (!client || !cursor || !get().closedHasMore) return
    const repoIds = get().closedQueryRepoIds
    const page = await client.task.listPage({
      status: 'closed',
      ...(repoIds ? { repoIds } : {}),
      cursor,
    })
    set((state) => {
      let taskById = state.taskById
      for (const response of page.items) {
        const task = fromApi(response)
        if ((taskById[task.id]?.lastEventId ?? -1) > (task.lastEventId ?? -1)) continue
        taskById = { ...taskById, [task.id]: task }
      }
      return {
        taskById,
        closedPageIds: [...new Set([...state.closedPageIds, ...page.items.map((task) => task.id)])],
        closedPageCursor: page.nextCursor,
        closedHasMore: page.hasMore,
        closedTotal: page.total,
      }
    })
  },

  refreshTaskMetadata: async (taskId, options) => {
    const client = getClient()
    if (!client) {
      if (options?.throwOnError) throw new Error('未连接 Server')
      return
    }
    try {
      const response = await client.task.get({ id: taskId })
      const config = fromApi(response)
      if (!useRepoStore.getState().repos.some((repo) => repo.id === config.repoId))
        await useRepoStore.getState().fetchRepo(config.repoId)
      set((state) => mergeTaskState(state, config))
    } catch (error) {
      if (options?.throwOnError) throw error
    }
  },

  loadTask: async (taskId, options) => {
    const client = getClient()
    if (!client) {
      if (options?.throwOnError) throw new Error('未连接 Server')
      return
    }

    try {
      const taskResponse = await client.task.get({ id: taskId })
      const config = fromApi(taskResponse)
      if (!useRepoStore.getState().repos.some((repo) => repo.id === config.repoId))
        await useRepoStore.getState().fetchRepo(config.repoId)
      const events: TaskEvent[] = []
      const currentEvents = get().eventLogs[taskId]
      let afterEventId = currentEvents
        ? Math.max(0, ...currentEvents.filter((event) => event.id > 0).map((event) => event.id))
        : 0
      while (afterEventId < (config.lastEventId ?? 0)) {
        const page = await client.task.getEventsPage({
          taskId: taskId,
          afterEventId: afterEventId,
          throughEventId: config.lastEventId ?? 0,
        })
        if (page.items.length === 0) {
          throw new Error(
            `Task Event snapshot stopped at ${afterEventId} before ${config.lastEventId ?? 0}`,
          )
        }
        events.push(...page.items)
        const nextEventId = page.nextAfterEventId
        if (nextEventId <= afterEventId) {
          throw new Error(`Task Event cursor did not advance after ${afterEventId}`)
        }
        afterEventId = nextEventId
      }

      set((state) => {
        const currentEventId = state.taskById[taskId]?.lastEventId ?? -1
        const responseEventId = config.lastEventId ?? -1
        if (currentEventId > responseEventId) return state
        const mergedEvents = mergeTaskEvents(state.eventLogs[taskId] ?? [], events)
        return {
          ...mergeTaskState(state, config),
          eventLogs: {
            ...state.eventLogs,
            [taskId]: mergedEvents,
          },
          pullRequestStates: collectPullRequestProjections(mergedEvents, state.pullRequestStates),
        }
      })
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : '加载失败'
      const detail = e instanceof Error ? e.stack || e.message : String(e)
      set({ error: message, errorDetail: detail })
      if (options?.throwOnError) throw e
    }
  },

  applyEvent: (event) => {
    set((state) => {
      const taskId = event.taskId
      const task = state.taskById[taskId]
      if (!task) return state

      const updatedTask = applyEvent(event, task)

      const eventLog = [...(state.eventLogs[taskId] || [])]

      // 1. 按 event.id 覆盖（精确匹配）
      const idx = eventLog.findIndex((e) => e.id === event.id)
      if (idx >= 0) {
        eventLog[idx] = event
      } else {
        // 2. 不存在：尝试原位替换乐观事件（避免闪烁）
        //    当 API 返回的真实事件到达时，替换匹配的 pending 乐观事件
        const optimisticIdx = eventLog.findIndex(
          (e) =>
            'optimisticStatus' in e &&
            e.optimisticStatus === 'pending' &&
            e.authorType === event.authorType &&
            e.taskId === event.taskId,
        )
        if (optimisticIdx >= 0) {
          eventLog[optimisticIdx] = event
        } else {
          eventLog.push(event)
        }
      }

      return {
        taskById: { ...state.taskById, [taskId]: updatedTask },
        eventLogs: { ...state.eventLogs, [taskId]: eventLog },
        pullRequestStates: collectPullRequestProjections([event], state.pullRequestStates),
      }
    })
  },

  addTask: async (data) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const params: CreateTaskParams = {
      repoId: data.repoId,
      title: data.title,
      description: data.description,
    }
    if (data.isRecurring) {
      params.isRecurring = true
      params.recurrenceRule = data.recurrenceRule ?? null
      params.dtstart = data.dtstart ?? null
      params.recurringAgentIds = data.recurringAgentIds ?? []
    }
    const res = await executeCentralMutation({
      mutate: () => client.task.create(params),
      reconcile: () => get().refreshTaskLists(),
    })
    const config = fromApi(res)
    set((state) => mergeTaskState(state, config))
    return config
  },

  addTaskFromApi: (task) => {
    const config = fromApi(task)
    set((state) => {
      // 已存在则覆盖（避免重复）
      return mergeTaskState(state, config)
    })
  },

  setEventLogs: (taskId, events) => {
    set((state) => ({
      eventLogs: { ...state.eventLogs, [taskId]: events },
      pullRequestStates: collectPullRequestProjections(events, state.pullRequestStates),
    }))
  },

  recordPullRequestState: (identity, state, lastRefreshedAt) => {
    set((current) => {
      const key = pullRequestProjectionKey(identity)
      if (current.pullRequestStates[key]?.lastRefreshedAt > lastRefreshedAt) return current
      return {
        pullRequestStates: {
          ...current.pullRequestStates,
          [key]: { state, lastRefreshedAt: lastRefreshedAt },
        },
      }
    })
  },

  updateTask: async (id, updates) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const res = await executeCentralMutation({
      mutate: () =>
        client.task.update({
          id,
          title: updates.title,
          description: updates.description,
          isRecurring: updates.isRecurring,
          recurrenceRule: updates.recurrenceRule,
          dtstart: updates.dtstart,
          recurringAgentIds: updates.recurringAgentIds,
        }),
      reconcile: () => get().loadTask(id),
    })
    set((state) => mergeTaskState(state, fromApi(res)))
  },

  updateAutoFollowUp: async (id, enabled) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const res = await executeCentralMutation({
      mutate: () =>
        client.task.updateAutoFollowUp({
          id,
          enabled,
        }),
      reconcile: () => get().loadTask(id),
    })
    set((state) => mergeTaskState(state, fromApi(res)))
  },

  setPinned: async (id, pinned) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const res = await executeCentralMutation({
      mutate: () => client.task.setPinned({ id, pinned }),
      reconcile: () => get().loadTask(id),
    })
    set((state) => mergeTaskState(state, fromApi(res)))
  },

  triggerTask: async (taskId) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const res = await executeCentralMutation({
      mutate: () => client.task.trigger({ id: taskId }),
      reconcile: () => get().loadTask(taskId),
    })
    const config = fromApi(res)
    set((state) => mergeTaskState(state, config))
    return config
  },

  changeRepo: async (id, targetRepoId, confirmReset) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const res = await executeCentralMutation({
      mutate: () =>
        client.task.changeRepo({
          id,
          repoId: targetRepoId,
          ...(confirmReset ? { confirmReset: true } : {}),
        }),
      reconcile: () => get().loadTask(id),
    })
    const task = fromApi(res.task)
    if (!res.resetRequired) {
      set((state) => mergeTaskState(state, task))
    }
    return { task, resetRequired: res.resetRequired }
  },

  closeTask: async (id, permanent) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const res = await executeCentralMutation({
      mutate: () => client.task.close({ id, permanent }),
      reconcile: () => get().loadTask(id),
    })
    set((state) => mergeTaskState(state, fromApi(res)))
  },

  reopenTask: async (id) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const res = await executeCentralMutation({
      mutate: () => client.task.reopen({ id }),
      reconcile: () => get().loadTask(id),
    })
    set((state) => mergeTaskState(state, fromApi(res)))
  },

  updateAgents: async (id, add, pause, remove) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const changes = [
      ...(add ?? []).map((agentId) => ({ action: 'assign_agent' as const, agentId })),
      ...(pause ?? []).map((agentId) => ({ action: 'pause_agent' as const, agentId })),
      ...(remove ?? []).map((agentId) => ({ action: 'remove_agent' as const, agentId })),
    ]
    assertTaskAgentChangesAllowed(id, changes)
    const res = await executeCentralMutation({
      mutate: () => client.task.updateAgents({ id, changes }),
      reconcile: () => get().loadTask(id),
    })
    set((state) => mergeTaskState(state, fromApi(res)))
  },

  assignTaskRole: async (id, role, agentId) =>
    enqueueTaskMutation(id, async () => {
      const current = get().taskById[id]
      if ((role === 'executor' ? current?.executorAgentId : current?.reviewerAgentId) === agentId)
        return
      const client = getClient()
      if (!client) throw new Error('未连接 Server')
      const changes = [{ action: 'assign_role' as const, role, toAgentId: agentId }]
      assertTaskAgentChangesAllowed(id, changes)
      const res = await executeCentralMutation({
        mutate: () => client.task.updateAgents({ id, changes }),
        reconcile: () => get().loadTask(id),
      })
      applyTaskResponseIfFresh(set, id, res)
    }),

  pauseTaskAgent: async (id, agentId) =>
    enqueueTaskMutation(id, async () => {
      const client = getClient()
      if (!client) throw new Error('未连接 Server')
      const changes = [{ action: 'pause_agent' as const, agentId: agentId }]
      assertTaskAgentChangesAllowed(id, changes)
      const res = await executeCentralMutation({
        mutate: () => client.task.updateAgents({ id, changes }),
        reconcile: () => get().loadTask(id),
      })
      applyTaskResponseIfFresh(set, id, res)
    }),

  resumeTaskAgent: async (id, agentId) =>
    enqueueTaskMutation(id, async () => {
      const client = getClient()
      if (!client) throw new Error('未连接 Server')
      const changes = [{ action: 'resume_agent' as const, agentId: agentId }]
      assertTaskAgentChangesAllowed(id, changes)
      const res = await executeCentralMutation({
        mutate: () => client.task.updateAgents({ id, changes }),
        reconcile: () => get().loadTask(id),
      })
      applyTaskResponseIfFresh(set, id, res)
    }),
}))
