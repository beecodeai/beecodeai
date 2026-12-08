import type {
  PullRequestAdapterDependencies,
  PullRequestCheckStatus,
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
import { PullRequestCommandError } from './pull-request-adapter-types'
import {
  assertListFiltersSupported,
  extractCreatedPullRequestUrl,
  invalidRequiredField,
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

const LIST_FIELDS = [
  'number',
  'title',
  'state',
  'isDraft',
  'author',
  'headRefName',
  'baseRefName',
  'updatedAt',
  'url',
].join(',')

const VIEW_FIELDS = [
  'title',
  'body',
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

interface GithubView {
  raw: Record<string, unknown>
  title: string
  body: string | null
  state: PullRequestSnapshot['state']
  isDraft: boolean
  head: string
  headSha: string
  base: string
  updatedAt: number
  decision: { mergeable: boolean; mergeState: PullRequestMergeState }
}

function parseGithubView(raw: Record<string, unknown>): GithubView {
  const state = requiredState(raw.state, 'GitHub state')
  const isDraft = requiredBoolean(raw.isDraft, 'GitHub isDraft')
  return {
    raw,
    title: requiredString(raw.title, 'GitHub title'),
    body: typeof raw.body === 'string' ? raw.body : null,
    state,
    isDraft,
    head: requiredString(raw.headRefName, 'GitHub headRefName'),
    headSha: requiredString(raw.headRefOid, 'GitHub headRefOid'),
    base: requiredString(raw.baseRefName, 'GitHub baseRefName'),
    updatedAt: requiredTimestamp(raw.updatedAt, 'GitHub updatedAt'),
    decision: githubDecision(raw.mergeable, raw.mergeStateStatus, state, isDraft),
  }
}

/**
 * gh 在启用 merge queue 的仓库上带 `--delete-branch` 时的固定报错；
 * 报错发生在合并动作之前，可安全去掉删除参数重试。
 */
function isMergeQueueDeleteBranchError(result: PullRequestCommandResult): boolean {
  if (result.succeeded) return false
  const text = `${result.stderr}\n${result.diagnostic ?? ''}`
  return /merge queue/i.test(text) && /delete-branch/i.test(text)
}

export class GithubPullRequestAdapter implements PullRequestPlatformAdapter {
  readonly platform = 'github' as const
  readonly supportedListFilters: ReadonlySet<PullRequestListFilter> = new Set([
    'state',
    'author',
    'base',
    'label',
    'createdAfter',
    'createdBefore',
    'updatedAfter',
    'updatedBefore',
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
    const changeSummary = this.changeSummary(binary, ref)
    const github = await settleTransient({
      initial: await this.readView(binary, ref),
      isPending: (value) => value.decision.mergeState === 'checking',
      read: () => this.readView(binary, ref),
    })
    const { title, body, state, isDraft, head, headSha, base, updatedAt, decision } = github
    let behind: number | null = null
    let comparisonAvailable = true
    try {
      const comparison = parseCommandJson(
        await this.dependencies.command(binary, [
          'api',
          `repos/${ref.repositoryPath}/compare/${base}...${head}`,
          // 只取 behind_by：compare 的 files[].patch 会随 PR 变大而撑爆 CLI stdout 上限。
          '--jq',
          '{behind_by}',
        ]),
      )
      behind = nonNegativeInteger(comparison.behind_by)
    } catch {
      comparisonAvailable = false
    }
    return {
      title,
      body,
      state,
      author: objectString(github.raw.author, 'login'),
      isDraft,
      head: { label: head, sha: headSha },
      base: { label: base },
      updatedAt,
      mergeable: decision.mergeable,
      mergeState: decision.mergeState,
      mergeConditions: githubMergeConditions({
        github: github.raw,
        state,
        isDraft,
        base,
        behind,
        comparisonAvailable,
        mergeable: decision.mergeable,
        mergeState: decision.mergeState,
      }),
      changeSummary: await changeSummary,
    }
  }

  private async readView(
    binary: PullRequestCliTool,
    ref: ResolvedPullRequestUrl,
  ): Promise<GithubView> {
    return parseGithubView(
      parseCommandJson(
        await this.dependencies.command(binary, [
          'pr',
          'view',
          ref.canonicalUrl,
          '--json',
          VIEW_FIELDS,
        ]),
      ),
    )
  }

  /** Lightweight lifecycle facts for the merge path: one call, no change summary. */
  async status(ref: ResolvedPullRequestUrl): Promise<PullRequestStatus> {
    const github = parseCommandJson(
      await this.dependencies.command(this.requireBinary(), [
        'pr',
        'view',
        ref.canonicalUrl,
        '--json',
        'state,baseRefName',
      ]),
    )
    return {
      state: requiredState(github.state, 'GitHub state'),
      base: { label: requiredString(github.baseRefName, 'GitHub baseRefName') },
    }
  }

  async merge(ref: ResolvedPullRequestUrl): Promise<PullRequestCommandResult> {
    // 合并方式跟随仓库设置：GitHub 界面在允许 merge commit 时默认用 merge，这里按同一
    // 优先级取（merge > squash > rebase），不替仓库决定；提交信息交给平台生成。
    // 合并后删源分支；--delete-branch 默认连本地分支一起删，带 --repo 让 gh 只删远端，
    // 不动会话工作区当前分支。
    const binary = this.requireBinary()
    const method = await this.mergeMethod(binary, ref)
    const baseArgs = [
      'pr',
      'merge',
      ref.canonicalUrl,
      method,
      '--repo',
      `${ref.host}/${ref.repositoryPath}`,
    ]
    const result = await this.dependencies.command(binary, [...baseArgs, '--delete-branch'])
    // 启用 merge queue 的仓库不允许带 --delete-branch；去掉删除参数重试一次，
    // 保住合并能力（分支留下，等价改动前行为）。
    return isMergeQueueDeleteBranchError(result)
      ? this.dependencies.command(binary, baseArgs)
      : result
  }

  /** 仓库允许的合并方式，按 GitHub 界面默认顺序取第一个；一个都不允许时明确失败。 */
  private async mergeMethod(
    binary: PullRequestCliTool,
    ref: ResolvedPullRequestUrl,
  ): Promise<'--merge' | '--squash' | '--rebase'> {
    const settings = parseCommandJson(
      await this.dependencies.command(binary, [
        'api',
        '--hostname',
        ref.host,
        `repos/${ref.repositoryPath}`,
        '--jq',
        '{allow_merge_commit,allow_squash_merge,allow_rebase_merge}',
      ]),
    )
    if (settings.allow_merge_commit === true) return '--merge'
    if (settings.allow_squash_merge === true) return '--squash'
    if (settings.allow_rebase_merge === true) return '--rebase'
    throw new PullRequestCommandError('仓库未允许任何合并方式', 'rejected')
  }

  async close(ref: ResolvedPullRequestUrl): Promise<PullRequestCommandResult> {
    return this.dependencies.command(this.requireBinary(), ['pr', 'close', ref.canonicalUrl])
  }

  async update(
    ref: ResolvedPullRequestUrl,
    input: PullRequestUpdateInput,
  ): Promise<PullRequestCommandResult> {
    const args = ['pr', 'edit', ref.canonicalUrl]
    if (input.title !== undefined) args.push('--title', input.title)
    if (input.body !== undefined) args.push('--body', input.body)
    return this.dependencies.command(this.requireBinary(), args)
  }

  async create(input: PullRequestCreateInput): Promise<{ canonicalUrl: string }> {
    const args = [
      'pr',
      'create',
      '--repo',
      `${input.host}/${input.repositoryPath}`,
      '--title',
      input.title,
    ]
    // gh requires both --title and --body (flag present) when non-interactive.
    args.push('--body', input.body ?? '', '--base', input.base, '--head', input.head)
    if (input.draft) args.push('--draft')
    const result = await this.dependencies.command(this.requireBinary(), args)
    return { canonicalUrl: extractCreatedPullRequestUrl(result, 'github') }
  }

  async list(input: PullRequestListInput): Promise<PullRequestListResult> {
    assertListFiltersSupported(this, input)
    const args = [
      'pr',
      'list',
      '-R',
      `${input.host}/${input.repositoryPath}`,
      '--state',
      input.state,
      '--limit',
      String(input.limit),
      '--json',
      LIST_FIELDS,
    ]
    if (input.author !== undefined) args.push('--author', input.author)
    if (input.base !== undefined) args.push('--base', input.base)
    for (const label of input.labels ?? []) args.push('--label', label)
    const qualifiers = githubSearchQualifiers(input)
    if (qualifiers.length > 0) args.push('--search', qualifiers.join(' '))
    const result = await this.dependencies.command(this.requireBinary(), args)
    const items = parseCommandJsonArray(result).map(githubListItem)
    return { items, hasMore: items.length >= input.limit }
  }

  private requireBinary(): PullRequestCliTool {
    return 'gh'
  }

  private async changeSummary(
    binary: PullRequestCliTool,
    ref: ResolvedPullRequestUrl,
  ): Promise<PullRequestSnapshot['changeSummary']> {
    try {
      const [detail, files] = await Promise.all([
        this.dependencies
          .command(binary, [
            'api',
            `repos/${ref.repositoryPath}/pulls/${ref.number}`,
            // 只取标量统计：pull detail 含巨大 diff/patch 字段。
            '--jq',
            '{changed_files, commits, additions, deletions}',
          ])
          .then(parseCommandJson),
        this.dependencies
          .command(binary, [
            'api',
            `repos/${ref.repositoryPath}/pulls/${ref.number}/files?per_page=100&page=1`,
            // 只取 status：files 每项都带 patch 正文。
            '--jq',
            '[.[] | {status}]',
          ])
          .then(parseCommandJsonArray),
      ])
      const changedFileCount = requiredNonNegativeInteger(
        detail.changed_files,
        'GitHub changed_files',
      )
      if (files.length > changedFileCount)
        invalidRequiredField('GitHub first page file count', files.length)
      let deletedFileCount = 0
      for (const file of files) {
        const status =
          file && typeof file === 'object' ? (file as Record<string, unknown>).status : undefined
        if (typeof status !== 'string') invalidRequiredField('GitHub file status', status)
        if (status === 'removed') deletedFileCount += 1
      }
      return {
        status: 'available',
        commitCount: requiredNonNegativeInteger(detail.commits, 'GitHub commits'),
        changedFileCount,
        deletedFileCount,
        addedLineCount: requiredNonNegativeInteger(detail.additions, 'GitHub additions'),
        deletedLineCount: requiredNonNegativeInteger(detail.deletions, 'GitHub deletions'),
        lowerBoundFields: changedFileCount > files.length ? ['deletedFileCount'] : [],
      }
    } catch (error) {
      return unavailableChangeSummary('GitHub', error)
    }
  }
}

/** GitHub has no created/updated flags; date bounds are search qualifiers. */
function githubSearchQualifiers(input: PullRequestListInput): string[] {
  const qualifiers: string[] = []
  if (input.createdAfter !== undefined)
    qualifiers.push(`created:>=${normalizeListInstant(input.createdAfter)}`)
  if (input.createdBefore !== undefined)
    qualifiers.push(`created:<=${normalizeListInstant(input.createdBefore)}`)
  if (input.updatedAfter !== undefined)
    qualifiers.push(`updated:>=${normalizeListInstant(input.updatedAfter)}`)
  if (input.updatedBefore !== undefined)
    qualifiers.push(`updated:<=${normalizeListInstant(input.updatedBefore)}`)
  return qualifiers
}

function githubListItem(entry: unknown): PullRequestListItem {
  const row = objectValue(entry) ?? invalidRequiredField('GitHub list item', entry)
  return {
    number: requiredPositiveInteger(row.number, 'GitHub number'),
    canonicalUrl: requiredString(row.url, 'GitHub url'),
    title: requiredString(row.title, 'GitHub title'),
    state: requiredState(row.state, 'GitHub state'),
    isDraft: requiredBoolean(row.isDraft, 'GitHub isDraft'),
    author: objectString(row.author, 'login'),
    headLabel: requiredString(row.headRefName, 'GitHub headRefName'),
    baseLabel: requiredString(row.baseRefName, 'GitHub baseRefName'),
    updatedAt: requiredTimestamp(row.updatedAt, 'GitHub updatedAt'),
  }
}

function githubDecision(
  mergeableValue: unknown,
  mergeStateValue: unknown,
  state: PullRequestSnapshot['state'],
  isDraft: boolean,
): { mergeable: boolean; mergeState: PullRequestMergeState } {
  if (state === 'merged' || state === 'closed') return { mergeable: false, mergeState: 'terminal' }
  if (isDraft) return { mergeable: false, mergeState: 'blocked' }
  const rawMergeable = normalizeText(mergeableValue)
  const rawState = normalizeText(mergeStateValue)
  if (rawMergeable === 'conflicting' || rawState === 'dirty')
    return { mergeable: false, mergeState: 'conflict' }
  if (rawMergeable === 'unknown') return { mergeable: false, mergeState: 'checking' }
  if (rawMergeable !== 'mergeable') invalidRequiredField('GitHub mergeable', mergeableValue)
  if (rawState === 'clean' || rawState === 'has_hooks' || rawState === 'unstable')
    return { mergeable: true, mergeState: 'mergeable' }
  if (rawState === 'blocked' || rawState === 'behind' || rawState === 'draft')
    return { mergeable: false, mergeState: 'blocked' }
  if (rawState === 'unknown') return { mergeable: false, mergeState: 'unknown' }
  invalidRequiredField('GitHub mergeStateStatus', mergeStateValue)
}

function githubMergeConditions(input: {
  github: Record<string, unknown>
  state: PullRequestSnapshot['state']
  isDraft: boolean
  base: string
  behind: number | null
  comparisonAvailable: boolean
  mergeable: boolean
  mergeState: PullRequestMergeState
}): PullRequestMergeCondition[] {
  if (input.state !== 'open') return []
  const conditions: PullRequestMergeCondition[] = []
  if (input.mergeState === 'checking')
    conditions.push({ level: 'pending', text: '平台正在检查是否可合并' })
  else if (input.mergeState === 'conflict')
    conditions.push({
      level: 'blocking',
      text: '源分支与目标分支存在冲突',
      action: 'resolve_conflict',
    })
  else if (input.isDraft)
    conditions.push({ level: 'blocking', text: '该变更仍是草稿', action: 'handle' })
  else if (input.mergeState === 'blocked') addBlockedCondition(conditions, input)

  if (!input.comparisonAvailable)
    conditions.push({ level: 'warning', text: '无法确认源分支是否落后目标分支' })
  else if (input.behind !== null && input.behind > 0)
    conditions.push({
      level: input.mergeable ? 'warning' : 'blocking',
      text: `源分支落后 ${input.base} ${input.behind} 个提交`,
      action: 'update',
    })
  conditions.push(...githubCheckConditions(input.github.statusCheckRollup, input.mergeable))
  const review = normalizeText(input.github.reviewDecision)
  if (review === 'approved') conditions.push({ level: 'success', text: '审查已通过' })
  else if (review === 'changes_requested')
    conditions.push({
      level: input.mergeable ? 'warning' : 'blocking',
      text: '审查者要求修改',
      action: 'handle',
    })
  else if (review === 'review_required')
    conditions.push({
      level: input.mergeable ? 'warning' : 'blocking',
      text: '尚未获得必要审批',
      action: 'handle',
    })
  return sortMergeConditions(conditions)
}

function addBlockedCondition(
  conditions: PullRequestMergeCondition[],
  input: Parameters<typeof githubMergeConditions>[0],
): void {
  const rawState = normalizeText(input.github.mergeStateStatus)
  if (rawState === 'behind' && !input.behind)
    conditions.push({ level: 'blocking', text: '源分支需要更新', action: 'update' })
  else if (rawState === 'draft')
    conditions.push({ level: 'blocking', text: '该变更仍是草稿', action: 'handle' })
  else if (rawState !== 'behind')
    conditions.push({ level: 'blocking', text: '仓库规则阻止合并', action: 'handle' })
}

function githubCheckConditions(value: unknown, mergeable: boolean): PullRequestMergeCondition[] {
  if (!Array.isArray(value) || value.length === 0) return []
  const checks = value.map((check) => {
    const row = check && typeof check === 'object' ? (check as Record<string, unknown>) : {}
    return {
      name: stringValue(row.name) ?? 'Unnamed check',
      status: mapGithubCheckStatus(row),
      url: stringValue(row.detailsUrl),
    }
  })
  const failed = checks.filter((check) => check.status === 'failed' || check.status === 'cancelled')
  if (failed.length > 0)
    return [
      {
        level: mergeable ? 'warning' : 'blocking',
        text: `CI 有 ${failed.length} 项失败：${failed.map((c) => c.name).join('、')}`,
        ...(failed.length === 1 && failed[0].url ? { url: failed[0].url } : {}),
        action: 'fix_ci',
      },
    ]
  const pending = checks.filter((check) => check.status === 'pending')
  if (pending.length > 0) return [{ level: 'pending', text: `CI 有 ${pending.length} 项运行中` }]
  const unknown = checks.filter((check) => check.status === 'unknown')
  return unknown.length > 0
    ? [{ level: 'warning', text: `CI 有 ${unknown.length} 项状态未知` }]
    : [{ level: 'success', text: 'CI 已通过' }]
}

function mapGithubCheckStatus(row: Record<string, unknown>): PullRequestCheckStatus {
  const value = normalizeText(row.conclusion) ?? normalizeText(row.status)
  if (value === 'success') return 'passed'
  if (value === 'failure' || value === 'timed_out') return 'failed'
  if (value === 'cancelled') return 'cancelled'
  if (value === 'skipped' || value === 'neutral') return 'skipped'
  if (value === 'queued' || value === 'in_progress' || value === 'pending') return 'pending'
  return 'unknown'
}
