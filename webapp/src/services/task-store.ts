/**
 * Task Store — Event Sourcing 内存缓存
 *
 * Task 数据存储在 daemon SQLite，本 store 作为前端缓存。
 * 通过 SDK client.task.* 读写，启动时调用 fetchTasks() 同步。
 * 未读状态持久化到 localStorage。
 *
 * Event Sourcing：
 * - 所有 Task 变更都建模为不可变事件
 * - 前端状态机实时处理所有事件
 * - 支持增量同步
 */
import { create } from 'zustand'
import type { CreateCommentParams } from '@/lib/schemas/comments-rest.js'
import type { CommentEvent, TaskConfig, TaskEvent } from '@/lib/schemas/task-events.js'
import type { CreateTaskParams, TaskResponse } from '@/lib/schemas/tasks-rest.js'
import { getClient } from '@/services/agent-client.js'
import { DEFAULT_COLLECTION_ID, useCollectionStore } from '@/services/collection-store.js'
import { loadLastRead, saveLastRead } from '@/services/task-last-read.js'
import { applyEvent } from '@/services/task-state-machine.js'

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

// 乐观更新 ID 计数器（负数，避免与服务端 ID 冲突）
let optimisticIdCounter = -1

export interface GroupedTasks {
  recurring: TaskConfig[]
  inProgress: TaskConfig[]
  backlog: TaskConfig[]
  closed: TaskConfig[]
}

interface TaskState {
  tasks: Record<string, TaskConfig>
  eventLogs: Record<string, TaskEvent[]>
  lastReadEventId: Record<string, number>
  loading: boolean
  error: string | null
  /** 评论发送中（阻塞连续发送） */
  sending: boolean
}

interface TaskActions {
  fetchTasks: (params?: { repoId?: string; status?: 'open' | 'closed' }) => Promise<void>
  loadTask: (taskId: string) => Promise<void>
  applyEvent: (event: TaskEvent) => void
  addTask: (data: {
    repoId: string
    title: string
    description?: string
    stage?: string
    isRecurring?: boolean
    recurrenceRule?: string | null
    dtstart?: number | null
    recurringAgentIds?: string[]
  }) => Promise<TaskConfig>
  /** 处理 task.created 全局通知：用 daemon TaskResponse 转换后追加到 tasks */
  addTaskFromApi: (task: TaskResponse) => void
  /** 设置某个 task 的完整事件日志（启动 / 历史重放） */
  setEventLogs: (taskId: string, events: TaskEvent[]) => void
  /**
   * 发送评论（乐观更新）：
   * 1. 立即插入 pending 乐观事件
   * 2. 调用 API
   * 3. 成功 → 原位替换为真实数据
   * 4. 失败 → 标记为 failed
   */
  addComment: (params: CreateCommentParams) => Promise<{ ok: true } | { ok: false; error: string }>
  /** 移除乐观事件（用于重试前清理） */
  removeOptimisticComment: (optimisticKey: string) => void
  /** 取某个 task 的最后一条 comment 内容（用于首页卡片 preview） */
  getLastCommentPreview: (taskId: string) => string | null
  updateTask: (
    id: string,
    updates: {
      title?: string
      stage?: string | null
      isRecurring?: boolean
      recurrenceRule?: string | null
      dtstart?: number | null
      recurringAgentIds?: string[]
    },
  ) => Promise<void>
  /**
   * 设置任务阶段（调用 task/updateStage 端点）。
   *
   * 后端 handleTaskUpdateStage 会：
   * - 发射 stage_changed 事件
   * - 如果目标 stage 有 auto_comment，自动创建 system comment
   * - 如果目标 stage 有 mentioned_agent_ids，自动分配 agent
   */
  setStage: (id: string, stage: string | null) => Promise<void>
  /** 触发重复任务（幂等，返回触发后的最新任务） */
  triggerTask: (taskId: string) => Promise<TaskConfig>
  /** 复制任务到另一个代码库，返回新任务 */
  copyTask: (id: string, targetRepoId: string) => Promise<TaskConfig>
  closeTask: (id: string, permanent?: boolean) => Promise<void>
  reopenTask: (id: string) => Promise<void>
  updateAgents: (id: string, add?: string[], remove?: string[]) => Promise<void>
  markAsRead: (taskId: string) => void
  isUnread: (taskId: string) => boolean
  /**
   * 按清单分组任务。
   *
   * @param collectionId 清单 ID，默认清单（DEFAULT_COLLECTION_ID）返回全部
   * @param tasksOverride 显式传入 tasks，让调用方能在 useMemo 中正确声明依赖。
   *                      不传则读取 store 当前 tasks。
   */
  getGroupedTasks: (
    collectionId?: number,
    tasksOverride?: Record<string, TaskConfig>,
  ) => GroupedTasks
  getTask: (id: string) => TaskConfig | undefined
  clearError: () => void
}

export type TaskStore = TaskState & TaskActions

// ---------------------------------------------------------------------------
// 字段映射
// ---------------------------------------------------------------------------

function fromApi(r: TaskResponse): TaskConfig {
  return {
    id: r.id,
    num: r.num,
    repoId: r.repo_id,
    title: r.title,
    status: r.status,
    agentIds: r.agent_ids ?? [],
    pausedAgentIds: r.paused_agent_ids ?? [],
    stage: r.stage ?? null,
    lastEventId: r.last_event_id ?? null,
    parentId: r.parent_id ?? null,
    relatedIds: r.related_ids ?? [],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    closedAt: r.closed_at,
    isRecurring: r.is_recurring ?? false,
    recurrenceRule: r.recurrence_rule ?? null,
    dtstart: r.dtstart ?? null,
    nextRunAt: r.next_run_at ?? null,
    lastTriggeredAt: r.last_triggered_at ?? null,
    recurringAgentIds: r.recurring_agent_ids ?? [],
  }
}

// ---------------------------------------------------------------------------
// Store 实现
// ---------------------------------------------------------------------------

export const useTaskStore = create<TaskState & TaskActions>((set, get) => ({
  tasks: {},
  eventLogs: {},
  lastReadEventId: loadLastRead(),
  loading: false,
  error: null,
  sending: false,

  fetchTasks: async (params) => {
    const client = getClient()
    if (!client) return
    set({ loading: true, error: null })
    try {
      const list = await client.task.list(params ?? {})
      const tasks: Record<string, TaskConfig> = {}
      for (const r of list) {
        tasks[r.id] = fromApi(r)
      }
      set({ tasks, loading: false })
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : '加载失败'
      set({ error: message, loading: false })
    }
  },

  loadTask: async (taskId) => {
    const client = getClient()
    if (!client) return

    try {
      const [taskResponse, events] = await Promise.all([
        client.task.get({ id: taskId }),
        client.task.getEvents({ task_id: taskId }),
      ])

      set((state) => ({
        tasks: { ...state.tasks, [taskId]: fromApi(taskResponse) },
        eventLogs: { ...state.eventLogs, [taskId]: events },
      }))
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : '加载失败'
      set({ error: message })
    }
  },

  applyEvent: (event) => {
    set((state) => {
      const taskId = event.task_id
      const task = state.tasks[taskId]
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
            e.type === event.type &&
            'optimisticStatus' in e &&
            e.optimisticStatus === 'pending' &&
            e.author_type === event.author_type,
        )
        if (optimisticIdx >= 0) {
          eventLog[optimisticIdx] = event
        } else {
          eventLog.push(event)
        }
      }

      return {
        tasks: { ...state.tasks, [taskId]: updatedTask },
        eventLogs: { ...state.eventLogs, [taskId]: eventLog },
      }
    })
  },

  addTask: async (data) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    const params: CreateTaskParams = {
      repo_id: data.repoId,
      title: data.title,
      description: data.description,
      stage: data.stage,
      author_id: 'boss',
      author_type: 'human',
    }
    if (data.isRecurring) {
      params.is_recurring = true
      params.recurrence_rule = data.recurrenceRule ?? null
      params.dtstart = data.dtstart ?? null
      params.recurring_agent_ids = data.recurringAgentIds ?? []
    }
    const res = await client.task.create(params)
    const config = fromApi(res)
    set((s) => ({ tasks: { ...s.tasks, [config.id]: config } }))
    return config
  },

  addTaskFromApi: (task) => {
    const config = fromApi(task)
    set((state) => {
      // 已存在则覆盖（避免重复）
      return { tasks: { ...state.tasks, [config.id]: config } }
    })
  },

  setEventLogs: (taskId, events) => {
    set((state) => ({
      eventLogs: { ...state.eventLogs, [taskId]: events },
    }))
  },

  addComment: async (params) => {
    const client = getClient()
    if (!client) return { ok: false as const, error: '未连接 daemon' }

    // 1. 插入乐观事件
    const key = `opt-${Date.now()}-${optimisticIdCounter--}`
    const optimisticEvent: CommentEvent = {
      id: optimisticIdCounter,
      task_id: params.task_id,
      type: 'comment',
      author_id: params.author_id ?? 'boss',
      author_type: params.author_type,
      created_at: Date.now(),
      content: params.content,
      optimisticStatus: 'pending',
      optimisticKey: key,
    }
    set((state) => ({
      sending: true,
      eventLogs: {
        ...state.eventLogs,
        [params.task_id]: [...(state.eventLogs[params.task_id] ?? []), optimisticEvent],
      },
    }))

    // 2. 调用 API
    try {
      const response = await client.comment.create(params)

      // 3. 成功：设置 sending: false，调用 applyEvent 原位替换乐观事件
      // applyEvent 内部会找到匹配的 pending 乐观事件并原位替换，避免闪烁
      set({ sending: false })
      get().applyEvent({
        id: response.id,
        task_id: response.task_id,
        type: 'comment',
        author_id: response.author_id,
        author_type: response.author_type,
        created_at: response.created_at,
        content: response.content,
      })
      return { ok: true as const }
    } catch (e) {
      // 4. 失败：标记为 failed
      const message = e instanceof Error ? e.message : '发送失败'
      set((state) => {
        const eventLogs = { ...state.eventLogs }
        const logs = eventLogs[params.task_id]
        if (logs) {
          eventLogs[params.task_id] = logs.map((ev) => {
            if (ev.type === 'comment' && ev.optimisticKey === key) {
              return { ...ev, optimisticStatus: 'failed' as const }
            }
            return ev
          })
        }
        return { sending: false, eventLogs }
      })
      return { ok: false as const, error: message }
    }
  },

  removeOptimisticComment: (optimisticKey) => {
    set((state) => {
      const newEventLogs: Record<string, TaskEvent[]> = {}
      for (const [taskId, events] of Object.entries(state.eventLogs)) {
        newEventLogs[taskId] = events.filter(
          (e) => !('optimisticKey' in e) || e.optimisticKey !== optimisticKey,
        )
      }
      return { eventLogs: newEventLogs }
    })
  },

  getLastCommentPreview: (taskId) => {
    const logs = get().eventLogs[taskId] ?? []
    // 从末尾往前找第一条 comment，取 content 前 80 字符
    for (let i = logs.length - 1; i >= 0; i--) {
      const ev = logs[i]
      if (ev.type === 'comment' && ev.content) {
        return ev.content.slice(0, 80)
      }
      if (
        (ev.type === 'stage_changed' || ev.type === 'task_created') &&
        (ev as { content?: string }).content
      ) {
        return (ev as { content: string }).content.slice(0, 80)
      }
    }
    return null
  },

  updateTask: async (id, updates) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    const res = await client.task.update({
      id,
      title: updates.title,
      stage: updates.stage,
      is_recurring: updates.isRecurring,
      recurrence_rule: updates.recurrenceRule,
      dtstart: updates.dtstart,
      recurring_agent_ids: updates.recurringAgentIds,
      author_id: 'boss',
      author_type: 'human',
    })
    const config = fromApi(res)
    set((s) => ({ tasks: { ...s.tasks, [id]: config } }))
  },

  setStage: async (id, stage) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    const res = await client.task.updateStage({
      id,
      stage,
      author_id: 'boss',
      author_type: 'human',
    })
    const config = fromApi(res)
    set((s) => ({ tasks: { ...s.tasks, [id]: config } }))
  },

  triggerTask: async (taskId) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    const res = await client.task.trigger({
      id: taskId,
      author_id: 'boss',
      author_type: 'human',
    })
    const config = fromApi(res)
    set((s) => ({ tasks: { ...s.tasks, [taskId]: config } }))
    return config
  },

  copyTask: async (id, targetRepoId) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    const res = await client.task.copy({
      id,
      target_repo_id: targetRepoId,
      author_id: 'boss',
      author_type: 'human',
    })
    const config = fromApi(res)
    // 将新任务加入缓存
    set((s) => ({ tasks: { ...s.tasks, [config.id]: config } }))
    return config
  },

  closeTask: async (id, permanent?: boolean) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    const res = await client.task.close({
      id,
      author_id: 'boss',
      author_type: 'human',
      permanent,
    })
    const config = fromApi(res)
    set((s) => ({ tasks: { ...s.tasks, [id]: config } }))
  },

  reopenTask: async (id) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    const res = await client.task.reopen({
      id,
      author_id: 'boss',
      author_type: 'human',
    })
    const config = fromApi(res)
    set((s) => ({ tasks: { ...s.tasks, [id]: config } }))
  },

  updateAgents: async (id, add, remove) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    const res = await client.task.updateAgents({
      id,
      add,
      remove,
      author_id: 'boss',
      author_type: 'human',
    })
    const config = fromApi(res)
    set((s) => ({ tasks: { ...s.tasks, [id]: config } }))
  },

  markAsRead: (taskId) => {
    const task = get().tasks[taskId]
    if (!task) return
    const lastEventId = task.lastEventId ?? 0
    const lastRead = { ...get().lastReadEventId, [taskId]: lastEventId }
    saveLastRead(lastRead)
    set({ lastReadEventId: lastRead })
  },

  isUnread: (taskId) => {
    const task = get().tasks[taskId]
    if (!task?.lastEventId) return false
    const lastRead = get().lastReadEventId[taskId] ?? 0
    return lastRead < task.lastEventId
  },

  getGroupedTasks: (collectionId, tasksOverride) => {
    const tasks = tasksOverride ?? get().tasks
    if (!tasks || typeof tasks !== 'object') {
      return { recurring: [], inProgress: [], backlog: [], closed: [] }
    }
    let all = Object.values(tasks)

    // 按清单过滤：默认清单（DEFAULT_COLLECTION_ID）不过滤，其他按 repoIds 过滤
    if (collectionId && collectionId !== DEFAULT_COLLECTION_ID) {
      const collection = useCollectionStore
        .getState()
        .collections.find((c) => c.id === collectionId)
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

  getTask: (id) => get().tasks[id],

  clearError: () => set({ error: null }),
}))
