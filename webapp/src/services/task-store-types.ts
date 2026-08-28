/**
 * Task Store — 类型定义与公共工具
 *
 * 从 task-store.ts 拆分，保持主文件低于 300 行。
 */
import type { PullRequestLink, TaskConfig, TaskEvent, TaskRole } from '@/lib/schemas/task-events.js'
import type { TaskResponse } from '@/lib/schemas/tasks-api.js'
import type { PullRequestProjectionState } from '@/services/pull-request-projection.js'

// ---------------------------------------------------------------------------
// 乐观更新 ID 计数器（负数，避免与服务端 ID 冲突）
// ---------------------------------------------------------------------------

export let optimisticIdCounter = -1

export function decrementOptimisticId(): number {
  return optimisticIdCounter--
}

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export interface GroupedTasks {
  pinned: TaskConfig[]
  inProgress: TaskConfig[]
  backlog: TaskConfig[]
  closed: TaskConfig[]
}

export interface TaskState {
  taskById: Record<string, TaskConfig>
  openTaskIds: number[]
  closedPageIds: number[]
  closedPageCursor: string | null
  closedHasMore: boolean
  closedTotal: number
  closedQueryRepoIds: number[] | null
  eventLogs: Record<string, TaskEvent[]>
  /** Mutable PR cache projection, kept separate from immutable task events. */
  pullRequestStates: PullRequestProjectionState
  lastReadEventId: Record<string, number>
  loading: boolean
  error: string | null
  /** 完整错误信息（含 stack），用于调试和复制 */
  errorDetail: string | null
  /** 评论发送中（阻塞连续发送） */
  sending: boolean
}

export interface TaskActions {
  refreshTaskLists: (repoIds?: number[], options?: { throwOnError?: boolean }) => Promise<void>
  loadMoreClosedTasks: () => Promise<void>
  refreshTaskMetadata: (taskId: number, options?: { throwOnError?: boolean }) => Promise<void>
  loadTask: (taskId: number, options?: { throwOnError?: boolean }) => Promise<void>
  applyEvent: (event: TaskEvent) => void
  addTask: (data: {
    repoId: number
    title: string
    description?: string
    isRecurring?: boolean
    recurrenceRule?: string | null
    dtstart?: number | null
    recurringAgentIds?: number[]
  }) => Promise<TaskConfig>
  /** 处理 task.created 全局通知：用 Server TaskResponse 转换后追加到 tasks */
  addTaskFromApi: (task: TaskResponse) => void
  /** 设置某个 task 的完整事件日志（启动 / 历史重放） */
  setEventLogs: (taskId: number, events: TaskEvent[]) => void
  /** Record one successful live PR view without modifying eventLogs. */
  recordPullRequestState: (
    identity: PullRequestLink,
    state: NonNullable<PullRequestLink['state']>,
    lastRefreshedAt: number,
  ) => void
  /**
   * 发送评论（乐观更新）：
   * 1. 立即插入 pending 乐观事件
   * 2. 调用 API
   * 3. 成功 → 原位替换为真实数据
   * 4. 失败 → 标记为 failed
   */
  addComment: (
    params: import('@/lib/schemas/comments-api.js').CreateCommentParams,
  ) => Promise<{ ok: true } | { ok: false; error: string }>
  /** 移除乐观事件（用于重试前清理） */
  removeOptimisticComment: (optimisticKey: string) => void
  /** 取某个 task 的最后一条 comment 内容（用于首页卡片 preview） */
  getLastCommentPreview: (taskId: number) => string | null
  updateTask: (
    id: number,
    updates: {
      title?: string
      description?: string
      isRecurring?: boolean
      recurrenceRule?: string | null
      dtstart?: number | null
      recurringAgentIds?: number[]
    },
  ) => Promise<void>
  updateAutoFollowUp: (id: number, enabled: boolean) => Promise<void>
  setPinned: (id: number, pinned: boolean) => Promise<void>
  triggerTask: (taskId: number) => Promise<TaskConfig>
  changeRepo: (
    id: number,
    targetRepoId: number,
    confirmReset?: boolean,
  ) => Promise<{ task: TaskConfig; resetRequired: boolean }>
  closeTask: (id: number, permanent?: boolean) => Promise<void>
  reopenTask: (id: number) => Promise<void>
  updateAgents: (id: number, add?: number[], pause?: number[], remove?: number[]) => Promise<void>
  assignTaskRole: (id: number, role: TaskRole, agentId: number) => Promise<void>
  pauseTaskAgent: (id: number, agentId: number) => Promise<void>
  resumeTaskAgent: (id: number, agentId: number) => Promise<void>
  markAsRead: (taskId: number) => void
  isUnread: (taskId: number) => boolean
  getGroupedTasks: (
    collectionId?: number,
    tasksOverride?: Record<string, TaskConfig>,
    collections?: import('./collection-store.js').CollectionConfig[],
  ) => GroupedTasks
  getTask: (id: number) => TaskConfig | undefined
  clearError: () => void
}

export type TaskStore = TaskState & TaskActions

// ---------------------------------------------------------------------------
// 字段映射
// ---------------------------------------------------------------------------

export function fromApi(r: TaskResponse): TaskConfig {
  const agentIds = r.agentIds ?? []
  const pausedAgentIds = r.pausedAgentIds ?? []
  return {
    id: r.id,
    repoId: r.repoId,
    title: r.title,
    description: r.description ?? '',
    status: r.status,
    agentIds,
    pausedAgentIds,
    executorAgentId: r.executorAgentId ?? null,
    reviewerAgentId: r.reviewerAgentId ?? null,
    workflowStage: r.workflowStage,
    privilegedMode: r.privilegedMode ?? false,
    lastEventId: r.lastEventId ?? null,
    parentId: r.parentId ?? null,
    relatedIds: r.relatedIds ?? [],
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    closedAt: r.closedAt,
    isRecurring: r.isRecurring ?? false,
    isPinned: r.isPinned ?? false,
    recurrenceRule: r.recurrenceRule ?? null,
    dtstart: r.dtstart ?? null,
    nextRunAt: r.nextRunAt ?? null,
    lastTriggeredAt: r.lastTriggeredAt ?? null,
    recurringAgentIds: r.recurringAgentIds ?? [],
    autoFollowUpEnabled: r.autoFollowUpEnabled ?? false,
    autoFollowUpLastActivityAt: r.autoFollowUpLastActivityAt ?? null,
  }
}
