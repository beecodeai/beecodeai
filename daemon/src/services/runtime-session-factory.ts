/**
 * Runtime Session Factory — 统一 Runtime Session 创建
 *
 * 消除 Claude/Codex/OpenCode 三套重复逻辑。
 * 通用流程：consumeEvents → markTurnRunning → runtime.createSession() →
 *            持久化外部 session ID → registry.openSession()。
 */

import type { getDatabase } from '../db/database'
import { getResourceGuard } from '../resources/resource-guard-singleton'
import { ScopedRuntimeSession } from '../resources/scoped-session'
import type { IRuntimeSession } from '../runtime/interface'
import { getRuntimeManager, type RuntimeManager } from '../runtime/manager'
import type { SessionRegistry } from '../session/registry'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
import { consumeEvents } from './event-consumer'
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
 * 创建 Runtime Session 并打开 registry entry。
 *
 * 统一 Claude / Codex / OpenCode 的 session 创建流程：
 *   1. 从 RuntimeManager 获取 runtime 实例
 *   2. 构建 consumeEvents prompt 流
 *   3. 解析 extSessionId（Codex/OpenCode；Claude 无）
 *   4. 调用 runtime.createSession()
 *   5. 持久化外部 session ID（Codex thread ID / OpenCode session ID）
 *   6. 调用 registry.openSession()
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

  const promptStream = consumeEvents({
    sessionId,
    agentId,
    turnQueue,
    firstPromptContext,
    onTurnStart: () => registry.markTurnRunning(sessionId),
  })

  // 仅当 canResume 确认存在时才复用外部 session ID
  const extSessionId = extConfig
    ? isResume
      ? extConfig.resolveExtSessionId(sessionId) || undefined
      : undefined
    : undefined

  // 创建 per-session 资源管控 scope（ResourceGuard 内部处理降级）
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
      input: promptStream,
      isResume,
      resourceScope,
      ...(extSessionId ? { extSessionId } : {}),
    })
  } catch (error) {
    // createSession 失败 → 清理已创建的 scope + 注销注册表（best-effort，保留原始错误）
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

  // 包装 ScopedRuntimeSession：messages() finally + close() 双层兜底清理 scope
  // scope 清理完成后注销多 session 注册表
  const scopedSession = new ScopedRuntimeSession(runtimeSession, resourceScope, (sid) => {
    resourceGuard.unregisterScope(sid)
  })

  // 新建 session（非 resume）时持久化外部 session ID
  if (extConfig && !extSessionId) extConfig.persistExtSessionId(sessionId, runtimeSession)

  registry.openSession({
    sessionId,
    agentId,
    taskId,
    runtimeSession: scopedSession,
    runtimeType,
    firstPromptContext,
    initialEvents: [], // 已在 attachTurnQueue 中预填充到 turnQueue
  })
}

/**
 * 按 runtime 类型返回 SDK 真实 resume 信号，统一委托给各 runtime 的 canResume()。
 *
 * - Codex：查 DB 取 runtime_session_id，通过 app-server SDK 验证 thread 是否存在。
 *   app-server 数据持久化于磁盘，daemon 重启后仍可 resume。
 * - OpenCode：查 DB 取 runtime_session_id，通过 opencode server API 验证 session 是否存在。
 *   daemon 重启后 server 内存清空 → 不可 resume。
 * - Claude：通过 SDK getSessionInfo() 检查 workdir 下 session 文件是否存在。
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
