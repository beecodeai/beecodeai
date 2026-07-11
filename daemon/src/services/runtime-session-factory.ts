/**
 * Runtime Session Factory — 统一 Runtime Session 创建
 *
 * 通用流程：
 *   runtime.createSession() → ScopedRuntimeSession → registry.openSession() →
 *   启动 driver 循环: consumeEvents → session.prompt() → accepted → commit 水位。
 *
 * prompt() 取代了构造期 input 参数，consumeEvents 的全部逻辑原样保留
 * （批量合并/自回声过滤/水位延迟提交/首批 buildFirstPrompt）。
 */

import type { getDatabase } from '../db/database'
import { getResourceGuard } from '../resources/resource-guard-singleton'
import { ScopedRuntimeSession } from '../resources/scoped-session'
import type { IRuntimeSession } from '../runtime/interface'
import { getRuntimeManager, type RuntimeManager } from '../runtime/manager'
import type { SessionRegistry } from '../session/registry'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
import { consumeEvents, type EventBatch } from './event-consumer'
import type { FirstPromptContext } from './event-first-prompt'
import type { AgentContext } from './system-prompt'

export interface RuntimeSessionCreateOpts {
  registry: SessionRegistry
  sessionId: string
  agentId: string
  taskId: string
  workdir: string
  context: AgentContext | undefined
  providerEnv: Record<string, string>
  firstPromptContext: FirstPromptContext
  turnQueue: TurnQueue<QueuedTaskEvent>
  runtimeType: string
  isResume: boolean
}

export interface ExtSessionConfig {
  resolveExtSessionId: (sessionId: string) => string | undefined
  persistExtSessionId: (sessionId: string, runtimeSession: IRuntimeSession) => void
}

/**
 * 创建 Runtime Session 并打开 registry entry，启动 prompt driver 循环。
 */
export async function createRuntimeSession(
  opts: RuntimeSessionCreateOpts,
  extConfig?: ExtSessionConfig,
): Promise<void> {
  const {
    registry,
    sessionId,
    agentId,
    taskId,
    workdir,
    context,
    providerEnv,
    firstPromptContext,
    turnQueue,
    runtimeType,
    isResume,
  } = opts

  const runtimeManager: RuntimeManager = getRuntimeManager()
  const runtime = runtimeManager.getRuntime(runtimeType)
  if (!runtime) throw new Error(`Runtime "${runtimeType}" not registered in RuntimeManager`)

  const extSessionId = extConfig
    ? isResume
      ? extConfig.resolveExtSessionId(sessionId) || undefined
      : undefined
    : undefined

  const resourceGuard = getResourceGuard()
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
      isResume,
      resourceScope,
      ...(extSessionId ? { extSessionId } : {}),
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

  if (extConfig && !extSessionId) extConfig.persistExtSessionId(sessionId, runtimeSession)

  registry.openSession({
    sessionId,
    agentId,
    taskId,
    runtimeSession: scopedSession,
    runtimeType,
    firstPromptContext,
    initialEvents: [],
  })

  // ── 启动受控 prompt driver ──────────────────────────────────
  const promptStream = consumeEvents({
    sessionId,
    agentId,
    turnQueue,
    firstPromptContext,
  })

  const driverHandle = startPromptDriver(promptStream, scopedSession, sessionId, registry)

  // 注册到 registry：close() 时取消 driver
  registry.setPromptDriver(sessionId, driverHandle)

  // 监控 driver fatal error → 通知 registry close session
  void driverHandle.done.catch(async (err) => {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[prompt-driver] session ${sessionId} driver fatal: ${message}`)
    try {
      await registry.close(sessionId)
    } catch {
      /* best-effort */
    }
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
  session: IRuntimeSession,
  sessionId: string,
  registry: SessionRegistry,
): PromptDriverHandle {
  let cancelled = false
  const abort = new AbortController()

  const done = (async (): Promise<void> => {
    try {
      for await (const batch of promptStream) {
        if (cancelled || abort.signal.aborted) return

        // Phase 1: Write user prompt to store (seq order before any runtime output)
        const userPromptSeqs = registry.writeUserPrompt(sessionId, batch.text)
        const result = await session.prompt({ text: batch.text })

        // accepted → Phase 2: broadcast + commit + mark turn running
        if (result.disposition === 'started-turn' || result.disposition === 'steered-turn') {
          registry.broadcastUserPrompt(sessionId, userPromptSeqs, batch.text)
          batch.commit()
          registry.markTurnRunning(sessionId)
        }
        // dropped/failed: store has the rows (for debugging), but never broadcast

        // dropped → session 在关闭/死亡，不 commit（消息可 resume 重读）
        if (result.disposition === 'dropped') continue

        // failed → 标记 session failed，通知 registry 清理
        if (result.disposition === 'failed') {
          registry.markSessionFailed(sessionId, `prompt() failed: ${result.reason}`)
          return
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      registry.markSessionFailed(sessionId, `driver error: ${message}`)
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
  _db: ReturnType<typeof getDatabase>,
  sessionId: string,
  workdir: string,
  runtimeType: string,
): Promise<boolean> {
  const runtime = getRuntimeManager().getRuntime(runtimeType)
  return runtime?.canResume ? runtime.canResume(sessionId, workdir) : false
}
