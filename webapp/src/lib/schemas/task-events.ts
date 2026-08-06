/**
 * Task Event Sourcing — 事件类型定义
 *
 * 所有 Task 变更都建模为不可变事件。
 * 事件存储在 task_events 表，实时投影到 tasks 表。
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
  canonical_url: string
  platform: string
  host: string
  repository_path: string
  number: number
  state?: 'open' | 'closed' | 'merged'
  last_refreshed_at?: number
}

export interface TaskCreatedEvent {
  id: number
  task_id: string
  type: 'task_created'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id?: string | null
  created_at: number
  // 操作数
  title: string
  repo_id: string
}

export type TaskRole = 'executor' | 'reviewer'

export type AppliedTaskAgentChange =
  | { action: 'assign_agent'; agent_id: string }
  | { action: 'pause_agent'; agent_id: string; from_status: 'active'; to_status: 'paused' }
  | { action: 'resume_agent'; agent_id: string; from_status: 'paused'; to_status: 'active' }
  | { action: 'remove_agent'; agent_id: string; from_status: 'active' | 'paused' }
  | {
      action: 'assign_role'
      role: TaskRole
      from_agent_id: string | null
      to_agent_id: string | null
    }

export interface NewAgentsUpdatedEvent {
  id: number
  task_id: string
  type: 'agents_updated'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  created_at: number
  changes: AppliedTaskAgentChange[]
  /** 新事件不再写这些 legacy arrays；保留 optional 字段仅让旧 UI 编译。 */
  added?: undefined
  paused?: undefined
  removed?: undefined
}

export interface LegacyAgentsUpdatedEvent {
  id: number
  task_id: string
  type: 'agents_updated'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  created_at: number
  added: string[] // 加入 active（新增分配 / 恢复待命）
  paused: string[] // 待命（active → paused）
  removed: string[] // 彻底取消分配（active/paused → 未分配）
}

export type AgentsUpdatedEvent = NewAgentsUpdatedEvent | LegacyAgentsUpdatedEvent

export interface StageChangedEvent {
  id: number
  task_id: string
  type: 'stage_changed'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id?: string | null
  created_at: number
  // 操作数
  old_stage: string | null
  new_stage: string | null
  /** 阶段自动评论（合并自 stage auto_comment → comment 事件） */
  content?: string
  /** Derived from explicit Markdown links by the daemon; never persisted locally. */
  pull_request_links?: PullRequestLink[]
  /** 自动分配的 agent（合并自 mentioned_agent_ids → agents_updated 事件） */
  add_agents?: string[]
}

export type WorkflowStage = import('../task-workflow.js').WorkflowStage
export type WorkflowAction = import('../task-workflow.js').WorkflowAction

export interface WorkflowActionEvent {
  id: number
  task_id: string
  type: 'workflow_action'
  workflow_action: WorkflowAction
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id?: string | null
  created_at: number
  old_stage: WorkflowStage
  new_stage: WorkflowStage
  content: string
  pull_request_links?: PullRequestLink[]
  optimisticStatus?: 'pending' | 'failed'
  optimisticKey?: string
}

export interface TaskClosedEvent {
  id: number
  task_id: string
  type: 'task_closed'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  created_at: number
}

export interface TaskReopenedEvent {
  id: number
  task_id: string
  type: 'task_reopened'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  created_at: number
}

export interface CommentEvent {
  id: number
  task_id: string
  type: 'comment'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id?: string | null
  created_at: number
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
  task_id: string
  type: 'tasks_linked'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  created_at: number
  // 操作数
  related_task_id: string
}

export interface TaskTriggeredEvent {
  id: number
  task_id: string
  type: 'task_triggered'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  created_at: number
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
