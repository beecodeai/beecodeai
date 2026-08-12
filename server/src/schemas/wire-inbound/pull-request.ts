import { z } from 'zod'

export const PullRequestViewParamsSchema = z.object({
  url: z.string().url(),
})

const PullRequestMergeBaseSchema = z.object({
  task_id: z.string().min(1, '缺少 Task ID'),
  url: z.string().url(),
})

export const PullRequestMergeParamsSchema = z.discriminatedUnion('author_type', [
  PullRequestMergeBaseSchema.extend({ author_type: z.literal('human') }),
  PullRequestMergeBaseSchema.extend({
    author_id: z.string().min(1, '缺少 Agent ID'),
    author_type: z.literal('agent'),
    author_task_id: z.string().min(1, '缺少 Agent Task ID'),
  }),
])

export type PullRequestViewParams = z.infer<typeof PullRequestViewParamsSchema>
export type PullRequestMergeParams = z.infer<typeof PullRequestMergeParamsSchema>
