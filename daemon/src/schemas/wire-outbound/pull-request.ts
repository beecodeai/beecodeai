import { z } from 'zod'

const CheckStatusSchema = z.enum(['pending', 'passed', 'failed', 'cancelled', 'skipped', 'unknown'])

export const PullRequestSnapshotSchema = z.object({
  title: z.string().nullable(),
  state: z.enum(['open', 'closed', 'merged']).nullable(),
  author: z.string().nullable(),
  is_draft: z.boolean().nullable(),
  head: z.object({ label: z.string(), sha: z.string().nullable() }).nullable(),
  base: z.object({ label: z.string() }).nullable(),
  updated_at: z.number().int().nullable(),
  checks: z
    .array(
      z.object({
        name: z.string(),
        status: CheckStatusSchema,
        details_url: z.string().url().nullable(),
      }),
    )
    .nullable(),
  review_decision: z.string().nullable(),
  mergeable: z.boolean().nullable(),
  merge_state: z.enum(['mergeable', 'blocked', 'conflict', 'unstable', 'unknown']).nullable(),
  behind: z.number().int().nonnegative().nullable(),
})

export const PullRequestMergeResultSchema = z.object({
  outcome: z.enum(['merged', 'not_merged']),
  cli_succeeded: z.boolean(),
  cli_failure_reason: z
    .enum(['unauthenticated', 'timeout', 'unavailable', 'rejected', 'invalid_output', 'unknown'])
    .nullable(),
  snapshot: PullRequestSnapshotSchema,
  diagnostic: z.string().nullable(),
})

export type PullRequestSnapshotOut = z.infer<typeof PullRequestSnapshotSchema>
export type PullRequestMergeResultOut = z.infer<typeof PullRequestMergeResultSchema>
