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
  | 'not_found'
  | 'invalid_output'
  | 'unknown'
  | 'output_overflow'

export interface PullRequestSnapshot {
  title: string
  /** PR description; null means it could not be read, never "the description is empty". */
  body: string | null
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

/**
 * Description read-back result. `unavailable` carries a classified failure and
 * the user-facing detail, so an update that cannot verify the write never
 * reports success.
 */
export type PullRequestBodyReadResult =
  | { status: 'available'; text: string }
  | { status: 'unavailable'; reason: PullRequestFailureReason; detail: string }

/** Fields `pr update` may change. At least one must be present. */
export interface PullRequestUpdateInput {
  title?: string
  body?: string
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

/** Normalized list filter dimension; adapters declare which ones they support. */
export type PullRequestListFilter =
  | 'state'
  | 'author'
  | 'base'
  | 'label'
  | 'createdAfter'
  | 'createdBefore'
  | 'updatedAfter'
  | 'updatedBefore'

/** Requested list state; adapters declare which values they can express. */
export type PullRequestListState = 'open' | 'closed' | 'merged' | 'all'

export interface PullRequestListInput {
  host: string
  repositoryPath: string
  state: PullRequestListState
  author?: string
  base?: string
  labels?: string[]
  createdAfter?: string
  createdBefore?: string
  updatedAfter?: string
  updatedBefore?: string
  limit: number
}

export interface PullRequestListItem {
  number: number
  canonicalUrl: string
  title: string
  state: 'open' | 'closed' | 'merged'
  isDraft: boolean
  author: string | null
  headLabel: string
  baseLabel: string
  updatedAt: number
}

export interface PullRequestListResult {
  items: PullRequestListItem[]
  hasMore: boolean
}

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
  /** Close without merging. */
  close(ref: ResolvedPullRequestUrl): Promise<PullRequestCommandResult>
  /** Update title and/or description; at least one field is set. */
  update(
    ref: ResolvedPullRequestUrl,
    input: PullRequestUpdateInput,
  ): Promise<PullRequestCommandResult>
  create(input: PullRequestCreateInput): Promise<{ canonicalUrl: string }>
  list(input: PullRequestListInput): Promise<PullRequestListResult>
  /** Filter dimensions this platform can express (checked before running a command). */
  readonly supportedListFilters: ReadonlySet<PullRequestListFilter>
  /** List state values this platform can express; `merged` is not universal. */
  readonly supportedListStates: ReadonlySet<PullRequestListState>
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
  /** Gitee description read-back over the official REST API; token stays inside. */
  giteeBody?: (ref: ResolvedPullRequestUrl) => Promise<PullRequestBodyReadResult>
}

export class PullRequestCommandError extends Error {
  constructor(
    message: string,
    public readonly reason: PullRequestFailureReason,
  ) {
    super(message)
  }
}

const PLATFORM_LABELS: Record<ResolvedPullRequestUrl['platform'], string> = {
  github: 'GitHub',
  gitlab: 'GitLab',
  gitea: 'Gitea',
  gitee: 'Gitee',
}

export function platformLabel(platform: ResolvedPullRequestUrl['platform']): string {
  return PLATFORM_LABELS[platform]
}

/**
 * Raised before any platform command runs when the request uses filters the
 * platform cannot express. Carries every unsupported item so callers can report
 * them all at once instead of one round trip per filter.
 */
export class PullRequestUnsupportedFilterError extends Error {
  constructor(
    public readonly platform: ResolvedPullRequestUrl['platform'],
    public readonly filters: readonly string[],
  ) {
    super(`${platformLabel(platform)} 不支持以下过滤：${filters.join('、')}`)
    this.name = 'PullRequestUnsupportedFilterError'
  }
}
