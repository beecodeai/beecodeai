/**
 * Comment 类型 — 任务驱动 APP 的 Comment RPC API
 */

export interface CommentResponse {
  id: number
  repoId: number
  taskId: number
  authorId: number | null
  authorType: 'agent' | 'human' | 'system'
  content: string
  createdAt: number
  workflowAction?: import('../task-workflow.js').WorkflowAction
  oldStage?: import('../task-workflow.js').WorkflowStage | string | null
  newStage?: import('../task-workflow.js').WorkflowStage | string | null
  /** 带正文的成员指令发送：同事务产生的成员变化事件，先于评论进入时间线 */
  memberEvent?: MemberEventResponse
}

/** 纯成员指令（空正文）且实际发生变化：响应即打包成员变化事件本体，非评论 */
export interface MemberEventResponse {
  id: number
  repoId?: number
  taskId: number
  type: 'agents_updated'
  authorId: number | null
  authorType: 'agent' | 'human' | 'system'
  createdAt: number
  changes: import('./task-events.js').AppliedTaskAgentChange[]
}

/** comment/create 的三种响应形态：普通评论/流程动作、纯成员事件、纯成员指令 no-op */
export type CreateCommentResponse =
  | (CommentResponse & { memberEvent?: MemberEventResponse })
  | MemberEventResponse
  | Record<string, never>

export interface CreateCommentParams {
  taskId: number
  content: string
  workflowAction?: import('../task-workflow.js').WorkflowAction
  /** 随评论原子生效的成员/职责指令；server 在同一事务内先写打包的 agents_updated 再写评论 */
  agentChanges?: import('../../lib/sdk/modules/task.js').TaskAgentChange[]
}
