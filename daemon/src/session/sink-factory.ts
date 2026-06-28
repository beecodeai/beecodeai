/**
 * session/sink-factory — LongLivedSession 与 TurnSink 工厂
 *
 * 从 SessionRegistry 提取的工厂函数，将 session/sink 创建逻辑独立为无状态模块。
 * 通过回调参数注入 registry 引用，避免循环依赖。
 */

import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { SessionStreamBuffer } from './buffer'
import type { QueryFactory } from './sdk-adapter'
import { LongLivedSession } from './sdk-adapter'
import type { TurnSink } from './turn-executor'
import { makeSinkEvents } from './turn-executor'
import type { SessionEntry } from './types'

/** createLongLivedSession 的参数（对应 OpenSessionArgs 中与 session 创建相关的字段） */
interface SessionCreationArgs {
  sessionId: string
  runtimeSession?: import('../runtime/interface').IRuntimeSession
  options?: import('@anthropic-ai/claude-agent-sdk').Options
  queryFactory?: QueryFactory
}

/**
 * 根据 args 选择创建 LongLivedSession 的路径：
 * - runtimeSession 存在 → Route S（Codex 等非 Claude Runtime）
 * - 否则 → Claude 兼容路径（Options + prompt 直接创建 SDK query）
 */
export function createLongLivedSession(
  args: SessionCreationArgs,
  promptStream: AsyncIterable<SDKUserMessage>,
  sink: TurnSink,
): LongLivedSession {
  if (args.runtimeSession) {
    return new LongLivedSession({
      sessionId: args.sessionId,
      runtimeSession: args.runtimeSession,
      events: makeSinkEvents(sink),
    })
  }
  return new LongLivedSession({
    sessionId: args.sessionId,
    options: args.options!,
    prompt: promptStream,
    events: makeSinkEvents(sink),
    queryFactory: args.queryFactory,
  })
}

/** createBufferSink 的清理回调参数 */
interface BufferSinkCleanup {
  entries: Map<string, SessionEntry>
  buffers: { remove(sessionId: string): void }
  clearIdleTimer: (sessionId: string) => void
  onSessionDead?: (sessionId: string, error: { code: string; message: string }) => void
  onStatusChange?: (sessionId: string, newStatus: SessionEntry['status']) => void
}

/**
 * 创建 session 的 TurnSink：将 SDK 消息写入 buffer，处理终态（死亡/完成）。
 *
 * @param entry 关联的 SessionEntry
 * @param cleanup 清理回调（registry 内部状态：entries、buffers、idleTimer 等）
 */
export function createBufferSink(entry: SessionEntry, cleanup: BufferSinkCleanup): TurnSink {
  return {
    onSdkMessage: (msg: SDKMessage) => {
      entry.buffer.append({ kind: 'sdk', data: msg })
    },
    onTerminal: (info) => {
      if (info.status === 'error') {
        const errorInfo = {
          code: String(info.error.code),
          message: info.error.message,
        }
        entry.buffer.append({
          kind: 'terminal',
          reason: 'dead',
          sessionId: entry.sessionId,
          error: errorInfo,
        })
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
      } else {
        entry.status = info.status === 'turn-error' ? 'turn-error' : 'idle'
        cleanup.onStatusChange?.(entry.sessionId, entry.status)
      }
    },
  }
}
