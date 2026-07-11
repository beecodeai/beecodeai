/**
 * session/sink-factory — LongLivedSession 与 TurnSink 工厂
 *
 * v4.3: sink 支持 store-aware 写入。有 store 时走 store 事务→广播；
 *       无 store 时降级为纯内存广播（兼容测试和过渡期）。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { IMessageStore } from './message-store/interface'
import { LongLivedSession } from './sdk-adapter'
import type { TurnSink } from './turn-executor'
import { makeSinkEvents } from './turn-executor'
import type { SessionEntry } from './types'

/** createLongLivedSession 的参数 */
interface SessionCreationArgs {
  sessionId: string
  runtimeSession: import('../runtime/interface').IRuntimeSession
}

/**
 * 创建 LongLivedSession（Route S 路径：代理 IRuntimeSession）。
 */
export function createLongLivedSession(
  args: SessionCreationArgs,
  _promptStream: AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>,
  sink: TurnSink,
): LongLivedSession {
  return new LongLivedSession({
    sessionId: args.sessionId,
    runtimeSession: args.runtimeSession,
    events: makeSinkEvents(sink),
  })
}

/** createBufferSink 的清理回调参数 */
interface BufferSinkCleanup {
  entries: Map<string, SessionEntry>
  buffers: { remove(sessionId: string): void }
  clearIdleTimer: (sessionId: string) => void
  store?: IMessageStore
  onSessionDead?: (sessionId: string, error: { code: string; message: string }) => void
  /** 运行中 turn 出错（如 Provider 400）回调 */
  onTurnError?: (sessionId: string, error: { code: string; message: string }) => void
  onStatusChange?: (sessionId: string, newStatus: SessionEntry['status']) => void
}

/**
 * 创建 session 的 TurnSink：写入 store（如有）→ 广播。
 *
 * v4.3: 有 store 时走 append 事务 + 广播 normalized；
 *       无 store 时降级为 buffer.broadcast（测试/兼容）。
 */
export function createBufferSink(entry: SessionEntry, cleanup: BufferSinkCleanup): TurnSink {
  const store = cleanup.store ?? entry.store
  const runtimeType = '' // TODO: 从 entry 获取 runtimeType

  return {
    onSdkMessage: (msg: SDKMessage) => {
      if (store) {
        // 写入 store：raw + normalized
        const content = JSON.stringify(msg)
        const result = store.append(
          {
            runtimeType,
            kind: 'raw',
            contentType: 'sdk_message',
            refSeq: null,
            content,
          },
          [
            {
              runtimeType,
              kind: 'normalized',
              contentType: 'sdk_message',
              refSeq: null,
              content,
            },
          ],
        )
        // 按顺序广播每条 normalized
        const timestamp = Date.now()
        for (const seq of result.normalizedSeqs) {
          entry.buffer.broadcast({
            seq,
            sessionId: entry.sessionId,
            timestamp,
            event: { kind: 'sdk', data: msg },
          })
        }
      } else {
        // 降级：直接广播（seq 来自 buffer 内部计数，仅测试用）
        entry.buffer.broadcast({
          seq: 0,
          sessionId: entry.sessionId,
          timestamp: Date.now(),
          event: { kind: 'sdk', data: msg },
        })
      }
    },
    onTerminal: (info) => {
      if (info.status === 'error') {
        const errorInfo = {
          code: String(info.error.code),
          message: info.error.message,
        }
        const terminalEvent = {
          kind: 'terminal' as const,
          reason: 'dead' as const,
          sessionId: entry.sessionId,
          error: errorInfo,
        }

        if (store) {
          // 写 terminal raw + session_terminated normalized
          const terminalContent = JSON.stringify({ ...errorInfo, reason: 'dead' })
          const result = store.append(
            {
              runtimeType,
              kind: 'raw',
              contentType: 'terminal',
              refSeq: null,
              content: terminalContent,
            },
            [
              {
                runtimeType,
                kind: 'normalized',
                contentType: 'session_terminated',
                refSeq: null,
                content: terminalContent,
              },
            ],
          )
          const timestamp = Date.now()
          for (const seq of result.normalizedSeqs) {
            entry.buffer.broadcast({
              seq,
              sessionId: entry.sessionId,
              timestamp,
              event: terminalEvent,
            })
          }
        } else {
          entry.buffer.broadcast({
            seq: 0,
            sessionId: entry.sessionId,
            timestamp: Date.now(),
            event: terminalEvent,
          })
        }

        entry.buffer.markCompleted()
        cleanup.clearIdleTimer(entry.sessionId)
        cleanup.entries.delete(entry.sessionId)
        cleanup.buffers.remove(entry.sessionId)
        console.error(
          `[session-registry] session ${entry.sessionId} died: ${info.error.code} ${info.error.message}`,
        )
        if (info.cause instanceof Error && info.cause.stack) {
          console.error(`[session-registry] cause stack:\n${info.cause.stack}`)
        } else if (info.cause !== undefined) {
          console.error('[session-registry] cause:', info.cause)
        }
        cleanup.onSessionDead?.(entry.sessionId, errorInfo)
      } else if (info.status === 'turn-error') {
        entry.status = 'turn-error'
        cleanup.onStatusChange?.(entry.sessionId, 'turn-error')
        if (info.errorMessage) {
          cleanup.onTurnError?.(entry.sessionId, {
            code: 'TURN_ERROR',
            message: info.errorMessage,
          })
        }
      } else {
        entry.status = 'idle'
        cleanup.onStatusChange?.(entry.sessionId, entry.status)
      }
    },
  }
}
