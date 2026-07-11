/**
 * turn-executor — SDK 事件到 TurnSink 的映射
 *
 * makeSinkEvents 将 LongLivedSession 事件（onMessage/onTurnEnd/onDead）
 * 映射为 TurnSink 接口（onSdkMessage/onTerminal），
 * 由 SessionRegistry 内部使用。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { SessionEvents } from './sdk-adapter'

export type TerminalInfo =
  | { status: 'completed' }
  | { status: 'turn-error'; errorMessage?: string }
  | {
      status: 'error'
      error: { code: string; message: string }
      /** 原始抛出值（通常是 Error），保留以便上层记录 stack */
      cause?: unknown
    }

export interface TurnSink {
  /** SDK 原始消息（不做包装） */
  onSdkMessage: (msg: SDKMessage) => void
  /** turn 终态：result 到达 / 被打断 / consumer 抛错 */
  onTerminal: (info: TerminalInfo) => void
}

function pickErrCode(err: unknown): string {
  // SDK 抛出的 Error 可能带 code（如 ENOENT、SessionNotFound），优先透传
  if (err !== null && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code
    if (typeof code === 'string' && code.length > 0) return code
  }
  return 'InternalError'
}

export function makeSinkEvents(sink: TurnSink): Partial<SessionEvents> {
  return {
    onMessage: (msg) => sink.onSdkMessage(msg),
    onTurnEnd: ({ status, errorMessage }) =>
      sink.onTerminal(status === 'turn-error' ? { status, errorMessage } : { status }),
    onDead: (err) =>
      sink.onTerminal({
        status: 'error',
        error: {
          code: pickErrCode(err),
          message: err instanceof Error ? err.message : String(err),
        },
        cause: err,
      }),
  }
}
