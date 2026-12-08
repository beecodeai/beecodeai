import type {
  PullRequestAdapterDependencies,
  PullRequestCliTool,
  PullRequestCommandResult,
  PullRequestCreateInput,
  PullRequestListFilter,
  PullRequestListInput,
  PullRequestListItem,
  PullRequestListResult,
  PullRequestListState,
  PullRequestMergeCondition,
  PullRequestMergeState,
  PullRequestPlatformAdapter,
  PullRequestSnapshot,
  PullRequestStatus,
  PullRequestUpdateInput,
  ResolvedPullRequestUrl,
} from './pull-request-adapter-types'
import {
  assertListFiltersSupported,
  extractCreatedPullRequestUrl,
  invalidRequiredField,
  mapCheckStatus,
  nonNegativeInteger,
  normalizeListInstant,
  normalizeText,
  objectString,
  objectValue,
  parseCommandJson,
  parseCommandJsonArray,
  requiredBoolean,
  requiredNonNegativeInteger,
  requiredPositiveInteger,
  requiredState,
  requiredString,
  requiredTimestamp,
  settleTransient,
  sortMergeConditions,
  stringValue,
  unavailableChangeSummary,
} from './pull-request-adapter-utils'

const CHANGE_SUMMARY_QUERY = `
query($fullPath: ID!, $iid: String!) {
  project(fullPath: $fullPath) {
    mergeRequest(iid: $iid) {
      commitCount
      diffStatsSummary {
        additions
        deletions
        fileCount
      }
    }
  }
}`

interface GitlabView {
  raw: Record<string, unknown>
  title: string
  body: string | null
  state: PullRequestSnapshot['state']
  isDraft: boolean
  hasConflicts: boolean
  sourceBranch: string
  sourceSha: string
  targetBranch: string
  updatedAt: number
  behind: number | null
  decision: { mergeState: PullRequestMergeState; status: string | null }
}

function parseGitlabView(raw: Record<string, unknown>): GitlabView {
  const state = requiredState(raw.state, 'GitLab state')
  const isDraft = requiredBoolean(raw.draft, 'GitLab draft')
  const hasConflicts = requiredBoolean(raw.has_conflicts, 'GitLab has_conflicts')
  return {
    raw,
    title: requiredString(raw.title, 'GitLab title'),
    body: typeof raw.description === 'string' ? raw.description : null,
    state,
    isDraft,
    hasConflicts,
    sourceBranch: requiredString(raw.source_branch, 'GitLab source_branch'),
    sourceSha: requiredString(raw.sha, 'GitLab sha'),
    targetBranch: requiredString(raw.target_branch, 'GitLab target_branch'),
    updatedAt: requiredTimestamp(raw.updated_at, 'GitLab updated_at'),
    behind: nonNegativeInteger(raw.diverged_commits_count),
    decision: gitlabDecision(raw.detailed_merge_status, hasConflicts, state, isDraft),
  }
}

export class GitlabPullRequestAdapter implements PullRequestPlatformAdapter {
  readonly platform = 'gitlab' as const
  readonly supportedListFilters: ReadonlySet<PullRequestListFilter> = new Set([
    'state',
    'author',
    'base',
    'label',
    'createdAfter',
    'createdBefore',
  ])
  readonly supportedListStates: ReadonlySet<PullRequestListState> = new Set([
    'open',
    'closed',
    'merged',
    'all',
  ])
  constructor(private readonly dependencies: PullRequestAdapterDependencies) {}

  async view(ref: ResolvedPullRequestUrl): Promise<PullRequestSnapshot> {
    const binary = this.requireBinary()
    const options = { env: { GITLAB_HOST: ref.host, NO_COLOR: '1' } }
    const changeSummary = this.changeSummary(binary, ref, options)
    const gitlab = await settleTransient({
      initial: await this.readView(binary, ref, options),
      isPending: (value) => value.decision.mergeState === 'checking',
      read: () => this.readView(binary, ref, options),
    })
    const { title, body, state, isDraft, hasConflicts, sourceBranch, sourceSha, targetBranch } =
      gitlab
    const childPipelines = await this.childPipelines(binary, ref, gitlab.raw.pipeline, options)
    return {
      title,
      body,
      state,
      author:
        objectString(gitlab.raw.author, 'username') ?? objectString(gitlab.raw.author, 'name'),
      isDraft: isDraft,
      head: { label: sourceBranch, sha: sourceSha },
      base: { label: targetBranch },
      updatedAt: gitlab.updatedAt,
      mergeable: gitlab.decision.mergeState === 'mergeable',
      mergeState: gitlab.decision.mergeState,
      mergeConditions: gitlabMergeConditions({
        gitlab: gitlab.raw,
        state,
        isDraft,
        hasConflicts,
        targetBranch,
        behind: gitlab.behind,
        mergeState: gitlab.decision.mergeState,
        status: gitlab.decision.status,
        childPipelines,
      }),
      changeSummary: await changeSummary,
    }
  }

  private async readView(
    binary: PullRequestCliTool,
    ref: ResolvedPullRequestUrl,
    options: { env: NodeJS.ProcessEnv },
  ): Promise<GitlabView> {
    return parseGitlabView(
      parseCommandJson(
        await this.dependencies.command(
          binary,
          ['mr', 'view', String(ref.number), '--repo', ref.repositoryPath, '--output', 'json'],
          options,
        ),
      ),
    )
  }

  /** Lightweight lifecycle facts for the merge path: the mr view call alone, no summary. */
  async status(ref: ResolvedPullRequestUrl): Promise<PullRequestStatus> {
    const gitlab = parseCommandJson(
      await this.dependencies.command(
        this.requireBinary(),
        ['mr', 'view', String(ref.number), '--repo', ref.repositoryPath, '--output', 'json'],
        { env: { GITLAB_HOST: ref.host, NO_COLOR: '1' } },
      ),
    )
    return {
      state: requiredState(gitlab.state, 'GitLab state'),
      base: { label: requiredString(gitlab.target_branch, 'GitLab target_branch') },
    }
  }

  async merge(ref: ResolvedPullRequestUrl): Promise<PullRequestCommandResult> {
    // 合并方式跟随项目设置：不传 --squash，避免覆盖项目的合并方式；项目开启
    // fast-forward 时也不会额外产生合并提交。源分支合并后删除。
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
        '--remove-source-branch',
      ],
      { env: { GITLAB_HOST: ref.host, NO_COLOR: '1' } },
    )
  }

  async close(ref: ResolvedPullRequestUrl): Promise<PullRequestCommandResult> {
    return this.dependencies.command(
      this.requireBinary(),
      ['mr', 'close', String(ref.number), '--repo', ref.repositoryPath],
      { env: { GITLAB_HOST: ref.host, NO_COLOR: '1' } },
    )
  }

  async update(
    ref: ResolvedPullRequestUrl,
    input: PullRequestUpdateInput,
  ): Promise<PullRequestCommandResult> {
    const args = ['mr', 'update', String(ref.number), '--repo', ref.repositoryPath, '--yes']
    if (input.title !== undefined) args.push('--title', input.title)
    if (input.body !== undefined) args.push('--description', input.body)
    return this.dependencies.command(this.requireBinary(), args, {
      env: { GITLAB_HOST: ref.host, NO_COLOR: '1' },
    })
  }

  async create(input: PullRequestCreateInput): Promise<{ canonicalUrl: string }> {
    const args = [
      'mr',
      'create',
      '--repo',
      input.repositoryPath,
      '--title',
      input.title,
      '--description',
      input.body ?? '',
      '--target-branch',
      input.base,
      '--source-branch',
      input.head,
      '--yes',
    ]
    if (input.draft) args.push('--draft')
    const result = await this.dependencies.command(this.requireBinary(), args, {
      env: { GITLAB_HOST: input.host, NO_COLOR: '1' },
    })
    return { canonicalUrl: extractCreatedPullRequestUrl(result, 'gitlab') }
  }

  async list(input: PullRequestListInput): Promise<PullRequestListResult> {
    assertListFiltersSupported(this, input)
    const args = [
      'mr',
      'list',
      '--repo',
      input.repositoryPath,
      '--output',
      'json',
      '--per-page',
      String(input.limit),
    ]
    if (input.state === 'closed') args.push('--closed')
    else if (input.state === 'merged') args.push('--merged')
    else if (input.state === 'all') args.push('--all')
    if (input.author !== undefined) args.push('--author', input.author)
    if (input.base !== undefined) args.push('--target-branch', input.base)
    for (const label of input.labels ?? []) args.push('--label', label)
    // glab parses these as RFC 3339 timestamps; a bare date would be rejected.
    if (input.createdAfter !== undefined)
      args.push('--created-after', normalizeListInstant(input.createdAfter))
    if (input.createdBefore !== undefined)
      args.push('--created-before', normalizeListInstant(input.createdBefore))
    const result = await this.dependencies.command(this.requireBinary(), args, {
      env: { GITLAB_HOST: input.host, NO_COLOR: '1' },
    })
    const items = parseCommandJsonArray(result).map(gitlabListItem)
    return { items, hasMore: items.length >= input.limit }
  }

  private requireBinary(): PullRequestCliTool {
    return 'glab'
  }

  private async childPipelines(
    binary: PullRequestCliTool,
    ref: ResolvedPullRequestUrl,
    pipelineValue: unknown,
    options: { env: NodeJS.ProcessEnv },
  ): Promise<ChildPipelineResult> {
    const pipeline = objectValue(pipelineValue)
    const pipelineId = nonNegativeInteger(pipeline?.id)
    if (pipelineId === null) return { status: 'absent', items: [] }
    try {
      const project = encodeURIComponent(ref.repositoryPath)
      const result = await this.dependencies.command(
        binary,
        ['api', `projects/${project}/pipelines/${pipelineId}/bridges?per_page=100&page=1`],
        options,
      )
      const items = parseCommandJsonArray(result)
      return { status: 'available', items, truncated: items.length >= 100 }
    } catch (error) {
      return {
        status: 'unavailable',
        reason: error instanceof Error ? error.message : String(error),
        items: [],
      }
    }
  }

  /**
   * GitLab REST `diffs` 按文件分页，服务端会折叠大 patch，不会整份返回：
   * `diff_max_patch_bytes` 是单个文件 patch 上限（默认 200KB），接口以 expanded=false 取数，
   * 单文件达到其 10%（默认约 20KB）即折叠为空正文；实测 493 文件的 MR 中 420 条 diff 为空，
   * 最大单文件 20343B，非空 patch 合计 218719B（已超过 200KB，可见不是整份 MR 封顶）。
   * 因此默认设置下 per_page=20 的单页约几十 KB～400KB，小于 1MB stdout 上限；
   * 该上限随 diff_max_patch_bytes 放大，调到最大 500KB 时单页可达约 1MB。
   */
  private async changeSummary(
    binary: PullRequestCliTool,
    ref: ResolvedPullRequestUrl,
    options: { env: NodeJS.ProcessEnv },
  ): Promise<PullRequestSnapshot['changeSummary']> {
    try {
      const project = encodeURIComponent(ref.repositoryPath)
      const [graphql, diffs] = await Promise.all([
        this.dependencies
          .command(
            binary,
            [
              'api',
              'graphql',
              '-f',
              `query=${CHANGE_SUMMARY_QUERY}`,
              '-f',
              `fullPath=${ref.repositoryPath}`,
              '-f',
              `iid=${ref.number}`,
            ],
            options,
          )
          .then(parseCommandJson),
        this.dependencies
          .command(
            binary,
            ['api', `projects/${project}/merge_requests/${ref.number}/diffs?per_page=20&page=1`],
            options,
          )
          .then(parseCommandJsonArray),
      ])
      const data = objectValue(graphql.data)
      const projectData = objectValue(data?.project)
      const mergeRequest = objectValue(projectData?.mergeRequest)
      const stats = objectValue(mergeRequest?.diffStatsSummary)
      if (!mergeRequest) invalidRequiredField('GitLab GraphQL mergeRequest', mergeRequest)
      if (!stats) invalidRequiredField('GitLab GraphQL diffStatsSummary', stats)
      const changedFileCount = requiredNonNegativeInteger(
        stats.fileCount,
        'GitLab GraphQL diffStatsSummary.fileCount',
      )
      if (diffs.length > changedFileCount)
        invalidRequiredField('GitLab first page diff count', diffs.length)
      let deletedFileCount = 0
      for (const entry of diffs) {
        const diff = objectValue(entry)
        if (!diff) invalidRequiredField('GitLab diff', entry)
        if (typeof diff.deleted_file !== 'boolean')
          invalidRequiredField('GitLab diff.deleted_file', diff.deleted_file)
        if (diff.deleted_file) deletedFileCount += 1
      }
      return {
        status: 'available',
        commitCount: requiredNonNegativeInteger(
          mergeRequest.commitCount,
          'GitLab GraphQL commitCount',
        ),
        changedFileCount,
        deletedFileCount,
        addedLineCount: requiredNonNegativeInteger(
          stats.additions,
          'GitLab GraphQL diffStatsSummary.additions',
        ),
        deletedLineCount: requiredNonNegativeInteger(
          stats.deletions,
          'GitLab GraphQL diffStatsSummary.deletions',
        ),
        lowerBoundFields: changedFileCount > diffs.length ? ['deletedFileCount'] : [],
      }
    } catch (error) {
      return unavailableChangeSummary('GitLab', error)
    }
  }
}

/** GitLab reports `locked` for some merge requests; it is still open, not terminal. */
function gitlabListState(value: unknown): PullRequestListItem['state'] {
  const state = normalizeText(value)
  if (state === 'opened' || state === 'open' || state === 'locked') return 'open'
  if (state === 'closed') return 'closed'
  if (state === 'merged') return 'merged'
  return invalidRequiredField('GitLab state', value)
}

function gitlabListItem(entry: unknown): PullRequestListItem {
  const row = objectValue(entry) ?? invalidRequiredField('GitLab list item', entry)
  return {
    number: requiredPositiveInteger(row.iid, 'GitLab iid'),
    canonicalUrl: requiredString(row.web_url, 'GitLab web_url'),
    title: requiredString(row.title, 'GitLab title'),
    state: gitlabListState(row.state),
    isDraft: requiredBoolean(row.draft, 'GitLab draft'),
    author: objectString(row.author, 'username') ?? objectString(row.author, 'name'),
    headLabel: requiredString(row.source_branch, 'GitLab source_branch'),
    baseLabel: requiredString(row.target_branch, 'GitLab target_branch'),
    updatedAt: requiredTimestamp(row.updated_at, 'GitLab updated_at'),
  }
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
  childPipelines: ChildPipelineResult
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
    conditions.push({ level: 'blocking', text: '该变更仍是草稿', action: 'handle' })
  } else if (input.mergeState === 'blocked') {
    conditions.push(gitlabBlockingCondition(input.status))
  } else if (input.mergeState === 'unknown') {
    conditions.push({
      level: 'warning',
      text: input.status ? `平台返回未识别的合并状态：${input.status}` : '平台未提供合并状态',
    })
  }

  addPipelineCondition(conditions, input.gitlab.pipeline, input.mergeState)
  addChildPipelineConditions(conditions, input.childPipelines, input.gitlab.sha, input.mergeState)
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

type ChildPipelineResult =
  | { status: 'absent'; items: unknown[] }
  | { status: 'available'; items: unknown[]; truncated?: boolean }
  | { status: 'unavailable'; items: unknown[]; reason: string }

function addChildPipelineConditions(
  conditions: PullRequestMergeCondition[],
  result: ChildPipelineResult,
  sourceSha: unknown,
  mergeState: PullRequestMergeState,
): void {
  if (result.status === 'unavailable') {
    conditions.push({ level: 'warning', text: '子流水线状态暂不可用' })
    return
  }
  if (result.status !== 'available') return
  for (const entry of result.items) {
    const bridge = objectValue(entry)
    const child = objectValue(bridge?.downstream_pipeline)
    if (!bridge || !child) continue
    const name = stringValue(bridge.name) ?? 'child pipeline'
    const status = mapCheckStatus(child.status, child.status)
    const url = stringValue(child.web_url)
    const optional = bridge.allow_failure === true
    const sha = stringValue(child.sha)
    const stale = sha !== null && typeof sourceSha === 'string' && sha !== sourceSha
    const prefix = optional ? '可选 CI ' : 'CI '
    const suffix = stale ? '（非当前变更 HEAD）' : ''
    const text =
      status === 'failed'
        ? `${prefix}${name}：失败${suffix}`
        : status === 'cancelled'
          ? `${prefix}${name}：已取消${suffix}`
          : status === 'pending'
            ? `${prefix}${name}：正在运行${suffix}`
            : status === 'passed'
              ? `${prefix}${name}：已通过${suffix}`
              : `${prefix}${name}：状态未知${suffix}`
    const level =
      status === 'failed' || status === 'cancelled'
        ? optional
          ? 'warning'
          : mergeState === 'mergeable'
            ? 'warning'
            : 'blocking'
        : status === 'pending'
          ? 'pending'
          : status === 'passed'
            ? 'success'
            : 'warning'
    conditions.push({
      level,
      text,
      ...(url ? { url } : {}),
      ...(status === 'failed' || status === 'cancelled' ? { action: 'fix_ci' } : {}),
    })
  }
  if (result.truncated) conditions.push({ level: 'warning', text: '子流水线列表可能不完整' })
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
      return { level: 'blocking', text: '该变更当前不可合并', action: 'handle' }
    default:
      return { level: 'blocking', text: '仓库规则阻止合并', action: 'handle' }
  }
}
