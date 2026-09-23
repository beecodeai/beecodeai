import { RpcError } from '../errors'
import {
  createPullRequestAdapterRegistry,
  type PullRequestAdapterDependencies,
  type PullRequestCommand,
  PullRequestCommandError,
  type PullRequestCommandResult,
  type PullRequestFailureReason,
  type PullRequestListInput,
  type PullRequestListResult,
  type PullRequestPlatform,
  type PullRequestPlatformAdapter,
  type PullRequestSnapshot,
  type PullRequestStatus,
  PullRequestUnsupportedFilterError,
  type ResolvedPullRequestAdapter,
  type ResolvedPullRequestUrl,
  runPullRequestCommand,
} from './pull-request-adapters'
import { type PullRequestCreateTarget, resolveCreateTarget } from './pull-request-create-target'
import { resolvePlatformForHost } from './pull-request-platform'
import { createTeaLoginResolver, resolveTeaCommandCwd } from './pull-request-tea-login'

interface PullRequestExecutionRegistry {
  resolve(ref: ResolvedPullRequestUrl): ResolvedPullRequestAdapter | null
  resolvePlatform(platform: ResolvedPullRequestUrl['platform']): PullRequestPlatformAdapter | null
}

/** Create request from the CLI/Server: branches are optional and defaulted from the workdir. */
export interface PullRequestCreateRequest {
  title: string
  body?: string
  base?: string
  head?: string
  draft: boolean
}

export interface PullRequestExecutionDependencies {
  resolveWorkdir(sessionId: number): Promise<string>
  command?: PullRequestCommand
  teaLogin?: (host: string) => Promise<string | null>
  teaCwd?: () => Promise<string>
  createRegistry?(dependencies: PullRequestAdapterDependencies): PullRequestExecutionRegistry
  createTarget?: (
    workdir: string,
    overrides: { head?: string; base?: string },
  ) => Promise<PullRequestCreateTarget>
  resolvePlatform?: (
    host: string,
    cwd: string,
  ) => Promise<{ platform: PullRequestPlatform; host: string }>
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
  const buildRegistry = (workdir?: string): PullRequestExecutionRegistry => {
    const adapterCommand: PullRequestCommand = workdir
      ? (tool, args, options) => command(tool, args, { ...options, cwd: options?.cwd ?? workdir })
      : command
    return (dependencies.createRegistry ?? createPullRequestAdapterRegistry)({
      command: adapterCommand,
      teaLogin: dependencies.teaLogin ?? createTeaLoginResolver(workdir),
      teaCwd: dependencies.teaCwd ?? resolveTeaCommandCwd,
    })
  }
  const resolve = async (sessionId: number, ref: ResolvedPullRequestUrl) => {
    const workdir = await dependencies.resolveWorkdir(sessionId)
    const resolved = buildRegistry(workdir).resolve(ref)
    if (!resolved)
      throw new RpcError('UnsupportedPullRequestPlatform', 'Unsupported pull request URL')
    return resolved
  }
  const resolveGlobal = async (ref: ResolvedPullRequestUrl) => {
    const resolved = buildRegistry().resolve(ref)
    if (!resolved)
      throw new RpcError('UnsupportedPullRequestPlatform', 'Unsupported pull request URL')
    return resolved
  }
  const createTarget = dependencies.createTarget ?? resolveCreateTarget

  return {
    async view(sessionId: number, ref: ResolvedPullRequestUrl): Promise<PullRequestSnapshot> {
      const resolved = await resolve(sessionId, ref)
      try {
        return await resolved.adapter.view(resolved.ref)
      } catch (error) {
        throw executionError('PullRequestViewFailed', error, resolved.ref.platform)
      }
    },
    async status(sessionId: number, ref: ResolvedPullRequestUrl): Promise<PullRequestStatus> {
      const resolved = await resolve(sessionId, ref)
      try {
        return await resolved.adapter.status(resolved.ref)
      } catch (error) {
        throw executionError('PullRequestViewFailed', error, resolved.ref.platform)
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
        throw executionError('PullRequestMergeFailed', error, resolved.ref.platform)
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
    async create(
      sessionId: number,
      input: PullRequestCreateRequest,
    ): Promise<{ canonicalUrl: string }> {
      const workdir = await dependencies.resolveWorkdir(sessionId)
      let target: PullRequestCreateTarget
      try {
        target = await createTarget(workdir, { head: input.head, base: input.base })
      } catch (error) {
        throw executionError('PullRequestCreateFailed', error)
      }
      const adapter = buildRegistry(workdir).resolvePlatform(target.platform)
      if (!adapter)
        throw new RpcError('UnsupportedPullRequestPlatform', 'Unsupported pull request platform')
      try {
        const result = await adapter.create({
          host: target.host,
          repositoryPath: target.repositoryPath,
          title: input.title,
          ...(input.body === undefined ? {} : { body: input.body }),
          base: target.base,
          head: target.head,
          draft: input.draft,
        })
        return { canonicalUrl: result.canonicalUrl }
      } catch (error) {
        throw executionError('PullRequestCreateFailed', error, target.platform)
      }
    },
    async list(sessionId: number, input: PullRequestListInput): Promise<PullRequestListResult> {
      const workdir = await dependencies.resolveWorkdir(sessionId)
      const resolvePlatform = dependencies.resolvePlatform ?? resolvePlatformForHost
      let target: { platform: PullRequestPlatform; host: string }
      try {
        target = await resolvePlatform(input.host, workdir)
      } catch (error) {
        throw executionError('PullRequestListFailed', error)
      }
      const adapter = buildRegistry(workdir).resolvePlatform(target.platform)
      if (!adapter)
        throw new RpcError('UnsupportedPullRequestPlatform', 'Unsupported pull request platform')
      try {
        return await adapter.list({ ...input, host: target.host })
      } catch (error) {
        if (error instanceof PullRequestUnsupportedFilterError)
          throw new RpcError('PullRequestFilterUnsupported', error.message, {
            platform: error.platform,
            filters: [...error.filters],
          })
        throw executionError('PullRequestListFailed', error, target.platform)
      }
    },
    async viewGlobal(ref: ResolvedPullRequestUrl): Promise<PullRequestSnapshot> {
      const resolved = await resolveGlobal(ref)
      try {
        return await resolved.adapter.view(resolved.ref)
      } catch (error) {
        throw executionError('PullRequestViewFailed', error, resolved.ref.platform)
      }
    },
    async statusGlobal(ref: ResolvedPullRequestUrl): Promise<PullRequestStatus> {
      const resolved = await resolveGlobal(ref)
      try {
        return await resolved.adapter.status(resolved.ref)
      } catch (error) {
        throw executionError('PullRequestViewFailed', error, resolved.ref.platform)
      }
    },
    async mergeGlobal(ref: ResolvedPullRequestUrl): Promise<PullRequestExecutionMergeResult> {
      const resolved = await resolveGlobal(ref)
      let execution: PullRequestCommandResult
      try {
        execution = await resolved.adapter.merge(resolved.ref)
      } catch (error) {
        throw executionError('PullRequestMergeFailed', error, resolved.ref.platform)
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
  code:
    | 'PullRequestViewFailed'
    | 'PullRequestMergeFailed'
    | 'PullRequestCreateFailed'
    | 'PullRequestListFailed',
  error: unknown,
  platform?: ResolvedPullRequestUrl['platform'],
): RpcError {
  if (error instanceof RpcError) return error
  const platformData = platform === undefined ? {} : { platform }
  if (error instanceof PullRequestCommandError)
    return new RpcError(code, error.message, {
      ...platformData,
      reason: error.reason,
      diagnostic: error.message,
    })
  return new RpcError(code, error instanceof Error ? error.message : String(error), {
    ...platformData,
    reason: 'unknown',
  })
}
