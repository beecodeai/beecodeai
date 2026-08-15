/** Canonical immutable Task Event wire model. */
import type { AppliedTaskAgentChange } from '../services/task-agent-changes'
import type { WorkflowAction, WorkflowStage } from '../services/task-workflow'
import type { PullRequestLink } from './pull-request'

interface BaseEvent {
  id: number
  taskId: string
  authorId: string | null
  authorType: 'human' | 'agent' | 'system'
  authorTaskId: string | null
  createdAt: number
}
export type TaskEvent =
  | (BaseEvent & { type: 'task_created' })
  | (BaseEvent & { type: 'agents_updated'; changes: AppliedTaskAgentChange[] })
  | (BaseEvent & { type: 'task_closed' })
  | (BaseEvent & { type: 'task_reopened' })
  | (BaseEvent & { type: 'comment'; content: string; pullRequestLinks?: PullRequestLink[] })
  | (BaseEvent & { type: 'auto_follow_up'; content: string; pullRequestLinks?: PullRequestLink[] })
  | (BaseEvent & {
      type: 'pull_request_merged'
      content: string
      pullRequestLinks?: PullRequestLink[]
    })
  | (BaseEvent & { type: 'tasks_linked'; relatedTaskId: string })
  | (BaseEvent & {
      type: 'workflow_action'
      workflowAction: WorkflowAction
      oldStage: WorkflowStage
      newStage: WorkflowStage
      content: string
      pullRequestLinks?: PullRequestLink[]
    })
  | (BaseEvent & { type: 'task_triggered' })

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
  workflowStage: WorkflowStage
}
