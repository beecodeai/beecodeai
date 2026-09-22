/** Canonical immutable Task Event wire model. */
import type { AppliedTaskAgentChange } from '../services/task-agent-changes'
import type { WorkflowAction, WorkflowStage } from '../services/task-workflow'
import type { PullRequestLink } from './pull-request'

interface BaseEvent {
  id: number
  taskId: number
  authorId: number | null
  authorType: 'human' | 'agent' | 'system'
  authorTaskId: number | null
  createdAt: number
}
export type TaskEvent =
  | (BaseEvent & { type: 'task_created' })
  | (BaseEvent & { type: 'agents_updated'; changes: AppliedTaskAgentChange[] })
  | (BaseEvent & { type: 'task_closed' })
  | (BaseEvent & { type: 'task_reopened' })
  | (BaseEvent & {
      type: 'comment'
      content: string
      agentChanges?: AppliedTaskAgentChange[]
      pullRequestLinks?: PullRequestLink[]
    })
  | (BaseEvent & { type: 'auto_follow_up'; content: string; pullRequestLinks?: PullRequestLink[] })
  | (BaseEvent & {
      type: 'pull_request_merged'
      content: string
      pullRequestLinks?: PullRequestLink[]
    })
  | (BaseEvent & { type: 'tasks_linked'; relatedTaskId: number })
  | (BaseEvent & {
      type: 'workflow_action'
      workflowAction: WorkflowAction
      oldStage: WorkflowStage
      newStage: WorkflowStage
      content: string
      agentChanges?: AppliedTaskAgentChange[]
      pullRequestLinks?: PullRequestLink[]
    })
  | (BaseEvent & {
      type: 'child_event'
      relatedTaskId: number
      workflowAction: WorkflowAction
      oldStage: WorkflowStage
      newStage: WorkflowStage
      content: string
    })
  | (BaseEvent & {
      type: 'reaction'
      content: string
      reactionToEventId: number
    })
  | (BaseEvent & { type: 'task_triggered' })

export interface TaskConfig {
  id: number
  repoId: number
  title: string
  status: 'open' | 'closed'
  agentIds: number[]
  lastEventId: number | null
  relatedIds: number[]
  createdAt: number
  updatedAt: number
  closedAt: number | null
  isRecurring: boolean
  recurrenceRule: string | null
  dtstart: number | null
  lastTriggeredAt: number | null
  recurringAgentIds: number[]
  nextRunAt: number | null
  workflowStage: WorkflowStage
}
