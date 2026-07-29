import { z } from 'zod'

export const PullRequestViewParamsSchema = z.object({
  url: z.string().url(),
})

export type PullRequestViewParams = z.infer<typeof PullRequestViewParamsSchema>
