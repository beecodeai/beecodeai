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
export type PullRequestFailureReason =
  | 'unauthenticated'
  | 'timeout'
  | 'unavailable'
  | 'rejected'
  | 'invalid_output'
  | 'unknown'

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
    const title = requiredString(github.title, 'GitHub title')
    const state = requiredState(github.state, 'GitHub state')
    const isDraft = requiredBoolean(github.isDraft, 'GitHub isDraft')
    const head = requiredString(github.headRefName, 'GitHub headRefName')
    const headSha = requiredString(github.headRefOid, 'GitHub headRefOid')
    const base = requiredString(github.baseRefName, 'GitHub baseRefName')
    const updatedAt = requiredTimestamp(github.updatedAt, 'GitHub updatedAt')
    let behind: number | null = null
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
    const decision = githubDecision(github.mergeable, github.mergeStateStatus, state, isDraft)
    return {
      title,
      state,
      author: objectString(github.author, 'login'),
      is_draft: isDraft,
      head: { label: head, sha: headSha },
      base: { label: base },
      updated_at: updatedAt,
      mergeable: decision.mergeable,
      merge_state: decision.mergeState,
      merge_conditions: githubMergeConditions({
        github,
        state,
        isDraft,
        base,
        behind,
        mergeable: decision.mergeable,
        mergeState: decision.mergeState,
      }),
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
    const title = requiredString(gitlab.title, 'GitLab title')
    const state = requiredState(gitlab.state, 'GitLab state')
    const isDraft = requiredBoolean(gitlab.draft, 'GitLab draft')
    const sourceBranch = requiredString(gitlab.source_branch, 'GitLab source_branch')
    const sourceSha = requiredString(gitlab.sha, 'GitLab sha')
    const targetBranch = requiredString(gitlab.target_branch, 'GitLab target_branch')
    const updatedAt = requiredTimestamp(gitlab.updated_at, 'GitLab updated_at')
    const hasConflicts = requiredBoolean(gitlab.has_conflicts, 'GitLab has_conflicts')
    const decision = gitlabDecision(gitlab.detailed_merge_status, hasConflicts, state, isDraft)
    const behind = nonNegativeInteger(gitlab.diverged_commits_count)
    return {
      title,
      state,
      author: objectString(gitlab.author, 'username') ?? objectString(gitlab.author, 'name'),
      is_draft: isDraft,
      head: { label: sourceBranch, sha: sourceSha },
      base: { label: targetBranch },
      updated_at: updatedAt,
      mergeable: decision.mergeState === 'mergeable',
      merge_state: decision.mergeState,
      merge_conditions: gitlabMergeConditions({
        gitlab,
        state,
        isDraft,
        hasConflicts,
        targetBranch,
        behind,
        mergeState: decision.mergeState,
        status: decision.status,
      }),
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
    const title = requiredString(detail.title, 'Gitee title')
    const state = requiredState(detail.state, 'Gitee state')
    const isDraft = requiredBoolean(detail.draft, 'Gitee draft')
    const headLabel =
      stringValue(headValue?.label) ??
      stringValue(headValue?.ref) ??
      invalidRequiredField('Gitee head.label')
    const baseLabel =
      stringValue(baseValue?.label) ??
      stringValue(baseValue?.ref) ??
      invalidRequiredField('Gitee base.label')
    const headSha = requiredString(headValue?.sha, 'Gitee head.sha')
    const baseSha = requiredString(baseValue?.sha, 'Gitee base.sha')
    const updatedAt = requiredTimestamp(detail.updated_at, 'Gitee updated_at')
    const conflict = requiredBoolean(detail.is_conflict, 'Gitee is_conflict')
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
    const mergeState: PullRequestMergeState =
      state === 'merged' || state === 'closed'
        ? 'terminal'
        : conflict
          ? 'conflict'
          : isDraft
            ? 'blocked'
            : 'mergeable'
    return {
      title,
      state,
      author: objectString(detail.user, 'login') ?? objectString(detail.user, 'name'),
      is_draft: isDraft,
      head: { label: headLabel, sha: headSha },
      base: { label: baseLabel },
      updated_at: updatedAt,
      mergeable: mergeState === 'mergeable',
      merge_state: mergeState,
      merge_conditions: giteeMergeConditions({
        state,
        isDraft,
        conflict,
        targetBranch: baseLabel,
        behind,
      }),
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

function invalidRequiredField(field: string): never {
  throw new PullRequestCommandError(`平台返回缺少或包含无效字段：${field}`, 'invalid_output')
}

function requiredString(value: unknown, field: string): string {
  return stringValue(value) ?? invalidRequiredField(field)
}

function requiredBoolean(value: unknown, field: string): boolean {
  return booleanValue(value) ?? invalidRequiredField(field)
}

function requiredTimestamp(value: unknown, field: string): number {
  return timestampValue(value) ?? invalidRequiredField(field)
}

function requiredState(value: unknown, field: string): PullRequestSnapshot['state'] {
  return mapState(value) ?? invalidRequiredField(field)
}

function githubDecision(
  mergeableValue: unknown,
  mergeStateValue: unknown,
  state: PullRequestSnapshot['state'],
  isDraft: boolean,
): { mergeable: boolean; mergeState: PullRequestMergeState } {
  if (state === 'merged' || state === 'closed') {
    return { mergeable: false, mergeState: 'terminal' }
  }
  if (isDraft) return { mergeable: false, mergeState: 'blocked' }

  const rawMergeable = normalizeText(mergeableValue)
  const rawState = normalizeText(mergeStateValue)
  if (rawMergeable === 'conflicting' || rawState === 'dirty') {
    return { mergeable: false, mergeState: 'conflict' }
  }
  if (rawMergeable === 'unknown') return { mergeable: false, mergeState: 'checking' }
  if (rawMergeable !== 'mergeable') invalidRequiredField('GitHub mergeable')

  if (rawState === 'clean' || rawState === 'has_hooks' || rawState === 'unstable') {
    return { mergeable: true, mergeState: 'mergeable' }
  }
  if (rawState === 'blocked' || rawState === 'behind' || rawState === 'draft') {
    return { mergeable: false, mergeState: 'blocked' }
  }
  if (rawState === 'unknown') return { mergeable: false, mergeState: 'unknown' }
  invalidRequiredField('GitHub mergeStateStatus')
}

function githubMergeConditions(input: {
  github: Record<string, unknown>
  state: PullRequestSnapshot['state']
  isDraft: boolean
  base: string
  behind: number | null
  mergeable: boolean
  mergeState: PullRequestMergeState
}): PullRequestMergeCondition[] {
  if (input.state === 'merged' || input.state === 'closed') return []

  const conditions: PullRequestMergeCondition[] = []
  if (input.mergeState === 'checking') {
    conditions.push({ level: 'pending', text: '平台正在检查是否可合并' })
  } else if (input.mergeState === 'conflict') {
    conditions.push({
      level: 'blocking',
      text: '源分支与目标分支存在冲突',
      action: 'resolve_conflict',
    })
  } else if (input.isDraft) {
    conditions.push({ level: 'blocking', text: '该 PR 仍是草稿', action: 'handle' })
  } else if (input.mergeState === 'blocked') {
    const rawState = normalizeText(input.github.mergeStateStatus)
    if (rawState === 'behind' && (!input.behind || input.behind === 0)) {
      conditions.push({ level: 'blocking', text: '源分支需要更新', action: 'update' })
    } else if (rawState === 'draft') {
      conditions.push({ level: 'blocking', text: '该 PR 仍是草稿', action: 'handle' })
    } else if (rawState !== 'behind') {
      conditions.push({ level: 'blocking', text: '仓库规则阻止合并', action: 'handle' })
    }
  }

  if (input.behind !== null && input.behind > 0) {
    conditions.push({
      level: input.mergeable ? 'warning' : 'blocking',
      text: `源分支落后 ${input.base} ${input.behind} 个提交`,
      action: 'update',
    })
  }

  conditions.push(...githubCheckConditions(input.github.statusCheckRollup, input.mergeable))

  const review = normalizeText(input.github.reviewDecision)
  if (review === 'approved') {
    conditions.push({ level: 'success', text: '审查已通过' })
  } else if (review === 'changes_requested') {
    conditions.push({
      level: input.mergeable ? 'warning' : 'blocking',
      text: '审查者要求修改',
      action: 'handle',
    })
  } else if (review === 'review_required') {
    conditions.push({
      level: input.mergeable ? 'warning' : 'blocking',
      text: '尚未获得必要审批',
      action: 'handle',
    })
  }

  return sortMergeConditions(conditions)
}

function githubCheckConditions(value: unknown, mergeable: boolean): PullRequestMergeCondition[] {
  const checks = mapGithubChecks(value)
  if (!checks || checks.length === 0) return []
  const failed = checks.filter((check) => check.status === 'failed' || check.status === 'cancelled')
  if (failed.length > 0) {
    const names = failed.map((check) => check.name).join('、')
    const url = failed.length === 1 ? failed[0].details_url : null
    return [
      {
        level: mergeable ? 'warning' : 'blocking',
        text: `CI 有 ${failed.length} 项失败：${names}`,
        ...(url ? { url } : {}),
        action: 'fix_ci',
      },
    ]
  }
  const pending = checks.filter((check) => check.status === 'pending')
  if (pending.length > 0) {
    return [{ level: 'pending', text: `CI 有 ${pending.length} 项运行中` }]
  }
  const unknown = checks.filter((check) => check.status === 'unknown')
  if (unknown.length > 0) {
    return [{ level: 'warning', text: `CI 有 ${unknown.length} 项状态未知` }]
  }
  return [{ level: 'success', text: 'CI 已通过' }]
}

function gitlabDecision(
  statusValue: unknown,
  hasConflicts: boolean,
  state: PullRequestSnapshot['state'],
  isDraft: boolean,
): { mergeState: PullRequestMergeState; status: string | null } {
  const status = normalizeText(statusValue)
  if (state === 'merged' || state === 'closed') return { mergeState: 'terminal', status }
  if (hasConflicts || status === 'conflict') return { mergeState: 'conflict', status }
  if (isDraft) return { mergeState: 'blocked', status }

  switch (status) {
    case 'mergeable':
      return { mergeState: 'mergeable', status }
    case 'checking':
    case 'unchecked':
    case 'preparing':
    case 'approvals_syncing':
      return { mergeState: 'checking', status }
    case 'blocked':
    case 'not_approved':
    case 'requested_changes':
    case 'discussions_not_resolved':
    case 'security_policy_violations':
    case 'status_checks_must_pass':
    case 'ci_must_pass':
    case 'need_rebase':
    case 'not_open':
    case 'jira_association_missing':
      return { mergeState: 'blocked', status }
    default:
      return { mergeState: 'unknown', status }
  }
}

function gitlabMergeConditions(input: {
  gitlab: Record<string, unknown>
  state: PullRequestSnapshot['state']
  isDraft: boolean
  hasConflicts: boolean
  targetBranch: string
  behind: number | null
  mergeState: PullRequestMergeState
  status: string | null
}): PullRequestMergeCondition[] {
  if (input.state === 'merged' || input.state === 'closed') return []

  const conditions: PullRequestMergeCondition[] = []
  if (input.mergeState === 'checking') {
    conditions.push({ level: 'pending', text: '平台正在检查是否可合并' })
  } else if (input.hasConflicts || input.mergeState === 'conflict') {
    conditions.push({
      level: 'blocking',
      text: '源分支与目标分支存在冲突',
      action: 'resolve_conflict',
    })
  }

  if (input.isDraft) {
    conditions.push({ level: 'blocking', text: '该 MR 仍是草稿', action: 'handle' })
  } else if (input.mergeState === 'blocked') {
    conditions.push(gitlabBlockingCondition(input.status))
  } else if (input.mergeState === 'unknown') {
    conditions.push({ level: 'warning', text: '平台未能确认是否可合并' })
  }

  const pipeline = objectValue(input.gitlab.pipeline)
  if (pipeline) {
    const pipelineStatus = mapCheckStatus(pipeline.status, pipeline.status)
    const url = stringValue(pipeline.web_url)
    if (pipelineStatus === 'failed' || pipelineStatus === 'cancelled') {
      conditions.push({
        level: input.mergeState === 'mergeable' ? 'warning' : 'blocking',
        text: pipelineStatus === 'cancelled' ? 'Pipeline 已取消' : 'Pipeline 失败',
        ...(url ? { url } : {}),
        action: 'fix_ci',
      })
    } else if (pipelineStatus === 'pending') {
      conditions.push({ level: 'pending', text: 'Pipeline 正在运行', ...(url ? { url } : {}) })
    } else if (pipelineStatus === 'passed') {
      conditions.push({ level: 'success', text: 'Pipeline 已通过', ...(url ? { url } : {}) })
    } else if (pipelineStatus === 'unknown') {
      conditions.push({ level: 'warning', text: 'Pipeline 状态未知', ...(url ? { url } : {}) })
    }
  }

  if (input.behind !== null && input.behind > 0) {
    conditions.push({
      level: input.mergeState === 'mergeable' ? 'warning' : 'blocking',
      text: `源分支落后 ${input.targetBranch} ${input.behind} 个提交`,
      action: 'update',
    })
  }

  if (Array.isArray(input.gitlab.approved_by) && input.gitlab.approved_by.length > 0) {
    conditions.push({ level: 'success', text: '审查已通过' })
  }

  return sortMergeConditions(conditions)
}

function gitlabBlockingCondition(status: string | null): PullRequestMergeCondition {
  switch (status) {
    case 'not_approved':
      return { level: 'blocking', text: '尚未获得必要审批', action: 'handle' }
    case 'requested_changes':
      return { level: 'blocking', text: '审查者要求修改', action: 'handle' }
    case 'discussions_not_resolved':
      return { level: 'blocking', text: '仍有未解决的讨论', action: 'handle' }
    case 'security_policy_violations':
      return { level: 'blocking', text: '未满足安全策略', action: 'handle' }
    case 'status_checks_must_pass':
    case 'ci_must_pass':
      return { level: 'blocking', text: '必须先通过状态检查', action: 'fix_ci' }
    case 'need_rebase':
      return { level: 'blocking', text: '源分支需要变基', action: 'update' }
    case 'jira_association_missing':
      return { level: 'blocking', text: '缺少必要的 Jira 关联', action: 'handle' }
    case 'not_open':
      return { level: 'blocking', text: '该 MR 当前不可合并', action: 'handle' }
    default:
      return { level: 'blocking', text: '仓库规则阻止合并', action: 'handle' }
  }
}

function giteeMergeConditions(input: {
  state: PullRequestSnapshot['state']
  isDraft: boolean
  conflict: boolean
  targetBranch: string
  behind: number | null
}): PullRequestMergeCondition[] {
  if (input.state === 'merged' || input.state === 'closed') return []

  const conditions: PullRequestMergeCondition[] = []
  if (input.conflict) {
    conditions.push({
      level: 'blocking',
      text: '源分支与目标分支存在冲突',
      action: 'resolve_conflict',
    })
  }
  if (input.isDraft) {
    conditions.push({ level: 'blocking', text: '该 PR 仍是草稿', action: 'handle' })
  }
  if (input.behind !== null && input.behind > 0) {
    conditions.push({
      level: input.conflict || input.isDraft ? 'blocking' : 'warning',
      text: `源分支落后 ${input.targetBranch} ${input.behind} 个提交`,
      action: 'update',
    })
  }
  conditions.push({ level: 'warning', text: '平台未提供审批和 CI 信息' })
  return sortMergeConditions(conditions)
}

function sortMergeConditions(conditions: PullRequestMergeCondition[]): PullRequestMergeCondition[] {
  const weight: Record<PullRequestConditionLevel, number> = {
    blocking: 0,
    warning: 1,
    pending: 2,
    success: 3,
  }
  return conditions.sort((left, right) => weight[left.level] - weight[right.level])
}

function mapState(value: unknown): PullRequestSnapshot['state'] | null {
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

function mapGithubChecks(value: unknown): Array<{
  name: string
  status: PullRequestCheckStatus
  details_url: string | null
}> | null {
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
