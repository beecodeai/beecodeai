/**
 * Task 类型 — 任务驱动 APP 的 Task RPC API
 */

export interface TaskResponse {
  id: number
  repoId: number
  teamId: number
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
  /** 已读水位那条事件的 createdAt；null = 从未读过。仅 Human 快照返回。 */
  lastReadEventAt?: number | null
  parentTaskId?: number | null
  /** 外部对象键（来源 + 幂等）；不一定像 URL，原样展示。 */
  externalSourceKey?: string | null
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
  timezone?: string
  nextRunAt?: number | null
  lastTriggeredAt?: number | null
  recurringAgentIds?: number[]
  autoFollowUpEnabled?: boolean
  autoFollowUpLastActivityAt?: number | null
  /** 任务引用的 credential ID 列表（从 markdown mention 解析投影，去重） */
  credentialIds?: number[]
  /** 任务引用的 repo ID 列表（从 markdown mention 解析投影，去重） */
  referencedRepoIds?: number[]
  fileAccessPaths?: Record<string, string>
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
  /** 人类客户端的正文 @ 成员由客户端译成 assign_agent / assign_role；Agent 作者显式传。 */
  agentChanges?: import('../sdk/modules/task.js').TaskAgentChange[]
  isRecurring?: boolean
  recurrenceRule?: string | null
  dtstart?: number | null
  /** 任务时区（IANA）：首次设置重复规则时由客户端传设备时区。 */
  timezone?: string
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
  /** 只在同时提交 recurrenceRule 和 dtstart 时可传；不传保留任务原时区。 */
  timezone?: string
  recurringAgentIds?: number[]
}
