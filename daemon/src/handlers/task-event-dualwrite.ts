/**
 * Task Event Dual-Write — 推送事件到活跃 session + 重开已关闭 session
 *
 * 双写机制（事件驱动 TurnQueue）：
 *  - 写表后，把 TaskEvent push 到该 task 所有"已有 TurnQueue"的 session
 *  - session 未创建/正在 prepare 时没有队列 → 跳过（创建时拉历史）
 *  - push 不过滤，所有事件都进队列；消费时由 consumeEvents 过滤 + 合并
 */
import type { DrizzleDb } from '../db/database'
import { listSessions } from '../db/sessions'
import { getTask } from '../db/tasks'
import type { TaskEvent } from '../schemas/task-events'
import { ensureSessionOpen, markSessionFailed } from '../services/session-lifecycle'
import { getRegistry } from '../session/registry-instance'

/**
 * 双写：把 TaskEvent push 到该 task 所有"已有队列"的 session。
 *
 * 行为：
 *  - session 在 registry（有 TurnQueue）→ push（不过滤）
 *  - session 在 registry（preparing/opening 状态）→ 尝试恢复（ensureSessionOpen）
 *  - session 不在 registry（未创建 / 已关闭）→ 静默跳过（创建时拉历史）
 *  - session 已 ended/failed → 跳过
 *
 * 对于 comment 事件：如果 task 有已分配的 agent 但没有活跃 session，
 * 自动 reopen 最近一个已关闭的 session（resume 模式恢复对话上下文）。
 */
export function pushEventToActiveSessions(db: DrizzleDb, event: TaskEvent): void {
  let registry: ReturnType<typeof getRegistry>
  try {
    registry = getRegistry()
  } catch {
    // registry 未初始化（测试环境可能如此），跳过双写
    return
  }

  const sessions = listSessions(db, { taskId: event.task_id })
  for (const session of sessions) {
    if (session.ended_at !== null) continue

    const entry = registry.get(session.id)
    if (entry?.turnQueue) {
      // 已打开：直接 push
      registry.enqueue(session.id, event)
    } else if (entry?.status === 'preparing' || entry?.status === 'opening') {
      // preparing/opening 状态：后台异步恢复，不阻塞事件处理。
      // 事件不会丢失：session 打开时通过 initialEvents（从 DB 拉历史）会包含当前事件。
      void ensureSessionOpen(registry, session.id).catch((e) => {
        console.error(`[task-event] Failed to recover session ${session.id}:`, e)
        markSessionFailed(session.id, String(e))
      })
    }
    // entry 不存在（未创建/已关闭）→ 静默跳过（创建时拉历史）
  }

  // 对于评论类事件（comment / stage_changed 带 content）：如果 task 有已分配的 agent 但没有活跃 session，自动 reopen
  if (event.type === 'comment' || event.type === 'stage_changed') {
    reopenClosedSessionsForTask(db, registry, event.task_id)
  }
}

/**
 * 检查 task 的已分配 agent 是否有活跃 session，如果没有，reopen 最近一个已关闭的 session。
 * 由 comment 和 stage_changed 事件触发（评论类事件），让 Agent 能够响应新评论/阶段变更。
 */
function reopenClosedSessionsForTask(
  db: DrizzleDb,
  registry: ReturnType<typeof getRegistry>,
  taskId: string,
): void {
  const task = getTask(db, taskId)
  if (!task) return
  // task 已关闭时不 reopen
  if (task.status === 'closed') return

  for (const agentId of task.agent_ids) {
    // 检查该 agent 是否已有活跃 session（ended_at IS NULL）
    const agentSessions = listSessions(db, { taskId, agentId })
    const hasActive = agentSessions.some((s) => s.ended_at === null)
    if (hasActive) continue

    // 没有活跃 session → reopen 最近一个已关闭的 session
    const closedSession = agentSessions.find((s) => s.ended_at !== null)
    if (!closedSession) continue

    // 后台异步 reopen（不阻塞事件处理）
    void ensureSessionOpen(registry, closedSession.id).catch((e) => {
      console.error(
        `[task-event] Failed to reopen session ${closedSession.id} for agent ${agentId}:`,
        e,
      )
    })
  }
}
