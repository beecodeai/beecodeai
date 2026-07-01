/**
 * Wire inbound params schemas — comment handlers
 *
 * mentioned_agent_ids 由后端从 content 中自动提取（mention:// 协议链接），
 * 前端无需传入。
 */

import { z } from 'zod'

export const CommentListParamsSchema = z.object({
  task_id: z.string().min(1, '缺少 Task ID'),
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
  })
  .refine(
    (data) =>
      data.author_type !== 'agent' || (!!data.author_task_id && data.author_task_id.length > 0),
    {
      message: 'author_task_id 不能为空（Agent 操作需提供 session task_id）',
      path: ['author_task_id'],
    },
  )
export type CommentCreateParams = z.infer<typeof CommentCreateParamsSchema>
