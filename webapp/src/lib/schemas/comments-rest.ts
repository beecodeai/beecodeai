/**
 * Comment 类型 — 任务驱动 APP 的 Comment REST API
 */

export interface CommentResponse {
  id: number
  repo_id: string
  task_id: string
  author_id: string | null
  author_type: 'agent' | 'human'
  content: string
  created_at: number
}

export interface CreateCommentParams {
  task_id: string
  author_id?: string
  author_type: 'agent' | 'human'
  content: string
  mentioned_agent_ids?: string[]
  stage?: string
}
