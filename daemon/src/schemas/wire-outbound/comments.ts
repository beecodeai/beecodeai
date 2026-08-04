/**
 * Wire outbound — comment 返回值 schema
 *
 * 校验 listComments/createComment 出口。
 * 形状与 src/db/comments.ts CommentRow 对齐。
 */

import { z } from 'zod'

const PullRequestLinkSchema = z
  .object({
    href: z.string(),
    canonical_url: z.string(),
    platform: z.string(),
    host: z.string(),
    repository_path: z.string(),
    number: z.number().int().positive(),
    state: z.enum(['open', 'closed', 'merged']).optional(),
    last_refreshed_at: z.number().int().optional(),
  })
  .superRefine((link, ctx) => {
    if ((link.state === undefined) !== (link.last_refreshed_at === undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'state 与 last_refreshed_at 必须同时存在或同时缺省',
      })
    }
  })

export const CommentRowSchema = z.object({
  id: z.number(),
  repo_id: z.string(),
  task_id: z.string(),
  author_id: z.string().nullable(),
  author_type: z.enum(['agent', 'human', 'system']),
  content: z.string(),
  created_at: z.number(),
  /** Derived while reading Markdown; never stored in task_events. */
  pull_request_links: z.array(PullRequestLinkSchema),
  old_stage: z.string().nullable().optional(),
  new_stage: z.string().nullable().optional(),
})

export type CommentRowOut = z.infer<typeof CommentRowSchema>
