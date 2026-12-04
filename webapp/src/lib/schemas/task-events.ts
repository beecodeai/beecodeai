import type { TaskAgentChange } from '../sdk/modules/task.js'
import type { AnyWorkflowStage, WorkflowAction } from '../task-workflow.js'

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
export type TaskRole = 'executor' | 'reviewer'
export type AppliedTaskAgentChange =
  | { action: 'assign_agent'; agentId: number }
  | { action: 'pause_agent'; agentId: number; fromStatus: 'active'; toStatus: 'paused' }
  | { action: 'resume_agent'; agentId: number; fromStatus: 'paused'; toStatus: 'active' }
  | { action: 'remove_agent'; agentId: number; fromStatus: 'active' | 'paused' }
  | {
      action: 'assign_role'
      role: TaskRole
      fromAgentId: number | null
      toAgentId: number | null
    }
interface BaseEvent {
  id: number
  taskId: number
  authorId: number | null
  authorType: 'user' | 'agent' | 'system' | 'programToken'
  /** 呈报判定：Agent 发的、正文直接 @ 用户的评论。服务端读投影算，展示层只读。 */
  briefing?: boolean
  authorDisplayName?: string | null
  /** 程序令牌作者：令牌 owner 的 userId（只有 owner 把名字做成链接）。 */
  programTokenOwnerUserId?: number
  fileAccessPaths?: Record<string, string>
  authorTaskId?: number | null
  createdAt: number
}
interface ContentEvent {
  content: string
  pullRequestLinks?: PullRequestLink[]
  pendingAgentChanges?: TaskAgentChange[]
  optimisticStatus?: 'pending' | 'failed'
  optimisticKey?: string
}
export type TaskCreatedEvent = BaseEvent & {
  type: 'task_created'
  /** 读取时由服务端从任务行投影的当前描述；空描述不出现。 */
  content?: string
  pullRequestLinks?: PullRequestLink[]
}
export type AgentsUpdatedEvent = BaseEvent & {
  type: 'agents_updated'
  changes: AppliedTaskAgentChange[]
  /** 系统给出的整句说明（删除执行者 / 触发跳过等）；没有时按 changes 自动生成。 */
  content?: string
}
export type TaskClosedEvent = BaseEvent & { type: 'task_closed' }
export type TaskReopenedEvent = BaseEvent & { type: 'task_reopened' }
export type CommentEvent = BaseEvent &
  ContentEvent & {
    type: 'comment'
    agentChanges?: AppliedTaskAgentChange[]
    /** 卡正文评论携带的流程动作（proposal / acceptance / reviewer reject）。 */
    workflowAction?: WorkflowAction
    /** 旧阶段；只作展示，可能是 legacy reviewing。 */
    oldStage?: AnyWorkflowStage
    /** 新阶段；只作展示，可能是 legacy reviewing。 */
    newStage?: AnyWorkflowStage
    /** reviewer reject 指向被审评论。 */
    reactionToEventId?: number
    /** 展示层派生：事件流中存在 accept 指向本评论。仅客户端使用，不在 wire 契约。 */
    reviewed?: boolean
  }
export type AutoFollowUpEvent = BaseEvent & ContentEvent & { type: 'auto_follow_up' }
export type PullRequestMergedEvent = BaseEvent & ContentEvent & { type: 'pull_request_merged' }
export type TasksLinkedEvent = BaseEvent & { type: 'tasks_linked'; relatedTaskId: number }
export type WorkflowActionEvent = BaseEvent &
  ContentEvent & {
    type: 'workflow_action'
    /** 旧模型事件读取时置空（按汇报卡展示）。 */
    workflowAction?: WorkflowAction
    oldStage?: AnyWorkflowStage
    newStage?: AnyWorkflowStage
    agentChanges?: AppliedTaskAgentChange[]
  }
export type ReactionEvent = BaseEvent & {
  type: 'reaction'
  content: string
  reactionToEventId: number
  /** accept 是压在被审评论上的轻信号。 */
  workflowAction?: WorkflowAction
}
export type TaskTriggeredEvent = BaseEvent & {
  type: 'task_triggered'
  content?: string
  agentChanges?: AppliedTaskAgentChange[]
}
export type ChildEvent = BaseEvent &
  ContentEvent & {
    type: 'child_event'
    relatedTaskId: number
    /** 旧模型事件读取时置空。 */
    workflowAction?: WorkflowAction
    oldStage?: AnyWorkflowStage
    newStage?: AnyWorkflowStage
  }
export type TaskEvent =
  | TaskCreatedEvent
  | AgentsUpdatedEvent
  | TaskClosedEvent
  | TaskReopenedEvent
  | CommentEvent
  | AutoFollowUpEvent
  | PullRequestMergedEvent
  | TasksLinkedEvent
  | WorkflowActionEvent
  | TaskTriggeredEvent
  | ChildEvent
  | ReactionEvent

export interface TaskConfig {
  id: number
  repoId: number | null
  teamId: number
  repoName?: string
  /** 任务详情返回的团队成员快照（owner ∪ members），用于负责人候选人。 */
  teamMemberIds?: number[]
  teamAgentIds?: number[]
  title: string
  /** 仅 task/get（及 create/update 等详情返回）携带；task/list 列表投影不返回。 */
  description?: string
  status: 'open' | 'closed'
  agentIds: number[]
  pausedAgentIds: number[]
  executorAgentId: number | null
  reviewerAgentId: number | null
  workflowStage: AnyWorkflowStage
  privilegedMode: boolean
  lastEventId: number | null
  parentTaskId: number | null
  /** 外部对象键（来源 + 幂等）；不一定像 URL，原样展示。 */
  externalSourceKey?: string | null
  /** 仅 task/get 提供；由 preserveParentTitle 跨列表刷新保留 */
  parentTitle: string | null
  relatedIds: number[]
  createdAt: number
  updatedAt: number
  closedAt: number | null
  isRecurring: boolean
  /** 负责人（Human，单人可空） */
  ownerUserId?: number | null
  /** 负责人已失权（服务端读时派生） */
  ownerAccessDenied?: boolean
  createdByUserId?: number | null
  /** 本用户置顶时间；null=未置顶 */
  pinnedAt?: number | null
  /** 本用户是否关注动态 */
  watching?: boolean
  /** 最近一次直接 @ 我的 event id；与 lastReadEventId 比较判 @ */
  lastMentionEventId?: number | null
  recurrenceRule: string | null
  dtstart: number | null
  /** 任务时区（IANA）：规则里的周几/几号/几点按它解释；dtstart / nextRunAt 仍是 UTC。 */
  timezone: string
  lastTriggeredAt: number | null
  recurringAgentIds: number[]
  credentialIds?: number[]
  nextRunAt: number | null
  autoFollowUpEnabled: boolean
  autoFollowUpLastActivityAt: number | null
  fileAccessPaths?: Record<string, string>
}
