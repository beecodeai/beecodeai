import { RpcError } from '../errors'
import {
  createPullRequestAdapterRegistry,
  type PullRequestAdapterDependencies,
  type PullRequestCommand,
  type PullRequestCommandResult,
  type PullRequestFailureReason,
  type PullRequestSnapshot,
  type ResolvedPullRequestAdapter,
  runPullRequestCommand,
} from './pull-request-adapters'

interface PullRequestExecutionRegistry {
  resolve(url: string): ResolvedPullRequestAdapter | null
}

export interface PullRequestExecutionDependencies {
  resolveWorkdir(sessionId: string): Promise<string>
  command?: PullRequestCommand
  createRegistry?(dependencies: PullRequestAdapterDependencies): PullRequestExecutionRegistry
}

export interface PullRequestExecutionMergeResult {
  outcome: 'merged' | 'not_merged'
  cli_succeeded: boolean
  cli_failure_reason: PullRequestFailureReason | null
  snapshot: PullRequestSnapshot
  diagnostic: string | null
}

export function createPullRequestExecutionOperations(
  dependencies: PullRequestExecutionDependencies,
) {
  const command = dependencies.command ?? runPullRequestCommand
  const resolve = async (sessionId: string, url: string) => {
    const workdir = await dependencies.resolveWorkdir(sessionId)
    const adapterCommand: PullRequestCommand = (tool, args, options) =>
      command(tool, args, { ...options, cwd: workdir })
    const workdirRegistry = (dependencies.createRegistry ?? createPullRequestAdapterRegistry)({
      command: adapterCommand,
    })
    const workdirResolved = workdirRegistry.resolve(url)
    if (!workdirResolved)
      throw new RpcError('UnsupportedPullRequestPlatform', 'Unsupported pull request URL')
    return workdirResolved
  }

  return {
    async view(sessionId: string, url: string): Promise<PullRequestSnapshot> {
      const resolved = await resolve(sessionId, url)
      try {
        return await resolved.adapter.view(resolved.ref)
      } catch (error) {
        throw executionError('PullRequestViewFailed', error)
      }
    },
    async merge(sessionId: string, url: string): Promise<PullRequestExecutionMergeResult> {
      const resolved = await resolve(sessionId, url)
      let execution: PullRequestCommandResult
      try {
        execution = await resolved.adapter.merge(resolved.ref)
      } catch (error) {
        throw executionError('PullRequestMergeFailed', error)
      }
      let snapshot: PullRequestSnapshot
      try {
        snapshot = await resolved.adapter.view(resolved.ref)
      } catch (error) {
        throw executionError('PullRequestMergeFailed', error)
      }
      return {
        outcome: snapshot.state === 'merged' ? 'merged' : 'not_merged',
        cli_succeeded: execution.succeeded,
        cli_failure_reason: execution.succeeded ? null : (execution.failure_reason ?? 'unknown'),
        snapshot,
        diagnostic: execution.diagnostic,
      }
    },
  }
}

function executionError(
  code: 'PullRequestViewFailed' | 'PullRequestMergeFailed',
  error: unknown,
): RpcError {
  if (error instanceof RpcError) return error
  return new RpcError(code, error instanceof Error ? error.message : String(error))
}
