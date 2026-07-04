/**
 * Session 生命周期管理
 *
 * 提供 ensureSessionOpen 原语：确保 DB session 对应的 SDK session 正在运行。
 * 同时导出 markSessionFailed 用于 session 失败处理。
 */

import { getAgent } from '../db/agents'
import { getDatabase } from '../db/database'
import { getModelProvider } from '../db/model-providers'
import { getRepo } from '../db/repos'
import {
  closeSession,
  getLastConsumedEventId,
  getSession,
  openSession as openSessionDb,
  updateRuntimeSessionId,
} from '../db/sessions'
import { getTask } from '../db/tasks'
import { broadcastSessionUpdated } from '../handlers/broadcast'
import { handleTaskEvent, listTaskEvents } from '../handlers/task-event'
import { ClaudeRuntime } from '../runtime/claude/ClaudeRuntime'
import type { CodexRuntime } from '../runtime/codex/CodexRuntime'
import type { CodexRuntimeSession } from '../runtime/codex/CodexRuntimeSession'
import { getRuntimeManager, type RuntimeManager } from '../runtime/manager'
import type { OpenCodeRuntime } from '../runtime/opencode/OpenCodeRuntime'
import type { OpenCodeRuntimeSession } from '../runtime/opencode/OpenCodeRuntimeSession'
import { SessionRowSchema } from '../schemas/wire-outbound/sessions'
import type { SessionRegistry } from '../session/registry'
import { getRegistry } from '../session/registry-instance'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
import { consumeEvents } from './event-consumer'
import type { FirstPromptContext } from './event-formatter'
import { toSessionRowOut } from './session-status'
import type { AgentContext } from './system-prompt'

/**
 * 确保 session 的 SDK 进程正在运行（幂等，通过 registry 的 'opening' 状态实现并发控制）。
 *
 * 逻辑：registry 幂等检查 → DB 查询 → reopen（已关闭）/ open（正常）。
 * SDK spawn 失败是异步的，失败清理由 registry 的 onSessionDead 回调处理。
 */
export async function ensureSessionOpen(
  registry: SessionRegistry,
  sessionId: string,
): Promise<void> {
  // ═══ 第一层：Registry 幂等 ═══
  const existing = registry.get(sessionId)
  if (existing) {
    if (existing.status === 'opening') {
      // 正在被 open → 等待完成后返回
      if (existing.openingPromise) {
        await existing.openingPromise
        return
      }
      // openingPromise 为 undefined：上一次 open 失败后 entry 残留（正常 open 路径
      // 缺 markSessionFailed 兜底）。重置状态为 preparing，fall through 到重试逻辑。
      existing.status = 'preparing'
    }
    if (existing.status === 'closing') {
      // 正在关闭 → 跳过（等关闭完成后由下次事件触发 reopen）
      return
    }
    if (existing.status === 'preparing') {
      // 正在被 open（opening 僵尸回退或 startAgentAsync 初始注册）
      // → 有 openingPromise 时等待完成；否则 fall through 继续完成 openSession
      if (existing.openingPromise) {
        await existing.openingPromise
        return
      }
      // fall through 继续完成 openSession
    } else {
      // idle / turn-running → 已打开，直接返回
      return
    }
  }

  // ═══ 第二层：DB 检查 ═══
  const db = getDatabase()
  const session = getSession(db, sessionId)
  if (!session) {
    throw new Error(`Session ${sessionId} not found in database`)
  }

  // ═══ 第三层：Reopen（session 已关闭）═══
  if (session.ended_at !== null) {
    // 注册 'opening' 占位（如果 entry 已存在则跳过）
    if (!existing) {
      try {
        registry.registerPlaceholder(sessionId)
      } catch {
        // 并发调用已注册 → 等待或继续
        const entry = registry.get(sessionId)
        if (entry?.openingPromise) {
          // 正在被 open → 等待
          await entry.openingPromise
          return
        }
        if (entry?.status === 'preparing') {
          // registerPlaceholder 由 startAgentAsync 注册 → 继续完成 openSession
        } else {
          // 其他状态 → 无需操作
          return
        }
      }
      // 设置为 'opening' 状态
      const entry = registry.get(sessionId)
      if (entry && entry.status !== 'opening') entry.status = 'opening'
    }

    // 创建 opening Promise（存到 entry 上，供并发调用 await）
    const entry = registry.get(sessionId)
    if (!entry) {
      throw new Error(`Session ${sessionId} entry disappeared after registration`)
    }

    const promise = doReopen(registry, sessionId, session, db)
    entry.openingPromise = promise

    try {
      await promise
    } catch (error) {
      // 失败：标记 failed（entry 可能已被 close 删除，markSessionFailed 会处理）
      markSessionFailed(sessionId, String(error))
      throw error
    } finally {
      // 清理 openingPromise
      const e = registry.get(sessionId)
      if (e) e.openingPromise = undefined
    }
    return
  }

  // ═══ 第四层：正常 openSession ═══
  // 确保 entry 存在：daemon 重启后未恢复 / 容错重启时 registry 无 entry。
  // doOpen 的 attachTurnQueue 要求 entry 已注册，这里补注册（幂等：并发已注册则 catch）。
  if (!existing) {
    try {
      registry.registerPlaceholder(sessionId)
    } catch {
      // 并发调用已注册占位 entry → 复用
    }
  }
  const entry = registry.get(sessionId)
  if (entry && entry.status === 'preparing') {
    entry.status = 'opening'
    entry.openingPromise = doOpen(registry, sessionId, session, db)
    try {
      await entry.openingPromise
    } catch (error) {
      // 失败：标记 failed（与 reopen 路径对齐，防止 entry 残留导致卡死）
      markSessionFailed(sessionId, String(error))
      throw error
    } finally {
      const e = registry.get(sessionId)
      if (e) e.openingPromise = undefined
    }
    return
  }
  // entry 已 opening/idle（并发调用第一层会拦截，这里兜底）
}

/**
 * 执行 reopen：清除 ended_at + 构建 options + openSession（resume 模式）。
 * 如果 entry 在 async 期间被 close 删除，回滚 ended_at 并抛错。
 */
async function doReopen(
  registry: SessionRegistry,
  sessionId: string,
  session: { task_id: string; agent_id: string; workdir: string },
  db: ReturnType<typeof getDatabase>,
): Promise<void> {
  // 清除 ended_at
  openSessionDb(db, sessionId)

  try {
    await doOpen(registry, sessionId, session, db)
  } catch (error) {
    // openSession 失败 → 回滚 ended_at
    try {
      closeSession(db, sessionId)
    } catch {
      // ignore rollback errors
    }
    throw error
  }

  // openSession 后检查 entry 是否被 close 删除
  const entry = registry.get(sessionId)
  if (!entry) {
    // entry 被 close 删除 → 回滚 ended_at
    try {
      closeSession(db, sessionId)
    } catch {
      // ignore rollback errors
    }
    throw new Error(`Session ${sessionId} was closed during reopen`)
  }
}

/**
 * 按 runtime 类型返回 SDK 真实 resume 信号，委托给各 runtime 的 canResume()。
 *
 * - Codex：per-session app-server 进程，daemon 重启必丢 → 不可 resume
 * - Claude/OpenCode：委托给已注册的 runtime.canResume() 获取真实信号
 */
export async function computeSdkResume(
  _db: ReturnType<typeof getDatabase>,
  sessionId: string,
  workdir: string,
  runtimeType: string,
): Promise<boolean> {
  const runtimeManager = getRuntimeManager()
  const runtime = runtimeManager.getRuntime(runtimeType)
  if (runtime?.canResume) {
    return runtime.canResume(sessionId, workdir)
  }
  return false
}

/**
 * 执行 open：构建 AgentContext + SDK options + initialEvents + registry.openSession。
 * 不区分新 session 和 reopen（SDK resume 决策由 buildAgentSdkOptions 内部处理）。
 */
async function doOpen(
  registry: SessionRegistry,
  sessionId: string,
  session: { task_id: string; agent_id: string; workdir: string },
  db: ReturnType<typeof getDatabase>,
): Promise<void> {
  // 查询 Agent、Task 和 Repo 信息，构建 AgentContext
  const agent = getAgent(db, session.agent_id)
  const task = getTask(db, session.task_id)
  if (!agent) {
    throw new Error(`Agent "${session.agent_id}" not found in database`)
  }
  if (!task) {
    throw new Error(`Task "${session.task_id}" not found in database`)
  }
  const repo = getRepo(db, task.repo_id)

  // 校验 provider_id（每个 Agent 必须配置 provider）
  if (!agent.provider_id) {
    throw new Error(`Agent "${session.agent_id}" 未配置 provider_id`)
  }

  // 从数据库获取 provider env（含 ANTHROPIC_BASE_URL/AUTH_TOKEN/MODEL 等）
  const provider = getModelProvider(db, agent.provider_id)
  if (!provider) {
    throw new Error(
      `Provider "${agent.provider_id}" 不存在（agent: ${agent.id}），请先同步 provider 配置`,
    )
  }
  let providerEnv: Record<string, string> = provider.env

  // 构建 AgentContext（系统提示词用：Agent 身份 + Repo 信息）
  let context: AgentContext | undefined
  if (agent && repo) {
    context = {
      agent: {
        id: agent.id,
        display_name: agent.display_name,
        description: agent.description,
      },
      repo: {
        id: repo.id,
        repo_type: repo.repo_type,
        git_url: repo.git_url,
        branch: repo.branch,
        description: repo.description,
        subdirectory: repo.subdirectory,
        local_path: repo.local_path,
      },
    }
  }

  // 拉历史事件（新建 session 从头拉，恢复 session 从消费点之后拉）
  const lastConsumedId = getLastConsumedEventId(db, sessionId)
  const initialEvents = listTaskEvents(session.task_id, lastConsumedId)

  // ★ 早挂 turnQueue（紧跟 listTaskEvents 的同步原子段）：让 turnQueue 在后续 async
  //   SDK 构建（buildAgentSdkOptions / runtime.createSession）之前就绑定到 entry，
  //   pushEventToActiveSessions 才能立即 enqueue，消除 opening 丢事件窗口。
  const turnQueue = registry.attachTurnQueue(sessionId, initialEvents)

  // ═══ 按 runtime_type 选择路径（提前：computeSdkResume 需要） ═══
  const runtimeManager: RuntimeManager = getRuntimeManager()
  const runtimeType = (agent.runtime_type || 'claude') as string
  runtimeManager.requireSupported(runtimeType)

  // 用 SDK 真实 resume 信号源（与 buildAgentSdkOptions / ClaudeRuntime 同源）
  const isResume = await computeSdkResume(db, sessionId, session.workdir, runtimeType)

  // 构建 firstPromptContext（首次提示词用：任务信息）
  const firstPromptContext: FirstPromptContext = {
    task: {
      id: task.id,
      title: task.title,
    },
    isResume,
  }

  if (runtimeType === 'codex') {
    // ── Codex 路径（Route S）─────────────────────────────────────────
    await openCodexSession(
      registry,
      sessionId,
      session,
      context,
      providerEnv,
      firstPromptContext,
      turnQueue,
      db,
      isResume,
    )
    return
  }

  if (runtimeType === 'opencode') {
    // ── OpenCode 路径（Route S）─────────────────────────────────────────
    // 确保 providerEnv 中有 OPENCODE_PROVIDER_ID（= model_providers.id）
    if (!providerEnv.OPENCODE_PROVIDER_ID && agent.provider_id) {
      providerEnv = { ...providerEnv, OPENCODE_PROVIDER_ID: agent.provider_id }
    }
    await openOpenCodeSession(
      registry,
      sessionId,
      session,
      context,
      providerEnv,
      firstPromptContext,
      turnQueue,
      db,
      isResume,
    )
    return
  }

  // ── Claude 路径（Route S）────────────────────────────────────────────
  await openClaudeSession(
    registry,
    sessionId,
    session,
    context,
    providerEnv,
    firstPromptContext,
    turnQueue,
  )
}

/**
 * Codex session 创建（Route S 路径）。
 *
 * 在 doOpen 外部独立函数，避免 Claude 路径受 Codex 依赖影响。
 * 流程：TurnQueue → consumeEvents 流 → runtime.createSession() → registry.openSession()
 */
async function openCodexSession(
  registry: SessionRegistry,
  sessionId: string,
  session: { task_id: string; agent_id: string; workdir: string },
  context: AgentContext | undefined,
  providerEnv: Record<string, string>,
  firstPromptContext: FirstPromptContext,
  turnQueue: TurnQueue<QueuedTaskEvent>,
  db: ReturnType<typeof getDatabase>,
  isResume: boolean,
): Promise<void> {
  // turnQueue 由 doOpen 的 attachTurnQueue 创建并预填充历史事件

  // 使用 RuntimeManager 中的 CodexRuntime 单例（与 canResume 同源）
  const runtimeManager = getRuntimeManager()
  const runtime = runtimeManager.getRuntime('codex') as CodexRuntime

  const promptStream = consumeEvents({
    sessionId,
    agentId: session.agent_id,
    turnQueue,
    firstPromptContext,
    onTurnStart: () => {
      registry.markTurnRunning(sessionId)
    },
  })

  // 仅当 canResume 确认 thread 存在时才复用
  const extSessionId = isResume
    ? getSession(db, sessionId)?.runtime_session_id || undefined
    : undefined

  const runtimeSession = await runtime.createSession({
    sessionId,
    workdir: session.workdir,
    agentId: session.agent_id,
    taskId: session.task_id,
    agentContext: context,
    providerEnv,
    input: promptStream,
    ...(extSessionId ? { extSessionId } : {}),
  })

  // 新建 session（非 resume）时持久化 Codex thread ID
  if (!extSessionId) {
    const cs = runtimeSession as CodexRuntimeSession
    updateRuntimeSessionId(db, sessionId, cs.threadId)
  }

  registry.openSession({
    sessionId,
    agentId: session.agent_id,
    taskId: session.task_id,
    runtimeSession,
    runtimeType: 'codex',
    firstPromptContext,
    initialEvents: [], // 已在 attachTurnQueue 中预填充到 turnQueue
  })
}

/**
 * OpenCode session 创建（Route S 路径）。
 *
 * 与 openCodexSession 结构对齐。
 * 流程：TurnQueue → consumeEvents 流 → runtime.createSession() → registry.openSession()
 */
async function openOpenCodeSession(
  registry: SessionRegistry,
  sessionId: string,
  session: { task_id: string; agent_id: string; workdir: string },
  context: AgentContext | undefined,
  providerEnv: Record<string, string>,
  firstPromptContext: FirstPromptContext,
  turnQueue: TurnQueue<QueuedTaskEvent>,
  db: ReturnType<typeof getDatabase>,
  isResume: boolean,
): Promise<void> {
  // turnQueue 由 doOpen 的 attachTurnQueue 创建并预填充历史事件

  // 使用 RuntimeManager 中的 OpenCodeRuntime 单例（与 canResume 同源）
  const runtimeManager = getRuntimeManager()
  const runtime = runtimeManager.getRuntime('opencode') as OpenCodeRuntime

  const promptStream = consumeEvents({
    sessionId,
    agentId: session.agent_id,
    turnQueue,
    firstPromptContext,
    onTurnStart: () => {
      registry.markTurnRunning(sessionId)
    },
  })

  // 仅当 canResume 确认 server 端 session 存在时才复用
  const extSessionId = isResume
    ? getSession(db, sessionId)?.runtime_session_id || undefined
    : undefined

  const runtimeSession = await runtime.createSession({
    sessionId,
    workdir: session.workdir,
    agentId: session.agent_id,
    taskId: session.task_id,
    agentContext: context,
    providerEnv,
    input: promptStream,
    ...(extSessionId ? { extSessionId } : {}),
  })

  // 新建 session（非 resume）时持久化 opencode session ID
  if (!extSessionId) {
    const osSession = runtimeSession as OpenCodeRuntimeSession
    updateRuntimeSessionId(db, sessionId, osSession.opencodeSessionId)
  }

  registry.openSession({
    sessionId,
    agentId: session.agent_id,
    taskId: session.task_id,
    runtimeSession,
    runtimeType: 'opencode',
    firstPromptContext,
    initialEvents: [], // 已在 attachTurnQueue 中预填充到 turnQueue
  })
}

/**
 * Claude session 创建（Route S 路径）。
 *
 * 与 openCodexSession/openOpenCodeSession 结构对齐。
 * 流程：TurnQueue → consumeEvents 流 → ClaudeRuntime.createSession() → registry.openSession()
 *
 * Claude SDK 的 resume 由 SDK 内部基于 sessionId 自动处理（无需 extSessionId）。
 */
async function openClaudeSession(
  registry: SessionRegistry,
  sessionId: string,
  session: { task_id: string; agent_id: string; workdir: string },
  context: AgentContext | undefined,
  providerEnv: Record<string, string>,
  firstPromptContext: FirstPromptContext,
  turnQueue: TurnQueue<QueuedTaskEvent>,
): Promise<void> {
  // turnQueue 由 doOpen 的 attachTurnQueue 创建并预填充历史事件

  const runtime = new ClaudeRuntime()

  const promptStream = consumeEvents({
    sessionId,
    agentId: session.agent_id,
    turnQueue,
    firstPromptContext,
    onTurnStart: () => {
      registry.markTurnRunning(sessionId)
    },
  })

  const runtimeSession = await runtime.createSession({
    sessionId,
    workdir: session.workdir,
    agentId: session.agent_id,
    taskId: session.task_id,
    agentContext: context,
    providerEnv,
    input: promptStream,
  })

  registry.openSession({
    sessionId,
    agentId: session.agent_id,
    taskId: session.task_id,
    runtimeSession,
    runtimeType: 'claude',
    firstPromptContext,
    initialEvents: [], // 已在 attachTurnQueue 中预填充到 turnQueue
  })
}

/**
 * 标记 session 为 failed（写 task comment + 关闭 DB + 清理 registry + 广播）。
 *
 * 先读 session 获取 task_id，再关闭并写 system comment，
 * 确保错误信息在任务时间线中对用户可见。
 */
export function markSessionFailed(sessionId: string, errorMessage: string): void {
  try {
    const db = getDatabase()

    // 先读取 session 信息（关闭前，确保拿到 task_id）
    const session = getSession(db, sessionId)
    const taskId = session?.task_id

    // 关闭数据库记录
    const updated = closeSession(db, sessionId)
    if (updated) {
      try {
        const registry = getRegistry()
        broadcastSessionUpdated(toSessionRowOut(registry, updated))
      } catch {
        // registry 未初始化，用简单格式广播
        broadcastSessionUpdated(
          SessionRowSchema.parse({
            ...updated,
            status: 'failed',
          }),
        )
      }
    }

    // 写 system comment 到任务时间线
    if (taskId) {
      try {
        void handleTaskEvent({
          id: 0,
          task_id: taskId,
          type: 'comment',
          author_id: null,
          author_type: 'system',
          author_task_id: null,
          created_at: Date.now(),
          content: `❌ Agent session 启动失败：${errorMessage}`,
        }).catch(() => {
          // best-effort, 不阻塞 session 清理
        })
      } catch {
        // best-effort
      }
    }

    // 清理 registry 中的占位 entry
    try {
      const registry = getRegistry()
      void registry.close(sessionId).catch(() => {
        // ignore close errors
      })
    } catch {
      // registry 未初始化（测试环境），忽略
    }
  } catch (e) {
    console.error(`[session-lifecycle] Failed to mark session ${sessionId} as failed:`, e)
  }
}
