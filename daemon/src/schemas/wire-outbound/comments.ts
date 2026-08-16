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
    canonicalUrl: z.string(),
    platform: z.string(),
    host: z.string(),
    repositoryPath: z.string(),
    number: z.number().int().positive(),
    state: z.enum(['open', 'closed', 'merged']).optional(),
    lastRefreshedAt: z.number().int().optional(),
  })
  .superRefine((link, ctx) => {
    if ((link.state === undefined) !== (link.lastRefreshedAt === undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'state 与 lastRefreshedAt 必须同时存在或同时缺省',
      })
    }
  })

export const CommentRowSchema = z.object({
  id: z.number(),
  repoId: z.number().int().positive().safe(),
  taskId: z.number().int().positive(),
  authorId: z.number().int().positive().safe().nullable(),
  authorType: z.enum(['agent', 'human', 'system']),
  content: z.string(),
  createdAt: z.number(),
  /** Derived while reading Markdown; never stored in taskEvents. */
  pullRequestLinks: z.array(PullRequestLinkSchema),
})

export type CommentRowOut = z.infer<typeof CommentRowSchema>
