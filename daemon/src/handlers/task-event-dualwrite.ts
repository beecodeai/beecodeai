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
import { ensureSessionOpen } from '../services/session-lifecycle'
import { getRegistry } from '../session/registry-instance'

/**
 * 双写：把 TaskEvent push 到该 task 所有"已有队列"的 session。
 *
 * 投递/触发分离：
 *  - turnQueue 已挂（idle/turn-running）→ 投递（enqueue）
 *  - entry 不存在（daemon 重启未恢复 / SDK 死后未拉起）→ 触发 ensureSessionOpen 恢复
 *  - entry 存在但 turnQueue 未挂（preparing/opening/closing）→ 跳过（靠 listTaskEvents 补拉）
 *  - session 已 ended → 跳过
 *
 * 关键不变量：preparing 状态绝不触发 ensureSessionOpen（否则 workdir 未就绪就 doOpen）。
 *
 * 对于 comment 事件：如果 task 有已分配的 agent 但没有活跃 session，
 * 自动 reopen 最近一个已关闭的 session（resume 模式恢复对话上下文）。
 */
export function pushEventToActiveSessions(
  db: DrizzleDb,
  event: TaskEvent,
  opts?: { skipReopen?: boolean },
): void {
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
      // ① 投递：session 已打开（turnQueue 已挂）→ 入队
      registry.enqueue(session.id, event)
    } else if (!entry) {
      // ② 触发：registry 里没 entry（daemon 重启未恢复 / SDK 死后未拉起）
      //    → 后台 ensureSessionOpen 恢复。事件已落 DB，doOpen 的 listTaskEvents 会拉到，不丢。
      void ensureSessionOpen(registry, session.id).catch((e) => {
        console.error(`[task-event] Failed to recover session ${session.id}:`, e)
        // ensureSessionOpen 内部已调用 markSessionFailed，此处仅记录日志
      })
    }
    // entry 存在但 turnQueue 未挂（preparing/opening/closing）→ 跳过：
    // startAgentAsync / doOpen 正在进行，事件已落 DB，由 listTaskEvents 补拉，不丢不重。
    // 关键：preparing 绝不在这里触发 ensureSessionOpen —— 否则 workdir 未就绪就 doOpen。
  }

  // 对于评论类事件（comment / stage_changed 带 content）：如果 task 有已分配的 agent 但没有活跃 session，自动 reopen
  // skipReopen 选项允许调用方显式跳过 reopen（如 session 启动失败通知不应触发重试）
  if (!opts?.skipReopen && (event.type === 'comment' || event.type === 'stage_changed')) {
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

    // 没有活跃 session → reopen 最近一个已关闭的 session（排除已废弃的）
    const closedSession = agentSessions.find(
      (s) => s.ended_at !== null && s.ended_reason !== 'abandoned',
    )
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
