/**
 * Task 类型 — 任务驱动 APP 的 Task REST API
 */

export interface TaskResponse {
  id: string
  num: number
  repoId: string
  title: string
  description?: string
  status: 'open' | 'closed'
  agentIds: string[]
  /** 暂停（待命）的 agent ID 列表，与 agentIds 互斥 */
  pausedAgentIds?: string[]
  executorAgentId?: string | null
  reviewerAgentId?: string | null
  workflowStage: import('../task-workflow.js').WorkflowStage
  privilegedMode?: boolean
  lastEventId: number | null
  parent_id?: string | null
  relatedIds?: string[]
  createdAt: number
  updatedAt: number
  closedAt: number | null
  isRecurring?: boolean
  recurrenceRule?: string | null
  dtstart?: number | null
  nextRunAt?: number | null
  lastTriggeredAt?: number | null
  recurringAgentIds?: string[]
  autoFollowUpEnabled?: boolean
  autoFollowUpLastActivityAt?: number | null
  /** 任务引用的 credential ID 列表（从 markdown mention 解析投影，去重） */
  credentialIds?: string[]
  /** 任务引用的 repo ID 列表（从 markdown mention 解析投影，去重） */
  referencedRepoIds?: string[]
}

export interface CreateTaskParams {
  repoId: string
  title: string
  description?: string
  authorId: string
  authorType: 'human' | 'agent'
  isRecurring?: boolean
  recurrenceRule?: string | null
  dtstart?: number | null
  recurringAgentIds?: string[]
}

export interface UpdateTaskParams {
  id: string
  title?: string
  description?: string
  authorId: string
  authorType: 'human' | 'agent'
  /** 以下 recurring 字段由 Server task/update 接口持久化 */
  isRecurring?: boolean
  recurrenceRule?: string | null
  dtstart?: number | null
  recurringAgentIds?: string[]
}
