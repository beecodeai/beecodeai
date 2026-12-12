/**
 * 运行时终态与熔断恢复。
 *
 * 记下 Runtime 的终态、把 failed 收口、以及在资源熔断/停滞关闭之后决定是否自动重启。
 * 判断只读本机 Message Store（shouldRecoverResourceKill），已请求停止的会话收敛为 ended。
 */

import { shouldRecoverResourceKill } from '../session/restart-continuation'
import type {
  EnsureSessionOptions,
  EnsureSessionRequest,
  SessionEntry,
  StopSessionRequest,
} from './session-manager-contract'

export interface SessionRecoveryDeps {
  readonly entries: Map<number, SessionEntry>
  /** 服务端已请求停止的会话；只用于拦截资源熔断后的自动重启，不拦正常 ensure。 */
  readonly stoppedSessions: Set<number>
  now(): number
  onStatusChanged(
    sessionId: number,
    status: import('./session-manager-contract').PublicSessionStatus,
  ): void
  onSessionClosing(sessionId: number): void
  ensure(request: EnsureSessionRequest, options?: EnsureSessionOptions): Promise<unknown>
  stopDirect(request: StopSessionRequest): Promise<{ status: 'stopped' | 'already_stopped' }>
}

export function observeRuntimeStatus(
  deps: SessionRecoveryDeps,
  sessionId: number,
  status: 'idle' | 'turn_running' | 'turn_error' | 'background_running',
): void {
  const entry = deps.entries.get(sessionId)
  if (entry?.state !== 'active' || !entry.runtime) return
  deps.onStatusChanged(sessionId, status)
}

export function observeRuntimeTerminal(
  deps: SessionRecoveryDeps,
  sessionId: number,
  reason: string,
  failed = false,
): void {
  const entry = deps.entries.get(sessionId)
  if (!entry || entry.state === 'terminal' || entry.state === 'stopping') return
  deps.onSessionClosing(entry.sessionId)
  entry.runtime = null
  entry.state = 'terminal'
  const protectedTermination = reason === 'resource_killed' || reason === 'stalled'
  entry.terminal = {
    lastStatus: failed || protectedTermination ? 'failed' : 'ended',
    endedAt: deps.now(),
    endedReason: failed || protectedTermination ? 'runtime_failed' : 'runtime_ended',
    ...(protectedTermination ? { recoveryPending: true } : {}),
  }
  // 资源熔断/停滞先对外报 preparing：会话正在自动重启；收敛结束或放弃恢复时再报 ended/failed。
  deps.onStatusChanged(sessionId, protectedTermination ? 'preparing' : entry.terminal.lastStatus)
}

export async function failRuntime(deps: SessionRecoveryDeps, sessionId: number): Promise<void> {
  const entry = deps.entries.get(sessionId)
  if (!entry || entry.state === 'terminal') return
  if (entry.state === 'stopping' && entry.stoppingTerminal !== 'failed') return
  entry.state = 'stopping'
  entry.stoppingTerminal = 'failed'
  deps.onSessionClosing(entry.sessionId)
  entry.abort.abort()
  await entry.background
  if (entry.runtime) await entry.runtime.close('runtime_failed')
  publishTerminal(deps, entry, 'failed', 'runtime_failed')
}

export async function restartAfterResourceKill(
  deps: SessionRecoveryDeps,
  candidate: EnsureSessionRequest,
): Promise<void> {
  const { sessionId, taskId, agentId } = candidate
  if (deps.stoppedSessions.delete(sessionId)) {
    convergeTerminal(deps, sessionId, taskId, agentId, 'ended', 'stopped')
    return
  }
  const existing = deps.entries.get(sessionId)
  if (existing && existing.state !== 'terminal') return

  let recover = false
  try {
    recover = shouldRecoverResourceKill(sessionId, taskId)
  } catch (error) {
    console.error(
      `[session-manager] resource recovery classification failed for ${sessionId}:`,
      error,
    )
    recover = false
  }
  if (!recover) {
    convergeTerminal(deps, sessionId, taskId, agentId, 'failed', 'runtime_failed')
    return
  }

  // 内部恢复也要带上身份：否则 entry 没有 createdAt，之后服务端再 ensure 时会
  // 因为「请求有值、entry 缺值」被误判（这里按缺值不比较处理，但能带上就带上）。
  const createdAt = existing?.createdAt
  if (existing) deps.entries.delete(sessionId)
  try {
    await deps.ensure(
      {
        sessionId,
        taskId,
        agentId,
        recovery: true,
        ...(createdAt === undefined ? {} : { createdAt }),
      },
      { force: true },
    )
  } catch (error) {
    console.error(`[session-manager] resource recovery failed for ${sessionId}:`, error)
    convergeTerminal(deps, sessionId, taskId, agentId, 'failed', 'runtime_failed')
    return
  }

  // stop 可能落在「检查标记 → ensure」之间；ensure 后再次检查，停掉刚起来的 entry。
  if (deps.stoppedSessions.delete(sessionId)) {
    try {
      await deps.stopDirect({ sessionId, reason: 'close' })
    } catch {
      /* best-effort */
    }
  }
}

export function convergeTerminal(
  deps: SessionRecoveryDeps,
  sessionId: number,
  taskId: number,
  agentId: number,
  status: 'ended' | 'failed',
  reason: string,
): void {
  const entry = deps.entries.get(sessionId)
  if (!entry) {
    // ensure 抛错时 entry 已被移除；补一个 terminal entry，让状态上报/ack 正常收口。
    deps.entries.set(sessionId, {
      sessionId,
      taskId,
      agentId,
      state: 'terminal',
      runtime: null,
      background: Promise.resolve(),
      stopPromise: null,
      abort: new AbortController(),
      stoppingTerminal: null,
      terminal: {
        lastStatus: status,
        endedAt: deps.now(),
        endedReason: reason,
      },
    })
  } else if (entry.terminal) {
    entry.terminal = {
      lastStatus: status,
      endedAt: entry.terminal.endedAt,
      endedReason: reason,
    }
  } else {
    return
  }
  deps.onStatusChanged(sessionId, status)
}

export function publishTerminal(
  deps: SessionRecoveryDeps,
  entry: SessionEntry,
  status: 'ended' | 'failed',
  reason: string,
): void {
  entry.runtime = null
  entry.state = 'terminal'
  entry.terminal = {
    lastStatus: status,
    endedAt: deps.now(),
    endedReason: reason,
  }
  deps.onStatusChanged(entry.sessionId, status)
}
