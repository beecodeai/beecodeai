/**
 * Task Event Sourcing — 事件类型定义
 *
 * 所有 Task 变更都建模为不可变事件。
 * 事件存储在 taskEvents 表，实时投影到 tasks 表。
 */

export type TaskEvent =
  | TaskCreatedEvent
  | AgentsUpdatedEvent
  | StageChangedEvent
  | WorkflowActionEvent
  | TaskClosedEvent
  | TaskReopenedEvent
  | CommentEvent
  | TasksLinkedEvent
  | TaskTriggeredEvent

export interface PullRequestLink {
  href: string
  canonicalUrl: string
  platform: string
  host: string
  repositoryPath: string
  number: number
  state?: 'open' | 'closed' | 'merged'
  lastRefreshedAt?: number
}

export interface TaskCreatedEvent {
  id: number
  taskId: string
  type: 'task_created'
  authorId: string | null
  authorType: 'human' | 'agent' | 'system'
  authorTaskId?: string | null
  createdAt: number
  // 操作数
  title: string
  repoId: string
}

export type TaskRole = 'executor' | 'reviewer'

export type AppliedTaskAgentChange =
  | { action: 'assign_agent'; agentId: string }
  | { action: 'pause_agent'; agentId: string; from_status: 'active'; to_status: 'paused' }
  | { action: 'resume_agent'; agentId: string; from_status: 'paused'; to_status: 'active' }
  | { action: 'remove_agent'; agentId: string; from_status: 'active' | 'paused' }
  | {
      action: 'assign_role'
      role: TaskRole
      from_agentId: string | null
      to_agentId: string | null
    }

export interface NewAgentsUpdatedEvent {
  id: number
  taskId: string
  type: 'agents_updated'
  authorId: string | null
  authorType: 'human' | 'agent' | 'system'
  createdAt: number
  changes: AppliedTaskAgentChange[]
  /** 新事件不再写这些 legacy arrays；保留 optional 字段仅让旧 UI 编译。 */
  added?: undefined
  paused?: undefined
  removed?: undefined
}

export interface LegacyAgentsUpdatedEvent {
  id: number
  taskId: string
  type: 'agents_updated'
  authorId: string | null
  authorType: 'human' | 'agent' | 'system'
  createdAt: number
  added: string[] // 加入 active（新增分配 / 恢复待命）
  paused: string[] // 待命（active → paused）
  removed: string[] // 彻底取消分配（active/paused → 未分配）
}

export type AgentsUpdatedEvent = NewAgentsUpdatedEvent | LegacyAgentsUpdatedEvent

export interface StageChangedEvent {
  id: number
  taskId: string
  type: 'stage_changed'
  authorId: string | null
  authorType: 'human' | 'agent' | 'system'
  authorTaskId?: string | null
  createdAt: number
  // 操作数
  old_stage: string | null
  new_stage: string | null
  /** 阶段自动评论（合并自 stage auto_comment → comment 事件） */
  content?: string
  /** Derived from explicit Markdown links by the daemon; never persisted locally. */
  pull_request_links?: PullRequestLink[]
  /** 自动分配的 agent（合并自 mentioned_agentIds → agents_updated 事件） */
  addAgents?: string[]
}

export type WorkflowStage = import('../task-workflow.js').WorkflowStage
export type WorkflowAction = import('../task-workflow.js').WorkflowAction

export interface WorkflowActionEvent {
  id: number
  taskId: string
  type: 'workflow_action'
  workflow_action: WorkflowAction
  authorId: string | null
  authorType: 'human' | 'agent' | 'system'
  authorTaskId?: string | null
  createdAt: number
  old_stage: WorkflowStage
  new_stage: WorkflowStage
  content: string
  pull_request_links?: PullRequestLink[]
  optimisticStatus?: 'pending' | 'failed'
  optimisticKey?: string
}

export interface TaskClosedEvent {
  id: number
  taskId: string
  type: 'task_closed'
  authorId: string | null
  authorType: 'human' | 'agent' | 'system'
  createdAt: number
}

export interface TaskReopenedEvent {
  id: number
  taskId: string
  type: 'task_reopened'
  authorId: string | null
  authorType: 'human' | 'agent' | 'system'
  createdAt: number
}

export interface CommentEvent {
  id: number
  taskId: string
  type: 'comment'
  authorId: string | null
  authorType: 'human' | 'agent' | 'system'
  authorTaskId?: string | null
  createdAt: number
  // 操作数
  content: string
  /** Derived from explicit Markdown links by the daemon; never persisted locally. */
  pull_request_links?: PullRequestLink[]
  /** 乐观更新状态，undefined 表示已确认（服务端事件） */
  optimisticStatus?: 'pending' | 'failed'
  /** 乐观更新唯一标识，用于匹配服务端返回的真实事件 */
  optimisticKey?: string
}

export interface TasksLinkedEvent {
  id: number
  taskId: string
  type: 'tasks_linked'
  authorId: string | null
  authorType: 'human' | 'agent' | 'system'
  createdAt: number
  // 操作数
  related_taskId: string
}

export interface TaskTriggeredEvent {
  id: number
  taskId: string
  type: 'task_triggered'
  authorId: string | null
  authorType: 'human' | 'agent' | 'system'
  createdAt: number
}

/**
 * Task 配置类型（从事件投影的快照）
 */
export interface TaskConfig {
  id: string
  num: number
  repoId: string
  title: string
  description: string
  status: 'open' | 'closed'
  agentIds: string[]
  /** 暂停（待命）的 agent ID 列表，与 agentIds 互斥 */
  pausedAgentIds: string[]
  executorAgentId: string | null
  reviewerAgentId: string | null
  workflowStage: WorkflowStage
  privilegedMode: boolean
  lastEventId: number | null
  parentId: string | null
  relatedIds: string[]
  createdAt: number
  updatedAt: number
  closedAt: number | null
  isRecurring: boolean
  recurrenceRule: string | null
  dtstart: number | null
  nextRunAt: number | null
  lastTriggeredAt: number | null
  recurringAgentIds: string[]
  autoFollowUpEnabled: boolean
  autoFollowUpLastActivityAt: number | null
}
