/**
 * 会话的停止与中断。
 *
 * 停止是最终意图：先记 stop 标记（资源熔断后的自动重启看到就收敛为 ended），再封住 entry、
 * abort prepare、关 Runtime、写终态。interrupt 只对运行中的回合/后台任务生效。
 */

import { RpcError } from '../errors'
import { ManagedRuntimeTerminatedError } from './managed-runtime-adapter'
import type { SessionEntry, StopSessionRequest } from './session-manager-contract'
import type { SessionOperations } from './session-operations'

export interface SessionStopDeps {
  readonly entries: Map<number, SessionEntry>
  /** 服务端已请求停止的会话；只用于拦截资源熔断后的自动重启，不拦正常 ensure。 */
  readonly stoppedSessions: Set<number>
  readonly operations: SessionOperations
  onSessionClosing(sessionId: number): void
  publishTerminal(entry: SessionEntry, status: 'ended' | 'failed', reason: string): void
}

export async function interrupt(
  deps: SessionStopDeps,
  sessionId: number,
): Promise<{ interrupted: true }> {
  const operation = deps.operations.runInOperationLane(sessionId, async () => {
    const entry = deps.entries.get(sessionId)
    if (entry?.state !== 'active' || !entry.runtime)
      throw new RpcError('SessionUnavailable', `会话 ${sessionId} 未在运行`)
    const status = entry.runtime.status()
    // 后台任务（父 turn 已结束、后台命令/子代理仍在跑）也要允许中断；
    // DSH 适配器的 interrupt 已专门处理这种情况。
    if (status !== 'turn_running' && status !== 'background_running')
      throw new RpcError('SessionUnavailable', `会话 ${sessionId} 没有正在执行的回合`)
    if (!entry.runtime.interrupt)
      throw new RpcError('SessionUnavailable', `会话 ${sessionId} 无法中断`)
    await entry.runtime.interrupt()
    return { interrupted: true as const }
  })
  return deps.operations.withOutcomeDeadline(operation, `Interrupt for Session ${sessionId}`)
}

export function closeLocal(
  deps: SessionStopDeps,
  sessionId: number,
  reason: 'close' | 'abandon',
): Promise<{ status: 'stopped' | 'already_stopped' }> {
  const operation = deps.operations.runInOperationLane(sessionId, () =>
    stopDirect(deps, { sessionId: sessionId, reason }),
  )
  return deps.operations.withOutcomeDeadline(operation, `${reason} for Session ${sessionId}`)
}

export function stop(
  deps: SessionStopDeps,
  request: StopSessionRequest,
): Promise<{ status: 'stopped' | 'already_stopped' }> {
  return deps.operations.runInOperationLane(request.sessionId, () => stopDirect(deps, request))
}

export function stopDirect(
  deps: SessionStopDeps,
  request: StopSessionRequest,
): Promise<{ status: 'stopped' | 'already_stopped' }> {
  // 停机/手工关闭都是最终意图：记下标记，资源熔断的自动重启看到就收敛为 ended。
  deps.stoppedSessions.add(request.sessionId)
  const entry = deps.entries.get(request.sessionId)
  if (!entry) return Promise.resolve({ status: 'already_stopped' })
  if (entry.state === 'terminal') return Promise.resolve({ status: 'already_stopped' })
  if (entry.stopPromise) return entry.stopPromise
  entry.state = 'stopping'
  deps.onSessionClosing(entry.sessionId)
  entry.abort.abort()
  const stopping = performStop(deps, entry, request.reason)
  entry.stopPromise = stopping
  void stopping.catch(() => {
    if (entry.stopPromise === stopping) entry.stopPromise = null
  })
  return stopping
}

export async function performStop(
  deps: SessionStopDeps,
  entry: SessionEntry,
  reason: string,
): Promise<{ status: 'stopped' }> {
  const endedReason =
    reason === 'computer_deleted' || reason === 'daemon_shutdown' ? reason : 'stopped'
  await entry.background
  if (entry.runtime) {
    try {
      await entry.runtime.close(reason)
    } catch (error) {
      if (error instanceof ManagedRuntimeTerminatedError) {
        deps.publishTerminal(entry, 'failed', 'runtime_failed')
        throw error.cause
      }
      throw error
    }
  }
  if (entry.stoppingTerminal === 'failed') {
    deps.publishTerminal(entry, 'failed', 'runtime_failed')
  } else {
    deps.publishTerminal(entry, 'ended', endedReason)
  }
  return { status: 'stopped' }
}
