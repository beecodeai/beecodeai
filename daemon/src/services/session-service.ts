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

import { randomUUID } from 'node:crypto'
import { getAgent } from '../db/agents'
import type { DrizzleDb } from '../db/database'
import { getDatabase } from '../db/database'
import type { RepoRow } from '../db/repos'
import { getRepo } from '../db/repos'
import { createSession, listSessions, updateSessionWorkdir } from '../db/sessions'
import { getTask } from '../db/tasks'
import { broadcastSessionCreated } from '../handlers/broadcast'
import { handleTaskEvent, listTaskEvents } from '../handlers/task-event'
import type { SessionRegistry } from '../session/registry'
import { extractMentionedDataSourceIds } from '../utils/markdown-mentions'
import { materializeDataSources } from './data-source-materializer'
import { ensureSessionOpen } from './session-lifecycle'
import { toSessionRowOut } from './session-status'
import {
  ensureAgentCwd,
  prepareLocalPath,
  prepareWorkdir,
  prepareWorkdirForAgent,
  resolveSubdir,
} from './workdir'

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
): Promise<void> {
  const errors: string[] = []

  if (repo.repo_type === 'local_path' && repo.local_path) {
    // ─── local_path 类型 ───
    // 展开 ~ → 自动创建目录（如不存在）
    const { workdir: expandedPath, error } = prepareLocalPath(repo.local_path)
    if (error) {
      errors.push(error)
    }

    // 更新 session.workdir 为展开后的最终路径
    try {
      updateSessionWorkdir(getDatabase(), sessionId, expandedPath)
    } catch (e) {
      console.error(`[session-service] Failed to update session workdir:`, e)
      errors.push(`更新工作目录失败: ${e instanceof Error ? e.message : String(e)}`)
    }
  } else if (repo.repo_type === 'test') {
    // ─── test 类型（系统自检）───
    // workdir 已由 prepareWorkdir 创建为空目录，跳过 clone / init.sh / 子目录检查
  } else {
    // ─── git 类型（默认）───
    // 1. 在 cloneRoot 中 clone + init
    const prepareErrors = await prepareWorkdirForAgent(cloneRoot, repo, agentId, taskId)
    errors.push(...prepareErrors)

    // 2. clone 后检查子目录是否存在，存在则更新 session.workdir
    if (agentCwd !== cloneRoot) {
      const result = ensureAgentCwd(agentCwd, cloneRoot)
      if (result.warning) {
        errors.push(result.warning)
      } else {
        try {
          updateSessionWorkdir(getDatabase(), sessionId, agentCwd)
        } catch (e) {
          console.error(`[session-service] Failed to update session workdir:`, e)
          errors.push(`更新工作目录失败: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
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

  try {
    // 4. 启动 Agent
    await ensureSessionOpen(registry, sessionId)
  } catch (error) {
    // 5. 启动失败：ensureSessionOpen 内部已调用 markSessionFailed，此处仅记录日志
    const errorMsg = error instanceof Error ? error.message : String(error)
    console.error(`[session-service] Failed to start agent ${agentId}:`, errorMsg)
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
    author_task_id: null,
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
      // 优先 reopen 最近已关闭的 session（保留上下文）而非新建
      const closedSessions = listSessions(db, { taskId, agentId }).filter(
        (s) => s.ended_at !== null && s.ended_reason !== 'abandoned',
      )
      if (closedSessions.length > 0) {
        // reopen 最近一个已关闭的 session
        await ensureSessionOpen(registry, closedSessions[0].id)
        sessions = listSessions(db, { taskId, agentId }).filter((s) => s.ended_at === null)
      } else {
        const task = getTask(db, taskId)
        const repo = task ? getRepo(db, task.repo_id) : undefined
        const agent = getAgent(db, agentId)

        // 根据 repo 类型确定初始 workdir
        let workdir: string
        if (repo?.repo_type === 'local_path' && repo.local_path) {
          // local_path: 展开 ~ 后作为 workdir
          const { workdir: expandedPath } = prepareLocalPath(repo.local_path)
          workdir = expandedPath
        } else {
          // git（默认）: cloneRoot
          workdir = prepareWorkdir(agentId, taskId)
        }

        const session = createSession(db, {
          id: randomUUID(),
          task_id: taskId,
          agent_id: agentId,
          workdir,
          runtime_type: agent?.runtime_type ?? 'claude',
        })

        // 先注册占位 entry，再广播
        registry.registerPlaceholder(session.id)

        broadcastSessionCreated(toSessionRowOut(registry, session))
        sessions = [session]
      }
    }

    // ─── 物化任务全历史中引用的 data source + repo 关联数据源 ───
    const task = getTask(db, taskId)
    if (task) {
      // 扫描任务描述 + 所有历史评论中的 data-source mention
      const allDsIds = new Set<string>()
      if (task.description) {
        for (const id of extractMentionedDataSourceIds(task.description)) {
          allDsIds.add(id)
        }
      }
      try {
        const events = listTaskEvents(taskId)
        for (const event of events) {
          const content = (event as { content?: string }).content
          if (content) {
            for (const id of extractMentionedDataSourceIds(content)) {
              allDsIds.add(id)
            }
          }
        }
      } catch (e) {
        console.error(`[session-service] Failed to scan task events for data-source mentions:`, e)
      }
      // repo 关联的数据源：无需在任务中 @ 即默认可用
      const repo = getRepo(db, task.repo_id)
      if (repo) {
        for (const id of repo.data_source_ids) {
          if (id) allDsIds.add(id)
        }
      }
      if (allDsIds.size > 0) {
        materializeDataSources(db, taskId, [...allDsIds])
      }
    }

    // 异步执行 prepare + 启动 Agent（不阻塞 RPC）
    for (const session of sessions) {
      if (session.ended_at !== null) continue
      const task = getTask(db, taskId)
      const repo = task ? getRepo(db, task.repo_id) : undefined
      const repoData =
        repo ??
        ({
          id: 'unknown',
          repo_type: 'git',
          git_url: null,
          branch: 'main',
          description: null,
          subdirectory: null,
          local_path: null,
          allow_init_script: false,
          created_at: 0,
          updated_at: 0,
        } as RepoRow)

      if (repo?.repo_type === 'local_path' && repo.local_path) {
        // local_path: cloneRoot 和 agentCwd 都是展开后的路径
        const { workdir: expandedPath, error } = prepareLocalPath(repo.local_path)
        if (error) {
          console.error(
            `[session-service] Failed to prepare local_path for agent ${agentId}: ${error}`,
          )
        }
        startAgentAsync(
          registry,
          session.id,
          expandedPath,
          expandedPath,
          repoData,
          agentId,
          taskId,
        ).catch((err) => {
          console.error(`[session-service] Failed to start agent ${agentId}:`, err)
        })
      } else if (repo?.repo_type === 'local_path') {
        // local_path 类型但没有 local_path 值（数据异常），使用 cloneRoot fallback
        console.error(
          `[session-service] Repo ${repo.id} is local_path but local_path is null, falling back to cloneRoot`,
        )
        const cloneRoot = prepareWorkdir(agentId, taskId)
        startAgentAsync(
          registry,
          session.id,
          cloneRoot,
          cloneRoot,
          repoData,
          agentId,
          taskId,
        ).catch((err) => {
          console.error(`[session-service] Failed to start agent ${agentId}:`, err)
        })
      } else {
        // git: 现有逻辑
        const cloneRoot = prepareWorkdir(agentId, taskId)
        const subdirectory = repo?.subdirectory ?? null
        const agentCwd = resolveSubdir(cloneRoot, subdirectory)
        startAgentAsync(registry, session.id, cloneRoot, agentCwd, repoData, agentId, taskId).catch(
          (error) => {
            console.error(`[session-service] Failed to start agent ${agentId}:`, error)
          },
        )
      }
    }
  }
}
