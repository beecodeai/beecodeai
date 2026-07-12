/**
 * turn-executor — RuntimeOutput → TurnSink 映射 (v4.3)
 *
 * makeSinkEvents 将 LongLivedSession 事件（onOutput/onTurnEnd/onDead）
 * 映射为 TurnSink 接口（onRuntimeOutput/onTerminal），
 * 由 SessionRegistry 内部使用。
 */

import type { RuntimeOutput } from '../runtime/interface'
import type { SessionEvents } from './sdk-adapter'

export type TerminalInfo =
  | { status: 'completed' }
  | { status: 'turn-error'; errorMessage?: string }
  | {
      status: 'error'
      error: { code: string; message: string }
      cause?: unknown
    }

export interface TurnSink {
  /** RuntimeOutput 到达（含 raw + 0..N normalized SDKMessage） */
  onRuntimeOutput: (output: RuntimeOutput) => void
  /** turn 终态 */
  onTerminal: (info: TerminalInfo) => void
}

function pickErrCode(err: unknown): string {
  if (err !== null && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code
    if (typeof code === 'string' && code.length > 0) return code
  }
  return 'InternalError'
}

export function makeSinkEvents(sink: TurnSink): Partial<SessionEvents> {
  return {
    onOutput: (output) => sink.onRuntimeOutput(output),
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
