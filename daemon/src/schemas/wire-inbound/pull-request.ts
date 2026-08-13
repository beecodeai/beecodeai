import { z } from 'zod'

export const PullRequestViewParamsSchema = z.object({
  url: z.string().url(),
})

const PullRequestMergeBaseSchema = z.object({
  taskId: z.string().min(1, '缺少 Task ID'),
  url: z.string().url(),
})

export const PullRequestMergeParamsSchema = z.discriminatedUnion('authorType', [
  PullRequestMergeBaseSchema.extend({ authorType: z.literal('human') }),
  PullRequestMergeBaseSchema.extend({
    authorId: z.string().min(1, '缺少 Agent ID'),
    authorType: z.literal('agent'),
    authorTaskId: z.string().min(1, '缺少 Agent Task ID'),
  }),
])

export type PullRequestViewParams = z.infer<typeof PullRequestViewParamsSchema>
export type PullRequestMergeParams = z.infer<typeof PullRequestMergeParamsSchema>
