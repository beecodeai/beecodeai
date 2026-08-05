/**
 * Task Event Sourcing — 事件类型定义
 *
 * 所有 Task 变更都建模为不可变事件。
 * 事件存储在 task_events 表，实时投影到 tasks 表。
 */

import type { WorkflowAction, WorkflowStage } from '../services/task-workflow'
import type { PullRequestLink } from './pull-request'

export type TaskEvent =
  | TaskCreatedEvent
  | AgentsUpdatedEvent
  | TaskClosedEvent
  | TaskReopenedEvent
  | CommentEvent
  | TasksLinkedEvent
  | StageChangedEvent
  | WorkflowActionEvent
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
  // title 复用 task_events.newTitle 列持久化
  // repo_id 不持久化（不可变字段），listTaskEvents 时从 tasks 表查回填
  title: string
  repo_id: string
}

import type { AppliedTaskAgentChange } from '../services/task-agent-changes'

export interface NewAgentsUpdatedEvent {
  id: number
  task_id: string
  type: 'agents_updated'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id: string | null
  created_at: number
  /** 新事件的唯一成员/职责事实。 */
  changes: AppliedTaskAgentChange[]
}

/** 仅用于读取和 replay 旧数据库行；新代码不得写入这些数组。 */
export interface LegacyAgentsUpdatedEvent {
  id: number
  task_id: string
  type: 'agents_updated'
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id: string | null
  created_at: number
  added: string[] // 加入 active（新增分配 / 恢复待命）
  paused: string[] // 待命（active → paused）
  removed: string[] // 彻底取消分配（active/paused → 未分配）
}

export type AgentsUpdatedEvent = NewAgentsUpdatedEvent | LegacyAgentsUpdatedEvent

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
  /** Web-only projection from explicit Markdown PR/MR links; never persisted. */
  pull_request_links?: PullRequestLink[]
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
  /** Web-only projection present when this stage event has comment content. */
  pull_request_links?: PullRequestLink[]
  /** 自动分配的 agent（合并自 mentioned_agent_ids → agents_updated 事件，避免拆分为两个事件） */
  add_agents?: string[]
}

export interface WorkflowActionEvent {
  id: number
  task_id: string
  type: 'workflow_action'
  workflow_action: WorkflowAction
  author_id: string | null
  author_type: 'human' | 'agent' | 'system'
  author_task_id: string | null
  created_at: number
  old_stage: WorkflowStage
  new_stage: WorkflowStage
  content: string
  /** Web-only projection from explicit Markdown PR/MR links; never persisted. */
  pull_request_links?: PullRequestLink[]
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
  /** 固定六阶段 Workflow 的有效阶段。 */
  workflow_stage: WorkflowStage
}
