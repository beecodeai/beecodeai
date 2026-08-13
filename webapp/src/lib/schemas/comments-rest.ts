/**
 * Comment 类型 — 任务驱动 APP 的 Comment REST API
 */

export interface CommentResponse {
  id: number
  repoId: string
  taskId: string
  authorId: string | null
  authorType: 'agent' | 'human' | 'system'
  content: string
  createdAt: number
  workflow_action?: import('../task-workflow.js').WorkflowAction
  old_stage?: import('../task-workflow.js').WorkflowStage | string | null
  new_stage?: import('../task-workflow.js').WorkflowStage | string | null
}

export interface CreateCommentParams {
  taskId: string
  authorId?: string
  authorType: 'agent' | 'human'
  content: string
  workflow_action?: import('../task-workflow.js').WorkflowAction
}
