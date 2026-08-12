import type {
  PullRequestAdapterRegistry,
  PullRequestFailureReason,
  PullRequestSnapshot,
} from './pull-request-adapters'

export interface PullRequestMergeResult {
  outcome: 'merged' | 'not_merged'
  cli_succeeded: boolean
  cli_failure_reason: PullRequestFailureReason | null
  snapshot: PullRequestSnapshot
  diagnostic: string | null
}

type AuditWriter = (taskId: string, content: string) => Promise<void>
type MergeAuthorizer = (snapshot: PullRequestSnapshot) => Promise<void> | void

export class PullRequestMergeService {
  constructor(
    private readonly dependencies: {
      registry: PullRequestAdapterRegistry
      writeAudit: AuditWriter
      now?: () => number
    },
  ) {}

  async merge(
    taskId: string,
    url: string,
    authorize?: MergeAuthorizer,
  ): Promise<PullRequestMergeResult> {
    const resolved = this.dependencies.registry.resolve(url)
    if (!resolved) throw new UnsupportedPullRequestMergeUrlError()

    const attemptedAt = (this.dependencies.now ?? Date.now)()
    if (authorize) {
      await authorize(await resolved.adapter.view(resolved.ref))
    }
    const execution = await resolved.adapter.merge(resolved.ref)
    let snapshot: PullRequestSnapshot
    try {
      snapshot = await resolved.adapter.view(resolved.ref)
    } catch (error) {
      const refreshDiagnostic = limitedDiagnostic(error)
      throw new PullRequestPostViewError(
        execution.succeeded,
        refreshDiagnostic,
        execution.diagnostic,
        execution.succeeded ? null : (execution.failure_reason ?? 'unknown'),
      )
    }
    const result: PullRequestMergeResult = {
      outcome: snapshot.state === 'merged' ? 'merged' : 'not_merged',
      cli_succeeded: execution.succeeded,
      cli_failure_reason: execution.succeeded ? null : (execution.failure_reason ?? 'unknown'),
      snapshot,
      diagnostic: execution.diagnostic,
    }
    if (result.outcome === 'merged') {
      await this.dependencies.writeAudit(
        taskId,
        formatAudit({
          canonicalUrl: resolved.ref.canonical_url,
          platform: resolved.ref.platform,
          attemptedAt,
          cliSucceeded: execution.succeeded,
          exitCode: execution.exit_code,
          diagnostic: execution.diagnostic,
          refreshState: snapshot.state,
        }),
      )
    }
    return result
  }
}

export class UnsupportedPullRequestMergeUrlError extends Error {}
export class PullRequestPostViewError extends Error {
  constructor(
    public readonly cli_succeeded: boolean,
    public readonly diagnostic: string,
    public readonly cli_diagnostic: string | null,
    public readonly cli_failure_reason: PullRequestFailureReason | null,
  ) {
    super(`合并尝试后无法刷新平台状态：${diagnostic}`)
  }
}

function formatAudit(input: {
  canonicalUrl: string
  platform: string
  attemptedAt: number
  cliSucceeded: boolean
  exitCode: number | null
  diagnostic: string | null
  refreshState: PullRequestSnapshot['state'] | 'failed'
  refreshDiagnostic?: string
}): string {
  const cli = input.cliSucceeded
    ? '成功（exit 0）'
    : `失败（exit ${input.exitCode === null ? 'unknown' : input.exitCode}）`
  return [
    '### PR/MR 合并成功',
    '',
    `- URL：${input.canonicalUrl}`,
    `- 平台：${input.platform}`,
    `- 操作时间：${new Date(input.attemptedAt).toISOString()}`,
    `- CLI 结果：${cli}`,
    `- 刷新状态：${input.refreshState === 'failed' ? '失败' : (input.refreshState ?? 'unknown')}`,
    ...(input.refreshDiagnostic ? [`- 刷新诊断：${input.refreshDiagnostic}`] : []),
    ...(input.diagnostic ? [`- 诊断：${input.diagnostic}`] : []),
  ].join('\n')
}

function limitedDiagnostic(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return (
    message
      .replace(
        // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI CSI prefix is ESC.
        /\x1B(?:[@-_][0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\x1B\\))/g,
        '',
      )
      .trim()
      .slice(0, 500) || '平台状态刷新失败'
  )
}
