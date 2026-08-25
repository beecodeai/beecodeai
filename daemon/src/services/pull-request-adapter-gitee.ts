import type {
  PullRequestAdapterDependencies,
  PullRequestCliTool,
  PullRequestCommandResult,
  PullRequestMergeCondition,
  PullRequestMergeState,
  PullRequestPlatformAdapter,
  PullRequestSnapshot,
} from './pull-request-adapter-types'
import { PullRequestCommandError } from './pull-request-adapter-types'
import {
  classifyFailure,
  invalidRequiredField,
  nonNegativeInteger,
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
} from './pull-request-adapter-utils'
import type { ResolvedPullRequestUrl } from './pull-request-links'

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
    const updatedAt = requiredTimestamp(detail.updatedAt, 'Gitee updatedAt')
    const conflict = requiredBoolean(detail.is_conflict, 'Gitee is_conflict')
    const comparison = await this.compareBehind(binary, identity, headSha, baseSha)
    const behind = comparison.behind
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
        targetBranch: baseLabel,
        behind,
        comparisonAvailable: comparison.available,
      }),
      changeSummary: await this.changeSummary(binary, identity, baseSha, headSha),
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

  private async compareBehind(
    binary: PullRequestCliTool,
    identity: { owner: string; repo: string },
    headSha: string,
    baseSha: string,
  ): Promise<{ behind: number | null; available: boolean }> {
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
      return {
        behind:
          comparison.truncated === false && Array.isArray(comparison.commits)
            ? nonNegativeInteger(comparison.commits.length)
            : null,
        available: comparison.truncated === false,
      }
    } catch {
      return { behind: null, available: false }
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
    if (comparison.truncated !== false)
      invalidRequiredField('Gitee complete comparison', comparison)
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
      deletedLineCount += requiredNonNegativeInteger(entry?.deletions, 'Gitee diff file deletions')
    }
    return {
      commitCount: comparison.commits.length,
      changedFileCount: comparison.files.length,
      deletedFileCount,
      addedLineCount,
      deletedLineCount,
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
  targetBranch: string
  behind: number | null
  comparisonAvailable: boolean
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
  if (!input.comparisonAvailable)
    conditions.push({ level: 'warning', text: '无法确认源分支是否落后目标分支' })
  else if (input.behind !== null && input.behind > 0)
    conditions.push({
      level: input.conflict || input.isDraft ? 'blocking' : 'warning',
      text: `源分支落后 ${input.targetBranch} ${input.behind} 个提交`,
      action: 'update',
    })
  conditions.push({ level: 'warning', text: '平台未提供审批和 CI 信息' })
  return sortMergeConditions(conditions)
}
