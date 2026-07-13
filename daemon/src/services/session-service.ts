/**
 * SessionService — Agent 启动编排与 Session 管理
 *
 * 编排 Agent 的完整启动流程：准备 workdir → 写 system comment → 启动 → 失败处理。
 * 提供 ensureAgentSessionsStarted 供 RPC handler 和 recurring-task 共用。
 *
 * 支持两种 Repo 类型：
 * - git: clone + init.sh 后启动 Agent
 * - local_path: 直接使用配置的固定路径，跳过 clone/init.sh
 */

import type { DrizzleDb } from '../db/database'
import type { RepoRow } from '../db/repos'
import type { SessionRegistry } from '../session/registry'
import { ensureAgentSessionStarted, prepareAndStartAgent } from './agent-session-starter'
import { ensureSessionOpen } from './session-lifecycle'

/** prepare 阶段错误上报回调：高层模块负责写 system comment，低层不感知 */
type PrepareErrorReporter = (taskId: string, errors: string[]) => Promise<void>

/**
 * 异步启动 Agent，保证 session 最终有终态（opened=true 或 status='failed'）。
 *
 * 流程（git 类型）：
 * 1. 在 cloneRoot 中 clone + init
 * 2. 检查 agentCwd 是否存在，不存在则 fallback 到 cloneRoot
 * 3. 如果有错误，写 system comment
 * 4. 启动 Agent
 *
 * 流程（local_path 类型）：
 * 1. 展开 ~ + 自动创建目录（如不存在）
 * 2. 如果有错误，写 system comment
 * 3. 启动 Agent（workdir = expanded local_path）
 *
 * 设计原则：
 * - session 必须有终态，不允许永远卡在 preparing
 * - prepare 失败不阻止 start，Agent 基于当前 workdir 启动
 * - system comment 在 Agent 启动之前写入
 */
export async function startAgentAsync(
  registry: SessionRegistry,
  sessionId: string,
  cloneRoot: string,
  agentCwd: string,
  repo: RepoRow,
  agentId: string,
  taskId: string,
  opts?: { onPrepareErrors?: PrepareErrorReporter },
): Promise<void> {
  const errors = await prepareAndStartAgent(
    registry,
    sessionId,
    cloneRoot,
    agentCwd,
    repo,
    agentId,
    taskId,
    ensureSessionOpen,
  )

  // 写 system comment（如果有错误 + 回调，失败不阻塞）
  if (errors.length > 0 && opts?.onPrepareErrors) {
    try {
      await opts.onPrepareErrors(taskId, errors)
    } catch (e) {
      console.error(`[session-service] Failed to write system comment:`, e)
    }
  }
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
  opts?: { onPrepareErrors?: PrepareErrorReporter },
): Promise<void> {
  for (const agentId of agentIds) {
    const { prepareErrors } = await ensureAgentSessionStarted(
      registry,
      db,
      taskId,
      agentId,
      ensureSessionOpen,
    )

    // 写 system comment（如果有错误 + 回调，失败不阻塞）
    if (prepareErrors.length > 0 && opts?.onPrepareErrors) {
      try {
        await opts.onPrepareErrors(taskId, prepareErrors)
      } catch (e) {
        console.error(`[session-service] Failed to write system comment:`, e)
      }
    }
  }
}
