/**
 * Wire outbound — comment 返回值 schema
 *
 * 校验 listComments/createComment 出口。
 * 形状与 src/db/comments.ts CommentRow 对齐。
 */

import { z } from 'zod'
import { WORKFLOW_ACTIONS, WORKFLOW_STAGE_VALUES } from '../../services/task-workflow'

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
  authorType: z.enum(['agent', 'user', 'system']),
  content: z.string(),
  createdAt: z.number(),
  /** 流程动作（proposal / acceptance / accept / confirm / reject / rediscuss / end）。 */
  workflowAction: z.enum(WORKFLOW_ACTIONS).optional(),
  oldStage: z.enum(WORKFLOW_STAGE_VALUES).optional(),
  newStage: z.enum(WORKFLOW_STAGE_VALUES).optional(),
  /** reviewer reject 指向被审评论。 */
  reactionToEventId: z.number().int().positive().optional(),
  /** accept 返回被审评论 id，供 CLI/客户端标已审。 */
  reviewedEventId: z.number().int().positive().optional(),
  /** Derived while reading Markdown; never stored in taskEvents. */
  pullRequestLinks: z.array(PullRequestLinkSchema),
})

export type CommentRowOut = z.infer<typeof CommentRowSchema>
