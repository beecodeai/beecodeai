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
  /** 纯成员指令发送：响应即本次提交产生的打包成员变化事件（无变化时整个响应为空对象） */
  type?: 'agents_updated'
  changes?: import('./task-events.js').AppliedTaskAgentChange[]
  /** 带正文的成员指令发送：同事务产生的成员变化事件，先于评论进入时间线 */
  memberEvent?: {
    id: number
    taskId: number
    repoId?: number
    type: 'agents_updated'
    authorId: number | null
    authorType: 'agent' | 'human' | 'system'
    createdAt: number
    changes: import('./task-events.js').AppliedTaskAgentChange[]
  }
}

export interface CreateCommentParams {
  taskId: number
  content: string
  workflowAction?: import('../task-workflow.js').WorkflowAction
  /** 随评论原子生效的成员/职责指令；server 在同一事务内先写打包的 agents_updated 再写评论 */
  agentChanges?: import('../../lib/sdk/modules/task.js').TaskAgentChange[]
}
