import type { RuntimeSessionHandle } from '../runtime/interface'
import { isManagedRuntimeType } from '../runtime/managed-runtime-manifest'
import { getRuntimeManager } from '../runtime/manager'
import type { SessionRegistry } from '../session/registry'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
import { consumeEvents, type EventBatch } from './event-consumer'
import type { FirstPromptContext } from './event-first-prompt'

export function startDriver(
  registry: SessionRegistry,
  sessionId: number,
  agentId: number,
  turnQueue: TurnQueue<QueuedTaskEvent>,
  firstPromptContext: FirstPromptContext,
  session: RuntimeSessionHandle,
  writeUserPrompt: boolean,
  onCommitted?: (maxEventId: number) => void,
  onFailure?: (error: unknown) => void | Promise<void>,
): void {
  const promptStream = consumeEvents({
    sessionId,
    agentId,
    turnQueue,
    firstPromptContext,
    onCommitted,
  })
  const driverHandle = startPromptDriver(
    promptStream,
    session,
    sessionId,
    registry,
    writeUserPrompt,
    onFailure,
  )
  registry.setPromptDriver(sessionId, driverHandle)
  void driverHandle.done.catch(async (err) => {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[prompt-driver] session ${sessionId} driver fatal: ${message}`)
    registry.markSessionFailed(sessionId, `driver fatal: ${message}`, err)
  })
}

/** 返回 driver 停止句柄，供调用方取消 */
export interface PromptDriverHandle {
  /** 等待 driver 正常结束 */
  done: Promise<void>
  /** 取消 driver（close 时调用） */
  cancel(): void
}

/**
 * 受控 driver 任务：消费 consumeEvents → session.prompt() → accepted → commit 水位。
 * turn 状态由 Runtime 的 TurnStarted / TurnEnded 事实驱动，driver 不推断。
 *
 * 返回 handle，close 时可通过 cancel() 优雅停止。
 * driver 异常时通过 handle.done reject 传播，调用方可追踪。
 */
export function startPromptDriver(
  promptStream: AsyncGenerator<EventBatch>,
  session: RuntimeSessionHandle,
  sessionId: number,
  registry: SessionRegistry,
  writeUserPrompt = true,
  onFailure?: (error: unknown) => void | Promise<void>,
): PromptDriverHandle {
  let cancelled = false
  const abort = new AbortController()

  const done = (async (): Promise<void> => {
    try {
      for await (const batch of promptStream) {
        if (cancelled || abort.signal.aborted) return

        // Write user prompt + broadcast before any runtime output
        if (writeUserPrompt) registry.writeUserPrompt(sessionId, batch.text)
        const result = await session.prompt({ text: batch.text })

        // 只提交事件水位：状态由 Runtime 自己的 turn 事实（TurnStarted / TurnEnded）驱动。
        // 「提交 prompt」不等于「turn 开始」（排队型 runtime 会稍后才开始）。
        if (
          result.disposition === 'started-turn' ||
          result.disposition === 'steered-turn' ||
          result.disposition === 'queued'
        ) {
          batch.commit()
        }

        // dropped 仍未被 Runtime 接受。必须 fail closed，避免 generator 的内存水位和
        // admission ledger 让后续 Event 越过这个未 commit batch；恢复时从 durable cursor 重投。
        if (result.disposition === 'dropped') {
          const error = new Error(`prompt() dropped before acceptance: ${result.reason}`)
          if (registry.markSessionFailed(sessionId, error.message, error)) {
            await onFailure?.(error)
          }
          return
        }

        // failed → 标记 session failed，通知 registry 清理
        if (result.disposition === 'failed') {
          const error = new Error(`prompt() failed: ${result.reason}`)
          if (registry.markSessionFailed(sessionId, error.message, error)) {
            await onFailure?.(error)
          }
          return
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (registry.markSessionFailed(sessionId, `driver error: ${message}`, err)) {
        await onFailure?.(err)
      }
    }
  })()

  return {
    done,
    cancel: () => {
      cancelled = true
      abort.abort()
    },
  }
}

/**
 * 按 runtime 类型返回 SDK 真实 resume 信号。
 */
export async function computeSdkResume(
  runtimeSessionId: string | null,
  workdir: string,
  runtimeType: string,
  taskId?: number,
): Promise<boolean> {
  if (!runtimeSessionId) return false
  if (isManagedRuntimeType(runtimeType)) return true
  const runtime = getRuntimeManager().getRuntime(runtimeType)
  return runtime?.canResume ? runtime.canResume(runtimeSessionId, workdir, taskId) : false
}
