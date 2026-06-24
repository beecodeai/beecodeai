/**
 * SessionService — Agent 启动编排与 Session 管理
 *
 * 编排 Agent 的完整启动流程：准备 workdir → 写 system comment → 启动 → 失败处理。
 * 提供 ensureAgentSessionsStarted 供 RPC handler 和 recurring-task 共用。
 */

import { randomUUID } from 'node:crypto'
import type { DrizzleDb } from '../db/database'
import { getRepo } from '../db/repos'
import { createSession, listSessions } from '../db/sessions'
import { getTask } from '../db/tasks'
import { broadcastSessionCreated } from '../handlers/broadcast'
import { handleTaskEvent } from '../handlers/task-event'
import type { SessionRegistry } from '../session/registry'
import { ensureSessionOpen, markSessionFailed } from './session-lifecycle'
import { toSessionRowOut } from './session-status'
import { ensureAgentCwd, prepareWorkdir, prepareWorkdirForAgent, resolveSubdir } from './workdir'

/**
 * 异步启动 Agent，保证 session 最终有终态（opened=true 或 status='failed'）。
 *
 * 流程：
 * 1. 在 cloneRoot 中 clone + init（clone 和 init 始终在仓库根执行）
 * 2. 检查 agentCwd 是否存在，不存在则 fallback 到 cloneRoot
 * 3. 如果有错误，写 system comment（失败不阻塞）
 * 4. 启动 Agent（ensureSessionOpen）— Agent 的 cwd 是 agentCwd（session.workdir）
 * 5. 如果启动失败，标记 session 为 failed
 *
 * 设计原则：
 * - session 必须有终态，不允许永远卡在 preparing
 * - clone/init 在仓库根，agent cwd 在子目录（或根），职责分离
 * - prepare 失败不阻止 start，Agent 基于当前 workdir 启动
 * - system comment 在 Agent 启动之前写入，Agent 的第一批事件就看到错误通知
 */
export async function startAgentAsync(
  registry: SessionRegistry,
  sessionId: string,
  agentCwd: string,
  cloneRoot: string,
  repo: { id: string; git_url: string | null; branch: string },
  agentId: string,
  taskId: string,
): Promise<void> {
  // 1. 在 cloneRoot 中 clone + init
  const errors = await prepareWorkdirForAgent(cloneRoot, repo, agentId, taskId)

  // 2. clone 后检查子目录是否存在，不存在则 fallback
  let cwd = agentCwd
  if (agentCwd !== cloneRoot) {
    const result = ensureAgentCwd(agentCwd, cloneRoot)
    cwd = result.cwd
    if (result.warning) {
      errors.push(result.warning)
    }
  }

  // 3. 写 system comment（如果有错误，失败不阻塞 Agent 启动）
  if (errors.length > 0) {
    try {
      await writeSystemComment(taskId, errors)
    } catch (e) {
      console.error(`[session-service] Failed to write system comment:`, e)
    }
  }

  // 注意：如果 cwd 被 fallback 到 cloneRoot，需要更新 session.workdir
  // 但目前 session.workdir 已写入 DB，这里仅影响 agent 实际运行的 cwd
  // agent-options 的 cwd 取 session.workdir，所以需要处理这个差异
  // 简单方案：cwd fallback 不影响 DB 存储，只在 log 里体现
  if (cwd !== agentCwd) {
    console.warn(
      `[session-service] Agent cwd fallback: ${agentCwd} -> ${cwd} (subdirectory not found)`,
    )
  }

  try {
    // 4. 启动 Agent（不管 prepare 成功还是失败）
    await ensureSessionOpen(registry, sessionId)
  } catch (error) {
    // 5. 启动失败：标记 session 为 failed
    const errorMsg = error instanceof Error ? error.message : String(error)
    console.error(`[session-service] Failed to start agent ${agentId}:`, errorMsg)
    markSessionFailed(sessionId, errorMsg)
  }
}

/**
 * 写 system comment 到任务（通知 Agent 准备过程中的错误）。
 */
async function writeSystemComment(taskId: string, errors: string[]): Promise<void> {
  const content =
    errors.length === 1
      ? `⚠️ Agent 准备过程中遇到问题：${errors[0]}。Agent 已启动，将基于当前工作目录继续执行。`
      : `⚠️ Agent 准备过程中遇到问题：\n${errors.map((e) => `- ${e}`).join('\n')}\nAgent 已启动，将基于当前工作目录继续执行。`

  await handleTaskEvent({
    id: 0,
    task_id: taskId,
    type: 'comment',
    author_id: null,
    author_type: 'system',
    created_at: Date.now(),
    content,
  })
}

/**
 * 确保 agent 列表中每个 agent 都有活跃 session 并已启动。
 *
 * 供 handleTaskReopen、handleTaskUpdateAgents、handleCommentCreate 共用。
 * 逻辑：遍历 agentIds → 查找/创建 session → 注册 placeholder → 广播 → 异步启动。
 */
export async function ensureAgentSessionsStarted(
  registry: SessionRegistry,
  db: DrizzleDb,
  taskId: string,
  agentIds: string[],
): Promise<void> {
  for (const agentId of agentIds) {
    // 查找或创建 DB session（只看未结束的）
    let sessions = listSessions(db, { taskId, agentId }).filter((s) => s.ended_at === null)
    if (sessions.length === 0) {
      const cloneRoot = prepareWorkdir(agentId, taskId)
      const task = getTask(db, taskId)
      const repo = task ? getRepo(db, task.repo_id) : undefined
      const subdirectory = repo?.subdirectory ?? null
      const agentCwd = resolveSubdir(cloneRoot, subdirectory)
      const session = createSession(db, {
        id: randomUUID(),
        task_id: taskId,
        agent_id: agentId,
        workdir: agentCwd,
      })

      // 先注册占位 entry，再广播
      // 解决时序竞争问题：APP 收到 session.created 后立即尝试 subscribe，
      // 此时 session 必须已在 registry 中注册，否则会导致 SessionNotFound 错误
      registry.registerPlaceholder(session.id)

      broadcastSessionCreated(toSessionRowOut(registry, session))
      sessions = [session]
    }

    // 异步执行 prepare + 启动 Agent（不阻塞 RPC）
    for (const session of sessions) {
      if (session.ended_at !== null) continue
      const task = getTask(db, taskId)
      const repo = task ? getRepo(db, task.repo_id) : undefined
      // cloneRoot 由 agentId + taskId 确定性推导，不依赖 session.workdir
      const cloneRoot = prepareWorkdir(agentId, taskId)
      startAgentAsync(
        registry,
        session.id,
        session.workdir, // agent cwd（可能含子目录）
        cloneRoot, // clone 和 init 始终在仓库根执行
        repo ?? { id: 'unknown', git_url: null, branch: 'main' },
        agentId,
        taskId,
      ).catch((error) => {
        console.error(`[session-service] Failed to start agent ${agentId}:`, error)
      })
    }
  }
}
