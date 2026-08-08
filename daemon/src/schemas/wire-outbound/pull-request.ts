import { z } from 'zod'

const MergeConditionSchema = z.object({
  level: z.enum(['success', 'pending', 'warning', 'blocking']),
  text: z.string().min(1),
  url: z.string().url().optional(),
  action: z.enum(['update', 'fix_ci', 'resolve_conflict', 'handle']).optional(),
})

const PullRequestSnapshotBaseSchema = z.object({
  title: z.string().min(1),
  state: z.enum(['open', 'closed', 'merged']),
  author: z.string().nullable(),
  is_draft: z.boolean(),
  head: z.object({ label: z.string().min(1), sha: z.string().min(1) }),
  base: z.object({ label: z.string().min(1) }),
  updated_at: z.number().int(),
  mergeable: z.boolean(),
  merge_state: z.enum(['mergeable', 'checking', 'blocked', 'conflict', 'unknown', 'terminal']),
  merge_conditions: z.array(MergeConditionSchema),
})

const validatePullRequestSnapshot: Parameters<typeof PullRequestSnapshotBaseSchema.superRefine>[0] =
  (snapshot, ctx) => {
    const mergeAllowed = snapshot.state === 'open' && snapshot.merge_state === 'mergeable'
    if (snapshot.mergeable !== mergeAllowed) {
      ctx.addIssue({ code: 'custom', path: ['mergeable'], message: '与 state/merge_state 不一致' })
    }
    if (
      snapshot.merge_state === 'mergeable' &&
      snapshot.merge_conditions.some((c) => c.level === 'blocking')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['merge_conditions'],
        message: '可合并状态不能包含阻塞条件',
      })
    }
    if (
      (snapshot.merge_state === 'blocked' || snapshot.merge_state === 'conflict') &&
      !snapshot.merge_conditions.some((condition) => condition.level === 'blocking')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['merge_conditions'],
        message: '阻塞状态必须包含阻塞条件',
      })
    }
    if (snapshot.merge_state === 'terminal' && snapshot.merge_conditions.length > 0) {
      ctx.addIssue({ code: 'custom', path: ['merge_conditions'], message: '终态不能包含合并条件' })
    }
  }

export const PullRequestSnapshotSchema = PullRequestSnapshotBaseSchema.superRefine(
  validatePullRequestSnapshot,
)

export const PullRequestSnapshotResponseSchema = PullRequestSnapshotBaseSchema.extend({
  last_refreshed_at: z.number().int(),
}).superRefine(validatePullRequestSnapshot)

const PullRequestMergeResultFields = {
  outcome: z.enum(['merged', 'not_merged']),
  cli_succeeded: z.boolean(),
  cli_failure_reason: z
    .enum([
      'not_installed',
      'unauthenticated',
      'timeout',
      'unavailable',
      'rejected',
      'invalid_output',
      'output_overflow',
      'unknown',
    ])
    .nullable(),
  diagnostic: z.string().nullable(),
}

export const PullRequestMergeResultSchema = z.object({
  ...PullRequestMergeResultFields,
  snapshot: PullRequestSnapshotSchema,
})

export const PullRequestMergeResponseSchema = z.object({
  ...PullRequestMergeResultFields,
  snapshot: PullRequestSnapshotResponseSchema,
})

export type PullRequestSnapshotOut = z.infer<typeof PullRequestSnapshotSchema>
export type PullRequestMergeResultOut = z.infer<typeof PullRequestMergeResultSchema>
