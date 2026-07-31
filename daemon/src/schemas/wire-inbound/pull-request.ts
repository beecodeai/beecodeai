import { z } from 'zod'

export const PullRequestViewParamsSchema = z.object({
  url: z.string().url(),
})

export const PullRequestMergeParamsSchema = z.object({
  task_id: z.string().min(1, '缺少 Task ID'),
  url: z.string().url(),
  author_type: z.literal('human'),
})

export type PullRequestViewParams = z.infer<typeof PullRequestViewParamsSchema>
export type PullRequestMergeParams = z.infer<typeof PullRequestMergeParamsSchema>
