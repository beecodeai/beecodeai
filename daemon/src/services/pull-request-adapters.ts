import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { ResolvedPullRequestUrl } from './pull-request-links'
import { resolvePullRequestUrl } from './pull-request-links'

const execFileAsync = promisify(execFile)
const CLI_TIMEOUT_MS = 15_000
const OUTPUT_LIMIT = 2_000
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

export type PullRequestCheckStatus =
  | 'pending'
  | 'passed'
  | 'failed'
  | 'cancelled'
  | 'skipped'
  | 'unknown'

export type PullRequestMergeState = 'mergeable' | 'blocked' | 'conflict' | 'unstable' | 'unknown'
export type PullRequestFailureReason =
  | 'unauthenticated'
  | 'timeout'
  | 'unavailable'
  | 'rejected'
  | 'invalid_output'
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
  merge_state: PullRequestMergeState | null
  behind: number | null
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
  binary: string,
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
  resolveBinary: (tool: PullRequestCliTool) => string | null
}

export async function runPullRequestCommand(
  binary: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv },
): Promise<PullRequestCommandResult> {
  try {
    const result = await execFileAsync(binary, args, {
      timeout: CLI_TIMEOUT_MS,
      windowsHide: true,
      env: options?.env,
      maxBuffer: 1_000_000,
    })
    return {
      succeeded: true,
      exit_code: 0,
      raw_stdout: normalizeRawOutput(result.stdout),
      stdout: normalizeOutput(result.stdout),
      stderr: normalizeOutput(result.stderr),
      diagnostic: null,
    }
  } catch (error) {
    const failure = error as Error & {
      code?: string | number
      stdout?: string
      stderr?: string
      killed?: boolean
    }
    const stdout = normalizeOutput(failure.stdout)
    const stderr = normalizeOutput(failure.stderr)
    const exitCode = typeof failure.code === 'number' ? failure.code : null
    const diagnostic =
      stderr || stdout || (failure.killed ? '平台 CLI 执行超时' : normalizeOutput(failure.message))
    return {
      succeeded: false,
      exit_code: exitCode,
      stdout,
      stderr,
      diagnostic: diagnostic || '平台 CLI 执行失败',
      failure_reason: classifyFailure(diagnostic, failure.killed),
    }
  }
}

export class PullRequestAdapterRegistry {
  private readonly adapters: Map<ResolvedPullRequestUrl['platform'], PullRequestPlatformAdapter>

  constructor(adapters: PullRequestPlatformAdapter[]) {
    this.adapters = new Map(adapters.map((adapter) => [adapter.platform, adapter]))
  }

  resolve(url: string): ResolvedPullRequestAdapter | null {
    const ref = resolvePullRequestUrl(url)
    if (!ref) return null
    const adapter = this.adapters.get(ref.platform)
    return adapter ? { ref, adapter } : null
  }
}

export function createPullRequestAdapterRegistry(
  dependencies: PullRequestAdapterDependencies,
): PullRequestAdapterRegistry {
  return new PullRequestAdapterRegistry([
    new GithubPullRequestAdapter(dependencies),
    new GitlabPullRequestAdapter(dependencies),
    new GiteePullRequestAdapter(dependencies),
  ])
}

class GithubPullRequestAdapter implements PullRequestPlatformAdapter {
  readonly platform = 'github' as const

  constructor(private readonly dependencies: PullRequestAdapterDependencies) {}

  async view(ref: ResolvedPullRequestUrl): Promise<PullRequestSnapshot> {
    const binary = this.requireBinary('gh')
    const viewResult = await this.dependencies.command(binary, [
      'pr',
      'view',
      ref.canonical_url,
      '--json',
      GITHUB_VIEW_FIELDS,
    ])
    const github = parseCommandJson(viewResult)
    const head = stringValue(github.headRefName)
    const base = stringValue(github.baseRefName)
    let behind: number | null = null
    if (head && base) {
      try {
        const comparison = parseCommandJson(
          await this.dependencies.command(binary, [
            'api',
            `repos/${ref.repository_path}/compare/${base}...${head}`,
          ]),
        )
        behind = nonNegativeInteger(comparison.behind_by)
      } catch {
        // Divergence is optional; the primary PR snapshot remains usable.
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

  async merge(ref: ResolvedPullRequestUrl): Promise<PullRequestCommandResult> {
    const binary = this.requireBinary('gh')
    return this.dependencies.command(binary, ['pr', 'merge', ref.canonical_url, '--merge'])
  }

  private requireBinary(tool: PullRequestCliTool): string {
    const binary = this.dependencies.resolveBinary(tool)
    if (!binary) throw new PullRequestCliUnavailableError(this.platform)
    return binary
  }
}

class GitlabPullRequestAdapter implements PullRequestPlatformAdapter {
  readonly platform = 'gitlab' as const

  constructor(private readonly dependencies: PullRequestAdapterDependencies) {}

  async view(ref: ResolvedPullRequestUrl): Promise<PullRequestSnapshot> {
    const binary = this.requireBinary('glab')
    const gitlab = parseCommandJson(
      await this.dependencies.command(
        binary,
        ['mr', 'view', String(ref.number), '--repo', ref.repository_path, '--output', 'json'],
        { env: { ...process.env, GITLAB_HOST: ref.host, NO_COLOR: '1' } },
      ),
    )
    const mergeState = mapGitlabMergeState(gitlab.detailed_merge_status, gitlab.has_conflicts)
    const sourceBranch = stringValue(gitlab.source_branch)
    const targetBranch = stringValue(gitlab.target_branch)
    return {
      title: stringValue(gitlab.title),
      state: mapState(gitlab.state),
      author: objectString(gitlab.author, 'username') ?? objectString(gitlab.author, 'name'),
      is_draft: booleanValue(gitlab.draft),
      head: sourceBranch ? { label: sourceBranch, sha: stringValue(gitlab.sha) } : null,
      base: targetBranch ? { label: targetBranch } : null,
      updated_at: timestampValue(gitlab.updated_at),
      checks: mapGitlabPipeline(gitlab.pipeline),
      review_decision: mapGitlabReview(gitlab),
      mergeable: mergeState === 'mergeable' ? true : mergeState === 'unknown' ? null : false,
      merge_state: mergeState,
      behind: nonNegativeInteger(gitlab.diverged_commits_count),
    }
  }

  async merge(ref: ResolvedPullRequestUrl): Promise<PullRequestCommandResult> {
    const binary = this.requireBinary('glab')
    return this.dependencies.command(
      binary,
      [
        'mr',
        'merge',
        String(ref.number),
        '--repo',
        ref.repository_path,
        '--yes',
        '--auto-merge=false',
      ],
      { env: { ...process.env, GITLAB_HOST: ref.host, NO_COLOR: '1' } },
    )
  }

  private requireBinary(tool: PullRequestCliTool): string {
    const binary = this.dependencies.resolveBinary(tool)
    if (!binary) throw new PullRequestCliUnavailableError(this.platform)
    return binary
  }
}

class GiteePullRequestAdapter implements PullRequestPlatformAdapter {
  readonly platform = 'gitee' as const

  constructor(private readonly dependencies: PullRequestAdapterDependencies) {}

  async view(ref: ResolvedPullRequestUrl): Promise<PullRequestSnapshot> {
    const binary = this.requireBinary()
    const identity = giteeIdentity(ref)
    const detail = parseGiteeCommandJson(
      await this.dependencies.command(
        binary,
        mcporterArgs('gitee.get_pull_detail', { ...identity, number: ref.number }),
      ),
    )
    const headValue = objectValue(detail.head)
    const baseValue = objectValue(detail.base)
    const headLabel = stringValue(headValue?.label) ?? stringValue(headValue?.ref)
    const baseLabel = stringValue(baseValue?.label) ?? stringValue(baseValue?.ref)
    const headSha = stringValue(headValue?.sha)
    const baseSha = stringValue(baseValue?.sha)
    const conflict = booleanValue(detail.is_conflict)
    let behind: number | null = null
    if (headSha && baseSha) {
      try {
        const comparison = parseGiteeCommandJson(
          await this.dependencies.command(
            binary,
            mcporterArgs('gitee.compare_branches_tags', {
              ...identity,
              base: headSha,
              head: baseSha,
            }),
          ),
        )
        if (comparison.truncated === false && Array.isArray(comparison.commits)) {
          behind = comparison.commits.length
        }
      } catch {
        // Divergence is optional; the primary PR snapshot remains usable.
      }
    }
    return {
      title: stringValue(detail.title),
      state: mapState(detail.state),
      author: objectString(detail.user, 'login') ?? objectString(detail.user, 'name'),
      is_draft: booleanValue(detail.draft),
      head: headLabel ? { label: headLabel, sha: headSha } : null,
      base: baseLabel ? { label: baseLabel } : null,
      updated_at: timestampValue(detail.updated_at),
      checks: null,
      review_decision: null,
      mergeable: conflict === null ? null : !conflict,
      merge_state: conflict === null ? null : conflict ? 'conflict' : 'mergeable',
      behind,
    }
  }

  async merge(ref: ResolvedPullRequestUrl): Promise<PullRequestCommandResult> {
    const result = await this.dependencies.command(
      this.requireBinary(),
      mcporterArgs('gitee.merge_pull', {
        ...giteeIdentity(ref),
        number: ref.number,
        merge_method: 'merge',
        prune_source_branch: false,
        close_related_issue: false,
      }),
    )
    if (!result.succeeded) return result
    try {
      const parsed = JSON.parse(result.raw_stdout ?? result.stdout) as unknown
      const envelope = objectValue(parsed)
      const error = stringValue(envelope?.error)
      return error
        ? {
            ...result,
            succeeded: false,
            diagnostic: error,
            failure_reason: classifyFailure(error, false),
          }
        : result
    } catch {
      return {
        ...result,
        succeeded: false,
        diagnostic: '平台 CLI 返回了非法 JSON',
        failure_reason: 'invalid_output',
      }
    }
  }

  private requireBinary(): string {
    const binary = this.dependencies.resolveBinary('mcporter')
    if (!binary) throw new PullRequestCliUnavailableError(this.platform)
    return binary
  }
}

function normalizeOutput(value: unknown): string {
  return normalizeRawOutput(value).slice(0, OUTPUT_LIMIT)
}

function normalizeRawOutput(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(
      // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI CSI prefix is ESC.
      /\x1B(?:[@-_][0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\x1B\\))/g,
      '',
    )
    .trim()
}

function parseCommandJson(result: PullRequestCommandResult): Record<string, unknown> {
  if (!result.succeeded) {
    throw new PullRequestCommandError(
      result.diagnostic ?? '平台 CLI 执行失败',
      result.failure_reason ?? 'unknown',
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(result.raw_stdout ?? result.stdout)
  } catch {
    throw new PullRequestCommandError('平台 CLI 返回了非法 JSON', 'invalid_output')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PullRequestCommandError('平台 CLI 返回了非对象 JSON', 'invalid_output')
  }
  return parsed as Record<string, unknown>
}

function classifyFailure(
  diagnostic: string,
  killed: boolean | undefined,
): PullRequestFailureReason {
  if (killed || /timed?\s*out|超时/i.test(diagnostic)) return 'timeout'
  if (
    /auth|login|credential|token|unauthorized|forbidden|401|403|未认证|未登录/i.test(diagnostic)
  ) {
    return 'unauthenticated'
  }
  if (
    /network|connection|unreachable|unavailable|dns|econn|502|503|504|网络|不可达/i.test(diagnostic)
  ) {
    return 'unavailable'
  }
  return diagnostic ? 'rejected' : 'unknown'
}

function parseGiteeCommandJson(result: PullRequestCommandResult): Record<string, unknown> {
  const parsed = parseCommandJson(result)
  const error = stringValue(parsed.error)
  if (error) throw new PullRequestCommandError(error, classifyFailure(error, false))
  return parsed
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

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function giteeIdentity(ref: ResolvedPullRequestUrl): { owner: string; repo: string } {
  const [owner, repo] = ref.repository_path.split('/')
  if (!owner || !repo) {
    throw new PullRequestCommandError('无效的 Gitee 仓库路径', 'invalid_output')
  }
  return { owner, repo }
}

function mcporterArgs(tool: string, args: Record<string, unknown>): string[] {
  return ['call', tool, '--args', JSON.stringify(args), '--output', 'json']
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
  return Array.isArray(approvedBy) && approvedBy.length > 0 ? 'approved' : null
}
