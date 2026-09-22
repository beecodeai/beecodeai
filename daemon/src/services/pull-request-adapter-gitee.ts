import type {
  PullRequestAdapterDependencies,
  PullRequestCliTool,
  PullRequestCommandResult,
  PullRequestCreateInput,
  PullRequestMergeCondition,
  PullRequestMergeState,
  PullRequestPlatformAdapter,
  PullRequestSnapshot,
  PullRequestStatus,
  ResolvedPullRequestUrl,
} from './pull-request-adapter-types'
import { PullRequestCommandError } from './pull-request-adapter-types'
import {
  classifyFailure,
  invalidRequiredField,
  objectString,
  objectValue,
  parseCommandJson,
  requiredBoolean,
  requiredNonNegativeInteger,
  requiredState,
  requiredString,
  requiredTimestamp,
  sortMergeConditions,
  stringValue,
  unavailableChangeSummary,
} from './pull-request-adapter-utils'

export class GiteePullRequestAdapter implements PullRequestPlatformAdapter {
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
      invalidRequiredField('Gitee head.label', detail.head)
    const baseLabel =
      stringValue(baseValue?.label) ??
      stringValue(baseValue?.ref) ??
      invalidRequiredField('Gitee base.label', detail.base)
    const headSha = requiredString(headValue?.sha, 'Gitee head.sha')
    const baseSha = requiredString(baseValue?.sha, 'Gitee base.sha')
    const updatedAt = requiredTimestamp(detail.updated_at, 'Gitee updated_at')
    const conflict = requiredBoolean(detail.is_conflict, 'Gitee is_conflict')
    const mergeState: PullRequestMergeState =
      state !== 'open' ? 'terminal' : conflict ? 'conflict' : isDraft ? 'blocked' : 'mergeable'
    return {
      title,
      state,
      author: objectString(detail.user, 'login') ?? objectString(detail.user, 'name'),
      isDraft: isDraft,
      head: { label: headLabel, sha: headSha },
      base: { label: baseLabel },
      updatedAt: updatedAt,
      mergeable: mergeState === 'mergeable',
      mergeState: mergeState,
      mergeConditions: giteeMergeConditions({
        state,
        isDraft,
        conflict,
      }),
      changeSummary: await this.changeSummary(binary, identity, baseSha, headSha),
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
    const result = await this.dependencies.command(
      binary,
      mcporterArgs('gitee.merge_pull', {
        ...identity,
        merge_method: 'merge',
        prune_source_branch: false,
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

function parseGiteeCommandJson(result: PullRequestCommandResult): Record<string, unknown> {
  const parsed = parseCommandJson(result)
  const error = stringValue(parsed.error)
  if (error) throw new PullRequestCommandError(error, classifyFailure(error, false))
  return parsed
}

function giteeIdentity(ref: ResolvedPullRequestUrl): { owner: string; repo: string } {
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
    conditions.push({ level: 'blocking', text: '该 PR 仍是草稿', action: 'handle' })
  return sortMergeConditions(conditions)
}
