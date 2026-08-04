export type PullRequestMergeState =
  | 'mergeable'
  | 'checking'
  | 'blocked'
  | 'conflict'
  | 'unknown'
  | 'terminal'

export interface PullRequestMergeCondition {
  level: 'success' | 'pending' | 'warning' | 'blocking'
  text: string
  url?: string
  action?: 'update' | 'fix_ci' | 'resolve_conflict' | 'handle'
}

export interface PullRequestSnapshot {
  title: string
  state: 'open' | 'closed' | 'merged'
  author: string | null
  is_draft: boolean
  head: { label: string; sha: string }
  base: { label: string }
  updated_at: number
  mergeable: boolean
  merge_state: PullRequestMergeState
  merge_conditions: PullRequestMergeCondition[]
  last_refreshed_at: number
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
