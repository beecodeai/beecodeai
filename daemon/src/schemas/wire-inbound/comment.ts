/**
 * Wire inbound params schemas — comment handlers
 *
 * mentioned_agentIds 由后端从 content 中自动提取（mention:// 协议链接），
 * 前端无需传入。
 */

import { z } from 'zod'
import { WORKFLOW_ACTIONS } from '../../services/task-workflow'

export const CommentListParamsSchema = z.object({
  taskId: z.string().min(1, '缺少 Task ID'),
  after_id: z.number().int().nonnegative().optional(),
})
export type CommentListParams = z.infer<typeof CommentListParamsSchema>

export const CommentCreateParamsSchema = z
  .object({
    taskId: z.string().min(1, '缺少 Task ID'),
    authorId: z.string().optional(),
    authorType: z.enum(['agent', 'human']),
    authorTaskId: z.string().optional(),
    content: z.string(),
    workflow_action: z.enum(WORKFLOW_ACTIONS).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.content.length === 0 && data.workflow_action === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '内容不能为空',
        path: ['content'],
      })
    }
    if (data.authorType === 'agent' && (!data.authorTaskId || data.authorTaskId.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'agent 事件必须提供 authorTaskId',
        path: ['authorTaskId'],
      })
    }
  })
export type CommentCreateParams = z.infer<typeof CommentCreateParamsSchema>
