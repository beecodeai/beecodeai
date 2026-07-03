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
  | StageChangedEvent
  | TaskClosedEvent
  | TaskReopenedEvent
  | CommentEvent
  | TasksLinkedEvent
  | TaskTriggeredEvent

export interface TaskCreatedEvent {
  id: number
  task_id: string
  type: 'task_created'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  created_at: number
  // 操作数
  title: string
  repo_id: string
  /** 任务描述（合并自 description → comment 事件） */
  content?: string
  /** 重复任务配置（可选，daemon 在创建重复任务时携带） */
  is_recurring?: boolean
  recurrence_rule?: string | null
  dtstart?: number | null
  next_run_at?: number | null
  last_triggered_at?: number | null
  recurring_agent_ids?: string[]
}

export interface TitleChangedEvent {
  id: number
  task_id: string
  type: 'title_changed'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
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
  created_at: number
  // 操作数：与 agents_updated 同构
  add: string[] // 暂停（从 active 移到 paused）
  remove: string[] // 恢复（从 paused 移回 active）
}

export interface StageChangedEvent {
  id: number
  task_id: string
  type: 'stage_changed'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  created_at: number
  // 操作数
  old_stage: string | null
  new_stage: string | null
  /** 阶段自动评论（合并自 stage auto_comment → comment 事件） */
  content?: string
  /** 自动分配的 agent（合并自 mentioned_agent_ids → agents_updated 事件） */
  add_agents?: string[]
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
  created_at: number
  // 操作数
  content: string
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
  status: 'open' | 'closed'
  agentIds: string[]
  /** 暂停（待命）的 agent ID 列表，与 agentIds 互斥 */
  pausedAgentIds: string[]
  stage: string | null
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
}
