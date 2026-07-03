/**
 * Task Event Sourcing — 事件类型定义
 *
 * 所有 Task 变更都建模为不可变事件。
 * 事件存储在 task_events 表，实时投影到 tasks 表。
 */

export type TaskEvent =
  | TaskCreatedEvent
  | TitleChangedEvent
  | AgentsUpdatedEvent
  | AgentsPausedEvent
  | TaskClosedEvent
  | TaskReopenedEvent
  | CommentEvent
  | TasksLinkedEvent
  | StageChangedEvent
  | TaskTriggeredEvent

export interface TaskCreatedEvent {
  id: number
  task_id: string
  type: 'task_created'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id: string | null
  created_at: number
  // 操作数
  // new_title 复用 task_events.newTitle 列持久化（与 title_changed 共用列）
  // repo_id 不持久化（不可变字段），listTaskEvents 时从 tasks 表查回填
  new_title: string
  repo_id: string
  /** 任务描述（合并自 description → comment 事件，避免拆分为两个事件） */
  content?: string
  /** 重复任务配置（可选，创建重复任务时携带，listTaskEvents 从 tasks 表回填） */
  is_recurring?: boolean
  recurrence_rule?: string | null
  dtstart?: number | null
  recurring_agent_ids?: string[]
}

export interface TitleChangedEvent {
  id: number
  task_id: string
  type: 'title_changed'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id: string | null
  created_at: number
  // 操作数
  old_title: string
  new_title: string
}

export interface AgentsUpdatedEvent {
  id: number
  task_id: string
  type: 'agents_updated'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id: string | null
  created_at: number
  // 操作数
  add: string[]
  remove: string[]
}

export interface AgentsPausedEvent {
  id: number
  task_id: string
  type: 'agents_paused'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id: string | null
  created_at: number
  // 操作数
  add: string[] // 新增暂停的 agent（从 active 移到 paused）
  remove: string[] // 恢复的 agent（从 paused 移回 active）
}

export interface TaskClosedEvent {
  id: number
  task_id: string
  type: 'task_closed'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id: string | null
  created_at: number
}

export interface TaskReopenedEvent {
  id: number
  task_id: string
  type: 'task_reopened'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id: string | null
  created_at: number
}

export interface CommentEvent {
  id: number
  task_id: string
  type: 'comment'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id: string | null
  created_at: number
  // 操作数
  content: string
}

export interface TasksLinkedEvent {
  id: number
  task_id: string
  type: 'tasks_linked'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id: string | null
  created_at: number
  // 操作数
  related_task_id: string
}

export interface StageChangedEvent {
  id: number
  task_id: string
  type: 'stage_changed'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id: string | null
  created_at: number
  // 操作数（null 表示未设置阶段）
  old_stage: string | null
  new_stage: string | null
  /** 阶段自动评论（合并自 stage auto_comment → comment 事件，避免拆分为两个事件） */
  content?: string
  /** 自动分配的 agent（合并自 mentioned_agent_ids → agents_updated 事件，避免拆分为两个事件） */
  add_agents?: string[]
}

export interface TaskTriggeredEvent {
  id: number
  task_id: string
  type: 'task_triggered'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id: string | null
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
  status: 'open' | 'closed'
  agentIds: string[]
  lastEventId: number | null
  relatedIds: string[]
  createdAt: number
  updatedAt: number
  closedAt: number | null
  isRecurring: boolean
  recurrenceRule: string | null
  dtstart: number | null
  lastTriggeredAt: number | null
  recurringAgentIds: string[]
  nextRunAt: number | null
  /** 当前阶段 slug；null 表示未设置阶段 */
  stage: string | null
}
