/**
 * session/sink-factory — LongLivedSession 与 TurnSink 工厂 (v4.3)
 *
 * sink 接收 RuntimeOutput，写入 store（事务提交后广播）。
 * 无 store 时直接拒绝——store 是 history/realtime 同源的基础设施。
 */

import { buildReplyReminder } from '../services/reply-reminder'
import { SESSION_TERMINATED, TURN_ENDED, TURN_STARTED, TurnIdAllocator } from './control-facts'
import {
  MessageProjector,
  type ProjectionEffects,
  type SessionTerminalFact,
  type TurnEndedFact,
  type TurnStartedFact,
} from './message-projector'
import { serializeRawForStore } from './message-store/schema'
import { normalizedSessionMessageToSequencedEvent } from './normalized-message-event'
import { LongLivedSession } from './sdk-adapter'
import type { TurnSink } from './turn-executor'
import { makeSinkEvents } from './turn-executor'
import type { ProjectedSessionLifecycleEvent, SessionEntry } from './types'

/** createLongLivedSession 的参数 */
interface SessionCreationArgs {
  sessionId: number
  runtimeSession: import('../runtime/interface').IRuntimeSession
}

/**
 * 创建并启动 local RuntimeSessionHandle（Route S：组合 IRuntimeSession）。
 */
export function createLongLivedSession(
  args: SessionCreationArgs,
  sink: TurnSink,
): import('../runtime/interface').RuntimeSessionHandle {
  const session = new LongLivedSession({
    sessionId: args.sessionId,
    runtimeSession: args.runtimeSession,
    events: makeSinkEvents(sink),
  })
  session.start()
  return session
}

/** createBufferSink 的清理回调参数 */
export interface BufferSinkCleanup {
  entries: Map<number, SessionEntry>
  buffers: { remove(sessionId: number): void }
  clearIdleTimer: (sessionId: number) => void
  releaseMessageResources?: (entry: SessionEntry) => void
  onSessionDead?: (sessionId: number, error: { code: string; message: string }) => void
  onMessageStoreError?: (entry: SessionEntry, error: unknown) => void
  onTurnError?: (sessionId: number, error: { code: string; message: string }) => void
  onStatusChange?: (sessionId: number, newStatus: SessionEntry['status']) => void
  onTurnStarted?: (sessionId: number) => void
  onTurnEnded?: (sessionId: number) => void
  scheduleIdleTimer?: (sessionId: number) => void
  onProjectedLifecycle?: (event: ProjectedSessionLifecycleEvent) => void
}

function rawValue(value: unknown): unknown {
  return JSON.parse(serializeRawForStore(value))
}

/** 一个 turn 真正开始：状态、活跃时间与空闲计时都从这里推进（唯一的 turn 开始驱动）。 */
function applyTurnStarted(
  entry: SessionEntry,
  cleanup: BufferSinkCleanup,
  _fact: TurnStartedFact,
): void {
  if (
    entry.status === 'idle' ||
    entry.status === 'turn-error' ||
    entry.status === 'opening' ||
    entry.status === 'preparing'
  ) {
    entry.status = 'turn-running'
    entry.lastTurnAt = Date.now()
  }
  entry.lastActiveAt = Date.now()
  cleanup.scheduleIdleTimer?.(entry.sessionId)
  cleanup.onStatusChange?.(entry.sessionId, entry.status)
  cleanup.onTurnStarted?.(entry.sessionId)
}

function applyTurnEnded(
  entry: SessionEntry,
  cleanup: BufferSinkCleanup,
  fact: TurnEndedFact,
): void {
  // 无论 outcome/中断如何都要记录终态边界；放在 finally 保证排在下面 synthetic-prompt
  // push 之后执行，driver 被唤醒时这些 prompt 已在 TurnQueue 里。
  try {
    if (fact.outcome === 'turn-error') {
      entry.status = 'turn-error'
      cleanup.onStatusChange?.(entry.sessionId, 'turn-error')
      cleanup.scheduleIdleTimer?.(entry.sessionId)
      if (fact.errorMessage) {
        cleanup.onTurnError?.(entry.sessionId, {
          code: 'TURN_ERROR',
          message: fact.errorMessage,
        })
      }
      return
    }

    entry.status = 'idle'
    cleanup.onStatusChange?.(entry.sessionId, entry.status)
    cleanup.scheduleIdleTimer?.(entry.sessionId)

    if (fact.continuationPrompt && !entry.turnQueue.isClosed()) {
      try {
        entry.turnQueue.push({
          kind: 'synthetic-prompt',
          text: fact.continuationPrompt,
          source: 'background-command-continuation',
        })
        console.log(
          `[buffer-sink] session ${entry.sessionId} queued background command continuation`,
        )
      } catch {
        // turnQueue raced with close; the consumed continuation is intentionally not retried.
      }
    }

    if (fact.interrupted === true) return

    if (entry.replyReminderSent) {
      entry.replyReminderSent = false
    } else if (!entry.turnQueue.isClosed()) {
      const reminder = buildReplyReminder(entry)
      if (reminder) {
        entry.replyReminderSent = true
        try {
          entry.turnQueue.push({
            kind: 'synthetic-prompt',
            text: reminder,
            source: 'reply-reminder',
          })
        } catch {
          // turnQueue raced with close; reminder is best-effort.
        }
      }
    }
  } finally {
    cleanup.onTurnEnded?.(entry.sessionId)
  }
}

function applyTerminal(
  entry: SessionEntry,
  cleanup: BufferSinkCleanup,
  _fact: SessionTerminalFact,
): void {
  entry.buffer.markCompleted()
  cleanup.clearIdleTimer(entry.sessionId)
  cleanup.releaseMessageResources?.(entry)
  cleanup.entries.delete(entry.sessionId)
  cleanup.buffers.remove(entry.sessionId)
}

function createProjectionEffects(
  entry: SessionEntry,
  cleanup: BufferSinkCleanup,
): ProjectionEffects {
  return {
    broadcast: (message) => {
      entry.buffer.broadcast(normalizedSessionMessageToSequencedEvent(message))
      if (
        message.contentType === 'sdk_message' &&
        message.content !== null &&
        typeof message.content === 'object' &&
        !Array.isArray(message.content) &&
        (message.content as { type?: unknown }).type === 'result'
      ) {
        cleanup.onProjectedLifecycle?.({
          type: 'result',
          sessionId: entry.sessionId,
          taskId: entry.taskId,
          agentId: entry.agentId,
          seq: message.seq,
          data: message.content,
        })
      }
    },
    onRawActivity: () => {
      entry.lastRuntimeOutputAt = Date.now()
      entry.runtimeOutputCount++
    },
    onTurnStarted: (fact) => applyTurnStarted(entry, cleanup, fact),
    onTurnEnded: (fact) => applyTurnEnded(entry, cleanup, fact),
    onTerminal: (fact) => applyTerminal(entry, cleanup, fact),
    onControlFact: (fact, seq) => {
      entry.buffer.broadcast({
        sessionId: entry.sessionId,
        seq,
        timestamp: Date.now(),
        event: { kind: 'control_fact', data: fact },
      })
      const identity = {
        sessionId: entry.sessionId,
        taskId: entry.taskId,
        agentId: entry.agentId,
        seq,
      }
      if (fact.type === TURN_STARTED) {
        cleanup.onProjectedLifecycle?.({ type: TURN_STARTED, ...identity, fact })
      } else if (fact.type === TURN_ENDED) {
        cleanup.onProjectedLifecycle?.({ type: TURN_ENDED, ...identity, fact })
      } else {
        cleanup.onProjectedLifecycle?.({ type: SESSION_TERMINATED, ...identity, fact })
      }
    },
  }
}

/** Attach the daemon's readonly projection side for either local or Worker-owned writers. */
export function attachMessageProjection(
  entry: SessionEntry,
  cleanup: BufferSinkCleanup,
): MessageProjector {
  const reader = entry.messageReader
  if (!reader) throw new Error(`session ${entry.sessionId} has no message reader`)
  const projector = new MessageProjector({
    store: reader,
    effects: createProjectionEffects(entry, cleanup),
    observedThrough: reader.maxSeq(),
  })
  entry.projector = projector
  return projector
}

/**
 * 创建 session 的 TurnSink：RuntimeOutput → store 事务 → 广播 normalized。
 *
 * 无 store 时报错（不降级纯内存——history/realtime 必须同源）。
 */
export function createBufferSink(entry: SessionEntry, cleanup: BufferSinkCleanup): TurnSink {
  const writer = entry.messageWriter
  const reader = entry.messageReader
  const runtimeType = entry.runtimeType
  let pendingContinuationPrompt: string | null = null
  // Route S（进程内）路径的 turn 编号：与 worker 路径同一分配器实现，避免两处记账漂移。
  const turnIds = new TurnIdAllocator()
  if (!writer || !reader) {
    // Defensive legacy/error path only: active production sessions always create a store.
    // Never fabricate an in-memory projector because history/realtime must remain same-source.
    return {
      onRuntimeOutput: (output) => {
        // turn 开始标记不携带消息内容，无需 store：与下面的 turn 终态一样在内存里收口状态。
        if (output.turnStarted === true) {
          applyTurnStarted(entry, cleanup, { type: TURN_STARTED, turnId: turnIds.allocate() })
          return
        }
        console.error(`[buffer-sink] session ${entry.sessionId} has no store, rejecting output`)
      },
      onTerminal: (info) => {
        if (entry.status === 'closing') return
        if (info.status === 'error') {
          const errorInfo = { code: String(info.error.code), message: info.error.message }
          applyTerminal(entry, cleanup, {
            type: SESSION_TERMINATED,
            reason: 'dead',
            ...errorInfo,
          })
          cleanup.onSessionDead?.(entry.sessionId, errorInfo)
          return
        }
        applyTurnEnded(entry, cleanup, {
          type: TURN_ENDED,
          outcome: info.status,
          ...(info.status === 'turn-error' && info.errorMessage
            ? { errorMessage: info.errorMessage }
            : {}),
        })
      },
    }
  }
  const projector = attachMessageProjection(entry, cleanup)

  return {
    onRuntimeOutput: (output) => {
      if (entry.status === 'closing') return
      // Runtime 宣告「turn 真正开始」：进程内路径不落事实行（与本路径不落 turn 终态事实一致），
      // 直接推进状态；worker 路径由 worker 落 TurnStarted 事实后经 projector 走同一函数。
      if (output.turnStarted === true) {
        applyTurnStarted(entry, cleanup, { type: TURN_STARTED, turnId: turnIds.allocate() })
        return
      }
      const rawContent = serializeRawForStore(output.raw)

      // 序列化 normalized entries
      const normalizedEntries = output.normalized.map((msg) => JSON.stringify(msg))

      // 写入 store 事务（raw + normalized 直通，不做 echo 过滤——去重由前端负责）
      const result = writer.append(
        {
          runtimeType,
          kind: 'raw',
          contentType: output.rawContentType,
          refSeq: null,
          content: rawContent,
        },
        normalizedEntries.map((content) => ({
          runtimeType,
          kind: 'normalized' as const,
          contentType: 'sdk_message',
          refSeq: null,
          content,
        })),
      )

      if (output.continuationPrompt) pendingContinuationPrompt = output.continuationPrompt
      try {
        projector.projectThrough(result.committedThrough)
      } catch (error) {
        cleanup.onMessageStoreError?.(entry, error)
        console.error(`[buffer-sink] message projection failed for ${entry.sessionId}:`, error)
      }
    },
    onTerminal: (info) => {
      if (entry.status === 'closing') return
      if (info.status === 'error') {
        pendingContinuationPrompt = null
        // Registry 已声明有意关闭（例如 detector 先封住 session 再 cgroup.kill）时，
        // Runtime death 是关闭过程的预期副作用，不能抢先写 dead terminal 或删除 entry。
        const errorInfo = {
          code: String(info.error.code),
          message: info.error.message,
        }
        const fact = { type: SESSION_TERMINATED, reason: 'dead' as const, ...errorInfo }
        if (info.cause !== undefined) Object.assign(fact, { cause: rawValue(info.cause) })
        const normalized = JSON.stringify({ reason: fact.reason, ...errorInfo })
        try {
          const result = writer.append(
            {
              runtimeType,
              kind: 'raw',
              contentType: 'control_fact',
              refSeq: null,
              content: JSON.stringify(fact),
            },
            [
              {
                runtimeType,
                kind: 'normalized',
                contentType: SESSION_TERMINATED,
                refSeq: null,
                content: normalized,
              },
            ],
          )
          try {
            projector.projectThrough(result.committedThrough)
          } catch (projectionError) {
            cleanup.onMessageStoreError?.(entry, projectionError)
            console.error(
              `[buffer-sink] terminal message projection failed for ${entry.sessionId}:`,
              projectionError,
            )
          }
        } catch (error) {
          applyTerminal(entry, cleanup, fact)
          cleanup.onSessionDead?.(entry.sessionId, {
            code: 'MESSAGE_PROJECTION_FAILED',
            message: error instanceof Error ? error.message : String(error),
          })
          return
        }
        console.error(
          `[session-registry] session ${entry.sessionId} died: ${errorInfo.code} ${errorInfo.message}`,
        )
        cleanup.onSessionDead?.(entry.sessionId, errorInfo)
      } else {
        const fact = {
          type: TURN_ENDED,
          outcome: info.status,
          ...(info.status === 'turn-error' && info.errorMessage
            ? { errorMessage: info.errorMessage }
            : {}),
          ...(info.status === 'completed' && pendingContinuationPrompt
            ? { continuationPrompt: pendingContinuationPrompt }
            : {}),
        }
        pendingContinuationPrompt = null
        const result = writer.append(
          {
            runtimeType,
            kind: 'raw',
            contentType: 'control_fact',
            refSeq: null,
            content: JSON.stringify(fact),
          },
          [],
        )
        try {
          projector.projectThrough(result.committedThrough)
        } catch (projectionError) {
          cleanup.onMessageStoreError?.(entry, projectionError)
          console.error(
            `[buffer-sink] turn terminal message projection failed for ${entry.sessionId}:`,
            projectionError,
          )
        }
      }
    },
  }
}
