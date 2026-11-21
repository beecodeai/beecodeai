import type { RuntimeSessionHandle } from '../runtime/interface'
import { isManagedRuntimeType } from '../runtime/managed-runtime-manifest'
import { getRuntimeManager } from '../runtime/manager'
import {
  CONTEXT_RESET_THRESHOLD,
  type ContextResetOutcome,
  isAutomaticContextResetEnabled,
} from '../session/context-reset'
import type { SessionRegistry } from '../session/registry'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
import { hasActiveWork } from '../session/types'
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
  runtimeSupportsSteer = false,
  requestContextReset?: (sessionId: number) => Promise<ContextResetOutcome>,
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
    runtimeSupportsSteer,
    requestContextReset,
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
 * 受控 driver 任务：消费 consumeEvents → session.prompt() → 按消费回执提交水位。
 *
 * 契约：`prompt()` 只回答 accepted/dropped/failed；「输入被消费」由适配器产
 * raw control fact `InputConsumed(inputId)` 给出（经 worker/projector 到 registry）。
 * driver 先注册 `waitForInputConsumed(inputId)` 再 prompt，避免回执先到被漏掉；
 * 回执前 close/dead → 不 commit，恢复后按 at-least-once 重投。
 *
 * turn-terminal hold 只为非 steer 型 runtime 保留：commit 后等本轮终态再 drain 下一批，
 * 以维持 #43425 的「turn 运行期多个事件合并成一条 prompt」；steer 型 runtime 不 hold，
 * 保证运行中投递仍立即注入（不削掉已有 steer）。
 */
export function startPromptDriver(
  promptStream: AsyncGenerator<EventBatch>,
  session: RuntimeSessionHandle,
  sessionId: number,
  registry: SessionRegistry,
  writeUserPrompt = true,
  onFailure?: (error: unknown) => void | Promise<void>,
  runtimeSupportsSteer = false,
  requestContextReset?: (sessionId: number) => Promise<ContextResetOutcome>,
): PromptDriverHandle {
  let cancelled = false
  const abort = new AbortController()

  const done = (async (): Promise<void> => {
    const fail = async (message: string, error: unknown): Promise<void> => {
      if (registry.markSessionFailed(sessionId, message, error)) {
        await onFailure?.(error)
      }
    }
    // 记录每个 turn 的起始水位：新 turn 的首条输入事件 id。
    let observedSettled = registry.turnSettledCount(sessionId)
    let turnBaselineSet = false
    try {
      for await (const batch of promptStream) {
        if (cancelled || abort.signal.aborted) return

        // 自动上下文重置（默认关闭，见 isAutomaticContextResetEnabled()，
        // 环境变量 BEECODEAI_AUTOMATIC_CONTEXT_RESET=1 才启用）：只在没有活动工作
        // （turn、子代理、后台命令都不在跑）、且本 active run 成功压缩次数达到阈值时触发。
        // 命中则不消费该 batch、不 writeUserPrompt、不 prompt、不 commit；由 Server 结束旧
        // Session 并强制新建。
        // 不能只看 turn_running：turn_error + 后台任务时 reset 会杀掉后台命令/子代理。
        const gateEntry = registry.get(sessionId)
        if (
          isAutomaticContextResetEnabled() &&
          gateEntry !== undefined &&
          // 关闭中的会话不重置；按活动标志判断，turn_error + 后台任务也不能被 reset 杀掉。
          gateEntry.status !== 'closing' &&
          !hasActiveWork(gateEntry) &&
          registry.compactionCount(sessionId) >= CONTEXT_RESET_THRESHOLD
        ) {
          const outcome: ContextResetOutcome = requestContextReset
            ? await requestContextReset(sessionId)
            : { kind: 'failed', reason: 'context reset handler is not configured' }
          if (outcome.kind === 'failed') {
            await fail(`context reset failed: ${outcome.reason}`, new Error(outcome.reason))
          }
          // reset / already_ended / not_applicable：停止持有该 turn，批量保持未消费、未提交。
          return
        }

        // 批次已取走，说明即将开启新 turn：让在途的回复提醒判定作废。
        // 必须在上下文重置门之后——重置门命中时 batch 不消费、driver 直接返回，不算新 turn。
        registry.recordBatchDrained(sessionId)

        const settledBefore = registry.turnSettledCount(sessionId)
        // 只有新 turn 的首条输入更新 baseline；steer 型在 turn 运行中的后续注入不改变
        // settled 计数，因此 baseline 保持为本轮起始水位，readUnread 据此拦截中途他人事件。
        if (!turnBaselineSet || settledBefore > observedSettled) {
          registry.recordTurnBaseline(sessionId, batch.maxEventId)
          turnBaselineSet = true
        }
        observedSettled = settledBefore

        // Write user prompt + broadcast before any runtime output
        if (writeUserPrompt) registry.writeUserPrompt(sessionId, batch.text)

        // 先注册回执 waiter（防适配器回执在 prompt() 返回前已提交）。
        const consumed = registry.waitForInputConsumed(sessionId, batch.inputId)
        const result = await session.prompt({ text: batch.text, inputId: batch.inputId })

        if (result.disposition === 'accepted') {
          const outcome = await consumed
          // session 不可用：不 commit，保留 durable 水位让恢复后重投。
          if (outcome === 'unavailable') return
          batch.commit()
          // 非 steer 型 runtime：等本轮终态再回到 drainAll()，把期间累积的事件合并成一条 prompt。
          if (!runtimeSupportsSteer) await registry.waitForTurnSettled(sessionId, settledBefore)
          continue
        }

        registry.abandonInputConsumed(sessionId, batch.inputId)
        if (result.disposition === 'dropped') {
          // dropped 仍未被 Runtime 接受。fail closed，避免后续 Event 越过未 commit batch。
          const error = new Error(`prompt() dropped before acceptance: ${result.reason}`)
          await fail(error.message, error)
          return
        }
        // failed → 标记 session failed，通知 registry 清理
        const error = new Error(`prompt() failed: ${result.reason}`)
        await fail(error.message, error)
        return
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
