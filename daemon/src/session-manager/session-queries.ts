/**
 * 会话的状态汇总与查询：状态视图、上下文用量、运行信息、工作目录、Git 状态，
 * 以及对外部能力的薄委派（未读回复、凭证、引用库、重置、状态确认）。
 *
 * 只读 entry 表与注入的解析函数，不改变会话状态；写操作仍由 session-manager 的生命周期负责。
 */

import type { SessionCheckpoint } from '../db/session-checkpoints'
import { RpcError } from '../errors'
import type {
  RuntimeContextUsageResult,
  SessionContextUsage,
  SessionRuntimeInfo,
} from '../runtime/interface'
import { contextUsageFromRuntimeUsage, runtimeInfoFromContextUsage } from '../runtime/runtime-info'
import { cleanupTaskStorage, TaskCleanupError } from '../services/task-cleanup'
import type {
  CredentialUseResult,
  EnsureSessionRequest,
  PublicSessionStatus,
  RepoUseParams,
  RepoUseResult,
  SessionEntry,
  SessionStatusCheckpoint,
  SessionUnread,
  StopSessionRequest,
} from './session-manager-contract'

export async function cleanupTask(
  deps: SessionQueriesDeps,
  taskId: number,
): Promise<{ status: 'cleaned' | 'already-cleaned' }> {
  const sessionIds = [...deps.entries.values()]
    .filter((entry) => entry.taskId === taskId && entry.state !== 'terminal')
    .map((entry) => entry.sessionId)
    .sort((a, b) => a - b)
  let firstError: unknown
  for (const sessionId of sessionIds) {
    try {
      await deps.stop({ sessionId, reason: 'task_cleanup' })
    } catch (error) {
      firstError ??= error
    }
  }
  if (firstError) throw firstError
  if (
    [...deps.entries.values()].some(
      (entry) => entry.taskId === taskId && entry.state !== 'terminal',
    )
  )
    throw new RpcError('SessionUnavailable', `任务 ${taskId} 仍有正在运行的会话`)
  try {
    return await cleanupTaskStorage(taskId)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // 把稳定归类带进 RpcError.data：上层（TaskSweep）据此记录失败原因，不解析 message。
    const data =
      error instanceof TaskCleanupError
        ? { reasonCode: error.reasonCode, reasonMessage: error.reasonMessage }
        : { reasonCode: 'unknown', reasonMessage: message }
    throw new RpcError('TaskCleanupFailed', `任务 ${taskId} 工作目录清理失败：${message}`, data)
  }
}

export interface SessionQueriesDeps {
  readonly entries: Map<number, SessionEntry>
  stop(request: StopSessionRequest): Promise<{ status: 'stopped' | 'already_stopped' }>
  now(): number
  resolveCheckpoint(sessionId: number): SessionCheckpoint | undefined
  resolveWorkdir?: (sessionId: number, relationship?: EnsureSessionRequest) => Promise<string>
  resolveGitStatus?: (sessionId: number, relationship?: EnsureSessionRequest) => Promise<unknown>
  readUnreadImpl?: (sessionId: number) => Promise<SessionUnread>
  credentialUseImpl?: (sessionId: number, credentialId: number) => Promise<CredentialUseResult>
  credentialCleanupImpl?: (taskId: number, credentialId: number) => Promise<number>
  repoUseImpl?: (sessionId: number, params: RepoUseParams) => Promise<RepoUseResult>
  requestResetImpl?: (sessionId: number) => void
  onEventsAvailable(request: EnsureSessionRequest): void
  runInOperationLane<T>(sessionId: number, operation: () => Promise<T>): Promise<T>
  withOutcomeDeadline<T>(operation: Promise<T>, label: string): Promise<T>
}

export function contextUsage(
  deps: SessionQueriesDeps,
  sessionId: number,
): Promise<SessionContextUsage> {
  const operation = deps.runInOperationLane(sessionId, async () => {
    const entry = deps.entries.get(sessionId)
    if (entry?.state !== 'active' || !entry.runtime)
      throw new RpcError('SessionUnavailable', `会话 ${sessionId} 未在运行`)
    const usage: RuntimeContextUsageResult = entry.runtime.getContextUsage
      ? await entry.runtime.getContextUsage()
      : {
          status: 'unavailable' as const,
          reason: 'sdk_not_supported' as const,
          message: 'Runtime does not support context usage',
        }
    const runtime =
      entry.runtime.runtimeType ?? deps.resolveCheckpoint(sessionId)?.runtimeType ?? 'unknown'
    return contextUsageFromRuntimeUsage(runtime, usage, deps.now())
  })
  return deps.withOutcomeDeadline(operation, `Context usage for Session ${sessionId}`)
}

export function runtimeInfo(
  deps: SessionQueriesDeps,
  sessionId: number,
): Promise<SessionRuntimeInfo> {
  const operation = deps.runInOperationLane(sessionId, async () => {
    const entry = deps.entries.get(sessionId)
    if (entry?.state !== 'active' || !entry.runtime)
      throw new RpcError('SessionUnavailable', `会话 ${sessionId} 未在运行`)
    if (entry.runtime.getRuntimeInfo) return entry.runtime.getRuntimeInfo()
    const runtime =
      entry.runtime.runtimeType ?? deps.resolveCheckpoint(sessionId)?.runtimeType ?? 'unknown'
    const usage = entry.runtime.getContextUsage
      ? await entry.runtime.getContextUsage()
      : {
          status: 'unavailable' as const,
          reason: 'sdk_not_supported' as const,
          message: 'Runtime does not support session runtime info',
        }
    return runtimeInfoFromContextUsage(runtime, usage, deps.now())
  })
  return deps.withOutcomeDeadline(operation, `Runtime info for Session ${sessionId}`)
}

export function workdir(deps: SessionQueriesDeps, sessionId: number): Promise<string> {
  const preparing = deps.entries.get(sessionId)
  const readiness = preparing?.state === 'preparing' ? preparing.background : Promise.resolve()
  const operation = readiness.then(() =>
    deps.runInOperationLane(sessionId, async () => {
      if (!deps.resolveWorkdir)
        throw new RpcError('SessionNotFound', `会话 ${sessionId} 不存在或不可用`)
      const entry = deps.entries.get(sessionId)
      if (entry && (entry.state !== 'active' || !entry.runtime))
        throw new RpcError('SessionUnavailable', `会话 ${sessionId} 未在运行`)
      const relationship = entry
        ? {
            sessionId: entry.sessionId,
            taskId: entry.taskId,
            agentId: entry.agentId,
          }
        : undefined
      return deps.resolveWorkdir(sessionId, relationship)
    }),
  )
  return deps.withOutcomeDeadline(operation, `Workdir resolution for Session ${sessionId}`)
}

export function gitStatus(deps: SessionQueriesDeps, sessionId: number): Promise<unknown> {
  const operation = deps.runInOperationLane(sessionId, async () => {
    if (!deps.resolveGitStatus)
      throw new RpcError('SessionNotFound', `会话 ${sessionId} 不存在或不可用`)
    const entry = deps.entries.get(sessionId)
    const relationship = entry
      ? {
          sessionId: entry.sessionId,
          taskId: entry.taskId,
          agentId: entry.agentId,
        }
      : undefined
    return deps.resolveGitStatus(sessionId, relationship)
  })
  return deps.withOutcomeDeadline(operation, `Git status for Session ${sessionId}`)
}

export function status(
  deps: SessionQueriesDeps,
  sessionIds: number[],
): {
  sessions: Array<
    | {
        sessionId: number
        runtimePresent: true
        lastStatus: 'idle' | 'turn_running' | 'turn_error' | 'background_running'
        workdir: string
        checkpoint: SessionStatusCheckpoint
      }
    | {
        sessionId: number
        runtimePresent: false
        lastStatus: 'not_running' | 'preparing' | 'ended' | 'failed'
        endedAt?: number
        endedReason?: string
        checkpoint: SessionStatusCheckpoint
      }
  >
} {
  return {
    sessions: sessionIds.map((sessionId) => {
      const storedCheckpoint = deps.resolveCheckpoint(sessionId)
      const checkpoint = storedCheckpoint
        ? {
            taskId: storedCheckpoint.taskId,
            agentId: storedCheckpoint.agentId,
            runtimeType: storedCheckpoint.runtimeType,
            runtimeSessionId: storedCheckpoint.runtimeSessionId,
            lastConsumedEventId: storedCheckpoint.lastConsumedEventId,
            sessionCreatedAt: storedCheckpoint.sessionCreatedAt,
          }
        : null
      const entry = deps.entries.get(sessionId)
      if (!entry)
        return {
          sessionId: sessionId,
          runtimePresent: false,
          lastStatus: 'not_running',
          checkpoint,
        }
      if (entry.terminal)
        return {
          sessionId: sessionId,
          runtimePresent: false,
          lastStatus: entry.terminal.recoveryPending ? 'preparing' : entry.terminal.lastStatus,
          endedAt: entry.terminal.endedAt,
          endedReason: entry.terminal.endedReason,
          checkpoint,
        }
      if (entry.runtime)
        return {
          sessionId: sessionId,
          runtimePresent: true,
          lastStatus: entry.runtime.status(),
          workdir: entry.runtime.workdir,
          checkpoint,
        }
      return {
        sessionId: sessionId,
        runtimePresent: false,
        lastStatus: 'preparing',
        checkpoint,
      }
    }),
  }
}

export function relationship(deps: SessionQueriesDeps, sessionId: number): EnsureSessionRequest {
  const entry = deps.entries.get(sessionId)
  if (!entry) throw new RpcError('SessionNotFound', `会话 ${sessionId} 不存在或不可用`)
  return {
    sessionId: entry.sessionId,
    taskId: entry.taskId,
    agentId: entry.agentId,
  }
}

export function eventsAvailable(
  deps: SessionQueriesDeps,
  sessionId: number,
): { status: 'accepted' } {
  const entry = deps.entries.get(sessionId)
  if (!entry || (entry.state !== 'preparing' && entry.state !== 'active'))
    throw new RpcError('SessionNotFound', `会话 ${sessionId} 不存在或不可用`)
  if (entry.state === 'active') {
    deps.onEventsAvailable({
      sessionId: entry.sessionId,
      taskId: entry.taskId,
      agentId: entry.agentId,
    })
  }
  return { status: 'accepted' }
}

export async function readUnread(
  deps: SessionQueriesDeps,
  sessionId: number,
): Promise<SessionUnread> {
  if (!deps.readUnreadImpl) throw new RpcError('Unavailable', 'Session unread read is unavailable')
  return await deps.readUnreadImpl(sessionId)
}

export async function credentialCleanup(
  deps: SessionQueriesDeps,
  taskId: number,
  credentialId: number,
): Promise<number> {
  if (!deps.credentialCleanupImpl)
    throw new RpcError('SessionUnavailable', 'Session credential cleanup is unavailable')
  return deps.credentialCleanupImpl(taskId, credentialId)
}

export async function credentialUse(
  deps: SessionQueriesDeps,
  sessionId: number,
  credentialId: number,
): Promise<CredentialUseResult> {
  if (!deps.credentialUseImpl)
    throw new RpcError('SessionUnavailable', 'Session credential use is unavailable')
  return await deps.runInOperationLane(sessionId, () =>
    deps.credentialUseImpl!(sessionId, credentialId),
  )
}

export async function repoUse(
  deps: SessionQueriesDeps,
  sessionId: number,
  params: RepoUseParams,
): Promise<RepoUseResult> {
  if (!deps.repoUseImpl) throw new RpcError('SessionUnavailable', 'Session repo use is unavailable')
  return await deps.runInOperationLane(sessionId, () => deps.repoUseImpl!(sessionId, params))
}

export function requestReset(deps: SessionQueriesDeps, sessionId: number): void {
  if (!deps.requestResetImpl)
    throw new RpcError('SessionUnavailable', 'Session reset is unavailable')
  deps.requestResetImpl(sessionId)
}

export function listSessionIds(deps: SessionQueriesDeps): number[] {
  return [...deps.entries.keys()].sort()
}

export function listRuntimeSessionIds(deps: SessionQueriesDeps): number[] {
  return [...deps.entries.values()]
    .filter((entry) => entry.state !== 'terminal')
    .map((entry) => entry.sessionId)
    .sort()
}

export function acknowledgeStatus(
  deps: SessionQueriesDeps,
  sessionId: number,
  observedStatus: PublicSessionStatus,
): void {
  const entry = deps.entries.get(sessionId)
  if (!entry?.terminal) return
  if (entry.terminal.lastStatus !== observedStatus)
    throw new Error(`Status acknowledgement mismatch for session ${sessionId}`)
  deps.entries.delete(sessionId)
}
