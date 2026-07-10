/**
 * Runtime Session Factory — 统一 Runtime Session 创建
 *
 * 通用流程：
 *   runtime.createSession() → ScopedRuntimeSession → registry.openSession() →
 *   启动 driver 循环: consumeEvents → session.prompt()。
 *
 * prompt() 取代了构造期 input 参数，consumeEvents 的全部逻辑原样保留
 * （批量合并/自回声过滤/水位推进/首批 buildFirstPrompt）。
 */

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { getDatabase } from '../db/database'
import { getResourceGuard } from '../resources/resource-guard-singleton'
import { ScopedRuntimeSession } from '../resources/scoped-session'
import type { IRuntimeSession } from '../runtime/interface'
import { getRuntimeManager, type RuntimeManager } from '../runtime/manager'
import type { SessionRegistry } from '../session/registry'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
import { consumeEvents } from './event-consumer'
import type { FirstPromptContext } from './event-formatter'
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
 * 创建 Runtime Session 并打开 registry entry，启动 driver 循环。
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

  // 仅当 canResume 确认存在时才复用外部 session ID
  const extSessionId = extConfig
    ? isResume
      ? extConfig.resolveExtSessionId(sessionId) || undefined
      : undefined
    : undefined

  // 创建 per-session 资源管控 scope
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

  // ── 启动 driver 循环: consumeEvents → prompt() ──────────────
  // consumeEvents 全部逻辑原样保留（批量合并/回声过滤/水位/首轮格式化）
  // 只是产物从"被 SDK pull"变成"主动调 prompt() push"
  const promptStream = consumeEvents({
    sessionId,
    agentId,
    turnQueue,
    firstPromptContext,
    // markTurnRunning 在 prompt() accepted 后触发（不在 yield 前）
  })

  void startPromptDriver(promptStream, scopedSession, sessionId, registry)
}

/**
 * 受控 driver 任务：消费 consumeEvents 产出，逐批调 session.prompt()。
 * 随 turnQueue.close() 或 session 死亡后自然退出。
 */
async function startPromptDriver(
  promptStream: AsyncGenerator<SDKUserMessage>,
  session: IRuntimeSession,
  sessionId: string,
  registry: SessionRegistry,
): Promise<void> {
  try {
    for await (const userMsg of promptStream) {
      // 提取纯文本内容
      const content = userMsg?.message?.content
      const text =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.map((b: unknown) => (b as { text?: string })?.text ?? '').join('\n')
            : ''

      if (!text) continue

      const result = await session.prompt({ text })

      // 在 accepted 后标记 turn running（dropped/failed 不标记）
      if (result.disposition === 'started-turn' || result.disposition === 'steered-turn') {
        registry.markTurnRunning(sessionId)
      }

      if (result.disposition === 'dropped' || result.disposition === 'failed') {
        // session 死亡或关闭 → 退出 driver 循环
        if (result.disposition === 'failed') {
          return
        }
        // dropped 是优雅关闭竞态窗口，继续循环直到 turnQueue close
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[prompt-driver] session ${sessionId} driver error: ${message}`)
    // driver 异常，记录错误后退出。session 的 inner 负责自己的错误处理。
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
