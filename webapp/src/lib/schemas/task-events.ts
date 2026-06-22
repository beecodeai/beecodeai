/**
 * Task Event Sourcing — 事件类型定义
 *
 * 所有 Task 变更都建模为不可变事件。
 * 事件存储在 task_events 表，实时投影到 tasks 表。
 */

export type TaskEvent =
  | TaskCreatedEvent
  | TitleChangedEvent
  | LabelAddedEvent
  | LabelRemovedEvent
  | LabelsUpdatedEvent
  | AgentsUpdatedEvent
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

export interface LabelAddedEvent {
  id: number
  task_id: string
  type: 'label_added'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  created_at: number
  // 操作数
  label: string
}

export interface LabelRemovedEvent {
  id: number
  task_id: string
  type: 'label_removed'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  created_at: number
  // 操作数
  label: string
}

export interface LabelsUpdatedEvent {
  id: number
  task_id: string
  type: 'labels_updated'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  created_at: number
  // 操作数
  add: string[]
  remove: string[]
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
  labels: string[]
  agentIds: string[]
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
