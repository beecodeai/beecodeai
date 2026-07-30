import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { type ResolvedPullRequestUrl, resolvePullRequestUrl } from './pull-request-links'
import { resolveRealBin } from './real-bin'

const execFileAsync = promisify(execFile)
const CLI_TIMEOUT_MS = 15_000

export type PullRequestCheckStatus =
  | 'pending'
  | 'passed'
  | 'failed'
  | 'cancelled'
  | 'skipped'
  | 'unknown'

export type PullRequestMergeState = 'mergeable' | 'blocked' | 'conflict' | 'unstable' | 'unknown'

/** Current platform truth for the PR detail sheet. Never persisted. */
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
  merge_state: PullRequestMergeState | null
  behind: number | null
}

export type PullRequestCommand = (
  binary: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv },
) => Promise<string>

type ResolveBinary = (tool: 'gh' | 'glab') => string | null

const GITHUB_VIEW_FIELDS = [
  'title',
  'state',
  'author',
  'isDraft',
  'headRefName',
  'headRefOid',
  'baseRefName',
  'updatedAt',
  'reviewDecision',
  'mergeable',
  'mergeStateStatus',
  'statusCheckRollup',
].join(',')

/**
 * Executes platform CLIs with an exact URL-derived ref and maps their JSON to
 * the small, cross-platform decision model consumed by the mobile sheet.
 */
export class PullRequestViewService {
  constructor(
    private readonly command: PullRequestCommand = runCommand,
    private readonly resolveBinary: ResolveBinary = (tool) => resolveRealBin(tool),
  ) {}

  async view(url: string): Promise<PullRequestSnapshot> {
    const ref = resolvePullRequestUrl(url)
    if (!ref) throw new UnsupportedPullRequestUrlError()
    const binary = this.resolveBinary(ref.platform === 'github' ? 'gh' : 'glab')
    if (!binary) throw new PullRequestCliUnavailableError(ref.platform)
    return ref.platform === 'github' ? this.viewGithub(binary, ref) : this.viewGitlab(binary, ref)
  }

  private async viewGithub(
    binary: string,
    ref: ResolvedPullRequestUrl,
  ): Promise<PullRequestSnapshot> {
    const raw = await this.command(binary, [
      'pr',
      'view',
      ref.canonical_url,
      '--json',
      GITHUB_VIEW_FIELDS,
    ])
    const github = parseJson(raw)
    const head = stringValue(github.headRefName)
    const base = stringValue(github.baseRefName)
    let behind: number | null = null
    if (head && base) {
      try {
        const comparison = parseJson(
          await this.command(binary, [
            'api',
            `repos/${ref.repository_path}/compare/${base}...${head}`,
          ]),
        )
        behind = nonNegativeInteger(comparison.behind_by)
      } catch {
        // The PR itself is still viewable when the optional divergence query fails.
      }
    }
    return {
      title: stringValue(github.title),
      state: mapState(github.state),
      author: objectString(github.author, 'login'),
      is_draft: booleanValue(github.isDraft),
      head: head ? { label: head, sha: stringValue(github.headRefOid) } : null,
      base: base ? { label: base } : null,
      updated_at: timestampValue(github.updatedAt),
      checks: mapGithubChecks(github.statusCheckRollup),
      review_decision: normalizeText(github.reviewDecision),
      mergeable: mapGithubMergeable(github.mergeable),
      merge_state: mapGithubMergeState(github.mergeStateStatus),
      behind,
    }
  }

  private async viewGitlab(
    binary: string,
    ref: ResolvedPullRequestUrl,
  ): Promise<PullRequestSnapshot> {
    const raw = await this.command(
      binary,
      ['mr', 'view', String(ref.number), '--repo', ref.repository_path, '--output', 'json'],
      { env: { ...process.env, GITLAB_HOST: ref.host, NO_COLOR: '1' } },
    )
    const gitlab = parseJson(raw)
    const mergeState = mapGitlabMergeState(gitlab.detailed_merge_status, gitlab.has_conflicts)
    return {
      title: stringValue(gitlab.title),
      state: mapState(gitlab.state),
      author: objectString(gitlab.author, 'username') ?? objectString(gitlab.author, 'name'),
      is_draft: booleanValue(gitlab.draft),
      head: stringValue(gitlab.source_branch)
        ? { label: stringValue(gitlab.source_branch)!, sha: stringValue(gitlab.sha) }
        : null,
      base: stringValue(gitlab.target_branch)
        ? { label: stringValue(gitlab.target_branch)! }
        : null,
      updated_at: timestampValue(gitlab.updated_at),
      checks: mapGitlabPipeline(gitlab.pipeline),
      review_decision: mapGitlabReview(gitlab),
      mergeable: mergeState === 'mergeable' ? true : mergeState === 'unknown' ? null : false,
      merge_state: mergeState,
      behind: nonNegativeInteger(gitlab.diverged_commits_count),
    }
  }
}

export class UnsupportedPullRequestUrlError extends Error {}
export class PullRequestCliUnavailableError extends Error {
  constructor(platform: string) {
    super(`${platform} CLI is unavailable`)
  }
}

async function runCommand(
  binary: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv },
): Promise<string> {
  const result = await execFileAsync(binary, args, {
    timeout: CLI_TIMEOUT_MS,
    windowsHide: true,
    env: options?.env,
    maxBuffer: 1_000_000,
  })
  return result.stdout
}

function parseJson(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(value)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Platform CLI returned non-object JSON')
  }
  return parsed as Record<string, unknown>
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function booleanValue(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function objectString(value: unknown, key: string): string | null {
  return value && typeof value === 'object'
    ? stringValue((value as Record<string, unknown>)[key])
    : null
}

function timestampValue(value: unknown): number | null {
  const string = stringValue(value)
  if (!string) return null
  const timestamp = Date.parse(string)
  return Number.isNaN(timestamp) ? null : timestamp
}

function normalizeText(value: unknown): string | null {
  const string = stringValue(value)
  return string ? string.toLowerCase() : null
}

function mapState(value: unknown): PullRequestSnapshot['state'] {
  switch (normalizeText(value)) {
    case 'open':
    case 'opened':
      return 'open'
    case 'closed':
      return 'closed'
    case 'merged':
      return 'merged'
    default:
      return null
  }
}

function mapGithubMergeable(value: unknown): boolean | null {
  switch (normalizeText(value)) {
    case 'mergeable':
      return true
    case 'conflicting':
      return false
    case 'unknown':
      return null
    default:
      return null
  }
}

function mapGithubMergeState(value: unknown): PullRequestMergeState | null {
  switch (normalizeText(value)) {
    case 'clean':
      return 'mergeable'
    case 'dirty':
      return 'conflict'
    case 'blocked':
    case 'behind':
      return 'blocked'
    case 'unstable':
      return 'unstable'
    case 'unknown':
      return 'unknown'
    default:
      return null
  }
}

function mapGitlabMergeState(status: unknown, hasConflicts: unknown): PullRequestMergeState | null {
  if (hasConflicts === true) return 'conflict'
  switch (normalizeText(status)) {
    case 'mergeable':
      return 'mergeable'
    case 'conflict':
      return 'conflict'
    case 'blocked':
    case 'not_approved':
    case 'not_open':
      return 'blocked'
    case 'checking':
    case 'unchecked':
      return 'unknown'
    case 'ci_must_pass':
    case 'discussions_not_resolved':
      return 'unstable'
    default:
      return normalizeText(status) ? 'unknown' : null
  }
}

function mapGithubChecks(value: unknown): PullRequestSnapshot['checks'] {
  if (!Array.isArray(value)) return null
  return value.map((check) => {
    const row = check && typeof check === 'object' ? (check as Record<string, unknown>) : {}
    return {
      name: stringValue(row.name) ?? 'Unnamed check',
      status: mapCheckStatus(row.status, row.conclusion),
      details_url: stringValue(row.detailsUrl),
    }
  })
}

function mapGitlabPipeline(value: unknown): PullRequestSnapshot['checks'] {
  if (!value || typeof value !== 'object') return null
  const pipeline = value as Record<string, unknown>
  return [
    {
      name: 'Pipeline',
      status: mapCheckStatus(pipeline.status, pipeline.status),
      details_url: stringValue(pipeline.web_url),
    },
  ]
}

function mapCheckStatus(status: unknown, conclusion: unknown): PullRequestCheckStatus {
  const state = normalizeText(conclusion) ?? normalizeText(status)
  if (state === 'success' || state === 'passed') return 'passed'
  if (state === 'failure' || state === 'failed' || state === 'timed_out') return 'failed'
  if (state === 'cancelled' || state === 'canceled') return 'cancelled'
  if (state === 'skipped' || state === 'neutral') return 'skipped'
  if (state === 'queued' || state === 'in_progress' || state === 'pending' || state === 'running') {
    return 'pending'
  }
  return 'unknown'
}

function mapGitlabReview(value: Record<string, unknown>): string | null {
  const approvedBy = value.approved_by
  if (Array.isArray(approvedBy) && approvedBy.length > 0) return 'approved'
  return null
}
