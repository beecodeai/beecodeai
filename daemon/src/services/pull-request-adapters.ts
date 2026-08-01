import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { GiteePullRequestAdapter } from './pull-request-adapter-gitee'
import { GithubPullRequestAdapter } from './pull-request-adapter-github'
import { GitlabPullRequestAdapter } from './pull-request-adapter-gitlab'
import type {
  PullRequestAdapterDependencies,
  PullRequestCommandResult,
  PullRequestPlatformAdapter,
  ResolvedPullRequestAdapter,
} from './pull-request-adapter-types'
import { classifyFailure, normalizeOutput, normalizeRawOutput } from './pull-request-adapter-utils'
import type { ResolvedPullRequestUrl } from './pull-request-links'
import { resolvePullRequestUrl } from './pull-request-links'

export type {
  PullRequestAdapterDependencies,
  PullRequestAgentAction,
  PullRequestCheckStatus,
  PullRequestCliTool,
  PullRequestCommand,
  PullRequestCommandResult,
  PullRequestConditionLevel,
  PullRequestFailureReason,
  PullRequestMergeCondition,
  PullRequestMergeState,
  PullRequestPlatformAdapter,
  PullRequestSnapshot,
  ResolvedPullRequestAdapter,
} from './pull-request-adapter-types'
export {
  PullRequestCliUnavailableError,
  PullRequestCommandError,
} from './pull-request-adapter-types'

const execFileAsync = promisify(execFile)
const CLI_TIMEOUT_MS = 15_000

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
