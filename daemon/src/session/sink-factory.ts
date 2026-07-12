/**
 * session/sink-factory — LongLivedSession 与 TurnSink 工厂 (v4.3)
 *
 * sink 接收 RuntimeOutput，写入 store（事务提交后广播）。
 * 无 store 时直接拒绝——store 是 history/realtime 同源的基础设施。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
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

      // 确定 content_type
      const rawContentType = determineRawContentType(output.raw)

      // Runtime user echo: only write raw (daemon already wrote user_prompt normalized)
      if (rawContentType === 'user_prompt' && output.normalized.length > 0) {
        // Check if this is runtime echo by examining normalized content
        const firstNormalized = output.normalized[0] as Record<string, unknown>
        if (firstNormalized?.type === 'user') {
          // Echo: write only raw row, skip normalized
          store.append(
            {
              runtimeType,
              kind: 'raw',
              contentType: rawContentType,
              refSeq: null,
              content: serializeRawForStoreSafe(output.raw),
            },
            [],
          )
          return
        }
      }

      // 序列化 raw
      const rawContent = serializeRawForStoreSafe(output.raw)

      // 序列化 normalized entries
      const normalizedEntries = output.normalized.map((msg) => JSON.stringify(msg))

      const normalizedContentType = 'sdk_message'

      // 写入 store 事务
      const result = store.append(
        {
          runtimeType,
          kind: 'raw',
          contentType: rawContentType,
          refSeq: null,
          content: rawContent,
        },
        normalizedEntries.map((content) => ({
          runtimeType,
          kind: 'normalized' as const,
          contentType: normalizedContentType,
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
      }
    },
  }
}

/** 根据 raw fact 类型判断 content_type */
function determineRawContentType(raw: unknown): string {
  if (raw === null || raw === undefined) return 'unknown'
  if (typeof raw !== 'object') return 'unknown'

  const r = raw as Record<string, unknown>

  // 显式 aggregated_text 标识（Goose/KimiCode flush）
  if (typeof r.type === 'string') {
    if (r.type === 'aggregated_text') return 'aggregated_text'
    if (r.type === 'user') return 'user_prompt'
  }

  // Goose/Kimi delta_chunk（sessionUpdate 字段）
  if (typeof r.sessionUpdate === 'string') {
    if (r.sessionUpdate === 'agent_message_chunk' || r.sessionUpdate === 'agent_thought_chunk')
      return 'delta_chunk'
    if (r.sessionUpdate === 'tool_call' || r.sessionUpdate === 'tool_call_update')
      return 'durable_event'
    if (r.sessionUpdate === 'user_message_chunk') return 'user_prompt'
  }

  // ThreadItem（Codex）: 按 type 枚举识别
  if (typeof r.type === 'string') {
    const codexTypes = new Set([
      'userMessage',
      'agentMessage',
      'reasoning',
      'commandExecution',
      'fileChange',
      'mcpToolCall',
      'webSearch',
      'plan',
    ])
    if (codexTypes.has(r.type as string)) {
      if (r.type === 'userMessage') return 'user_prompt'
      return 'thread_item'
    }
  }

  // ThreadItem 无 type 字段但有标志字段（兼容旧格式）
  if (r.changes || r.command) return 'thread_item'

  // KimiCode delta event
  if (typeof r.type === 'string' && (r.type === 'assistant.delta' || r.type === 'thinking.delta'))
    return 'delta_chunk'

  return 'sdk_message'
}
