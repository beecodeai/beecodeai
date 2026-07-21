/**
 * Wire outbound — comment 返回值 schema
 *
 * 校验 listComments/createComment 出口。
 * 形状与 src/db/comments.ts CommentRow 对齐。
 */

import { z } from 'zod'

export const CommentRowSchema = z.object({
  id: z.number(),
  repo_id: z.string(),
  task_id: z.string(),
  author_id: z.string().nullable(),
  author_type: z.enum(['agent', 'human']),
  content: z.string(),
  created_at: z.number(),
  old_stage: z.string().nullable().optional(),
  new_stage: z.string().nullable().optional(),
})

export type CommentRowOut = z.infer<typeof CommentRowSchema>
