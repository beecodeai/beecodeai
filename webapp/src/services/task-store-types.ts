/**
 * Task Store — 类型定义与公共工具
 *
 * 从 task-store.ts 拆分，保持主文件低于 300 行。
 */
import type { PullRequestLink, TaskConfig, TaskEvent, TaskRole } from '@/lib/schemas/task-events.js'
import type { TaskResponse } from '@/lib/schemas/tasks-rest.js'
import type { PullRequestProjectionState } from '@/services/pull-request-projection.js'
import { resolveTaskAgentRoles } from '@/services/task-agent-roles.js'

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
  recurring: TaskConfig[]
  inProgress: TaskConfig[]
  backlog: TaskConfig[]
  closed: TaskConfig[]
}

export interface TaskState {
  tasks: Record<string, TaskConfig>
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
    params: import('@/lib/schemas/comments-rest.js').CreateCommentParams,
  ) => Promise<{ ok: true } | { ok: false; error: string }>
  /** 移除乐观事件（用于重试前清理） */
  removeOptimisticComment: (optimisticKey: string) => void
  /** 取某个 task 的最后一条 comment 内容（用于首页卡片 preview） */
  getLastCommentPreview: (taskId: string) => string | null
  updateTask: (
    id: string,
    updates: {
      title?: string
      description?: string
      stage?: string | null
      isRecurring?: boolean
      recurrenceRule?: string | null
      dtstart?: number | null
      recurringAgentIds?: string[]
    },
  ) => Promise<void>
  setStage: (id: string, stage: string | null) => Promise<void>
  updateAutoFollowUp: (id: string, enabled: boolean) => Promise<void>
  triggerTask: (taskId: string) => Promise<TaskConfig>
  copyTask: (id: string, targetRepoId: string) => Promise<TaskConfig>
  closeTask: (id: string, permanent?: boolean) => Promise<void>
  reopenTask: (id: string) => Promise<void>
  updateAgents: (id: string, add?: string[], pause?: string[], remove?: string[]) => Promise<void>
  assignTaskRole: (id: string, role: TaskRole, agentId: string) => Promise<void>
  pauseTaskAgent: (id: string, agentId: string) => Promise<void>
  resumeTaskAgent: (id: string, agentId: string) => Promise<void>
  markAsRead: (taskId: string) => void
  isUnread: (taskId: string) => boolean
  getGroupedTasks: (
    collectionId?: number,
    tasksOverride?: Record<string, TaskConfig>,
    collections?: import('./collection-store.js').CollectionConfig[],
  ) => GroupedTasks
  getTask: (id: string) => TaskConfig | undefined
  clearError: () => void
}

export type TaskStore = TaskState & TaskActions

// ---------------------------------------------------------------------------
// 字段映射
// ---------------------------------------------------------------------------

export function fromApi(r: TaskResponse): TaskConfig {
  const agentIds = r.agent_ids ?? []
  const pausedAgentIds = r.paused_agent_ids ?? []
  const roles = resolveTaskAgentRoles(
    agentIds,
    pausedAgentIds,
    r.executor_agent_id,
    r.reviewer_agent_id,
  )
  return {
    id: r.id,
    num: r.num,
    repoId: r.repo_id,
    title: r.title,
    description: r.description ?? '',
    status: r.status,
    agentIds,
    pausedAgentIds,
    ...roles,
    stage: r.stage ?? null,
    workflowStage: r.workflow_stage,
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
    autoFollowUpEnabled: r.auto_follow_up_enabled ?? false,
    autoFollowUpLastActivityAt: r.auto_follow_up_last_activity_at ?? null,
  }
}
