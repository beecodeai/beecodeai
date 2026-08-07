/**
 * Session 生命周期管理
 *
 * 提供 openSessionRuntime 原语：打开指定 DB session 对应的 SDK runtime。
 * 同时导出 markSessionFailed 和 computeSdkResume。
 */

import { randomUUID } from 'node:crypto'
import { getAgent } from '../db/agents'
import { getDatabase } from '../db/database'
import { getModelProvider } from '../db/model-providers'
import { getRepo } from '../db/repos'
import type { SessionRow } from '../db/sessions'
import {
  abandonSession,
  closeSession,
  createSession,
  getLastConsumedEventId,
  getSession,
  openSession as openSessionDb,
} from '../db/sessions'
import { getTask } from '../db/tasks'
import { broadcastSessionCreated, broadcastSessionUpdated } from '../handlers/broadcast'
import { listTaskEvents } from '../handlers/task-event-query'
import { isManagedRuntimeType } from '../runtime/managed-runtime-manifest'
import {
  BUILTIN_MODEL_RUNTIME_TYPES,
  getRuntimeManager,
  isOpencodeFamily,
  type RuntimeManager,
} from '../runtime/manager'
import { RuntimeWorkerResumeInvalidError } from '../runtime/worker/runtime-worker-factory'
import type { WorkerStartConfig } from '../runtime/worker/worker-protocol'
import type { SessionRegistry } from '../session/registry'
import type { FirstPromptContext } from './event-first-prompt'
import { toSessionRowOut } from './session-status'
import type { AgentContext } from './system-prompt'

export {
  computeSdkResume,
  createRuntimeSession,
  type RuntimeSessionCreateOpts,
} from './runtime-session-factory'
export { markSessionFailed } from './session-failure'

import { renderGuardWrappers } from './real-bin'
import { computeSdkResume, createRuntimeSession } from './runtime-session-factory'
import { markSessionFailed } from './session-failure'
import { ensureTaskSubvolume } from './task-subvolume'

export interface OpenSessionRuntimeOptions {
  initialization?: WorkerStartConfig['initialization']
  onWarnings?(warnings: string[]): void
}

/**
 * 确保 session 的 SDK 进程正在运行（幂等，通过 registry 的 'opening' 状态实现并发控制）。
 *
 * 逻辑：registry 幂等检查 → DB 查询 → reopen（已关闭）/ open（正常）。
 * SDK spawn 失败是异步的，失败清理由 registry 的 onSessionDead 回调处理。
 */
export async function openSessionRuntime(
  registry: SessionRegistry,
  sessionId: string,
  options?: OpenSessionRuntimeOptions,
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
      // 正在被 open（opening 僵尸回退或 openAgentSessionSlot 初始注册）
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
  if (!session) throw new Error(`Session ${sessionId} not found in database`)

  // ═══ 防御：废弃的 session 禁止 reopen ═══
  if (session.ended_reason === 'abandoned') {
    throw new Error(`Session ${sessionId} has been abandoned and cannot be reopened`)
  }

  // 幂等检查已过，即将 spawn runtime → 确保 guard wrapper 存在
  try {
    renderGuardWrappers()
  } catch (err) {
    console.error(
      `[session-lifecycle] renderGuardWrappers failed: ${err instanceof Error ? err.message : err}`,
    )
  }

  // ═══ 第三层：Reopen（session 已关闭）═══
  if (session.ended_at !== null) {
    if (!existing) {
      try {
        registry.registerPlaceholder(sessionId)
      } catch {
        const entry = registry.get(sessionId)
        if (entry?.openingPromise) {
          // 正在被 open → 等待
          await entry.openingPromise
          return
        }
        if (entry?.status === 'preparing') {
          // registerPlaceholder 由 openAgentSessionSlot 注册 → 继续完成 openSession
        } else {
          // 其他状态 → 无需操作
          return
        }
      }
      // 设置为 'opening' 状态
      const entry = registry.get(sessionId)
      if (entry && entry.status !== 'opening') entry.status = 'opening'
    }

    const entry = registry.get(sessionId)
    if (!entry) throw new Error(`Session ${sessionId} entry disappeared after registration`)

    const promise = doReopen(registry, sessionId, session, db)
    entry.openingPromise = promise
    try {
      await promise
    } catch (error) {
      // 失败：标记 failed（entry 可能已被 close 删除，markSessionFailed 会处理）
      // 动态 import 避免静态循环依赖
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
  if (!existing) {
    try {
      registry.registerPlaceholder(sessionId)
    } catch {
      // 并发调用已注册占位 entry → 复用
    }
  }
  const entry2 = registry.get(sessionId)
  if (entry2?.status === 'preparing') {
    entry2.status = 'opening'
    entry2.openingPromise = doOpen(registry, sessionId, session, db, options)
    try {
      await entry2.openingPromise
    } catch (error) {
      // 失败：标记 failed（与 reopen 路径对齐，防止 entry 残留导致卡死）
      // 动态 import 避免静态循环依赖
      markSessionFailed(sessionId, String(error))
      throw error
    } finally {
      const e = registry.get(sessionId)
      if (e) e.openingPromise = undefined
    }
  }
  // entry 已 opening/idle（并发调用第一层会拦截，这里兜底）
}

/**
 * 执行 reopen：清除 ended_at + open（resume 模式）。
 * 如果 entry 在 async 期间被 close 删除，回滚 ended_at 并抛错。
 */
async function doReopen(
  registry: SessionRegistry,
  sessionId: string,
  session: SessionRow,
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
    const replaced = getSession(db, sessionId)
    if (replaced?.ended_reason === 'abandoned') return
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
 * 执行 open：加载上下文 → resume 判断 → attachTurnQueue → 委托 runtime session factory。
 */
async function doOpen(
  registry: SessionRegistry,
  sessionId: string,
  session: SessionRow,
  db: ReturnType<typeof getDatabase>,
  options?: OpenSessionRuntimeOptions,
): Promise<void> {
  await ensureTaskSubvolume(session.task_id)

  // 查询 Agent、Task 和 Repo 信息，构建 AgentContext
  const agent = getAgent(db, session.agent_id)
  const task = getTask(db, session.task_id)
  if (!agent) throw new Error(`Agent "${session.agent_id}" not found`)
  if (!task) throw new Error(`Task "${session.task_id}" not found`)
  const repo = getRepo(db, task.repo_id)

  // 校验 provider_id / builtin_model 互斥 + 获取 provider env
  let providerEnv: Record<string, string>
  if (agent.provider_id) {
    // 自配模型路径：从 provider 表获取 env
    const provider = getModelProvider(db, agent.provider_id)
    if (!provider) throw new Error(`Provider "${agent.provider_id}" 不存在`)
    providerEnv = provider.env
  } else if (BUILTIN_MODEL_RUNTIME_TYPES.has(agent.runtime_type || 'claude')) {
    // 内置模型路径：不查 provider 表，直接构建最小 providerEnv
    providerEnv = {}
    if (agent.builtin_model) {
      providerEnv.CODEBUDDY_MODEL = agent.builtin_model
    }
  } else {
    throw new Error(`Agent "${session.agent_id}" 未配置 provider_id`)
  }

  // 构建 AgentContext（系统提示词用：Agent 身份 + Repo 信息）
  let context: AgentContext | undefined
  if (agent && repo) {
    context = {
      agent: { id: agent.id, display_name: agent.display_name, description: agent.description },
      repo: {
        id: repo.id,
        repo_type: repo.repo_type,
        git_url: repo.git_url,
        branch: repo.branch,
        description: repo.description,
        subdirectory: repo.subdirectory,
        local_path: repo.local_path,
      },
      taskId: task.id,
    }
  }

  // 拉历史事件（新建 session 从头拉，恢复 session 从消费点之后拉）
  const lastConsumedId = getLastConsumedEventId(db, sessionId)
  const initialEvents = listTaskEvents(session.task_id, lastConsumedId)

  // ★ 早挂 turnQueue（紧跟 listTaskEvents 的同步原子段）：让 turnQueue 在后续 async
  //   SDK 构建（runtime.createSession）之前就绑定到 entry，
  //   Coordinator 才能立即 enqueue，消除 opening 丢事件窗口。
  const turnQueue = registry.attachTurnQueue(sessionId, initialEvents)

  // Runtime 路由 + resume 判断
  const runtimeManager: RuntimeManager = getRuntimeManager()
  const runtimeType = (agent.runtime_type || 'claude') as string
  runtimeManager.requireSupported(runtimeType)

  const runtimeSessionId = session.runtime_session_id
  const isResume = await computeSdkResume(
    runtimeSessionId,
    session.workdir,
    runtimeType,
    session.task_id,
  )

  // 构建 FirstPromptContext（首次提示词用：任务信息）
  const firstPromptContext: FirstPromptContext = {
    task: {
      id: task.id,
      title: task.title,
      description: task.description || undefined,
      workflow_stage: task.workflow_stage,
      privileged_mode: task.privileged_mode,
      is_recurring: task.is_recurring,
      recurrence_rule: task.recurrence_rule,
      executor_agent_id: task.executor_agent_id,
      reviewer_agent_id: task.reviewer_agent_id,
    },
    repoCredentialIds: repo?.credential_ids ?? [],
    taskCredentialIds: task.credential_ids,
    taskReferencedRepoIds: task.referenced_repo_ids,
    isResume,
  }

  // OpenCode 协议族：注入 OPENCODE_PROVIDER_ID
  if (isOpencodeFamily(runtimeType) && !providerEnv.OPENCODE_PROVIDER_ID && agent.provider_id) {
    providerEnv = { ...providerEnv, OPENCODE_PROVIDER_ID: agent.provider_id }
  }

  try {
    const warnings = await createRuntimeSession({
      registry,
      sessionId,
      agentId: session.agent_id,
      taskId: session.task_id,
      workdir: session.workdir,
      context,
      providerEnv,
      modelProviderId: agent.provider_id || undefined,
      firstPromptContext,
      turnQueue,
      runtimeType,
      isResume,
      runtimeSessionId: isResume ? (runtimeSessionId ?? undefined) : undefined,
      db,
      initialization: options?.initialization,
    })
    if (warnings.length > 0) options?.onWarnings?.(warnings)
  } catch (error) {
    if (!(error instanceof RuntimeWorkerResumeInvalidError) || !isManagedRuntimeType(runtimeType)) {
      throw error
    }
    registry.discardOpeningSession(sessionId)
    const abandoned = abandonSession(db, sessionId)
    if (abandoned) broadcastSessionUpdated(toSessionRowOut(registry, abandoned))

    const replacement = createSession(db, {
      id: randomUUID(),
      task_id: session.task_id,
      agent_id: session.agent_id,
      workdir: session.workdir,
      runtime_type: runtimeType,
    })
    registry.registerPlaceholder(replacement.id)
    broadcastSessionCreated(toSessionRowOut(registry, replacement))
    await doOpen(registry, replacement.id, replacement, db)
  }
}
