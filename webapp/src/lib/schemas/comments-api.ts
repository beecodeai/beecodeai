/**
 * Comment 类型 — 任务驱动 APP 的 Comment RPC API
 */

export interface CommentResponse {
  id: number
  repoId: number | null
  taskId: number
  authorId: number | null
  authorType: 'agent' | 'user' | 'system' | 'programToken'
  content: string
  createdAt: number
  authorDisplayName?: string | null
  /** 程序令牌作者：令牌 owner 的 userId（只有 owner 把名字做成链接）。 */
  programTokenOwnerUserId?: number
  fileAccessPaths?: Record<string, string>
  workflowAction?: import('../task-workflow.js').WorkflowAction
  oldStage?: import('../task-workflow.js').AnyWorkflowStage | string | null
  newStage?: import('../task-workflow.js').AnyWorkflowStage | string | null
  /** reviewer reject / accept 指向被审评论。 */
  reactionToEventId?: number
  /** 与评论/流程动作同一持久化事件内的服务端 canonical 成员变化。 */
  agentChanges?: import('./task-events.js').AppliedTaskAgentChange[]
}

/** comment/create 返回单条评论/流程事件；纯成员指令 no-op 返回空对象。 */
export type CreateCommentResponse = CommentResponse | Record<string, never>

export interface CreateCommentParams {
  taskId: number
  content: string
  workflowAction?: import('../task-workflow.js').WorkflowAction
  /** accept / reviewer reject 指向被审评论。 */
  reactionToEventId?: number
  /** 随评论原子生效的成员/职责指令；server 将 applied changes 内联到同一事件。 */
  agentChanges?: import('../../lib/sdk/modules/task.js').TaskAgentChange[]
}
