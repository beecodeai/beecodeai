/**
 * Task 类型 — 任务驱动 APP 的 Task REST API
 */

export interface TaskResponse {
  id: string
  num: number
  repo_id: string
  title: string
  description?: string
  status: 'open' | 'closed'
  agent_ids: string[]
  /** 暂停（待命）的 agent ID 列表，与 agent_ids 互斥 */
  paused_agent_ids?: string[]
  executor_agent_id?: string | null
  reviewer_agent_id?: string | null
  stage: string | null
  workflow_stage: import('../task-workflow.js').WorkflowStage
  last_event_id: number | null
  parent_id?: string | null
  related_ids?: string[]
  created_at: number
  updated_at: number
  closed_at: number | null
  is_recurring?: boolean
  recurrence_rule?: string | null
  dtstart?: number | null
  next_run_at?: number | null
  last_triggered_at?: number | null
  recurring_agent_ids?: string[]
  auto_follow_up_enabled?: boolean
  auto_follow_up_last_activity_at?: number | null
  /** 任务引用的 credential ID 列表（从 markdown mention 解析投影，去重） */
  credential_ids?: string[]
  /** 任务引用的 repo ID 列表（从 markdown mention 解析投影，去重） */
  referenced_repo_ids?: string[]
}

export interface CreateTaskParams {
  repo_id: string
  title: string
  description?: string
  stage?: string
  author_id: string
  author_type: 'human' | 'agent'
  is_recurring?: boolean
  recurrence_rule?: string | null
  dtstart?: number | null
  recurring_agent_ids?: string[]
}

export interface UpdateTaskParams {
  id: string
  title?: string
  description?: string
  stage?: string | null
  author_id: string
  author_type: 'human' | 'agent'
  /** 以下 recurring 字段依赖 daemon 扩展 task/update 接口 */
  is_recurring?: boolean
  recurrence_rule?: string | null
  dtstart?: number | null
  recurring_agent_ids?: string[]
}
