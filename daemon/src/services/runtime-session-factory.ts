/**
 * Runtime Session Factory — 统一 Runtime Session 创建
 *
 * 通用流程：
 *   runtime.createSession() → ScopedRuntimeSession → registry.openSession() →
 *   启动 driver 循环: consumeEvents → session.prompt() → accepted → commit 水位。
 *
 * prompt() 取代了构造期 input 参数，consumeEvents 的全部逻辑原样保留
 * （批量合并/本地 checkpoint 延迟提交/首批 buildFirstPrompt）。
 */

import type { DrizzleDb } from '../db/database'
import { updateRuntimeSessionId } from '../db/sessions'
import { getResourceGuard } from '../resources/resource-guard-singleton'
import { ScopedRuntimeSession } from '../resources/scoped-session'
import type { IRuntimeSession, RuntimeSessionHandle } from '../runtime/interface'
import { isManagedRuntimeType } from '../runtime/managed-runtime-manifest'
import { getRuntimeManager, type RuntimeManager } from '../runtime/manager'
import { createRuntimeWorkerSession } from '../runtime/worker/runtime-worker-factory'
import type { WorkerStartConfig } from '../runtime/worker/worker-protocol'
import type { SessionRegistry } from '../session/registry'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
import { consumeEvents, type EventBatch } from './event-consumer'
import type { FirstPromptContext } from './event-first-prompt'
import type { AgentContext } from './system-prompt'

export interface RuntimeSessionCreateOpts {
  registry: SessionRegistry
  serverUrl: string
  sessionId: string
  agentId: string
  taskId: string
  workdir: string
  context: AgentContext | undefined
  providerEnv: Record<string, string>
  modelProviderId?: string
  firstPromptContext: FirstPromptContext
  turnQueue: TurnQueue<QueuedTaskEvent>
  runtimeType: string
  isResume: boolean
  runtimeSessionId: string | undefined
  db: DrizzleDb
  initialization?: WorkerStartConfig['initialization']
}

/**
 * 创建 Runtime Session 并打开 registry entry，启动 prompt driver 循环。
 */
export async function createRuntimeSession(opts: RuntimeSessionCreateOpts): Promise<string[]> {
  const {
    registry,
    sessionId,
    agentId,
    taskId,
    workdir,
    context,
    providerEnv,
    modelProviderId,
    firstPromptContext,
    turnQueue,
    runtimeType,
    isResume,
    runtimeSessionId,
    db,
    initialization,
  } = opts

  const resourceGuard = getResourceGuard()

  if (isManagedRuntimeType(runtimeType)) {
    const resourceScope = await resourceGuard.createScope(sessionId)
    let worker: Awaited<ReturnType<typeof createRuntimeWorkerSession>> | undefined
    try {
      worker = await createRuntimeWorkerSession({
        registry,
        serverUrl: opts.serverUrl,
        scope: resourceScope,
        sessionId,
        taskId,
        agentId,
        workdir,
        context,
        providerEnv,
        modelProviderId,
        runtimeSessionId,
        runtimeType,
        initialization,
        onScopeCleanup: (sid) => resourceGuard.unregisterScope(sid),
      })
      updateRuntimeSessionId(db, sessionId, worker.handle.runtimeSessionId)
      registry.openWorkerSession({
        sessionId,
        agentId,
        taskId,
        runtimeType,
        runtimeSession: worker.handle,
        messageStorePath: worker.messageStorePath,
      })
      await worker.activate()
    } catch (error) {
      let cleanupError: unknown
      if (worker) {
        try {
          await worker.abort()
        } catch (abortError) {
          cleanupError = abortError
        }
      }
      resourceGuard.unregisterScope(sessionId)
      if (cleanupError !== undefined) {
        throw new AggregateError(
          [error, cleanupError],
          `runtime Worker setup failed for session ${sessionId}; cleanup also failed`,
        )
      }
      throw error
    }
    if (!worker) throw new Error(`runtime Worker setup returned no session for ${sessionId}`)
    startDriver(registry, sessionId, agentId, turnQueue, firstPromptContext, worker.handle, false)
    return worker.warnings
  }

  const runtimeManager: RuntimeManager = getRuntimeManager()
  const runtime = runtimeManager.getRuntime(runtimeType)
  if (!runtime) throw new Error(`Runtime "${runtimeType}" not registered in RuntimeManager`)
  const resourceScope = await resourceGuard.createScope(sessionId)

  let runtimeSession: IRuntimeSession
  try {
    runtimeSession = await runtime.createSession({
      sessionId,
      workdir,
      agentId,
      taskId,
      agentContext: context,
      providerEnv,
      modelProviderId,
      isResume,
      resourceScope,
      ...(runtimeSessionId ? { runtimeSessionId } : {}),
    })
  } catch (error) {
    try {
      await resourceScope.kill()
    } catch {
      /* best-effort */
    }
    try {
      await resourceScope.close()
    } catch {
      /* best-effort */
    }
    resourceGuard.unregisterScope(sessionId)
    throw error
  }

  const scopedSession = new ScopedRuntimeSession(runtimeSession, resourceScope, (sid) => {
    resourceGuard.unregisterScope(sid)
  })

  updateRuntimeSessionId(db, sessionId, runtimeSession.runtimeSessionId)

  const entry = registry.openSession({
    sessionId,
    agentId,
    taskId,
    runtimeSession: scopedSession,
    runtimeType,
    firstPromptContext,
  })

  startDriver(registry, sessionId, agentId, turnQueue, firstPromptContext, entry.session, true)
  return []
}

export function startDriver(
  registry: SessionRegistry,
  sessionId: string,
  agentId: string,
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
 * 受控 driver 任务：消费 consumeEvents → session.prompt() →
 * accepted → commit 水位 + markTurnRunning。
 *
 * 返回 handle，close 时可通过 cancel() 优雅停止。
 * driver 异常时通过 handle.done reject 传播，调用方可追踪。
 */
export function startPromptDriver(
  promptStream: AsyncGenerator<EventBatch>,
  session: RuntimeSessionHandle,
  sessionId: string,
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

        if (result.disposition === 'started-turn' || result.disposition === 'steered-turn') {
          batch.commit()
          registry.markTurnRunning(sessionId)
        }

        // dropped 仍未被 Runtime 接受。必须 fail closed，避免 generator 的内存水位和
        // admission ledger 让后续 Event 越过这个未 commit batch；恢复时从 durable cursor 重投。
        if (result.disposition === 'dropped') {
          const error = new Error(`prompt() dropped before acceptance: ${result.reason}`)
          registry.markSessionFailed(sessionId, error.message, error)
          await onFailure?.(error)
          return
        }

        // failed → 标记 session failed，通知 registry 清理
        if (result.disposition === 'failed') {
          const error = new Error(`prompt() failed: ${result.reason}`)
          registry.markSessionFailed(sessionId, error.message, error)
          await onFailure?.(error)
          return
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      registry.markSessionFailed(sessionId, `driver error: ${message}`, err)
      await onFailure?.(err)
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
  taskId?: string,
): Promise<boolean> {
  if (!runtimeSessionId) return false
  if (isManagedRuntimeType(runtimeType)) return true
  const runtime = getRuntimeManager().getRuntime(runtimeType)
  return runtime?.canResume ? runtime.canResume(runtimeSessionId, workdir, taskId) : false
}
