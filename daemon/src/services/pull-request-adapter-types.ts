import type { ResolvedPullRequestUrl } from './pull-request-links'

export type PullRequestCheckStatus =
  | 'pending'
  | 'passed'
  | 'failed'
  | 'cancelled'
  | 'skipped'
  | 'unknown'
  | 'output_overflow'

export type PullRequestMergeState =
  | 'mergeable'
  | 'checking'
  | 'blocked'
  | 'conflict'
  | 'unknown'
  | 'output_overflow'
  | 'terminal'
export type PullRequestConditionLevel = 'success' | 'pending' | 'warning' | 'blocking'
export type PullRequestAgentAction = 'update' | 'fix_ci' | 'resolve_conflict' | 'handle'

export interface PullRequestMergeCondition {
  level: PullRequestConditionLevel
  text: string
  url?: string
  action?: PullRequestAgentAction
}

export type PullRequestFailureReason =
  | 'not_installed'
  | 'unauthenticated'
  | 'timeout'
  | 'unavailable'
  | 'rejected'
  | 'invalid_output'
  | 'unknown'
  | 'output_overflow'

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
}

export type PullRequestCliTool = 'gh' | 'glab' | 'mcporter'

export interface PullRequestCommandResult {
  succeeded: boolean
  exit_code: number | null
  /** Internal parse input; never returned in RPC diagnostics or audits. */
  raw_stdout?: string
  stdout: string
  stderr: string
  diagnostic: string | null
  failure_reason?: PullRequestFailureReason | null
}

export type PullRequestCommand = (
  tool: PullRequestCliTool,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv },
) => Promise<PullRequestCommandResult>

export interface PullRequestPlatformAdapter {
  readonly platform: ResolvedPullRequestUrl['platform']
  view(ref: ResolvedPullRequestUrl): Promise<PullRequestSnapshot>
  merge(ref: ResolvedPullRequestUrl): Promise<PullRequestCommandResult>
}

export interface ResolvedPullRequestAdapter {
  ref: ResolvedPullRequestUrl
  adapter: PullRequestPlatformAdapter
}

export interface PullRequestAdapterDependencies {
  command: PullRequestCommand
}

export class PullRequestCommandError extends Error {
  constructor(
    message: string,
    public readonly reason: PullRequestFailureReason,
  ) {
    super(message)
  }
}

export class PullRequestCliUnavailableError extends Error {
  constructor(public readonly platform: ResolvedPullRequestUrl['platform']) {
    super(`${platform} CLI is unavailable`)
  }
}
