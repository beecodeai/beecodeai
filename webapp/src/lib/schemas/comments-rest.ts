/**
 * Comment 类型 — 任务驱动 APP 的 Comment REST API
 */

export interface CommentResponse {
  id: number
  repo_id: string
  task_id: string
  author_id: string | null
  author_type: 'agent' | 'human' | 'system'
  content: string
  created_at: number
  workflow_action?: import('../task-workflow.js').WorkflowAction
  old_stage?: import('../task-workflow.js').WorkflowStage | string | null
  new_stage?: import('../task-workflow.js').WorkflowStage | string | null
}

export interface CreateCommentParams {
  task_id: string
  author_id?: string
  author_type: 'agent' | 'human'
  content: string
  stage?: string
  workflow_action?: import('../task-workflow.js').WorkflowAction
}
