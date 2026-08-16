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
}

export interface CreateCommentParams {
  taskId: number
  content: string
  workflowAction?: import('../task-workflow.js').WorkflowAction
}
