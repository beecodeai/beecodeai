import { getBeecodeaiDir } from '../env-config'
import { RpcError } from '../errors'
import { readGitCommand } from './git-command'
import { readGiteePullBody } from './gitee-pull-body'
import { getLoginEnvironment } from './login-shell'
import type { PullRequestCliTool } from './pull-request-adapter-types'
import {
  createPullRequestAdapterRegistry,
  type PullRequestAdapterDependencies,
  type PullRequestBodyReadResult,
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
  type PullRequestUpdateInput,
  type ResolvedPullRequestAdapter,
  type ResolvedPullRequestUrl,
  runPullRequestCommand,
} from './pull-request-adapters'
import {
  type PullRequestCreateTarget,
  parseGitRemote,
  resolveCreateTarget,
} from './pull-request-create-target'
import {
  normalizeHostname,
  readGitlabTokenHost,
  resolvePlatformForHost,
  resolvePullRequestPlatform,
} from './pull-request-platform'
import { createTeaLoginResolver, resolveTeaCommandCwd } from './pull-request-tea-login'

interface PullRequestExecutionRegistry {
  resolve(ref: ResolvedPullRequestUrl): ResolvedPullRequestAdapter | null
  resolvePlatform(platform: ResolvedPullRequestUrl['platform']): PullRequestPlatformAdapter | null
}

/** The host the environment GitLab token belongs to; '' means the anchor is the task repo host. */
export interface PullRequestTokenAnchor {
  envHost: string
  tokenHost: string
}

/** Create request from the CLI/Server: branches are optional and defaulted from the workdir. */
export interface PullRequestCreateRequest {
  title: string
  body?: string
  base?: string
  head?: string
  draft: boolean
  /** 显式目标（pr create --repo-id）：由 Server 下发，指定时 head/base 必须同时提供。 */
  target?: { host: string; repositoryPath: string }
}

export interface PullRequestExecutionDependencies {
  resolveWorkdir(sessionId: number): Promise<string>
  giteeBody?: (ref: ResolvedPullRequestUrl) => Promise<PullRequestBodyReadResult>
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
  /** Injectable for tests; defaults to the login environment + workdir remote host. */
  anchor?: (cwd?: string) => Promise<PullRequestTokenAnchor>
}

export interface PullRequestExecutionMergeResult {
  outcome: 'merged' | 'not_merged'
  cliSucceeded: boolean
  cliFailureReason: PullRequestFailureReason | null
  snapshot: PullRequestSnapshot
  diagnostic: string | null
}

const GIT_READ_TIMEOUT_MS = 15_000

export function createPullRequestExecutionOperations(
  dependencies: PullRequestExecutionDependencies,
) {
  const command = dependencies.command ?? runPullRequestCommand
  const anchor = dependencies.anchor ?? readTokenAnchor
  const buildRegistry = (workdir?: string, stripToken = false): PullRequestExecutionRegistry => {
    const adapterCommand: PullRequestCommand = (tool, args, options) => {
      if (!stripToken && workdir === undefined && options === undefined) return command(tool, args)
      const env = stripToken ? { ...options?.env, ...tokenDeletes(tool) } : options?.env
      const next: { env?: NodeJS.ProcessEnv; cwd?: string } =
        env === undefined ? { ...options } : { ...options, env }
      if (workdir !== undefined) next.cwd = options?.cwd ?? workdir
      return command(tool, args, next)
    }
    const adapterWorkdir = workdir ?? getBeecodeaiDir()
    return (dependencies.createRegistry ?? createPullRequestAdapterRegistry)({
      command: adapterCommand,
      teaLogin: dependencies.teaLogin ?? createTeaLoginResolver(workdir),
      teaCwd: dependencies.teaCwd ?? resolveTeaCommandCwd,
      giteeBody:
        dependencies.giteeBody ?? ((ref) => readGiteePullBody(ref, { cwd: adapterWorkdir })),
    })
  }
  const resolvePlatform = dependencies.resolvePlatform ?? resolvePlatformForHost

  /**
   * Execution-outlet host gate. The environment token is only handed to the host it
   * belongs to (anchor); any other host must be a known platform or a CLI login.
   */
  const resolveAt = async (
    cwd: string | undefined,
    ref: ResolvedPullRequestUrl,
  ): Promise<ResolvedPullRequestAdapter> => {
    const { envHost, tokenHost } = await anchor(cwd)
    const isAnchor = normalizeHostname(ref.host) === tokenHost
    let target: { platform: PullRequestPlatform; host: string }
    if (isAnchor) {
      if (envHost !== '' && ref.platform !== 'gitlab')
        throw new RpcError(
          'UnsupportedPullRequestPlatform',
          '该变更所在主机或平台不在目标电脑已登录的代码托管平台中',
        )
      target = { platform: ref.platform, host: ref.host }
    } else {
      try {
        target = await resolvePlatform(ref.host, cwd ?? getBeecodeaiDir())
      } catch (error) {
        if (!(error instanceof PullRequestCommandError)) throw error
        // 同一主机匹配多个 CLI 登录时透传 resolver 的可行动文案。
        if (error.reason === 'invalid_output')
          throw new RpcError('UnsupportedPullRequestPlatform', error.message)
        throw new RpcError(
          'UnsupportedPullRequestPlatform',
          `该变更所在主机 ${ref.host} 不在目标电脑已登录的代码托管平台中`,
        )
      }
    }
    const resolved = buildRegistry(cwd, !isAnchor).resolve({
      ...ref,
      platform: target.platform,
      host: target.host,
    })
    if (!resolved) throw new RpcError('UnsupportedPullRequestPlatform', '不支持的变更链接')
    return resolved
  }
  const resolve = async (sessionId: number, ref: ResolvedPullRequestUrl) => {
    const workdir = await dependencies.resolveWorkdir(sessionId)
    return resolveAt(workdir, ref)
  }
  const resolveGlobal = async (ref: ResolvedPullRequestUrl) => resolveAt(undefined, ref)
  const createTarget = dependencies.createTarget ?? resolveCreateTarget
  /** 显式目标不从工作区解析仓库/分支；平台按目标 host 解析，token 锚点仍按既有逻辑读工作区 remote（或 env token host）。 */
  const explicitCreateTarget = async (
    input: PullRequestCreateRequest,
    workdir: string,
  ): Promise<PullRequestCreateTarget> => {
    const target = input.target
    if (target === undefined || input.head === undefined || input.base === undefined)
      throw new RpcError('InvalidParams', '指定 target 时必须提供 head 和 base')
    const resolved = await (dependencies.resolvePlatform ?? resolvePullRequestPlatform)(
      target.host,
      workdir,
    )
    return {
      host: resolved.host,
      repositoryPath: target.repositoryPath,
      platform: resolved.platform,
      head: input.head,
      base: input.base,
    }
  }

  const executeClose = async (
    resolved: ResolvedPullRequestAdapter,
  ): Promise<PullRequestSnapshot> => {
    let execution: PullRequestCommandResult
    try {
      execution = await resolved.adapter.close(resolved.ref)
    } catch (error) {
      throw executionError('PullRequestCloseFailed', error, resolved.ref.platform)
    }
    if (!execution.succeeded)
      throw executionError(
        'PullRequestCloseFailed',
        new PullRequestCommandError(
          execution.diagnostic ?? '变更关闭失败',
          execution.failure_reason ?? 'unknown',
        ),
        resolved.ref.platform,
      )
    let snapshot: PullRequestSnapshot
    try {
      snapshot = await resolved.adapter.view(resolved.ref)
    } catch {
      throw new RpcError('OutcomeUnknown', '关闭命令已执行，但无法读取平台最新状态', {
        diagnostic: execution.diagnostic,
      })
    }
    if (snapshot.state !== 'closed')
      throw new RpcError('OutcomeUnknown', '关闭命令已执行，但平台状态不是 closed', {
        diagnostic: execution.diagnostic,
      })
    return snapshot
  }

  const executeUpdate = async (
    resolved: ResolvedPullRequestAdapter,
    input: PullRequestUpdateInput,
  ): Promise<PullRequestSnapshot> => {
    if (input.title === undefined && input.body === undefined)
      throw new RpcError('InvalidParams', '至少指定标题或描述')
    let execution: PullRequestCommandResult
    try {
      execution = await resolved.adapter.update(resolved.ref, input)
    } catch (error) {
      throw executionError('PullRequestUpdateFailed', error, resolved.ref.platform)
    }
    if (!execution.succeeded)
      throw executionError(
        'PullRequestUpdateFailed',
        new PullRequestCommandError(
          execution.diagnostic ?? '变更更新失败',
          execution.failure_reason ?? 'unknown',
        ),
        resolved.ref.platform,
      )
    let snapshot: PullRequestSnapshot
    try {
      snapshot = await resolved.adapter.view(resolved.ref)
    } catch {
      throw new RpcError('OutcomeUnknown', '更新命令已执行，但无法读取平台最新状态', {
        diagnostic: execution.diagnostic,
      })
    }
    verifyUpdate(snapshot, input)
    return snapshot
  }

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
      const snapshot = await readMergedSnapshot(resolved, execution)
      return {
        outcome: snapshot.state === 'merged' ? 'merged' : 'not_merged',
        cliSucceeded: execution.succeeded,
        cliFailureReason: execution.succeeded ? null : (execution.failure_reason ?? 'unknown'),
        snapshot,
        diagnostic: execution.diagnostic,
      }
    },
    async close(sessionId: number, ref: ResolvedPullRequestUrl): Promise<PullRequestSnapshot> {
      const resolved = await resolve(sessionId, ref)
      return executeClose(resolved)
    },
    async update(
      sessionId: number,
      ref: ResolvedPullRequestUrl,
      input: PullRequestUpdateInput,
    ): Promise<PullRequestSnapshot> {
      const resolved = await resolve(sessionId, ref)
      return executeUpdate(resolved, input)
    },
    async create(
      sessionId: number,
      input: PullRequestCreateRequest,
    ): Promise<{ canonicalUrl: string }> {
      const workdir = await dependencies.resolveWorkdir(sessionId)
      let target: PullRequestCreateTarget
      try {
        target =
          input.target === undefined
            ? await createTarget(workdir, { head: input.head, base: input.base })
            : await explicitCreateTarget(input, workdir)
      } catch (error) {
        throw executionError('PullRequestCreateFailed', error)
      }
      const { tokenHost } = await anchor(workdir)
      const adapter = buildRegistry(
        workdir,
        normalizeHostname(target.host) !== tokenHost,
      ).resolvePlatform(target.platform)
      if (!adapter) throw new RpcError('UnsupportedPullRequestPlatform', '不支持的变更平台')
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
      const resolveListPlatform = dependencies.resolvePlatform ?? resolvePullRequestPlatform
      let target: { platform: PullRequestPlatform; host: string }
      try {
        target = await resolveListPlatform(input.host, workdir)
      } catch (error) {
        throw executionError('PullRequestListFailed', error)
      }
      const { tokenHost } = await anchor(workdir)
      const adapter = buildRegistry(
        workdir,
        normalizeHostname(target.host) !== tokenHost,
      ).resolvePlatform(target.platform)
      if (!adapter) throw new RpcError('UnsupportedPullRequestPlatform', '不支持的变更平台')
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
    async closeGlobal(ref: ResolvedPullRequestUrl): Promise<PullRequestSnapshot> {
      const resolved = await resolveGlobal(ref)
      return executeClose(resolved)
    },
    async updateGlobal(
      ref: ResolvedPullRequestUrl,
      input: PullRequestUpdateInput,
    ): Promise<PullRequestSnapshot> {
      const resolved = await resolveGlobal(ref)
      return executeUpdate(resolved, input)
    },
    async mergeGlobal(ref: ResolvedPullRequestUrl): Promise<PullRequestExecutionMergeResult> {
      const resolved = await resolveGlobal(ref)
      let execution: PullRequestCommandResult
      try {
        execution = await resolved.adapter.merge(resolved.ref)
      } catch (error) {
        throw executionError('PullRequestMergeFailed', error, resolved.ref.platform)
      }
      const snapshot = await readMergedSnapshot(resolved, execution)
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

/** Compares a write against the platform's read-back; normalization avoids false negatives. */
function verifyUpdate(snapshot: PullRequestSnapshot, input: PullRequestUpdateInput): void {
  if (input.title !== undefined && normalizeTitle(snapshot.title) !== normalizeTitle(input.title))
    throw new RpcError('PullRequestUpdateFailed', '更新命令已执行，但回读标题与请求不一致')
  if (input.body === undefined) return
  if (snapshot.body === null)
    throw new RpcError('OutcomeUnknown', '更新命令已执行，但无法回读描述，不能确认结果')
  if (normalizeBody(snapshot.body) !== normalizeBody(input.body))
    throw new RpcError('PullRequestUpdateFailed', '更新命令已执行，但回读描述与请求不一致')
}

function normalizeTitle(value: string): string {
  return value.trim()
}

function normalizeBody(value: string): string {
  return value.replace(/\r\n/g, '\n').trimEnd()
}

/** Keys deleted from the CLI environment so a host-agnostic token cannot reach another host. */
function tokenDeletes(tool: PullRequestCliTool): Record<string, undefined> {
  return {
    GITLAB_TOKEN: undefined,
    GITLAB_ACCESS_TOKEN: undefined,
    ...(tool === 'glab' ? { OAUTH_TOKEN: undefined } : {}),
  }
}

async function readTokenAnchor(cwd?: string): Promise<PullRequestTokenAnchor> {
  const environment = await getLoginEnvironment(cwd ?? getBeecodeaiDir()).catch(() => null)
  const envHost = environment ? normalizeHostname(readGitlabTokenHost(environment)) : ''
  const workdirHost = cwd === undefined ? null : await readWorkdirHost(cwd)
  return { envHost, tokenHost: envHost || workdirHost || 'gitlab.com' }
}

async function readWorkdirHost(workdir: string): Promise<string | null> {
  try {
    const raw = await readGitCommand(['config', '--get', 'remote.origin.url'], {
      cwd: workdir,
      timeoutMs: GIT_READ_TIMEOUT_MS,
    })
    const identity = parseGitRemote(raw)
    return identity ? normalizeHostname(identity.host) : null
  } catch {
    return null
  }
}

/**
 * 合并后的回读。命令没成功、平台又说变更不存在时，这不是「结果未知」而是不存在；
 * 其余回读失败仍是结果未知——写已经发生，不能替用户下结论。
 */
async function readMergedSnapshot(
  resolved: ResolvedPullRequestAdapter,
  execution: PullRequestCommandResult,
): Promise<PullRequestSnapshot> {
  try {
    return await resolved.adapter.view(resolved.ref)
  } catch (error) {
    if (
      !execution.succeeded &&
      error instanceof PullRequestCommandError &&
      error.reason === 'not_found'
    )
      throw executionError('PullRequestMergeFailed', error, resolved.ref.platform)
    throw mergeRefreshOutcomeUnknown(execution)
  }
}

function mergeRefreshOutcomeUnknown(execution: PullRequestCommandResult): RpcError {
  return new RpcError('OutcomeUnknown', '无法通过平台最新状态确认合并结果', {
    cliSucceeded: execution.succeeded,
    cliFailureReason: execution.succeeded ? null : (execution.failure_reason ?? 'unknown'),
    diagnostic: execution.diagnostic,
  })
}

const PULL_REQUEST_NOT_FOUND_MESSAGE =
  '变更不存在，可能还没有创建，或执行电脑上的平台账号没有访问权限'
const REPO_NOT_FOUND_MESSAGE = '代码库不存在，或执行电脑上的平台账号没有访问权限'

/**
 * 平台明确回答不存在时换成语义码：list/create 的目标是仓库，其余操作的目标是变更本身。
 * 文案是给用户和 Agent 看的结论，平台原文留在 diagnostic 里。
 */
function notFoundError(
  code:
    | 'PullRequestViewFailed'
    | 'PullRequestMergeFailed'
    | 'PullRequestCreateFailed'
    | 'PullRequestListFailed'
    | 'PullRequestCloseFailed'
    | 'PullRequestUpdateFailed',
  error: PullRequestCommandError,
  platform?: ResolvedPullRequestUrl['platform'],
): RpcError {
  const repo = code === 'PullRequestListFailed' || code === 'PullRequestCreateFailed'
  return new RpcError(
    repo ? 'RepoNotFound' : 'PullRequestNotFound',
    repo ? REPO_NOT_FOUND_MESSAGE : PULL_REQUEST_NOT_FOUND_MESSAGE,
    {
      ...(platform === undefined ? {} : { platform }),
      reason: error.reason,
      diagnostic: error.message,
    },
  )
}

function executionError(
  code:
    | 'PullRequestViewFailed'
    | 'PullRequestMergeFailed'
    | 'PullRequestCreateFailed'
    | 'PullRequestListFailed'
    | 'PullRequestCloseFailed'
    | 'PullRequestUpdateFailed',
  error: unknown,
  platform?: ResolvedPullRequestUrl['platform'],
): RpcError {
  if (error instanceof RpcError) return error
  const platformData = platform === undefined ? {} : { platform }
  if (error instanceof PullRequestCommandError) {
    if (error.reason === 'not_found') return notFoundError(code, error, platform)
    return new RpcError(code, error.message, {
      ...platformData,
      reason: error.reason,
      diagnostic: error.message,
    })
  }
  const detail = error instanceof Error ? error.message : String(error)
  return new RpcError(code, '变更操作失败', {
    ...platformData,
    reason: 'unknown',
    diagnostic: detail,
  })
}
