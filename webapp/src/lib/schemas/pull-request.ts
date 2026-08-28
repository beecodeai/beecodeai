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

export type PullRequestChangeSummaryField =
  | 'commitCount'
  | 'changedFileCount'
  | 'deletedFileCount'
  | 'addedLineCount'
  | 'deletedLineCount'

export type PullRequestChangeSummary =
  | {
      status: 'available'
      commitCount: number
      changedFileCount: number
      deletedFileCount: number
      addedLineCount: number
      deletedLineCount: number
      lowerBoundFields: PullRequestChangeSummaryField[]
    }
  | { status: 'unavailable'; reason: string }

export interface PullRequestSnapshot {
  title: string
  state: 'open' | 'closed' | 'merged'
  author: string | null
  isDraft: boolean
  head: { label: string; sha: string }
  base: { label: string }
  updatedAt: number
  mergeable: boolean
  mergeState: PullRequestMergeState
  mergeConditions: PullRequestMergeCondition[]
  changeSummary: PullRequestChangeSummary
  lastRefreshedAt: number
}

export interface PullRequestMergeResult {
  outcome: 'merged' | 'not_merged'
  cliSucceeded: boolean
  cliFailureReason:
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
