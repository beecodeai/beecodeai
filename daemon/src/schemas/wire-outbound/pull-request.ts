import { z } from 'zod'

const MergeConditionSchema = z.object({
  level: z.enum(['success', 'pending', 'warning', 'blocking']),
  text: z.string().min(1),
  url: z.string().url().optional(),
  action: z.enum(['update', 'fix_ci', 'resolve_conflict', 'handle']).optional(),
})

const ChangeSummaryFieldSchema = z.enum([
  'commitCount',
  'changedFileCount',
  'deletedFileCount',
  'addedLineCount',
  'deletedLineCount',
])
const ChangeSummarySchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('available'),
    commitCount: z.number().int().nonnegative(),
    changedFileCount: z.number().int().nonnegative(),
    deletedFileCount: z.number().int().nonnegative(),
    addedLineCount: z.number().int().nonnegative(),
    deletedLineCount: z.number().int().nonnegative(),
    lowerBoundFields: z.array(ChangeSummaryFieldSchema),
  }),
  z.object({ status: z.literal('unavailable'), reason: z.string().trim().min(1) }),
])

const PullRequestSnapshotBaseSchema = z.object({
  title: z.string().min(1),
  body: z.string().nullable(),
  state: z.enum(['open', 'closed', 'merged']),
  author: z.string().nullable(),
  isDraft: z.boolean(),
  head: z.object({ label: z.string().min(1), sha: z.string().min(1) }),
  base: z.object({ label: z.string().min(1) }),
  updatedAt: z.number().int(),
  mergeable: z.boolean(),
  mergeState: z.enum(['mergeable', 'checking', 'blocked', 'conflict', 'unknown', 'terminal']),
  mergeConditions: z.array(MergeConditionSchema),
  changeSummary: ChangeSummarySchema,
})

const validatePullRequestSnapshot: Parameters<typeof PullRequestSnapshotBaseSchema.superRefine>[0] =
  (snapshot, ctx) => {
    const mergeAllowed = snapshot.state === 'open' && snapshot.mergeState === 'mergeable'
    if (snapshot.mergeable !== mergeAllowed) {
      ctx.addIssue({ code: 'custom', path: ['mergeable'], message: '与 state/mergeState 不一致' })
    }
    if (
      snapshot.mergeState === 'mergeable' &&
      snapshot.mergeConditions.some((c) => c.level === 'blocking')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['mergeConditions'],
        message: '可合并状态不能包含阻塞条件',
      })
    }
    if (
      (snapshot.mergeState === 'blocked' || snapshot.mergeState === 'conflict') &&
      !snapshot.mergeConditions.some((condition) => condition.level === 'blocking')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['mergeConditions'],
        message: '阻塞状态必须包含阻塞条件',
      })
    }
    if (snapshot.mergeState === 'terminal' && snapshot.mergeConditions.length > 0) {
      ctx.addIssue({ code: 'custom', path: ['mergeConditions'], message: '终态不能包含合并条件' })
    }
  }

export const PullRequestSnapshotSchema = PullRequestSnapshotBaseSchema.superRefine(
  validatePullRequestSnapshot,
)

export const PullRequestSnapshotResponseSchema = PullRequestSnapshotBaseSchema.extend({
  lastRefreshedAt: z.number().int(),
}).superRefine(validatePullRequestSnapshot)

const PullRequestMergeResultFields = {
  outcome: z.enum(['merged', 'not_merged']),
  cliSucceeded: z.boolean(),
  cliFailureReason: z
    .enum([
      'not_installed',
      'unauthenticated',
      'timeout',
      'unavailable',
      'rejected',
      'not_found',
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

/** pullRequest/status 响应：合并路径所需的最小生命周期事实。 */
export const PullRequestStatusSchema = z.object({
  state: z.enum(['open', 'closed', 'merged']),
  base: z.object({ label: z.string().min(1) }),
})

/** pullRequest/create 响应：仅创建后的 canonical URL。 */
export const CreatedPullRequestSchema = z.object({ canonicalUrl: z.string().url() })

const PullRequestListItemSchema = z.object({
  number: z.number().int().positive(),
  canonicalUrl: z.string().url(),
  title: z.string().min(1),
  state: z.enum(['open', 'closed', 'merged']),
  isDraft: z.boolean(),
  author: z.string().nullable(),
  headLabel: z.string().min(1),
  baseLabel: z.string().min(1),
  updatedAt: z.number().int(),
})

/** pullRequest/list 响应：一次平台查询，不落库。 */
export const PullRequestListResultSchema = z.object({
  items: z.array(PullRequestListItemSchema),
  hasMore: z.boolean(),
})
