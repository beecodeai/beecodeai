/**
 * 会话的关闭、中断与失败收口。
 *
 * close/performClose 负责正常关闭（先停 Runtime，再写终态事实）；beginClose 供会杀死
 * Runtime 进程的调用方先封住会话；markSessionFailed 是失败收口入口；interrupt 与
 * settleBackgroundAfterInterrupt 处理中断后的后台活动收口。状态由 SessionRegistry 持有。
 */

import { RpcError } from '../errors'
import type { ScopeCleanupOutcome } from '../resources/interface'
import type { PromptDriverHandle } from '../services/runtime-session-factory'
import type { SessionStreamBufferManager } from './buffer'
import { SESSION_TERMINATED } from './control-facts'
import type { IdleTimerManager } from './idle-timer'
import {
  failMessageStream,
  failProjection,
  projectCommitted,
  releaseMessageResources,
} from './message-commit'
import { serializeRawForStore } from './message-store/schema'
import type { SessionMessageWriter } from './message-store/sqlite-store'
import type { SessionCloseCause, SessionCloseInfo, SessionEntry, SessionEntryStatus } from './types'
import {
  closeRuntimeOnce,
  failWorkerSessionWithCode,
  releaseFailedWorkerSession,
} from './worker-terminal'

const SESSION_STATUS_LABELS: Record<SessionEntryStatus, string> = {
  preparing: '准备中',
  opening: '启动中',
  idle: '空闲',
  turn_running: '轮次执行中',
  turn_error: '轮次出错',
  background_running: '后台任务运行中',
  closing: '关闭中',
}

function sessionStatusLabel(status: SessionEntryStatus): string {
  return SESSION_STATUS_LABELS[status]
}

export interface SessionCloseDeps {
  readonly entries: Map<number, SessionEntry>
  readonly promptDrivers: Map<number, PromptDriverHandle>
  readonly buffers: SessionStreamBufferManager
  readonly idleTimers: IdleTimerManager
  scheduleIdleCheck(sessionId: number): void
  clearTurnBaseline(sessionId: number): void
  releaseMessageResources(entry: SessionEntry): void
  releaseTurnWaiters(sessionId: number): void
  publishTerminalFallback(sessionId: number, error: { code: string; message: string }): void
  cancelPromptDriver(sessionId: number): void
  publishStatus(sessionId: number, status: SessionEntryStatus): void
  publishClosed(sessionId: number, info: SessionCloseInfo): void
  publishDead(sessionId: number, error: { code: string; message: string }): void
  isManagedWorker(entry: SessionEntry): boolean
  touch(sessionId: number): void
  requireEntry(sessionId: number): SessionEntry
}

export function settleBackgroundAfterInterrupt(deps: SessionCloseDeps, sessionId: number): void {
  const entry = deps.entries.get(sessionId)
  if (!entry) return
  if (!entry.jobActive && !entry.subagentActive) return
  entry.jobActive = false
  entry.subagentActive = false
  if (entry.status === 'background_running') {
    entry.status = 'idle'
    deps.publishStatus(sessionId, 'idle')
  }
  deps.scheduleIdleCheck(sessionId)
}

export async function interrupt(deps: SessionCloseDeps, sessionId: number): Promise<void> {
  const entry = deps.requireEntry(sessionId)
  if (entry.status === 'preparing' || entry.status === 'opening') {
    throw new RpcError(
      'SessionNotReady',
      `会话 ${sessionId} 仍处于${sessionStatusLabel(entry.status)}状态`,
    )
  }
  deps.touch(sessionId)
  await entry.session.interrupt()
}

export function beginClose(deps: SessionCloseDeps, sessionId: number): boolean {
  const entry = deps.entries.get(sessionId)
  if (!entry || entry.status === 'closing') return false
  entry.status = 'closing'
  deps.publishStatus(sessionId, 'closing')
  deps.idleTimers.cancel(sessionId)
  deps.cancelPromptDriver(sessionId)
  entry.turnQueue?.close()
  return true
}

export function close(
  deps: SessionCloseDeps,
  sessionId: number,
  terminalDetails: Record<string, unknown> & { closeCause?: SessionCloseCause } = {},
): Promise<ScopeCleanupOutcome | undefined> {
  const entry = deps.entries.get(sessionId)
  if (!entry) return Promise.resolve(undefined)
  if (!entry.closePromise) {
    const attempt = performClose(deps, entry, sessionId, terminalDetails)
    entry.closePromise = attempt
    void attempt.catch(() => {
      if (deps.entries.get(sessionId) === entry && entry.closePromise === attempt) {
        entry.closePromise = undefined
      }
    })
  }
  return entry.closePromise
}

export async function performClose(
  deps: SessionCloseDeps,
  entry: SessionEntry,
  sessionId: number,
  terminalDetails: Record<string, unknown> & { closeCause?: SessionCloseCause },
): Promise<ScopeCleanupOutcome | undefined> {
  const closingNotice =
    typeof terminalDetails.notice === 'string' && terminalDetails.notice.length > 0
      ? terminalDetails.notice
      : undefined
  // worker close 失败时终态由 Daemon 兜底写；暂存 notice/closeCause 让兜底路径也能带上原因。
  entry.closingNotice = closingNotice
  entry.closingCause =
    typeof terminalDetails.closeCause === 'string' ? terminalDetails.closeCause : undefined
  if (entry.status === 'preparing' || entry.status === 'opening') {
    console.log(
      `[session-registry] closing ${entry.status} session ${sessionId} (SDK not yet started)`,
    )
  }
  const closeInfo: SessionCloseInfo = {
    closeCause: terminalDetails.closeCause ?? 'manual',
    status: entry.status,
    lastActiveAt: entry.lastActiveAt,
    lastTurnAt: entry.lastTurnAt,
    lastRuntimeOutputAt: entry.lastRuntimeOutputAt,
  }
  beginClose(deps, sessionId)

  // Stop the Runtime before persisting the terminal. Closing is an irreversible
  // output boundary: sink ignores every late output/terminal while closing.
  let runtimeCloseError: unknown
  let cleanupOutcome: ScopeCleanupOutcome | undefined
  const failure = terminalDetails.failure as { code: string; message: string } | undefined
  if (entry.session) {
    try {
      await closeRuntimeOnce(entry, {
        closeInfo,
        details: terminalDetails,
        ...(failure === undefined ? {} : { failure }),
      })
      cleanupOutcome = entry.session.getCleanupOutcome?.()
    } catch (error) {
      runtimeCloseError = error
    }
  }

  // 失败收口且关闭本身成功：终态已由 Runtime 按根因写成 dead，这里只释放资源，
  // 不能再投影一条 closed。关闭抛错时不能早返回——要走下面的 failWorkerSessionWithCode
  // 兜底（reconcile + 落库），否则会出现「会话 failed 但一张失败卡片都没有」。
  if (failure !== undefined && runtimeCloseError === undefined) {
    entry.buffer.markCompleted()
    releaseMessageResources(deps, entry)
    deps.entries.delete(sessionId)
    deps.buffers.remove(sessionId)
    return cleanupOutcome
  }

  if (deps.isManagedWorker(entry) && !entry.messageWriter) {
    if (runtimeCloseError !== undefined) {
      if (
        runtimeCloseError instanceof RpcError &&
        runtimeCloseError.code === 'MessageProjectionFailed'
      ) {
        console.error(
          `[session-registry] final Worker message projection failed for ${sessionId}:`,
          runtimeCloseError,
        )
        entry.buffer.markCompleted()
        releaseMessageResources(deps, entry)
        deps.entries.delete(sessionId)
        deps.buffers.remove(sessionId)
        deps.publishClosed(sessionId, closeInfo)
        return cleanupOutcome
      }
      // Worker shutdown owns kill/reap/scope cleanup even when its close RPC
      // fails. The process is no longer retryable, so release the Registry
      // entry and expose a failed terminal instead of retaining a dead handle.
      failWorkerSessionWithCode(
        deps,
        sessionId,
        runtimeCloseError,
        failure === undefined ? 'RUNTIME_WORKER_CLOSE_FAILED' : 'RUNTIME_WORKER_SESSION_FAILED',
        entry.workerInstanceId,
        failure?.message,
      )
      throw runtimeCloseError
    }
    if (deps.entries.has(sessionId)) {
      const error = new Error(
        `managed Worker close completed without projecting a terminal fact for session ${sessionId}`,
      )
      console.error(`[session-registry] ${error.message}`)
      entry.buffer.markCompleted()
      releaseMessageResources(deps, entry)
      deps.entries.delete(sessionId)
      deps.buffers.remove(sessionId)
      deps.publishClosed(sessionId, closeInfo)
      return cleanupOutcome
    }
    console.log(
      `[session-registry] closed session=${sessionId} cause=${closeInfo.closeCause} status=${closeInfo.status} lastActiveAt=${closeInfo.lastActiveAt} lastTurnAt=${closeInfo.lastTurnAt ?? 'none'} lastRuntimeOutputAt=${closeInfo.lastRuntimeOutputAt}`,
    )
    deps.publishClosed(sessionId, closeInfo)
    return cleanupOutcome
  }

  if (runtimeCloseError !== undefined) throw runtimeCloseError

  // terminal 是已提交 control fact；projector 负责内部清理与 terminal wire。
  const timestamp = Date.now()
  if (entry.messageWriter) {
    let result: ReturnType<SessionMessageWriter['append']>
    try {
      const terminalFact = {
        type: SESSION_TERMINATED,
        reason: 'closed' as const,
        closeInfo,
        details: terminalDetails,
        ...(closingNotice ? { notice: closingNotice } : {}),
      }
      const terminalContent = JSON.stringify({
        reason: 'closed',
        closeCause: closeInfo.closeCause,
        ...(closingNotice ? { notice: closingNotice } : {}),
      })
      result = entry.messageWriter.append(
        {
          runtimeType: entry.runtimeType,
          kind: 'raw',
          contentType: 'control_fact',
          refSeq: null,
          content: JSON.stringify(terminalFact),
          createdAt: timestamp,
        },
        [
          {
            runtimeType: entry.runtimeType,
            kind: 'normalized',
            contentType: SESSION_TERMINATED,
            refSeq: null,
            content: terminalContent,
            createdAt: timestamp,
          },
        ],
      )
    } catch (err) {
      console.error(
        `[session-registry] store write failed on close ${sessionId}, not broadcasting:`,
        err,
      )
      failProjection(deps, entry, err)
      return cleanupOutcome
    }
    try {
      projectCommitted(entry, result.committedThrough, result.normalizedMessages)
    } catch (projectionError) {
      failMessageStream(deps, entry, projectionError)
      console.error(
        `[session-registry] final message projection failed on close ${sessionId}:`,
        projectionError,
      )
      entry.buffer.markCompleted()
      releaseMessageResources(deps, entry)
      deps.entries.delete(sessionId)
      deps.buffers.remove(sessionId)
      deps.publishClosed(sessionId, closeInfo)
      return cleanupOutcome
    }
  } else {
    console.error(`[session-registry] no store for session ${sessionId} on close`)
  }
  // Projector terminal effect owns normal-path cleanup. The no-projector
  // fallback still needs the legacy cleanup because it has no durable effect.
  if (!entry.projector) {
    entry.buffer.markCompleted()
    releaseMessageResources(deps, entry)
    deps.entries.delete(sessionId)
    deps.buffers.remove(sessionId)
  }

  // 通知上层更新 DB 的 endedAt（与 onSessionDead 互斥）
  console.log(
    `[session-registry] closed session=${sessionId} cause=${closeInfo.closeCause} status=${closeInfo.status} lastActiveAt=${closeInfo.lastActiveAt} lastTurnAt=${closeInfo.lastTurnAt ?? 'none'} lastRuntimeOutputAt=${closeInfo.lastRuntimeOutputAt}`,
  )
  deps.publishClosed(sessionId, closeInfo)
  return cleanupOutcome
}

export async function closeAll(
  deps: SessionCloseDeps,
  terminalDetails: Record<string, unknown> & { closeCause?: SessionCloseCause } = {},
): Promise<void> {
  const errors: unknown[] = []
  for (const sessionId of [...deps.entries.keys()]) {
    try {
      await close(deps, sessionId, terminalDetails)
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, 'failed to close all sessions')
}

export function markSessionFailed(
  deps: SessionCloseDeps,
  sessionId: number,
  reason: string,
  cause?: unknown,
): boolean {
  const entry = deps.entries.get(sessionId)
  if (!entry) return false
  if (entry.status === 'closing') return false

  const prevStatus = entry.status
  entry.status = 'closing'
  deps.idleTimers.cancel(sessionId)
  deps.cancelPromptDriver(sessionId)

  // Write terminal to store + buffer so subscribers see the failure
  const timestamp = Date.now()
  if (entry.messageWriter) {
    try {
      const terminalFact = {
        type: SESSION_TERMINATED,
        reason: 'dead' as const,
        code: 'SESSION_FAILED',
        message: reason,
        ...(cause === undefined ? {} : { cause: JSON.parse(serializeRawForStore(cause)) }),
      }
      const terminalContent = JSON.stringify({
        reason: 'dead',
        code: 'SESSION_FAILED',
        message: reason,
      })
      const result = entry.messageWriter.append(
        {
          runtimeType: entry.runtimeType,
          kind: 'raw',
          contentType: 'control_fact',
          refSeq: null,
          content: JSON.stringify(terminalFact),
          createdAt: timestamp,
        },
        [
          {
            runtimeType: entry.runtimeType,
            kind: 'normalized',
            contentType: SESSION_TERMINATED,
            refSeq: null,
            content: terminalContent,
            createdAt: timestamp,
          },
        ],
      )
      projectCommitted(entry, result.committedThrough, result.normalizedMessages)
    } catch (err) {
      console.error(`[session-registry] store write failed on markSessionFailed ${sessionId}:`, err)
      failProjection(deps, entry, err)
      return true
    }
  } else {
    console.error(`[session-registry] no store for session ${sessionId} on markSessionFailed`)
  }
  if (!entry.projector) {
    entry.buffer.markCompleted()
    deps.entries.delete(sessionId)
    deps.buffers.remove(sessionId)
  }

  deps.publishStatus(sessionId, 'closing')

  // 失败收口：根因随这一次 close 交给 Runtime；后面的 failRuntime → performClose 会复用
  // 同一个 promise，worker 只收到一次 close（第二次会被 409 拒掉、顶掉根因终态）。
  void closeRuntimeOnce(entry, {
    failure: { code: 'RUNTIME_WORKER_SESSION_FAILED', message: reason },
  }).catch((closeError) => {
    if (deps.isManagedWorker(entry) && !entry.messageWriter) {
      releaseFailedWorkerSession(deps, sessionId, closeError)
    }
  })

  // Close turnQueue
  if (entry.turnQueue) {
    try {
      entry.turnQueue.close()
    } catch {
      /* best-effort */
    }
  }

  deps.promptDrivers.delete(sessionId)

  // Notify upper layer — DB cleanup + WS broadcast
  deps.publishDead(sessionId, {
    code: 'SESSION_FAILED',
    message: reason,
  })

  console.error(
    `[session-registry] session ${sessionId} marked as failed (prev_status=${prevStatus}): ${reason}`,
  )
  return true
}

export function listTurnRunningEntries(deps: SessionCloseDeps): SessionEntry[] {
  const result: SessionEntry[] = []
  for (const entry of deps.entries.values()) {
    if (entry.status === 'closing') continue
    if (entry.turnActive || entry.subagentActive) result.push(entry)
  }
  return result
}
