/**
 * 会话消息流的写入、提交区间投影与失败收尾。
 *
 * 这里的函数都围绕一个 SessionEntry 与它的 message store：用户输入落库、把已提交区间投影给
 * 订阅者、投影/读取失败时收口会话并释放 reader/writer。状态仍由 SessionRegistry 持有，
 * 通过 deps 传入。
 */

import type { SessionStreamBufferManager } from './buffer'
import type { IdleTimerManager } from './idle-timer'
import type { SessionMessageWriter } from './message-store/sqlite-store'
import type { NormalizedSessionMessage } from './message-store/types'
import { normalizedSessionMessageToSequencedEvent } from './normalized-message-event'
import type { BufferSinkCleanup } from './sink-factory'
import type { ProjectedSessionLifecycleEvent, SessionEntry, SessionEntryStatus } from './types'

export interface SinkCleanupDeps {
  readonly entries: Map<number, SessionEntry>
  readonly buffers: SessionStreamBufferManager
  cancelIdleTimer(sessionId: number): void
  releaseMessageResources(entry: SessionEntry): void
  failMessageStore(sessionId: number, error: unknown): void
  publishDead(sessionId: number, error: { code: string; message: string }): void
  publishTurnError(sessionId: number, error: { code: string; message: string }): void
  publishStatus(sessionId: number, status: SessionEntryStatus): void
  recordInputConsumed(sessionId: number, inputId: string): void
  recordTurnSettled(sessionId: number): void
  scheduleIdleCheck(sessionId: number): void
  publishProjectedLifecycle(event: ProjectedSessionLifecycleEvent): void
  contextResetCandidate(sessionId: number, outcome: 'completed' | 'turn-error'): void
  replyReminderCandidate(sessionId: number): void
  briefingDueCandidate(sessionId: number): void
}

export interface MessageCommitDeps {
  readonly entries: Map<number, SessionEntry>
  readonly buffers: SessionStreamBufferManager
  readonly idleTimers: IdleTimerManager
  cancelPromptDriver(sessionId: number): void
  publishDead(sessionId: number, error: { code: string; message: string }): void
  clearTurnBaseline(sessionId: number): void
  releaseTurnWaiters(sessionId: number): void
}

export function writeUserPrompt(deps: MessageCommitDeps, sessionId: number, text: string): void {
  const entry = deps.entries.get(sessionId)
  if (!entry?.messageWriter) return
  let result: ReturnType<SessionMessageWriter['append']>
  try {
    const rawContent = JSON.stringify({ role: 'user', content: text })
    const normContent = JSON.stringify({ text })
    result = entry.messageWriter.append(
      {
        runtimeType: entry.runtimeType,
        kind: 'raw',
        contentType: 'user_prompt',
        refSeq: null,
        content: rawContent,
      },
      [
        {
          runtimeType: entry.runtimeType,
          kind: 'normalized',
          contentType: 'user_prompt',
          refSeq: null,
          content: normContent,
        },
      ],
    )
  } catch (err) {
    console.error(`[session-registry] writeUserPrompt failed for ${sessionId}:`, err)
    failProjection(deps, entry, err)
    return
  }
  try {
    projectCommitted(entry, result.committedThrough, result.normalizedMessages)
  } catch (projectionError) {
    failMessageStream(deps, entry, projectionError)
    console.error(
      `[session-registry] user prompt projection failed for ${sessionId}:`,
      projectionError,
    )
  }
}

export function projectCommitted(
  entry: SessionEntry,
  committedThrough: number | undefined,
  fallbackMessages: NormalizedSessionMessage[],
): void {
  if (entry.projector) {
    if (committedThrough === undefined) {
      throw new Error(`missing committedThrough for session ${entry.sessionId}`)
    }
    entry.projector.projectThrough(committedThrough)
    return
  }
  for (const message of fallbackMessages) {
    entry.buffer.broadcast(normalizedSessionMessageToSequencedEvent(message))
  }
}

export function failProjection(deps: MessageCommitDeps, entry: SessionEntry, error: unknown): void {
  if (!deps.entries.has(entry.sessionId)) return
  let message = error instanceof Error ? error.message : String(error)
  entry.buffer.markCompleted()
  deps.idleTimers.cancel(entry.sessionId)
  deps.cancelPromptDriver(entry.sessionId)
  entry.turnQueue?.close()
  try {
    releaseMessageResources(deps, entry)
  } catch (closeError) {
    message = `${message}; message resource cleanup failed: ${
      closeError instanceof Error ? closeError.message : String(closeError)
    }`
  }
  deps.entries.delete(entry.sessionId)
  deps.buffers.remove(entry.sessionId)
  deps.publishDead(entry.sessionId, {
    code: 'MESSAGE_PROJECTION_FAILED',
    message,
  })
}

export function failMessageStream(
  deps: MessageCommitDeps,
  entry: SessionEntry,
  error: unknown,
): void {
  if (!deps.entries.has(entry.sessionId)) return
  entry.buffer.fail(error)
}

export function failMessageStore(deps: MessageCommitDeps, sessionId: number, error: unknown): void {
  const entry = deps.entries.get(sessionId)
  if (entry) {
    entry.buffer.fail(error)
    console.error(`[session-registry] message store read failed for ${sessionId}:`, error)
  }
}

export function releaseMessageResources(deps: MessageCommitDeps, entry: SessionEntry): void {
  deps.clearTurnBaseline(entry.sessionId)
  deps.releaseTurnWaiters(entry.sessionId)
  const errors: unknown[] = []
  entry.projector = undefined
  try {
    entry.messageReader?.close()
  } catch (error) {
    errors.push(error)
  }
  entry.messageReader = undefined
  try {
    entry.messageWriter?.close()
  } catch (error) {
    errors.push(error)
  }
  entry.messageWriter = undefined
  entry.messageStorePath = undefined
  if (errors.length > 0) throw new AggregateError(errors, 'failed to release message resources')
}

export function makeSinkCleanup(deps: SinkCleanupDeps): BufferSinkCleanup {
  return {
    entries: deps.entries,
    buffers: deps.buffers,
    clearIdleTimer: (sessionId: number) => deps.cancelIdleTimer(sessionId),
    releaseMessageResources: (entry: SessionEntry) => deps.releaseMessageResources(entry),
    onMessageStoreError: (entry: SessionEntry, error: unknown) =>
      deps.failMessageStore(entry.sessionId, error),
    onSessionDead: (sessionId: number, error: { code: string; message: string }) =>
      deps.publishDead(sessionId, error),
    onTurnError: (sessionId: number, error: { code: string; message: string }) =>
      deps.publishTurnError(sessionId, error),
    onStatusChange: (sessionId: number, status: SessionEntryStatus) =>
      deps.publishStatus(sessionId, status),
    onInputConsumed: (sessionId: number, inputId: string) =>
      deps.recordInputConsumed(sessionId, inputId),
    onTurnEnded: (sessionId: number, outcome: 'completed' | 'turn-error') => {
      deps.recordTurnSettled(sessionId)
      deps.contextResetCandidate(sessionId, outcome)
    },
    onReplyReminderCandidate: (sessionId: number) => deps.replyReminderCandidate(sessionId),
    onBriefingDueCandidate: (sessionId: number) => deps.briefingDueCandidate(sessionId),
    scheduleIdleTimer: (sessionId: number) => deps.scheduleIdleCheck(sessionId),
    onProjectedLifecycle: (event: ProjectedSessionLifecycleEvent) =>
      deps.publishProjectedLifecycle(event),
  }
}
