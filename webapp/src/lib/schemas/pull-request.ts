export type PullRequestCheckStatus =
  | 'pending'
  | 'passed'
  | 'failed'
  | 'cancelled'
  | 'skipped'
  | 'unknown'

export interface PullRequestSnapshot {
  title: string | null
  state: 'open' | 'closed' | 'merged' | null
  author: string | null
  is_draft: boolean | null
  head: { label: string; sha: string | null } | null
  base: { label: string } | null
  updated_at: number | null
  checks: Array<{ name: string; status: PullRequestCheckStatus; details_url: string | null }> | null
  review_decision: string | null
  mergeable: boolean | null
  merge_state: 'mergeable' | 'blocked' | 'conflict' | 'unstable' | 'unknown' | null
  behind: number | null
}

export interface PullRequestMergeResult {
  outcome: 'merged' | 'not_merged'
  cli_succeeded: boolean
  cli_failure_reason:
    | 'unauthenticated'
    | 'timeout'
    | 'unavailable'
    | 'rejected'
    | 'invalid_output'
    | 'unknown'
    | null
  snapshot: PullRequestSnapshot
  diagnostic: string | null
}
