import { RpcError } from '../errors'
import {
  createPullRequestAdapterRegistry,
  type PullRequestAdapterDependencies,
  type PullRequestCommand,
  type PullRequestCommandResult,
  type PullRequestFailureReason,
  type PullRequestSnapshot,
  type PullRequestStatus,
  type ResolvedPullRequestAdapter,
  type ResolvedPullRequestUrl,
  runPullRequestCommand,
} from './pull-request-adapters'

interface PullRequestExecutionRegistry {
  resolve(ref: ResolvedPullRequestUrl): ResolvedPullRequestAdapter | null
}

export interface PullRequestExecutionDependencies {
  resolveWorkdir(sessionId: number): Promise<string>
  command?: PullRequestCommand
  createRegistry?(dependencies: PullRequestAdapterDependencies): PullRequestExecutionRegistry
}

export interface PullRequestExecutionMergeResult {
  outcome: 'merged' | 'not_merged'
  cliSucceeded: boolean
  cliFailureReason: PullRequestFailureReason | null
  snapshot: PullRequestSnapshot
  diagnostic: string | null
}

export function createPullRequestExecutionOperations(
  dependencies: PullRequestExecutionDependencies,
) {
  const command = dependencies.command ?? runPullRequestCommand
  const resolve = async (sessionId: number, ref: ResolvedPullRequestUrl) => {
    const workdir = await dependencies.resolveWorkdir(sessionId)
    const adapterCommand: PullRequestCommand = (tool, args, options) =>
      command(tool, args, { ...options, cwd: workdir })
    const workdirRegistry = (dependencies.createRegistry ?? createPullRequestAdapterRegistry)({
      command: adapterCommand,
    })
    const workdirResolved = workdirRegistry.resolve(ref)
    if (!workdirResolved)
      throw new RpcError('UnsupportedPullRequestPlatform', 'Unsupported pull request URL')
    return workdirResolved
  }
  const resolveGlobal = async (ref: ResolvedPullRequestUrl) => {
    const registry = (dependencies.createRegistry ?? createPullRequestAdapterRegistry)({ command })
    const resolved = registry.resolve(ref)
    if (!resolved)
      throw new RpcError('UnsupportedPullRequestPlatform', 'Unsupported pull request URL')
    return resolved
  }

  return {
    async view(sessionId: number, ref: ResolvedPullRequestUrl): Promise<PullRequestSnapshot> {
      const resolved = await resolve(sessionId, ref)
      try {
        return await resolved.adapter.view(resolved.ref)
      } catch (error) {
        throw executionError('PullRequestViewFailed', error)
      }
    },
    async status(sessionId: number, ref: ResolvedPullRequestUrl): Promise<PullRequestStatus> {
      const resolved = await resolve(sessionId, ref)
      try {
        return await resolved.adapter.status(resolved.ref)
      } catch (error) {
        throw executionError('PullRequestViewFailed', error)
      }
    },
    async merge(
      sessionId: number,
      ref: ResolvedPullRequestUrl,
    ): Promise<PullRequestExecutionMergeResult> {
      const resolved = await resolve(sessionId, ref)
      let execution: PullRequestCommandResult
      try {
        execution = await resolved.adapter.merge(resolved.ref)
      } catch (error) {
        throw executionError('PullRequestMergeFailed', error)
      }
      let snapshot: PullRequestSnapshot
      try {
        snapshot = await resolved.adapter.view(resolved.ref)
      } catch {
        throw mergeRefreshOutcomeUnknown(execution)
      }
      return {
        outcome: snapshot.state === 'merged' ? 'merged' : 'not_merged',
        cliSucceeded: execution.succeeded,
        cliFailureReason: execution.succeeded ? null : (execution.failure_reason ?? 'unknown'),
        snapshot,
        diagnostic: execution.diagnostic,
      }
    },
    async viewGlobal(ref: ResolvedPullRequestUrl): Promise<PullRequestSnapshot> {
      const resolved = await resolveGlobal(ref)
      try {
        return await resolved.adapter.view(resolved.ref)
      } catch (error) {
        throw executionError('PullRequestViewFailed', error)
      }
    },
    async statusGlobal(ref: ResolvedPullRequestUrl): Promise<PullRequestStatus> {
      const resolved = await resolveGlobal(ref)
      try {
        return await resolved.adapter.status(resolved.ref)
      } catch (error) {
        throw executionError('PullRequestViewFailed', error)
      }
    },
    async mergeGlobal(ref: ResolvedPullRequestUrl): Promise<PullRequestExecutionMergeResult> {
      const resolved = await resolveGlobal(ref)
      let execution: PullRequestCommandResult
      try {
        execution = await resolved.adapter.merge(resolved.ref)
      } catch (error) {
        throw executionError('PullRequestMergeFailed', error)
      }
      let snapshot: PullRequestSnapshot
      try {
        snapshot = await resolved.adapter.view(resolved.ref)
      } catch {
        throw mergeRefreshOutcomeUnknown(execution)
      }
      return {
        outcome: snapshot.state === 'merged' ? 'merged' : 'not_merged',
        cliSucceeded: execution.succeeded,
        cliFailureReason: execution.succeeded ? null : (execution.failure_reason ?? 'unknown'),
        snapshot,
        diagnostic: execution.diagnostic,
      }
    },
  }
}

function mergeRefreshOutcomeUnknown(execution: PullRequestCommandResult): RpcError {
  return new RpcError(
    'OutcomeUnknown',
    'Merge result could not be confirmed by a fresh platform view',
    {
      cliSucceeded: execution.succeeded,
      cliFailureReason: execution.succeeded ? null : (execution.failure_reason ?? 'unknown'),
      diagnostic: execution.diagnostic,
    },
  )
}

function executionError(
  code: 'PullRequestViewFailed' | 'PullRequestMergeFailed',
  error: unknown,
): RpcError {
  if (error instanceof RpcError) return error
  return new RpcError(code, error instanceof Error ? error.message : String(error))
}
