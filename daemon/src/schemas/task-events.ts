/** Canonical immutable Task Event wire model. */
import type { AppliedTaskAgentChange } from '../services/task-agent-changes'
import type { AnyWorkflowStage, WorkflowAction } from '../services/task-workflow'
import type { PullRequestLink } from './pull-request'

interface BaseEvent {
  id: number
  taskId: number
  authorId: number | null
  authorType: 'user' | 'agent' | 'programToken' | 'system'
  authorTaskId: number | null
  createdAt: number
  /** 呈报判定：Server 读投影算一次，daemon 只读字段。 */
  briefing?: boolean
}
export type TaskEvent =
  | (BaseEvent & { type: 'task_created'; content?: string })
  | (BaseEvent & { type: 'agents_updated'; changes: AppliedTaskAgentChange[] })
  | (BaseEvent & { type: 'task_closed' })
  | (BaseEvent & { type: 'task_reopened' })
  | (BaseEvent & {
      type: 'comment'
      content: string
      agentChanges?: AppliedTaskAgentChange[]
      pullRequestLinks?: PullRequestLink[]
      /** 卡正文评论携带的流程动作（proposal / acceptance / reviewer reject）。 */
      workflowAction?: WorkflowAction
      oldStage?: AnyWorkflowStage
      newStage?: AnyWorkflowStage
      /** reviewer reject 指向被审评论。 */
      reactionToEventId?: number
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
      /** 旧模型事件读取时置空（按汇报卡展示）。 */
      workflowAction?: WorkflowAction
      oldStage?: AnyWorkflowStage
      newStage?: AnyWorkflowStage
      content: string
      agentChanges?: AppliedTaskAgentChange[]
      pullRequestLinks?: PullRequestLink[]
    })
  | (BaseEvent & {
      type: 'child_event'
      relatedTaskId: number
      /** 旧模型事件读取时置空。 */
      workflowAction?: WorkflowAction
      oldStage?: AnyWorkflowStage
      newStage?: AnyWorkflowStage
      content: string
    })
  | (BaseEvent & {
      type: 'reaction'
      content: string
      reactionToEventId: number
      /** accept 是压在被审评论上的轻信号。 */
      workflowAction?: WorkflowAction
      oldStage?: AnyWorkflowStage
      newStage?: AnyWorkflowStage
    })
  | (BaseEvent & {
      type: 'task_triggered'
      content?: string
      agentChanges?: AppliedTaskAgentChange[]
    })
