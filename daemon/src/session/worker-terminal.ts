/**
 * managed Worker 会话的死亡终态兜底。
 *
 * Worker 进程异常退出时，daemon 先把已提交的尾部消息对账投影，再尝试把 SessionTerminated
 * 终态事实写进 store；两者都失败时通过 terminal-fallback 通道 fail closed，避免会话静默停在旧状态。
 * 状态由 SessionRegistry 持有，通过 deps 传入。
 */

import { RpcError } from '../errors'
import type { RuntimeSessionCloseContext } from '../runtime/interface'
import type { SessionStreamBufferManager } from './buffer'
import { SESSION_TERMINATED } from './control-facts'
import type { IdleTimerManager } from './idle-timer'
import { ControlFactSchema } from './message-projector'
import { SessionMessageWriter } from './message-store/sqlite-store'
import type { SessionEntry } from './types'

export interface WorkerTerminalDeps {
  readonly entries: Map<number, SessionEntry>
  readonly buffers: SessionStreamBufferManager
  readonly idleTimers: IdleTimerManager
  isManagedWorker(entry: SessionEntry): boolean
  cancelPromptDriver(sessionId: number): void
  publishDead(sessionId: number, error: { code: string; message: string }): void
  publishTerminalFallback(sessionId: number, error: { code: string; message: string }): void
  releaseMessageResources(entry: SessionEntry): void
}

export function failWorkerSession(
  deps: WorkerTerminalDeps,
  sessionId: number,
  error: unknown,
  workerInstanceId: string,
): void {
  failWorkerSessionWithCode(deps, sessionId, error, 'RUNTIME_WORKER_EXITED', workerInstanceId)
}

export function failWorkerSessionWithCode(
  deps: WorkerTerminalDeps,
  sessionId: number,
  error: unknown,
  code: string,
  workerInstanceId?: string,
  /** 兜底终态优先写根因（例如受理超时），关闭阶段的报错留在日志里当诊断。 */
  messageOverride?: string,
): void {
  const entry = deps.entries.get(sessionId)
  if (!entry) return
  let message = messageOverride ?? (error instanceof Error ? error.message : String(error))
  let terminalCommitted = false
  if (deps.isManagedWorker(entry) && !entry.messageWriter) {
    const reconciled = reconcileWorkerTail(entry, message, code, workerInstanceId)
    message = reconciled.message
    terminalCommitted = reconciled.terminalCommitted
  }
  if (
    !terminalCommitted &&
    deps.entries.has(sessionId) &&
    deps.isManagedWorker(entry) &&
    !entry.messageWriter
  ) {
    const persisted = persistWorkerDeadTerminal(entry, code, message, workerInstanceId)
    message = persisted.message
    terminalCommitted = persisted.committed
  }
  const releasedMessage = releaseFailedWorkerSession(
    deps,
    sessionId,
    message,
    workerInstanceId,
    true,
  )
  if (releasedMessage !== undefined) message = releasedMessage
  if (message !== undefined) {
    deps.publishDead(sessionId, { code, message })
    // 事实已提交时由投影驱动终态；事实缺失（store 不可写）时走回退通道，fail closed。
    if (!terminalCommitted) deps.publishTerminalFallback(sessionId, { code, message })
  }
}

export function releaseFailedWorkerSession(
  deps: WorkerTerminalDeps,
  sessionId: number,
  error: unknown,
  workerInstanceId?: string,
  tailReconciled = false,
): string | undefined {
  const entry = deps.entries.get(sessionId)
  if (!entry) return undefined
  if (!deps.isManagedWorker(entry) || !entry.projector || entry.messageWriter) {
    throw new RpcError('InvalidParams', `会话 ${sessionId} 不是受管的 Worker 会话`)
  }

  let message = error instanceof Error ? error.message : String(error)
  if (!tailReconciled)
    message = reconcileWorkerTail(entry, message, 'RUNTIME_WORKER_EXITED', workerInstanceId).message
  if (!deps.entries.has(sessionId)) return message

  entry.buffer.markCompleted()
  deps.idleTimers.cancel(sessionId)
  deps.cancelPromptDriver(sessionId)
  entry.turnQueue?.close()
  try {
    deps.releaseMessageResources(entry)
  } catch (closeError) {
    message = `${message}; message resource cleanup failed: ${
      closeError instanceof Error ? closeError.message : String(closeError)
    }`
  }
  deps.entries.delete(sessionId)
  deps.buffers.remove(sessionId)
  return message
}

export function closeRuntimeOnce(
  entry: SessionEntry,
  context: RuntimeSessionCloseContext,
): Promise<unknown> {
  if (entry.runtimeClose === undefined) {
    const attempt = Promise.resolve(entry.session.close(context))
    entry.runtimeClose = attempt
    // 关闭失败要允许重试（registry.close 对失败的 closePromise 也是这么处理的），
    // 只有成功的那一次才锁住，避免并发/后到的调用重复发 close。
    void attempt.catch(() => {
      if (entry.runtimeClose === attempt) entry.runtimeClose = undefined
    })
  }
  return entry.runtimeClose
}

export function reconcileWorkerTail(
  entry: SessionEntry,
  message: string,
  code: string,
  workerInstanceId?: string,
): { message: string; terminalCommitted: boolean } {
  if (!entry.projector) return { message, terminalCommitted: false }
  const terminalCommitted =
    entry.messageReader?.listAfterUnbounded(entry.projector.observedThrough).some((row) => {
      if (row.kind !== 'raw' || row.contentType !== 'control_fact') return false
      const fact = ControlFactSchema.safeParse(row.content)
      if (!fact.success) return false
      if (fact.data.type !== SESSION_TERMINATED) return false
      return (
        fact.data.reason === 'dead' &&
        fact.data.code === code &&
        (workerInstanceId === undefined || fact.data.workerInstanceId === workerInstanceId)
      )
    }) ?? false
  try {
    entry.projector.projectRemaining()
  } catch (projectionError) {
    if (workerInstanceId) {
      console.error('[session-registry] final Worker message projection failed', {
        sessionId: entry.sessionId,
        workerInstanceId,
        operation: 'projectRemaining',
        observedThrough: entry.projector.observedThrough,
        committedThrough: null,
        messageStorePath: entry.messageStorePath,
        error: errorDetails(projectionError),
      })
    }
    return {
      message: `${message}; final message reconciliation failed: ${
        projectionError instanceof Error ? projectionError.message : String(projectionError)
      }`,
      terminalCommitted,
    }
  }
  return { message, terminalCommitted }
}

export function persistWorkerDeadTerminal(
  entry: SessionEntry,
  code: string,
  message: string,
  workerInstanceId?: string,
): { message: string; committed: boolean } {
  const storePath = entry.messageStorePath
  if (!storePath || !entry.projector) return { message, committed: false }
  const timestamp = Date.now()
  const notice = entry.closingNotice
  const closeCause = entry.closingCause
  let writer: SessionMessageWriter | undefined
  let committed = false
  try {
    writer = new SessionMessageWriter(entry.sessionId, storePath)
    const result = writer.append(
      {
        runtimeType: entry.runtimeType,
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({
          type: SESSION_TERMINATED,
          reason: 'dead',
          code,
          message,
          ...(notice ? { notice } : {}),
          ...(closeCause ? { closeCause } : {}),
          ...(workerInstanceId ? { workerInstanceId } : {}),
        }),
        createdAt: timestamp,
      },
      [
        {
          runtimeType: entry.runtimeType,
          kind: 'normalized',
          contentType: SESSION_TERMINATED,
          refSeq: null,
          content: JSON.stringify({
            reason: 'dead',
            code,
            message,
            ...(closeCause ? { closeCause } : {}),
            ...(notice ? { notice } : {}),
          }),
          createdAt: timestamp,
        },
      ],
    )
    entry.projector.projectThrough(result.committedThrough)
    committed = true
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith('message writer lease is held:'))) {
      message = `${message}; dead terminal persistence failed: ${
        error instanceof Error ? error.message : String(error)
      }`
    }
  } finally {
    try {
      writer?.close()
    } catch (error) {
      message = `${message}; dead terminal writer close failed: ${
        error instanceof Error ? error.message : String(error)
      }`
    }
  }
  return { message, committed }
}

export function errorDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { value: error }
  const details: Record<string, unknown> = { name: error.name, message: error.message }
  for (const property of Object.getOwnPropertyNames(error)) {
    details[property] = Reflect.get(error, property)
  }
  return details
}
