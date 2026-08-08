import { buildLoginSeed, LoginShellCommandError, runLoginShellProcess } from './login-shell'
import { GiteePullRequestAdapter } from './pull-request-adapter-gitee'
import { GithubPullRequestAdapter } from './pull-request-adapter-github'
import { GitlabPullRequestAdapter } from './pull-request-adapter-gitlab'
import type {
  PullRequestAdapterDependencies,
  PullRequestCliTool,
  PullRequestCommandResult,
  PullRequestPlatformAdapter,
  ResolvedPullRequestAdapter,
} from './pull-request-adapter-types'
import { classifyFailure, normalizeOutput } from './pull-request-adapter-utils'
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

const CLI_TIMEOUT_MS = 15_000
const CLI_MAX_OUTPUT_BYTES = 1_000_000

export async function runPullRequestCommand(
  tool: PullRequestCliTool,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv },
): Promise<PullRequestCommandResult> {
  try {
    const result = await runLoginShellProcess({
      cwd: process.cwd(),
      executable: tool,
      args,
      timeoutMs: CLI_TIMEOUT_MS,
      maxOutputBytes: CLI_MAX_OUTPUT_BYTES,
      maxStderrBytes: CLI_MAX_OUTPUT_BYTES,
      captureStdout: true,
      captureStderr: true,
      env: { ...buildLoginSeed(), ...options?.env },
      label: tool,
    })
    return {
      succeeded: true,
      exit_code: 0,
      raw_stdout: result.stdout.toString('utf8'),
      stdout: normalizeOutput(result.stdout.toString('utf8')),
      stderr: normalizeOutput(result.stderr.toString('utf8')),
      diagnostic: null,
    }
  } catch (error) {
    const failure = error instanceof LoginShellCommandError ? error : undefined
    const stderr = normalizeOutput(failure?.stderr?.toString('utf8'))
    const failure_reason =
      failure?.kind === 'timeout'
        ? 'timeout'
        : failure?.kind === 'output_overflow'
          ? 'output_overflow'
          : failure?.kind === 'nonzero_exit' && failure.exitCode === 127
            ? 'unknown'
            : classifyFailure(
                stderr || (error instanceof Error ? error.message : String(error)),
                false,
              )
    const diagnostic = stderr || (error instanceof Error ? error.message : String(error))
    return {
      succeeded: false,
      exit_code: failure?.exitCode ?? null,
      stdout: '',
      stderr,
      diagnostic,
      failure_reason,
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
