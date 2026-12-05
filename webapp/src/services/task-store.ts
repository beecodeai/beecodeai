/**
 * Task Store — Event Sourcing 内存缓存
 *
 * Task 数据由 Server 中心持有，本 store 作为前端缓存。
 * 通过 SDK client.task.* 读写；启动时只同步 open Task 和一页 closed Task 摘要。
 * 未读水位由 Server 持久化，前端仅缓存并派生展示状态。
 *
 * Event Sourcing：
 * - 所有 Task 变更都建模为不可变事件
 * - 前端状态机实时处理所有事件
 * - 支持增量同步
 */
import { create } from 'zustand'
import type { TaskConfig, TaskEvent } from '@/lib/schemas/task-events.js'
import type { CreateTaskParams, TaskUserPreferenceResponse } from '@/lib/schemas/tasks-api.js'
import { errorText, formatErrorDetail } from '@/lib/sdk'
import { requireDeviceTimeZone } from '@/lib/timezone'
import { getClient } from '@/services/agent-client.js'
import { executeCentralMutation } from '@/services/central-mutation.js'
import { useCredentialStore } from '@/services/credential-store.js'
import {
  applyPullRequestState,
  collectPullRequestProjections,
  pullRequestProjectionKey,
} from '@/services/pull-request-projection.js'
import { useRepoStore } from '@/services/repo-store.js'
import { applyEvent } from '@/services/task-state-machine.js'
import { createOptimisticActions } from '@/services/task-store-optimistic.js'
import { createSelectorActions } from '@/services/task-store-selectors.js'
import {
  collectReferencedTaskIds,
  fromApi,
  mergeReadState,
  preserveDetailFields,
  type ReadState,
  type TaskActions,
  type TaskState,
} from '@/services/task-store-types.js'
import { DEFAULT_TEAM_ID, MINE_TEAM_ID, useTeamStore } from '@/services/team-store.js'

// ---------------------------------------------------------------------------
// Store 实现
// ---------------------------------------------------------------------------

function sortTaskIds(ids: number[], taskById: Record<string, TaskConfig>): number[] {
  return [...new Set(ids)].sort((leftId, rightId) => {
    const left = taskById[leftId]
    const right = taskById[rightId]
    return (right?.updatedAt ?? 0) - (left?.updatedAt ?? 0) || rightId - leftId
  })
}

function matchesClosedQuery(task: TaskConfig, teamId: number | null): boolean {
  return teamId === null || task.teamId === teamId
}

/** 当前团队对应的 closed 查询范围；null = 全部可见团队（全部任务/我的）。 */
export function closedScopeTeamId(teamId: number): number | null {
  if (teamId === DEFAULT_TEAM_ID || teamId === MINE_TEAM_ID) return null
  return teamId
}

/**
 * closed 是服务端分页懒加载，客户端无法可靠筛选「我的」；「我的」chip 的 closed
 * 查询继续带服务端 filter:'mine'。open 列表已全量加载，不需要该参数。
 */
function closedScopeFilter(teamId: number): 'mine' | null {
  return teamId === MINE_TEAM_ID ? 'mine' : null
}

function mergeTaskState(
  state: TaskState,
  config: TaskConfig,
  updateListIndex = true,
): Partial<TaskState> | TaskState {
  const current = state.taskById[config.id]
  if ((current?.lastEventId ?? -1) > (config.lastEventId ?? -1)) return state
  const taskById = { ...state.taskById, [config.id]: preserveDetailFields(config, current) }
  // 补齐展示数据时只写 taskById，不并入列表索引/计数（见 RefreshTaskMetadataOptions）。
  if (!updateListIndex) return { taskById }
  let openTaskIds = state.openTaskIds
  let closedPageIds = state.closedPageIds
  let closedTotal = state.closedTotal
  const wasOpen = state.openTaskIds.includes(config.id)
  const wasClosed = state.closedPageIds.includes(config.id)
  if (config.status === 'closed') {
    openTaskIds = state.openTaskIds.filter((id) => id !== config.id)
    // closed 尚未按当前清单加载时，无法判断该任务是否落在当前清单范围；只从 open 索引移除，
    // 等展开「已关闭」时由 loadClosedTasks 统一纳入，避免把别的 repo 混进当前清单。
    const shouldBeClosed = state.closedLoaded && matchesClosedQuery(config, state.closedQueryTeamId)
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

/**
 * 置顶/关注接口只返回任务标识 + 本人状态，不能当完整任务合并：
 * mergeTaskState 会因缺少 lastEventId 整段丢弃，fromApi 又会把缺失字段兜成默认值。
 * 这里只替换服务端权威的 pinnedAt/watching，其余缓存字段原样保留。
 */
function patchTaskUserPreference(
  state: TaskState,
  preference: TaskUserPreferenceResponse,
): Partial<TaskState> | TaskState {
  const current = state.taskById[preference.id]
  if (!current) return state
  if (current.pinnedAt === preference.pinnedAt && current.watching === preference.watching)
    return state
  return {
    taskById: {
      ...state.taskById,
      [preference.id]: {
        ...current,
        pinnedAt: preference.pinnedAt,
        watching: preference.watching,
      },
    },
  }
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

export const useTaskStore = create<TaskState & TaskActions>((set, get) => ({
  taskById: {},
  openTaskIds: [],
  closedPageIds: [],
  closedPageCursor: null,
  closedHasMore: false,
  closedTotal: 0,
  closedQueryFilter: null,
  closedQueryTeamId: null,
  closedGeneration: 0,
  closedLoaded: false,
  closedLoading: false,
  closedError: null,
  openDetailTaskId: null,
  eventLogs: {},
  pullRequestStates: {},
  lastReadEventId: {},
  lastReadEventAt: {},
  lastSyncedEventId: {},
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

  refreshTaskLists: async (options) => {
    const client = getClient()
    if (!client) {
      if (options?.throwOnError) throw new Error('未连接服务器')
      return
    }
    if (options?.shouldCommit?.() !== false) set({ loading: true, error: null, errorDetail: null })
    try {
      const openIds: number[] = []
      const incoming: TaskConfig[] = []
      const readWatermarkByTask = new Map<number, number>()
      const readAtByTask = new Map<number, number>()
      let openCursor: string | undefined
      do {
        // 分页拉取「全部可见 open」，不带 repoIds/服务端筛选；可见性由 Server 白名单下推。
        const page = await client.task.listPage({ status: 'open', cursor: openCursor })
        incoming.push(...page.items.map(fromApi))
        openIds.push(...page.items.map((task) => task.id))
        for (const task of page.items) {
          if (task.lastReadEventId !== undefined)
            readWatermarkByTask.set(task.id, task.lastReadEventId)
          if (task.lastReadEventAt != null) readAtByTask.set(task.id, task.lastReadEventAt)
        }
        openCursor = page.nextCursor ?? undefined
      } while (openCursor)
      if (options?.shouldCommit?.() === false) return
      set((state) => {
        let taskById = state.taskById
        let readState: ReadState = state
        for (const task of incoming) {
          const current = taskById[task.id]
          if ((current?.lastEventId ?? -1) > (task.lastEventId ?? -1)) continue
          taskById = { ...taskById, [task.id]: preserveDetailFields(task, current) }
        }
        for (const [taskId, serverWatermark] of readWatermarkByTask) {
          readState = mergeReadState(readState, taskId, serverWatermark, readAtByTask.get(taskId))
        }
        return {
          taskById,
          lastReadEventId: readState.lastReadEventId,
          lastReadEventAt: readState.lastReadEventAt,
          openTaskIds: sortTaskIds(openIds, taskById),
          loading: false,
        }
      })
    } catch (e: unknown) {
      const message = errorText(e)
      const detail = formatErrorDetail(e)
      if (options?.shouldCommit?.() !== false)
        set({ error: message, errorDetail: detail, loading: false })
      if (options?.throwOnError) throw e
    }
  },

  loadClosedTasks: async ({ teamId }) => {
    const client = getClient()
    if (!client) return
    const scopeTeamId = closedScopeTeamId(teamId)
    const filter = closedScopeFilter(teamId)
    const generation = get().closedGeneration
    set({ closedLoading: true, closedError: null })
    try {
      const page = await client.task.listPage({
        status: 'closed',
        ...(scopeTeamId !== null ? { teamId: scopeTeamId } : {}),
        ...(filter ? { filter } : {}),
      })
      // 在途期间切换了清单（resetClosedTasks 递增代次）→ 丢弃旧清单的响应。
      if (get().closedGeneration !== generation) return
      set((state) => {
        let taskById = state.taskById
        let readState: ReadState = state
        for (const response of page.items) {
          const task = fromApi(response)
          const current = taskById[task.id]
          if ((current?.lastEventId ?? -1) > (task.lastEventId ?? -1)) continue
          taskById = { ...taskById, [task.id]: preserveDetailFields(task, current) }
          if (response.lastReadEventId !== undefined)
            readState = mergeReadState(
              readState,
              response.id,
              response.lastReadEventId,
              response.lastReadEventAt,
            )
        }
        return {
          taskById,
          lastReadEventId: readState.lastReadEventId,
          lastReadEventAt: readState.lastReadEventAt,
          closedPageIds: page.items.map((task) => task.id),
          closedPageCursor: page.nextCursor,
          closedHasMore: page.hasMore,
          closedTotal: page.total,
          closedQueryTeamId: scopeTeamId,
          closedQueryFilter: filter,
          closedLoaded: true,
          closedLoading: false,
        }
      })
    } catch (e: unknown) {
      if (get().closedGeneration !== generation) return
      const message = errorText(e)
      set({ closedLoading: false, closedError: message })
    }
  },

  resetClosedTasks: () => {
    set((state) => ({
      closedPageIds: [],
      closedPageCursor: null,
      closedHasMore: false,
      closedTotal: 0,
      closedQueryTeamId: null,
      closedQueryFilter: null,
      closedGeneration: state.closedGeneration + 1,
      closedLoaded: false,
      closedLoading: false,
      closedError: null,
    }))
  },

  setOpenDetailTaskId: (taskId) => {
    if (get().openDetailTaskId === taskId) return
    set({ openDetailTaskId: taskId })
  },

  loadMoreClosedTasks: async () => {
    const client = getClient()
    const cursor = get().closedPageCursor
    if (!client || !cursor || !get().closedHasMore) return
    const teamId = get().closedQueryTeamId
    const filter = get().closedQueryFilter
    const generation = get().closedGeneration
    set({ closedLoading: true, closedError: null })
    try {
      const page = await client.task.listPage({
        status: 'closed',
        ...(teamId !== null ? { teamId } : {}),
        ...(filter ? { filter } : {}),
        cursor,
      })
      // 在途期间切换了清单 → 丢弃旧清单的翻页响应。
      if (get().closedGeneration !== generation) return
      set((state) => {
        let taskById = state.taskById
        let readState: ReadState = state
        for (const response of page.items) {
          const task = fromApi(response)
          const current = taskById[task.id]
          if ((current?.lastEventId ?? -1) > (task.lastEventId ?? -1)) continue
          taskById = { ...taskById, [task.id]: preserveDetailFields(task, current) }
          if (response.lastReadEventId !== undefined)
            readState = mergeReadState(
              readState,
              response.id,
              response.lastReadEventId,
              response.lastReadEventAt,
            )
        }
        return {
          taskById,
          lastReadEventId: readState.lastReadEventId,
          lastReadEventAt: readState.lastReadEventAt,
          closedPageIds: [
            ...new Set([...state.closedPageIds, ...page.items.map((task) => task.id)]),
          ],
          closedPageCursor: page.nextCursor,
          closedHasMore: page.hasMore,
          closedTotal: page.total,
          closedLoading: false,
        }
      })
    } catch (e: unknown) {
      if (get().closedGeneration !== generation) return
      const message = errorText(e)
      set({ closedLoading: false, closedError: message })
    }
  },

  refreshTaskMetadata: async (taskId, options) => {
    const client = getClient()
    if (!client) {
      if (options?.throwOnError) throw new Error('未连接服务器')
      return
    }
    try {
      const response = await client.task.get({ id: taskId })
      if (options?.shouldCommit?.() === false) return
      const config = fromApi(response)
      // 系统团队对任何人不可见；它的任务/仓库不能触发 repo/get（会 403 并留 console error）
      const teamVisible = useTeamStore.getState().teams.some((team) => team.id === config.teamId)
      if (
        config.repoId !== null &&
        teamVisible &&
        !useRepoStore.getState().repos.some((repo) => repo.id === config.repoId)
      )
        await useRepoStore.getState().fetchRepo(config.repoId, options)
      if (options?.shouldCommit?.() === false) return
      set((state) => ({
        ...mergeTaskState(state, config, options?.updateListIndex !== false),
        ...(response.lastReadEventId === undefined
          ? {}
          : mergeReadState(state, taskId, response.lastReadEventId, response.lastReadEventAt)),
      }))
    } catch (error) {
      if (options?.throwOnError) throw error
    }
  },

  loadTask: async (taskId, options) => {
    const client = getClient()
    if (!client) {
      if (options?.throwOnError) throw new Error('未连接服务器')
      return
    }

    try {
      const taskResponse = await client.task.get({ id: taskId })
      if (options?.shouldCommit?.() === false) return
      const config = fromApi(taskResponse)
      if (
        config.repoId !== null &&
        !useRepoStore.getState().repos.some((repo) => repo.id === config.repoId)
      )
        await useRepoStore.getState().fetchRepo(config.repoId, options)
      if (options?.shouldCommit?.() === false) return
      const events: TaskEvent[] = []
      // 游标只由 loadTask 推进：本地 applyEvent（自己的评论）会插入高于水位
      // 的事件，若取 eventLogs 的 max(id) 会跳过中间尚未拉取的事件。
      let afterEventId = get().lastSyncedEventId[taskId] ?? 0
      while (afterEventId < (config.lastEventId ?? 0)) {
        const page = await client.task.getEventsPage({
          taskId: taskId,
          afterEventId: afterEventId,
          throughEventId: config.lastEventId ?? 0,
        })
        if (options?.shouldCommit?.() === false) return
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

      if (options?.shouldCommit?.() === false) return
      // 事件引用的其他任务可能不在本地缓存（典型是已关闭任务）。先补齐元数据再提交事件，
      // 让「代码库#编号」首次渲染就是真实代码库名，而不是回落「未知代码库」。
      // updateListIndex:false —— 只补 taskById，不挪 open/closed 列表索引、不改 closedTotal。
      // 不传 throwOnError：个别引用任务取不到（如跨库无读权限），不应让整个任务详情加载失败。
      const missingRefs = collectReferencedTaskIds(
        mergeTaskEvents(get().eventLogs[taskId] ?? [], events),
        taskId,
      ).filter((id) => !get().taskById[id])
      if (missingRefs.length > 0)
        await Promise.all(
          missingRefs.map((id) =>
            get().refreshTaskMetadata(id, {
              shouldCommit: options?.shouldCommit,
              updateListIndex: false,
            }),
          ),
        )
      if (options?.shouldCommit?.() === false) return
      // 描述编辑不产生事件、不改 lastEventId：缓存的 task_created 正文可能过期。
      // 用 task/get 的最新 description 校验一次，不一致只重取这一条；空描述归一为空串，
      // 避免空描述任务每次进详情页都多一次请求。
      const cachedCreated = mergeTaskEvents(get().eventLogs[taskId] ?? [], events).find(
        (event) => event.type === 'task_created',
      )
      if (cachedCreated && (cachedCreated.content ?? '') !== (config.description ?? '')) {
        const page = await client.task.getEventsPage({
          taskId,
          afterEventId: Math.max(0, cachedCreated.id - 1),
          throughEventId: cachedCreated.id,
        })
        if (options?.shouldCommit?.() === false) return
        const refreshed = page.items.find(
          (event) => event.id === cachedCreated.id && event.type === 'task_created',
        )
        if (refreshed) events.push(refreshed)
      }
      set((state) => {
        const currentEventId = state.taskById[taskId]?.lastEventId ?? -1
        const responseEventId = config.lastEventId ?? -1
        if (currentEventId > responseEventId) return state
        const mergedEvents = mergeTaskEvents(state.eventLogs[taskId] ?? [], events)
        return {
          ...mergeTaskState(state, config),
          ...(taskResponse.lastReadEventId === undefined
            ? {}
            : mergeReadState(
                state,
                taskId,
                taskResponse.lastReadEventId,
                taskResponse.lastReadEventAt,
              )),
          eventLogs: {
            ...state.eventLogs,
            [taskId]: mergedEvents,
          },
          // 本轮已把 (旧水位, lastEventId] 全部拉回，水位推到 lastEventId；
          // 并发/迟到响应只允许单调，不允许把水位推低。
          lastSyncedEventId: {
            ...state.lastSyncedEventId,
            [taskId]: Math.max(state.lastSyncedEventId[taskId] ?? 0, config.lastEventId ?? 0),
          },
          pullRequestStates: collectPullRequestProjections(mergedEvents, state.pullRequestStates),
        }
      })
    } catch (e: unknown) {
      const message = errorText(e)
      const detail = formatErrorDetail(e)
      if (options?.shouldCommit?.() !== false) set({ error: message, errorDetail: detail })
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
    if (!client) throw new Error('未连接服务器')
    const params: CreateTaskParams = {
      teamId: data.teamId,
      repoId: data.repoId,
      title: data.title,
      description: data.description,
      timezone: requireDeviceTimeZone(),
    }
    if (data.agentChanges !== undefined) params.agentChanges = data.agentChanges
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
    // 新 open 任务可能带自动/显式授权：凭证列表的 taskCount 与可见性变了。
    void useCredentialStore.getState().refreshCredentials()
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
      const existing = current.pullRequestStates[key]
      if (existing?.lastRefreshedAt > lastRefreshedAt) return current
      return {
        pullRequestStates: {
          ...current.pullRequestStates,
          [key]: applyPullRequestState(existing, state, lastRefreshedAt),
        },
      }
    })
  },

  beginPullRequestMerge: (identity) => {
    set((current) => {
      const key = pullRequestProjectionKey(identity)
      const existing = current.pullRequestStates[key]
      if (!existing) return current
      if (existing.merging && !existing.mergeFailure) return current
      const next = { ...existing, merging: true }
      delete next.mergeFailure
      return { pullRequestStates: { ...current.pullRequestStates, [key]: next } }
    })
  },

  endPullRequestMerge: (identity) => {
    set((current) => {
      const key = pullRequestProjectionKey(identity)
      const existing = current.pullRequestStates[key]
      if (!existing?.merging) return current
      const next = { ...existing }
      delete next.merging
      return { pullRequestStates: { ...current.pullRequestStates, [key]: next } }
    })
  },

  recordPullRequestStates: (links) => {
    if (links.length === 0) return
    set((current) => {
      let next = current.pullRequestStates
      let changed = false
      for (const link of links) {
        if (link.state === undefined || link.lastRefreshedAt === undefined) continue
        const key = pullRequestProjectionKey(link)
        if ((next[key]?.lastRefreshedAt ?? -1) > link.lastRefreshedAt) continue
        if (!changed) {
          next = { ...next }
          changed = true
        }
        next[key] = applyPullRequestState(next[key], link.state, link.lastRefreshedAt)
      }
      return changed ? { pullRequestStates: next } : current
    })
  },

  recordPullRequestMergeFailure: (identity, failure) => {
    set((current) => {
      const key = pullRequestProjectionKey(identity)
      const existing = current.pullRequestStates[key]
      if (!existing) return current
      return {
        pullRequestStates: {
          ...current.pullRequestStates,
          [key]: { ...existing, mergeFailure: failure },
        },
      }
    })
  },

  updateTask: async (id, updates) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    const res = await executeCentralMutation({
      mutate: () =>
        client.task.update({
          id,
          title: updates.title,
          description: updates.description,
          isRecurring: updates.isRecurring,
          recurrenceRule: updates.recurrenceRule,
          dtstart: updates.dtstart,
          timezone: updates.timezone,
          recurringAgentIds: updates.recurringAgentIds,
          teamId: updates.teamId,
          repoId: updates.repoId,
        }),
      reconcile: () => get().loadTask(id),
    })
    set((state) => mergeTaskState(state, fromApi(res)))
  },

  updateAutoFollowUp: async (id, enabled) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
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
    if (!client) throw new Error('未连接服务器')
    const res = await executeCentralMutation({
      mutate: () => client.task.setPinned({ id, pinned }),
      reconcile: () => get().loadTask(id),
    })
    set((state) => patchTaskUserPreference(state, res))
  },

  setWatching: async (id, watching) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    const res = await executeCentralMutation({
      mutate: () => client.task.setWatching({ id, watching }),
      reconcile: () => get().loadTask(id),
    })
    set((state) => patchTaskUserPreference(state, res))
  },

  setOwner: async (id, userId) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    const res = await executeCentralMutation({
      mutate: () => client.task.setOwner({ id, userId }),
      reconcile: () => get().loadTask(id),
    })
    set((state) => mergeTaskState(state, fromApi(res)))
  },

  triggerTask: async (taskId) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    const res = await executeCentralMutation({
      mutate: () => client.task.trigger({ id: taskId }),
      reconcile: () => get().loadTask(taskId),
    })
    const config = fromApi(res)
    set((state) => mergeTaskState(state, config))
    // 重复任务触发新建 open 实例：taskCount +1。
    void useCredentialStore.getState().refreshCredentials()
    return config
  },

  closeTask: async (id, permanent) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    const res = await executeCentralMutation({
      mutate: () => client.task.close({ id, permanent }),
      reconcile: () => get().loadTask(id),
    })
    set((state) => mergeTaskState(state, fromApi(res)))
    // 关闭任务从 open taskCount 里移除。
    void useCredentialStore.getState().refreshCredentials()
  },

  reopenTask: async (id) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    const res = await executeCentralMutation({
      mutate: () => client.task.reopen({ id }),
      reconcile: () => get().loadTask(id),
    })
    set((state) => mergeTaskState(state, fromApi(res)))
    // 重新打开任务回到 open taskCount。
    void useCredentialStore.getState().refreshCredentials()
  },

  setParent: async (id, parentTaskId) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    await executeCentralMutation({
      mutate: () => client.task.setParent({ id, parentTaskId }),
      reconcile: () => get().loadTask(id),
    })
    await get().loadTask(id)
  },
}))
