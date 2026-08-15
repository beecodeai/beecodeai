import type { WorkflowAction, WorkflowStage } from '../task-workflow.js'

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
  | { action: 'assign_agent'; agentId: string }
  | { action: 'pause_agent'; agentId: string; fromStatus: 'active'; toStatus: 'paused' }
  | { action: 'resume_agent'; agentId: string; fromStatus: 'paused'; toStatus: 'active' }
  | { action: 'remove_agent'; agentId: string; fromStatus: 'active' | 'paused' }
  | {
      action: 'assign_role'
      role: TaskRole
      fromAgentId: string | null
      toAgentId: string | null
    }
interface BaseEvent {
  id: number
  taskId: string
  authorId: string | null
  authorType: 'human' | 'agent' | 'system'
  authorTaskId?: string | null
  createdAt: number
}
interface ContentEvent {
  content: string
  pullRequestLinks?: PullRequestLink[]
  optimisticStatus?: 'pending' | 'failed'
  optimisticKey?: string
}
export type TaskCreatedEvent = BaseEvent & { type: 'task_created' }
export type AgentsUpdatedEvent = BaseEvent & {
  type: 'agents_updated'
  changes: AppliedTaskAgentChange[]
}
export type TaskClosedEvent = BaseEvent & { type: 'task_closed' }
export type TaskReopenedEvent = BaseEvent & { type: 'task_reopened' }
export type CommentEvent = BaseEvent & ContentEvent & { type: 'comment' }
export type AutoFollowUpEvent = BaseEvent & ContentEvent & { type: 'auto_follow_up' }
export type PullRequestMergedEvent = BaseEvent & ContentEvent & { type: 'pull_request_merged' }
export type TasksLinkedEvent = BaseEvent & { type: 'tasks_linked'; relatedTaskId: string }
export type WorkflowActionEvent = BaseEvent &
  ContentEvent & {
    type: 'workflow_action'
    workflowAction: WorkflowAction
    oldStage: WorkflowStage
    newStage: WorkflowStage
  }
export type TaskTriggeredEvent = BaseEvent & { type: 'task_triggered' }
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

export interface TaskConfig {
  id: string
  num: number
  repoId: string
  title: string
  description: string
  status: 'open' | 'closed'
  agentIds: string[]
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
  lastTriggeredAt: number | null
  recurringAgentIds: string[]
  nextRunAt: number | null
  autoFollowUpEnabled: boolean
  autoFollowUpLastActivityAt: number | null
}
