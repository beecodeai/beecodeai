/**
 * session/sink-factory — LongLivedSession 与 TurnSink 工厂 (v4.3)
 *
 * sink 接收 RuntimeOutput，写入 store（事务提交后广播）。
 * 无 store 时直接拒绝——store 是 history/realtime 同源的基础设施。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { checkReplyReminder } from '../services/reply-reminder'
import type { IMessageStore } from './message-store/interface'
import { serializeRawForStoreSafe } from './message-store/schema'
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
  onTurnError?: (sessionId: string, error: { code: string; message: string }) => void
  onStatusChange?: (sessionId: string, newStatus: SessionEntry['status']) => void
}

/**
 * 创建 session 的 TurnSink：RuntimeOutput → store 事务 → 广播 normalized。
 *
 * 无 store 时报错（不降级纯内存——history/realtime 必须同源）。
 */
export function createBufferSink(entry: SessionEntry, cleanup: BufferSinkCleanup): TurnSink {
  const store = cleanup.store ?? entry.store
  const runtimeType = entry.runtimeType

  return {
    onRuntimeOutput: (output) => {
      if (!store) {
        console.error(`[buffer-sink] session ${entry.sessionId} has no store, dropping output`)
        return
      }

      // 序列化 raw
      const rawContent = serializeRawForStoreSafe(output.raw)

      // 序列化 normalized entries
      const normalizedEntries = output.normalized.map((msg) => JSON.stringify(msg))

      // 写入 store 事务（raw + normalized 直通，不做 echo 过滤——去重由前端负责）
      const result = store.append(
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

      // 广播每条 normalized
      const timestamp = Date.now()
      for (let i = 0; i < result.normalizedSeqs.length; i++) {
        const seq = result.normalizedSeqs[i]
        const msg = output.normalized[i]
        entry.buffer.broadcast({
          seq,
          sessionId: entry.sessionId,
          timestamp,
          event: { kind: 'sdk', data: msg as SDKMessage },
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
          console.error(
            `[buffer-sink] no store for session ${entry.sessionId}, terminal event not broadcast`,
          )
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

        // ── Reply Reminder 检查（Runtime 无关，所有 Runtime 统一走这里）──
        // 安全阀：上一轮已推送过提醒 → 本轮跳过检查并复位（等价 stop_hook_active）
        if (entry.replyReminderSent) {
          entry.replyReminderSent = false
        } else if (
          entry.taskId &&
          entry.agentId &&
          entry.turnQueue &&
          !entry.turnQueue.isClosed()
        ) {
          const reminder = checkReplyReminder(entry.taskId, entry.agentId)
          if (reminder) {
            entry.replyReminderSent = true
            try {
              entry.turnQueue.push({
                kind: 'synthetic-prompt',
                text: reminder,
                source: 'reply-reminder',
              })
            } catch {
              // turnQueue 已关闭 → 静默跳过
            }
          }
        }
      }
    },
  }
}
