import type {
  PullRequestAdapterDependencies,
  PullRequestCliTool,
  PullRequestCommandResult,
  PullRequestMergeCondition,
  PullRequestMergeState,
  PullRequestPlatformAdapter,
  PullRequestSnapshot,
} from './pull-request-adapter-types'
import {
  invalidRequiredField,
  mapCheckStatus,
  nonNegativeInteger,
  normalizeText,
  objectString,
  objectValue,
  parseCommandJson,
  parseCommandJsonArray,
  requiredBoolean,
  requiredNonNegativeIntegerString,
  requiredState,
  requiredString,
  requiredTimestamp,
  sortMergeConditions,
  stringValue,
} from './pull-request-adapter-utils'
import type { ResolvedPullRequestUrl } from './pull-request-links'

export class GitlabPullRequestAdapter implements PullRequestPlatformAdapter {
  readonly platform = 'gitlab' as const
  constructor(private readonly dependencies: PullRequestAdapterDependencies) {}

  async view(ref: ResolvedPullRequestUrl): Promise<PullRequestSnapshot> {
    const binary = this.requireBinary()
    const gitlab = parseCommandJson(
      await this.dependencies.command(
        binary,
        ['mr', 'view', String(ref.number), '--repo', ref.repositoryPath, '--output', 'json'],
        { env: { ...process.env, GITLAB_HOST: ref.host, NO_COLOR: '1' } },
      ),
    )
    const title = requiredString(gitlab.title, 'GitLab title')
    const state = requiredState(gitlab.state, 'GitLab state')
    const isDraft = requiredBoolean(gitlab.draft, 'GitLab draft')
    const sourceBranch = requiredString(gitlab.source_branch, 'GitLab source_branch')
    const sourceSha = requiredString(gitlab.sha, 'GitLab sha')
    const targetBranch = requiredString(gitlab.target_branch, 'GitLab target_branch')
    // `glab mr view --output json` exposes the GitLab REST field as
    // `updated_at` (snake_case). Keep accepting the historical camelCase
    // spelling so older wrappers/fixtures remain compatible.
    const updatedAt = requiredTimestamp(gitlab.updated_at ?? gitlab.updatedAt, 'GitLab updatedAt')
    const hasConflicts = requiredBoolean(gitlab.has_conflicts, 'GitLab has_conflicts')
    const decision = gitlabDecision(gitlab.detailed_merge_status, hasConflicts, state, isDraft)
    const behind = nonNegativeInteger(gitlab.diverged_commits_count)
    return {
      title,
      state,
      author: objectString(gitlab.author, 'username') ?? objectString(gitlab.author, 'name'),
      isDraft: isDraft,
      head: { label: sourceBranch, sha: sourceSha },
      base: { label: targetBranch },
      updatedAt: updatedAt,
      mergeable: decision.mergeState === 'mergeable',
      mergeState: decision.mergeState,
      mergeConditions: gitlabMergeConditions({
        gitlab,
        state,
        isDraft,
        hasConflicts,
        targetBranch,
        behind,
        mergeState: decision.mergeState,
        status: decision.status,
      }),
      changeSummary: await this.changeSummary(binary, ref, gitlab),
    }
  }

  async merge(ref: ResolvedPullRequestUrl): Promise<PullRequestCommandResult> {
    return this.dependencies.command(
      this.requireBinary(),
      [
        'mr',
        'merge',
        String(ref.number),
        '--repo',
        ref.repositoryPath,
        '--yes',
        '--auto-merge=false',
      ],
      { env: { ...process.env, GITLAB_HOST: ref.host, NO_COLOR: '1' } },
    )
  }

  private requireBinary(): PullRequestCliTool {
    return 'glab'
  }

  private async changeSummary(
    binary: PullRequestCliTool,
    ref: ResolvedPullRequestUrl,
    gitlab: Record<string, unknown>,
  ): Promise<PullRequestSnapshot['changeSummary']> {
    const project = encodeURIComponent(ref.repositoryPath)
    const options = { env: { ...process.env, GITLAB_HOST: ref.host, NO_COLOR: '1' } }
    const commits = await this.paginatedRows(
      binary,
      `projects/${project}/merge_requests/${ref.number}/commits`,
      options,
    )
    const diffs = await this.paginatedRows(
      binary,
      `projects/${project}/merge_requests/${ref.number}/diffs`,
      options,
    )
    const diffSummary = summarizeGitlabDiffs(diffs)
    return {
      commitCount: commits.length,
      changedFileCount: requiredNonNegativeIntegerString(
        gitlab.changes_count,
        'GitLab changes_count',
      ),
      deletedFileCount: diffSummary.deletedFileCount,
      addedLineCount: diffSummary.addedLineCount,
      deletedLineCount: diffSummary.deletedLineCount,
    }
  }

  private async paginatedRows(
    binary: PullRequestCliTool,
    endpoint: string,
    options: { env: NodeJS.ProcessEnv },
  ): Promise<unknown[]> {
    const rows: unknown[] = []
    for (let page = 1; ; page += 1) {
      const current = parseCommandJsonArray(
        await this.dependencies.command(
          binary,
          ['api', `${endpoint}?per_page=100&page=${page}`],
          options,
        ),
      )
      rows.push(...current)
      if (current.length < 100) return rows
    }
  }
}

function summarizeGitlabDiffs(diffs: unknown[]): {
  deletedFileCount: number
  addedLineCount: number
  deletedLineCount: number
} {
  let deletedFileCount = 0
  let addedLineCount = 0
  let deletedLineCount = 0
  for (const entry of diffs) {
    const diff = objectValue(entry)
    if (!diff) return invalidRequiredField('GitLab diff', entry)
    if (diff.collapsed === true || diff.too_large === true)
      return invalidRequiredField('GitLab complete diff', diff)
    if (diff.deleted_file === true) deletedFileCount += 1
    const text = requiredString(diff.diff, 'GitLab diff.diff')
    for (const line of text.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) addedLineCount += 1
      if (line.startsWith('-') && !line.startsWith('---')) deletedLineCount += 1
    }
  }
  return { deletedFileCount, addedLineCount, deletedLineCount }
}

function gitlabDecision(
  statusValue: unknown,
  hasConflicts: boolean,
  state: PullRequestSnapshot['state'],
  isDraft: boolean,
): { mergeState: PullRequestMergeState; status: string | null } {
  const status = stringValue(statusValue)
  const normalized = normalizeText(statusValue)
  if (state !== 'open') return { mergeState: 'terminal', status }
  if (hasConflicts || normalized === 'conflict') return { mergeState: 'conflict', status }
  if (isDraft) return { mergeState: 'blocked', status }
  switch (normalized) {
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
  if (input.state !== 'open') return []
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
    conditions.push({
      level: 'warning',
      text: input.status ? `平台返回未识别的合并状态：${input.status}` : '平台未提供合并状态',
    })
  }

  addPipelineCondition(conditions, input.gitlab.pipeline, input.mergeState)
  if (input.behind !== null && input.behind > 0) {
    conditions.push({
      level: input.mergeState === 'mergeable' ? 'warning' : 'blocking',
      text: `源分支落后 ${input.targetBranch} ${input.behind} 个提交`,
      action: 'update',
    })
  }
  if (
    input.mergeState === 'mergeable' &&
    Array.isArray(input.gitlab.approved_by) &&
    input.gitlab.approved_by.length > 0
  ) {
    conditions.push({ level: 'success', text: '审查已通过' })
  }
  return sortMergeConditions(conditions)
}

function addPipelineCondition(
  conditions: PullRequestMergeCondition[],
  value: unknown,
  mergeState: PullRequestMergeState,
): void {
  const pipeline = objectValue(value)
  if (!pipeline) return
  const status = mapCheckStatus(pipeline.status, pipeline.status)
  const url = stringValue(pipeline.web_url)
  if (status === 'failed' || status === 'cancelled') {
    conditions.push({
      level: mergeState === 'mergeable' ? 'warning' : 'blocking',
      text: status === 'cancelled' ? 'Pipeline 已取消' : 'Pipeline 失败',
      ...(url ? { url } : {}),
      action: 'fix_ci',
    })
  } else if (status === 'pending') {
    conditions.push({ level: 'pending', text: 'Pipeline 正在运行', ...(url ? { url } : {}) })
  } else if (status === 'passed') {
    conditions.push({ level: 'success', text: 'Pipeline 已通过', ...(url ? { url } : {}) })
  } else if (status === 'unknown') {
    conditions.push({ level: 'warning', text: 'Pipeline 状态未知', ...(url ? { url } : {}) })
  }
}

function gitlabBlockingCondition(status: string | null): PullRequestMergeCondition {
  switch (normalizeText(status)) {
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
