/**
 * session/sink-factory — LongLivedSession 与 TurnSink 工厂
 *
 * 从 SessionRegistry 提取的工厂函数，将 session/sink 创建逻辑独立为无状态模块。
 * 通过回调参数注入 registry 引用，避免循环依赖。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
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
  onSessionDead?: (sessionId: string, error: { code: string; message: string }) => void
  /** 运行中 turn 出错（如 Provider 400）回调：用于写任务评论，让错误对用户可见 */
  onTurnError?: (sessionId: string, error: { code: string; message: string }) => void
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
      } else if (info.status === 'turn-error') {
        // 运行中 turn 出错：更新状态为 turn-error，并触发 onTurnError 让错误对用户可见。
        // 注意：session 不在这里关闭——历史可能受污染（如 image_url），由上层决定是否放弃重开。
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
