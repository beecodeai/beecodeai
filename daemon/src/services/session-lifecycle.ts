/**
 * Session 生命周期管理
 *
 * 提供 ensureSessionOpen 原语：确保 DB session 对应的 SDK session 正在运行。
 * 同时导出 markSessionFailed 用于 session 失败处理。
 */

import { getSessionInfo } from '@anthropic-ai/claude-agent-sdk'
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
import { CodexRuntime } from '../runtime/codex/CodexRuntime'
import { getRuntimeManager, type RuntimeManager } from '../runtime/manager'
import { OpenCodeRuntime } from '../runtime/opencode/OpenCodeRuntime'
import type { TaskEvent } from '../schemas/task-events'
import { SessionRowSchema } from '../schemas/wire-outbound/sessions'
import type { SessionRegistry } from '../session/registry'
import { getRegistry } from '../session/registry-instance'
import type { TurnQueue } from '../session/turn-queue'
import { buildAgentSdkOptions } from './agent-options'
import { consumeEvents } from './event-consumer'
import type { FirstPromptContext } from './event-formatter'
import { buildImageReadGuardHooks } from './image-read-guard'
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
      }
      return
    }
    if (existing.status === 'closing') {
      // 正在关闭 → 跳过（等关闭完成后由下次事件触发 reopen）
      return
    }
    if (existing.status !== 'preparing') {
      // idle / turn-running → 已打开，直接返回
      return
    }
    // preparing → 继续（完成 openSession）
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
 * 按 runtime 类型返回 SDK 真实 resume 信号，与各 runtime 的 resume 决策严格同源。
 *
 * - Codex/OpenCode：runtime_session_id 在 createSession 内同步持久化
 *   （thread.start / session.create 返回 id 后立即，早于 consumeEvents 与首次 turn），存在 = resume
 * - Claude/V2：transcript 文件存在 = resume（与 buildAgentSdkOptions / ClaudeRuntime 同源）
 */
export async function computeSdkResume(
  db: ReturnType<typeof getDatabase>,
  sessionId: string,
  workdir: string,
  runtimeType: string,
): Promise<boolean> {
  if (runtimeType === 'codex' || runtimeType === 'opencode') {
    return !!getSession(db, sessionId)?.runtime_session_id
  }
  // Claude 路径（含 -claude-v2）
  try {
    return !!(await getSessionInfo(sessionId, { dir: workdir }))
  } catch {
    return false
  }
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
    )
    return
  }

  // ── Claude V2 路径（-claude-v2 后缀灰度，Route S）──────────────────
  if (agent.id.endsWith('-claude-v2')) {
    await openClaudeV2Session(
      registry,
      sessionId,
      session,
      context,
      providerEnv,
      firstPromptContext,
      turnQueue,
    )
    return
  }

  // ── Claude 路径（现有逻辑，一字不改）───────────────────────────────
  const options = await buildAgentSdkOptions(
    session.workdir,
    context,
    { env: providerEnv },
    sessionId,
    session.agent_id,
    session.task_id,
    { PreToolUse: buildImageReadGuardHooks(providerEnv) },
  )

  registry.openSession({
    sessionId,
    agentId: session.agent_id,
    taskId: session.task_id,
    options,
    firstPromptContext,
    initialEvents: [], // 历史已在 attachTurnQueue 中入队
  })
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
  turnQueue: TurnQueue<TaskEvent>,
  db: ReturnType<typeof getDatabase>,
): Promise<void> {
  // turnQueue 由 doOpen 的 attachTurnQueue 创建并预填充历史事件

  // onThreadReady: thread.start() 返回 threadId 后立即持久化（早于首次 turn）
  const runtime = new CodexRuntime(async (threadId: string) => {
    updateRuntimeSessionId(db, sessionId, threadId)
  })

  const promptStream = consumeEvents({
    sessionId,
    agentId: session.agent_id,
    turnQueue,
    firstPromptContext,
    onTurnStart: () => {
      registry.markTurnRunning(sessionId)
    },
  })

  // 若 session 已有 runtime_session_id（reopen），则 resume Codex thread
  const existingSession = getSession(db, sessionId)
  const extSessionId = existingSession?.runtime_session_id || undefined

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
  turnQueue: TurnQueue<TaskEvent>,
  db: ReturnType<typeof getDatabase>,
): Promise<void> {
  // turnQueue 由 doOpen 的 attachTurnQueue 创建并预填充历史事件

  // onSessionReady: 首次创建后持久化 runtime_session_id
  const { getOpencodeServerUrl } = await import('./opencode-server')
  const serverUrl = await getOpencodeServerUrl()
  const runtime = new OpenCodeRuntime({
    serverUrl,
    onSessionReady: (opencodeSessionId: string) => {
      updateRuntimeSessionId(db, sessionId, opencodeSessionId)
    },
  })

  const promptStream = consumeEvents({
    sessionId,
    agentId: session.agent_id,
    turnQueue,
    firstPromptContext,
    onTurnStart: () => {
      registry.markTurnRunning(sessionId)
    },
  })

  // 若 session 已有 runtime_session_id（reopen），则复用 OpenCode session
  const existingSession = getSession(db, sessionId)
  const extSessionId = existingSession?.runtime_session_id || undefined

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
 * Claude V2 session 创建（Route S 路径，-claude-v2 后缀灰度）。
 *
 * 与 openCodexSession/openOpenCodeSession 结构对齐。
 * 流程：TurnQueue → consumeEvents 流 → ClaudeRuntime.createSession() → registry.openSession()
 *
 * Claude SDK 的 resume 由 SDK 内部基于 sessionId 自动处理（无需 extSessionId）。
 */
async function openClaudeV2Session(
  registry: SessionRegistry,
  sessionId: string,
  session: { task_id: string; agent_id: string; workdir: string },
  context: AgentContext | undefined,
  providerEnv: Record<string, string>,
  firstPromptContext: FirstPromptContext,
  turnQueue: TurnQueue<TaskEvent>,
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
