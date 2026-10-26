import type { PullRequestLink } from './task-events.js'

/**
 * Task 类型 — 任务驱动 APP 的 Task RPC API
 */

export interface TaskResponse {
  id: number
  repoId: number
  teamId: number
  teamName?: string
  repoName?: string
  teamMemberIds?: number[]
  teamAgentIds?: number[]
  title: string
  description?: string
  status: 'open' | 'closed'
  agentIds: number[]
  /** 停用的 agent ID 列表，与 agentIds 互斥 */
  pausedAgentIds?: number[]
  executorAgentId?: number | null
  reviewerAgentId?: number | null
  workflowStage: import('../task-workflow.js').AnyWorkflowStage
  privilegedMode?: boolean
  lastEventId: number | null
  lastReadEventId?: number
  parentTaskId?: number | null
  /** 仅 task/get 返回；task/list 不返回（v19 §5.3） */
  parentTitle?: string | null
  relatedIds?: number[]
  createdAt: number
  updatedAt: number
  closedAt: number | null
  isRecurring?: boolean
  ownerUserId?: number | null
  /** 服务端读时派生：负责人已失去该任务库的访问权 */
  ownerAccessDenied?: boolean
  createdByUserId?: number | null
  pinnedAt?: number | null
  watching?: boolean
  lastMentionEventId?: number | null
  mentioned?: boolean
  recurrenceRule?: string | null
  dtstart?: number | null
  nextRunAt?: number | null
  lastTriggeredAt?: number | null
  recurringAgentIds?: number[]
  autoFollowUpEnabled?: boolean
  autoFollowUpLastActivityAt?: number | null
  /** 任务引用的 credential ID 列表（从 markdown mention 解析投影，去重） */
  credentialIds?: number[]
  /** 人类且能编辑该任务（团队成员/超管）；仅 task/get 返回 */
  canEditCredentials?: boolean
  /** 任务引用的 repo ID 列表（从 markdown mention 解析投影，去重） */
  referencedRepoIds?: number[]
  fileAccessPaths?: Record<string, string>
  /** 描述里显式 Markdown 变更链接（仅详情返回，带最新快照状态） */
  pullRequestLinks?: PullRequestLink[]
}

/**
 * task/setPinned、task/setWatching 的返回：任务标识 + 本人置顶/关注状态。
 * 这两个接口的读门是 none，不返回 description 等任务内容；描述走 task/get。
 */
export interface TaskUserPreferenceResponse {
  id: number
  title: string
  repoId: number
  repoName: string | null
  ownerUserId: number | null
  pinnedAt: number | null
  watching: boolean
}

export interface CreateTaskParams {
  teamId?: number
  repoId: number
  title: string
  description?: string
  /** 仅重复任务创建时显式传入；普通任务不传，由服务端播种本库自动授权。 */
  credentialIds?: number[]
  isRecurring?: boolean
  recurrenceRule?: string | null
  dtstart?: number | null
  recurringAgentIds?: number[]
}

export interface UpdateTaskParams {
  id: number
  teamId?: number
  repoId?: number
  title?: string
  description?: string
  /** 凭证授权走 task/authorizeCredential / task/revokeCredential，task/update 不再接收。 */
  /** 以下 recurring 字段由 Server task/update 接口持久化 */
  isRecurring?: boolean
  recurrenceRule?: string | null
  dtstart?: number | null
  recurringAgentIds?: number[]
}
