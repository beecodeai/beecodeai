/**
 * Wire inbound params schemas — comment handlers
 *
 * mentioned_agent_ids 由后端从 content 中自动提取（mention:// 协议链接），
 * 前端无需传入。
 */

import { z } from 'zod'
import { WORKFLOW_ACTIONS } from '../../services/task-workflow'

export const CommentListParamsSchema = z.object({
  task_id: z.string().min(1, '缺少 Task ID'),
  after_id: z.number().int().nonnegative().optional(),
})
export type CommentListParams = z.infer<typeof CommentListParamsSchema>

export const CommentCreateParamsSchema = z
  .object({
    task_id: z.string().min(1, '缺少 Task ID'),
    author_id: z.string().optional(),
    author_type: z.enum(['agent', 'human']),
    author_task_id: z.string().optional(),
    content: z.string().min(1, '内容不能为空'),
    stage: z.string().optional(),
    workflow_action: z.enum(WORKFLOW_ACTIONS).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.stage !== undefined && data.workflow_action !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'stage 与 workflow_action 不能同时提交',
        path: ['workflow_action'],
      })
    }
    if (
      data.author_type === 'agent' &&
      (!data.author_task_id || data.author_task_id.length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'agent 事件必须提供 author_task_id',
        path: ['author_task_id'],
      })
    }
  })
export type CommentCreateParams = z.infer<typeof CommentCreateParamsSchema>
