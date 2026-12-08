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
import { PullRequestCommandError } from './pull-request-adapter-types'
import {
  assertListFiltersSupported,
  classifyFailure,
  invalidRequiredField,
  normalizeListInstant,
  objectString,
  objectValue,
  parseCommandJson,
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

interface GiteeView {
  raw: Record<string, unknown>
  title: string
  state: PullRequestSnapshot['state']
  isDraft: boolean
  headLabel: string
  headSha: string
  baseLabel: string
  baseSha: string
  updatedAt: number
  conflict: boolean
  mergeState: PullRequestMergeState
}

function parseGiteeView(raw: Record<string, unknown>): GiteeView {
  const headValue = objectValue(raw.head)
  const baseValue = objectValue(raw.base)
  const state = requiredState(raw.state, 'Gitee state')
  const isDraft = requiredBoolean(raw.draft, 'Gitee draft')
  const conflict = requiredBoolean(raw.is_conflict, 'Gitee is_conflict')
  return {
    raw,
    title: requiredString(raw.title, 'Gitee title'),
    state,
    isDraft,
    headLabel:
      stringValue(headValue?.label) ??
      stringValue(headValue?.ref) ??
      invalidRequiredField('Gitee head.label', raw.head),
    headSha: requiredString(headValue?.sha, 'Gitee head.sha'),
    baseLabel:
      stringValue(baseValue?.label) ??
      stringValue(baseValue?.ref) ??
      invalidRequiredField('Gitee base.label', raw.base),
    baseSha: requiredString(baseValue?.sha, 'Gitee base.sha'),
    updatedAt: requiredTimestamp(raw.updated_at, 'Gitee updated_at'),
    conflict,
    mergeState:
      state !== 'open' ? 'terminal' : conflict ? 'conflict' : isDraft ? 'blocked' : 'mergeable',
  }
}

export class GiteePullRequestAdapter implements PullRequestPlatformAdapter {
  readonly platform = 'gitee' as const
  readonly supportedListFilters: ReadonlySet<PullRequestListFilter> = new Set([
    'state',
    'author',
    'base',
    'label',
    'updatedAfter',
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
    const identity = giteeIdentity(ref)
    const readDetail = async () =>
      parseGiteeView(
        parseGiteeCommandJson(
          await this.dependencies.command(
            binary,
            mcporterArgs('gitee.get_pull_detail', { ...identity, number: ref.number }),
          ),
        ),
      )
    const detail = await settleTransient({
      initial: await readDetail(),
      isPending: (value) => value.state === 'open' && !value.isDraft && value.conflict,
      read: readDetail,
    })
    return {
      title: detail.title,
      body: await this.readBody(ref),
      state: detail.state,
      author: objectString(detail.raw.user, 'login') ?? objectString(detail.raw.user, 'name'),
      isDraft: detail.isDraft,
      head: { label: detail.headLabel, sha: detail.headSha },
      base: { label: detail.baseLabel },
      updatedAt: detail.updatedAt,
      mergeable: detail.mergeState === 'mergeable',
      mergeState: detail.mergeState,
      mergeConditions: giteeMergeConditions({
        state: detail.state,
        isDraft: detail.isDraft,
        conflict: detail.conflict,
      }),
      changeSummary: await this.changeSummary(binary, identity, detail.baseSha, detail.headSha),
    }
  }

  /** Lightweight lifecycle facts for the merge path: the detail call alone, no comparison. */
  async status(ref: ResolvedPullRequestUrl): Promise<PullRequestStatus> {
    const detail = parseGiteeCommandJson(
      await this.dependencies.command(
        this.requireBinary(),
        mcporterArgs('gitee.get_pull_detail', { ...giteeIdentity(ref), number: ref.number }),
      ),
    )
    const baseValue = objectValue(detail.base)
    return {
      state: requiredState(detail.state, 'Gitee state'),
      base: {
        label:
          stringValue(baseValue?.label) ??
          stringValue(baseValue?.ref) ??
          invalidRequiredField('Gitee base.label', detail.base),
      },
    }
  }

  async merge(ref: ResolvedPullRequestUrl): Promise<PullRequestCommandResult> {
    const binary = this.requireBinary()
    const identity = { ...giteeIdentity(ref), number: ref.number }
    await this.prepareMerge(binary, 'gitee.manage_pull_review', {
      ...identity,
      action: 'approve',
      force: true,
    })
    await this.prepareMerge(binary, 'gitee.update_pull', {
      ...identity,
      testers_number: 0,
    })
    // Gitee 接口不返回仓库的合并设置（default_merge_method 只写不读），无法跟随仓库
    // 设置；固定传 merge，与 Gitee 官方默认一致。仓库禁用 merge 时由平台报错透传。
    const result = await this.dependencies.command(
      binary,
      mcporterArgs('gitee.merge_pull', {
        ...identity,
        merge_method: 'merge',
        prune_source_branch: true,
        close_related_issue: false,
      }),
    )
    if (!result.succeeded) return result
    try {
      const envelope = objectValue(JSON.parse(result.raw_stdout ?? result.stdout) as unknown)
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

  async close(ref: ResolvedPullRequestUrl): Promise<PullRequestCommandResult> {
    return this.updatePull(ref, { state: 'closed' })
  }

  async update(
    ref: ResolvedPullRequestUrl,
    input: PullRequestUpdateInput,
  ): Promise<PullRequestCommandResult> {
    // A description update without a read-back cannot be verified. Fail before
    // writing instead of reporting a success we cannot confirm.
    if (input.body !== undefined) await this.requireBodyReadable(ref)
    const payload: Record<string, unknown> = {}
    if (input.title !== undefined) payload.title = input.title
    if (input.body !== undefined) payload.body = input.body
    return this.updatePull(ref, payload)
  }

  private async readBody(ref: ResolvedPullRequestUrl): Promise<string | null> {
    if (!this.dependencies.giteeBody) return null
    const result = await this.dependencies.giteeBody(ref)
    return result.status === 'available' ? result.text : null
  }

  private async requireBodyReadable(ref: ResolvedPullRequestUrl): Promise<void> {
    if (!this.dependencies.giteeBody)
      throw new PullRequestCommandError('未配置 Gitee 描述回读', 'unavailable')
    const result = await this.dependencies.giteeBody(ref)
    if (result.status !== 'available')
      throw new PullRequestCommandError(result.detail, result.reason)
  }

  /** update_pull returns an API error envelope on some failures even when mcporter exits 0. */
  private async updatePull(
    ref: ResolvedPullRequestUrl,
    payload: Record<string, unknown>,
  ): Promise<PullRequestCommandResult> {
    const result = await this.dependencies.command(
      this.requireBinary(),
      mcporterArgs('gitee.update_pull', {
        ...giteeIdentity(ref),
        number: ref.number,
        ...payload,
      }),
    )
    if (!result.succeeded) return result
    try {
      const envelope = objectValue(JSON.parse(result.raw_stdout ?? result.stdout) as unknown)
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

  async create(input: PullRequestCreateInput): Promise<{ canonicalUrl: string }> {
    const [owner, repo] = input.repositoryPath.split('/')
    if (!owner || !repo)
      throw new PullRequestCommandError('无效的 Gitee 仓库路径', 'invalid_output')
    const result = await this.dependencies.command(
      this.requireBinary(),
      mcporterArgs('gitee.create_pull', {
        owner,
        repo,
        title: input.title,
        head: input.head,
        base: input.base,
        ...(input.body === undefined ? {} : { body: input.body }),
        ...(input.draft ? { draft: true } : {}),
      }),
    )
    const parsed = parseGiteeCommandJson(result)
    const url = stringValue(parsed.html_url)
    if (!url) invalidRequiredField('Gitee html_url', parsed.html_url)
    return { canonicalUrl: url }
  }

  async list(input: PullRequestListInput): Promise<PullRequestListResult> {
    assertListFiltersSupported(this, input)
    const identity = giteeIdentity({ repositoryPath: input.repositoryPath })
    const args: Record<string, unknown> = {
      owner: identity.owner,
      repo: identity.repo,
      state: input.state,
      per_page: input.limit,
    }
    if (input.author !== undefined) args.author = input.author
    if (input.base !== undefined) args.base = input.base
    if ((input.labels?.length ?? 0) > 0) args.labels = input.labels?.join(',')
    if (input.updatedAfter !== undefined) args.since = normalizeListInstant(input.updatedAfter)
    const result = await this.dependencies.command(
      this.requireBinary(),
      mcporterArgs('gitee.list_repo_pulls', args),
    )
    const items = parseGiteeListJson(result).map(giteeListItem)
    return { items, hasMore: items.length >= input.limit }
  }

  private async prepareMerge(
    binary: PullRequestCliTool,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.dependencies.command(binary, mcporterArgs(tool, args))
    } catch {
      // Preparation is best-effort; the single merge attempt remains authoritative.
    }
  }

  private requireBinary(): PullRequestCliTool {
    return 'mcporter'
  }

  /**
   * Gitee compare 接口自身封顶 files=200、commits=100 并截断 patch（`truncated`），
   * MCP 工具没有字段/分页参数；响应量级约几百 KB，小于 CLI 的 1MB stdout 上限。
   */
  private async changeSummary(
    binary: PullRequestCliTool,
    identity: { owner: string; repo: string },
    baseSha: string,
    headSha: string,
  ): Promise<PullRequestSnapshot['changeSummary']> {
    try {
      const comparison = parseGiteeCommandJson(
        await this.dependencies.command(
          binary,
          mcporterArgs('gitee.compare_branches_tags', {
            ...identity,
            base: baseSha,
            head: headSha,
          }),
        ),
      )
      if (typeof comparison.truncated !== 'boolean')
        invalidRequiredField('Gitee comparison truncated', comparison.truncated)
      if (!Array.isArray(comparison.commits))
        invalidRequiredField('Gitee comparison commits', comparison.commits)
      if (!Array.isArray(comparison.files))
        invalidRequiredField('Gitee comparison files', comparison.files)
      let deletedFileCount = 0
      let addedLineCount = 0
      let deletedLineCount = 0
      for (const file of comparison.files) {
        const entry = objectValue(file)
        const status = entry?.status
        if (typeof status !== 'string') invalidRequiredField('Gitee diff file status', status)
        if (status === 'removed') deletedFileCount += 1
        addedLineCount += requiredNonNegativeInteger(entry?.additions, 'Gitee diff file additions')
        deletedLineCount += requiredNonNegativeInteger(
          entry?.deletions,
          'Gitee diff file deletions',
        )
      }
      const allFields = [
        'commitCount',
        'changedFileCount',
        'deletedFileCount',
        'addedLineCount',
        'deletedLineCount',
      ] as const
      return {
        status: 'available',
        commitCount: comparison.commits.length,
        changedFileCount: comparison.files.length,
        deletedFileCount,
        addedLineCount,
        deletedLineCount,
        lowerBoundFields: comparison.truncated
          ? [...allFields]
          : comparison.commits.length >= 100
            ? ['commitCount']
            : [],
      }
    } catch (error) {
      return unavailableChangeSummary('Gitee', error)
    }
  }
}

function parseGiteeListJson(result: PullRequestCommandResult): unknown[] {
  if (!result.succeeded)
    throw new PullRequestCommandError(
      result.diagnostic ?? '平台 CLI 执行失败',
      result.failure_reason ?? 'unknown',
    )
  let parsed: unknown
  try {
    parsed = JSON.parse(result.raw_stdout ?? result.stdout)
  } catch {
    throw new PullRequestCommandError('平台 CLI 返回了非法 JSON', 'invalid_output')
  }
  if (Array.isArray(parsed)) return parsed
  const envelope = objectValue(parsed)
  const error = envelope ? stringValue(envelope.error) : null
  if (error) throw new PullRequestCommandError(error, classifyFailure(error, false))
  throw new PullRequestCommandError('平台 CLI 返回了非数组 JSON', 'invalid_output')
}

function giteeListItem(entry: unknown): PullRequestListItem {
  const row = objectValue(entry) ?? invalidRequiredField('Gitee list item', entry)
  const head = objectValue(row.head)
  const base = objectValue(row.base)
  return {
    number: requiredPositiveInteger(row.number, 'Gitee number'),
    canonicalUrl: requiredString(row.html_url, 'Gitee html_url'),
    title: requiredString(row.title, 'Gitee title'),
    state: requiredState(row.state, 'Gitee state'),
    isDraft: requiredBoolean(row.draft, 'Gitee draft'),
    author: objectString(row.user, 'login') ?? objectString(row.user, 'name'),
    headLabel:
      stringValue(head?.label) ??
      stringValue(head?.ref) ??
      invalidRequiredField('Gitee head', row.head),
    baseLabel:
      stringValue(base?.label) ??
      stringValue(base?.ref) ??
      invalidRequiredField('Gitee base', row.base),
    updatedAt: requiredTimestamp(row.updated_at, 'Gitee updated_at'),
  }
}

function parseGiteeCommandJson(result: PullRequestCommandResult): Record<string, unknown> {
  const parsed = parseCommandJson(result)
  const error = stringValue(parsed.error)
  if (error) throw new PullRequestCommandError(error, classifyFailure(error, false))
  return parsed
}

function giteeIdentity(ref: { repositoryPath: string }): { owner: string; repo: string } {
  const [owner, repo] = ref.repositoryPath.split('/')
  if (!owner || !repo) throw new PullRequestCommandError('无效的 Gitee 仓库路径', 'invalid_output')
  return { owner, repo }
}

function mcporterArgs(tool: string, args: Record<string, unknown>): string[] {
  return ['call', tool, '--args', JSON.stringify(args), '--output', 'json']
}

function giteeMergeConditions(input: {
  state: PullRequestSnapshot['state']
  isDraft: boolean
  conflict: boolean
}): PullRequestMergeCondition[] {
  if (input.state !== 'open') return []
  const conditions: PullRequestMergeCondition[] = []
  if (input.conflict)
    conditions.push({
      level: 'blocking',
      text: '源分支与目标分支存在冲突',
      action: 'resolve_conflict',
    })
  if (input.isDraft)
    conditions.push({ level: 'blocking', text: '该变更仍是草稿', action: 'handle' })
  return sortMergeConditions(conditions)
}
