import { getLoginEnvironment, LoginShellCommandError, runLoginShellProcess } from './login-shell'
import { GiteePullRequestAdapter } from './pull-request-adapter-gitee'
import { GithubPullRequestAdapter } from './pull-request-adapter-github'
import { GitlabPullRequestAdapter } from './pull-request-adapter-gitlab'
import { TeaPullRequestAdapter } from './pull-request-adapter-tea'
import type {
  PullRequestAdapterDependencies,
  PullRequestCliTool,
  PullRequestCommandResult,
  PullRequestPlatformAdapter,
  ResolvedPullRequestAdapter,
  ResolvedPullRequestUrl,
} from './pull-request-adapter-types'
import { classifyFailure, normalizeOutput } from './pull-request-adapter-utils'
import { resolveRealBin } from './real-bin'

export type {
  PullRequestAdapterDependencies,
  PullRequestAgentAction,
  PullRequestChangeSummary,
  PullRequestChangeSummaryField,
  PullRequestCheckStatus,
  PullRequestCliTool,
  PullRequestCommand,
  PullRequestCommandResult,
  PullRequestConditionLevel,
  PullRequestFailureReason,
  PullRequestListFilter,
  PullRequestListInput,
  PullRequestListItem,
  PullRequestListResult,
  PullRequestListState,
  PullRequestMergeCondition,
  PullRequestMergeState,
  PullRequestPlatform,
  PullRequestPlatformAdapter,
  PullRequestSnapshot,
  PullRequestStatus,
  ResolvedPullRequestAdapter,
  ResolvedPullRequestUrl,
} from './pull-request-adapter-types'
export {
  PullRequestCommandError,
  PullRequestUnsupportedFilterError,
} from './pull-request-adapter-types'

const CLI_TIMEOUT_MS = 15_000
const CLI_MAX_OUTPUT_BYTES = 1_000_000

export async function runPullRequestCommand(
  tool: PullRequestCliTool,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; cwd?: string },
): Promise<PullRequestCommandResult> {
  const cwd = options?.cwd ?? process.cwd()
  try {
    const loginEnvironment = await getLoginEnvironment(cwd)
    const executable = resolveRealBin(tool, { pathEnv: loginEnvironment.PATH })
    if (!executable)
      return {
        succeeded: false,
        exit_code: null,
        stdout: '',
        stderr: '',
        diagnostic: `${tool} is not installed`,
        failure_reason: 'not_installed',
      }
    const result = await runLoginShellProcess({
      cwd,
      executable,
      args,
      timeoutMs: CLI_TIMEOUT_MS,
      maxOutputBytes: CLI_MAX_OUTPUT_BYTES,
      maxStderrBytes: CLI_MAX_OUTPUT_BYTES,
      captureStdout: true,
      captureStderr: true,
      resolvedEnv: overlayEnvironment(loginEnvironment, options?.env),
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
          : failure?.kind === 'spawn' && isMissingExecutableError(failure)
            ? 'not_installed'
            : failure?.kind === 'nonzero_exit' && failure.exitCode === 127
              ? 'not_installed'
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

function isMissingExecutableError(error: Error): boolean {
  return error.message.includes('ENOENT')
}

function overlayEnvironment(
  base: Readonly<Record<string, string>>,
  overrides?: NodeJS.ProcessEnv,
): Record<string, string> {
  const result = { ...base }
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) delete result[key]
    else result[key] = value
  }
  return result
}

export class PullRequestAdapterRegistry {
  private readonly adapters: Map<ResolvedPullRequestUrl['platform'], PullRequestPlatformAdapter>

  constructor(adapters: PullRequestPlatformAdapter[]) {
    this.adapters = new Map(adapters.map((adapter) => [adapter.platform, adapter]))
  }

  resolve(ref: ResolvedPullRequestUrl): ResolvedPullRequestAdapter | null {
    const adapter = this.adapters.get(ref.platform)
    return adapter ? { ref, adapter } : null
  }

  resolvePlatform(platform: ResolvedPullRequestUrl['platform']): PullRequestPlatformAdapter | null {
    return this.adapters.get(platform) ?? null
  }
}

export function createPullRequestAdapterRegistry(
  dependencies: PullRequestAdapterDependencies,
): PullRequestAdapterRegistry {
  return new PullRequestAdapterRegistry([
    new GithubPullRequestAdapter(dependencies),
    new GitlabPullRequestAdapter(dependencies),
    new GiteePullRequestAdapter(dependencies),
    new TeaPullRequestAdapter(dependencies),
  ])
}
