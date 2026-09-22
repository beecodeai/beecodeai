export interface ResolvedPullRequestUrl {
  platform: 'github' | 'gitlab' | 'gitee' | 'gitea'
  host: string
  repositoryPath: string
  number: number
  canonicalUrl: string
}

export type PullRequestCheckStatus =
  | 'pending'
  | 'passed'
  | 'failed'
  | 'cancelled'
  | 'skipped'
  | 'unknown'

export type PullRequestMergeState =
  | 'mergeable'
  | 'checking'
  | 'blocked'
  | 'conflict'
  | 'unknown'
  | 'terminal'
export type PullRequestConditionLevel = 'success' | 'pending' | 'warning' | 'blocking'
export type PullRequestAgentAction = 'update' | 'fix_ci' | 'resolve_conflict' | 'handle'

export interface PullRequestMergeCondition {
  level: PullRequestConditionLevel
  text: string
  url?: string
  action?: PullRequestAgentAction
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
  isDraft: boolean
  head: { label: string; sha: string }
  base: { label: string }
  updatedAt: number
  mergeable: boolean
  mergeState: PullRequestMergeState
  mergeConditions: PullRequestMergeCondition[]
  changeSummary: PullRequestChangeSummary
}

/** Minimal lifecycle facts for the merge path: one platform call, no display data. */
export interface PullRequestStatus {
  state: PullRequestSnapshot['state']
  base: { label: string }
}

export type PullRequestPlatform = ResolvedPullRequestUrl['platform']

/**
 * Create input after the execution layer resolved the git remote and the
 * source/target branches in the Session workdir. Adapters never read git.
 */
export interface PullRequestCreateInput {
  host: string
  repositoryPath: string
  title: string
  body?: string
  base: string
  head: string
  draft: boolean
}

export type PullRequestCliTool = 'gh' | 'glab' | 'mcporter' | 'tea'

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
  options?: { env?: NodeJS.ProcessEnv; cwd?: string },
) => Promise<PullRequestCommandResult>

export interface PullRequestPlatformAdapter {
  readonly platform: ResolvedPullRequestUrl['platform']
  view(ref: ResolvedPullRequestUrl): Promise<PullRequestSnapshot>
  status(ref: ResolvedPullRequestUrl): Promise<PullRequestStatus>
  merge(ref: ResolvedPullRequestUrl): Promise<PullRequestCommandResult>
  create(input: PullRequestCreateInput): Promise<{ canonicalUrl: string }>
}

export interface ResolvedPullRequestAdapter {
  ref: ResolvedPullRequestUrl
  adapter: PullRequestPlatformAdapter
}

export interface PullRequestAdapterDependencies {
  command: PullRequestCommand
  /** Resolves the Gitea CLI login name for a host; never carries credentials. */
  teaLogin?: (host: string) => Promise<string | null>
  /** Working directory for the Gitea CLI (tea requires a git repository). */
  teaCwd?: () => Promise<string>
}

export class PullRequestCommandError extends Error {
  constructor(
    message: string,
    public readonly reason: PullRequestFailureReason,
  ) {
    super(message)
  }
}
