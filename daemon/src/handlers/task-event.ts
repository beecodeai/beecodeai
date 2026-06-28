/**
 * Task Event Sourcing — 事件处理函数
 *
 * 所有 Task 变更都建模为不可变事件，存储在 task_events 表。
 * 事件实时投影到 tasks 表（快照），保证查询性能。
 *
 * 双写机制（事件驱动 TurnQueue）：
 *  - 写表后，把 TaskEvent push 到该 task 所有"已有 TurnQueue"的 session
 *  - session 未创建/正在 prepare 时没有队列 → 跳过（创建时拉历史）
 *  - push 不过滤，所有事件都进队列；消费时由 consumeEvents 过滤 + 合并
 */
import { and, asc, desc, eq, min } from 'drizzle-orm'
import type { DrizzleDb } from '../db/database'
import { getDatabase } from '../db/database'
import { taskEvents, tasks } from '../db/schema'
import { listSessions } from '../db/sessions'
import { getTask } from '../db/tasks'
import type { TaskEvent } from '../schemas/task-events'
import { ensureSessionOpen, markSessionFailed } from '../services/session-lifecycle'
import { getRegistry } from '../session/registry-instance'
import { broadcastTaskEvent } from './broadcast'

/**
 * 同步处理 Task 事件：写入事件表 + 投影到 tasks 表 + 双写 push 到各 session
 *
 * 不含广播，用于事务内调用（广播在事务提交后统一做）。
 */
export function handleTaskEventSync(event: TaskEvent, db: DrizzleDb = getDatabase()): void {
  // 1. 写入事件表
  const [inserted] = db
    .insert(taskEvents)
    .values({
      taskId: event.task_id,
      type: event.type,
      authorId: event.author_id,
      authorType: event.author_type,
      createdAt: event.created_at,
      content: 'content' in event ? event.content : null,
      oldTitle: 'old_title' in event ? event.old_title : null,
      newTitle: 'new_title' in event ? event.new_title : null,
      agentsAdded:
        event.type === 'agents_updated' || event.type === 'agents_paused'
          ? JSON.stringify(event.add)
          : event.type === 'stage_changed' && event.add_agents
            ? JSON.stringify(event.add_agents)
            : null,
      agentsRemoved:
        event.type === 'agents_updated' || event.type === 'agents_paused'
          ? JSON.stringify(event.remove)
          : null,
      relatedTaskId: 'related_task_id' in event ? event.related_task_id : null,
      oldStage: event.type === 'stage_changed' ? event.old_stage : null,
      newStage: event.type === 'stage_changed' ? event.new_stage : null,
    })
    .returning()
    .all()

  // 更新事件 ID（写表后才有自增 id）
  event.id = inserted.id

  // 2. 实时投影到 tasks 表
  const task = db.select().from(tasks).where(eq(tasks.id, event.task_id)).get()

  if (task) {
    const updated = applyEventToTask(event, task)
    db.update(tasks).set(updated).where(eq(tasks.id, event.task_id)).run()
  }

  // 3. 双写：push TaskEvent 到该 task 所有已有 TurnQueue 的 session（不过滤）
  pushEventToActiveSessions(db, event)
}

/**
 * 处理 Task 事件（async 版本，含广播）
 *
 * 普通场景使用此函数；事务内请用 handleTaskEventSync。
 */
export async function handleTaskEvent(event: TaskEvent): Promise<void> {
  handleTaskEventSync(event)
  // 4. 广播 WebSocket 事件
  broadcastTaskEvent(event)
}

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
function pushEventToActiveSessions(db: DrizzleDb, event: TaskEvent): void {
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

  // 对于 comment 事件：如果 task 有已分配的 agent 但没有活跃 session，自动 reopen
  if (event.type === 'comment') {
    reopenClosedSessionsForTask(db, registry, event.task_id)
  }
}

/**
 * 检查 task 的已分配 agent 是否有活跃 session，如果没有，reopen 最近一个已关闭的 session。
 * 仅在 comment 事件时触发，让 Agent 能够响应新评论。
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

/**
 * 应用事件到 Task（投影逻辑）
 */
function applyEventToTask(
  event: TaskEvent,
  task: {
    id: string
    agentIds: string
    pausedAgentIds?: string | null
    relatedIds?: string | null
  },
): Record<string, unknown> {
  const base = {
    updatedAt: event.created_at,
    lastEventId: event.id,
  }

  switch (event.type) {
    case 'task_created':
      return {
        ...base,
        title: event.new_title,
        repoId: event.repo_id,
        status: 'open',
      }

    case 'title_changed':
      return {
        ...base,
        title: event.new_title,
      }

    case 'agents_updated': {
      const agentIds = JSON.parse(task.agentIds) as string[]
      const pausedIds = JSON.parse(task.pausedAgentIds ?? '[]') as string[]
      const addSet = new Set(event.add)
      const removeSet = new Set(event.remove)
      for (const id of event.add) {
        if (!agentIds.includes(id)) agentIds.push(id)
      }
      return {
        ...base,
        agentIds: JSON.stringify(agentIds.filter((id) => !removeSet.has(id))),
        // add 时同步从 paused 清理，保证互斥（防御 stage/recurring 等入口误用）
        pausedAgentIds: JSON.stringify(pausedIds.filter((id) => !addSet.has(id))),
      }
    }

    case 'agents_paused': {
      // 互斥双写：agent_ids（active）与 paused_agent_ids（paused）始终互斥
      const agentIds = JSON.parse(task.agentIds) as string[]
      const pausedIds = JSON.parse(task.pausedAgentIds ?? '[]') as string[]
      const addSet = new Set(event.add) // 暂停：移出 active，入 paused
      const removeSet = new Set(event.remove) // 恢复：移出 paused，回 active
      for (const id of event.add) {
        if (!pausedIds.includes(id)) pausedIds.push(id)
      }
      for (const id of event.remove) {
        if (!agentIds.includes(id)) agentIds.push(id)
      }
      return {
        ...base,
        agentIds: JSON.stringify(agentIds.filter((id) => !addSet.has(id))),
        pausedAgentIds: JSON.stringify(pausedIds.filter((id) => !removeSet.has(id))),
      }
    }

    case 'task_closed':
      return {
        ...base,
        status: 'closed',
        closedAt: event.created_at,
      }

    case 'task_reopened':
      return {
        ...base,
        status: 'open',
        closedAt: null,
      }

    case 'comment':
      // Comment 不修改 Task 状态，只更新 lastEventId
      return base

    case 'tasks_linked': {
      const relatedIds = JSON.parse(task.relatedIds ?? '[]') as string[]
      if (!relatedIds.includes(event.related_task_id)) {
        relatedIds.push(event.related_task_id)
      }
      return {
        ...base,
        relatedIds: JSON.stringify(relatedIds),
      }
    }

    case 'stage_changed': {
      const result: Record<string, unknown> = { ...base, stage: event.new_stage }
      // add_agents: 自动分配 mentioned agents（与 agents_updated 投影逻辑一致）
      if (event.add_agents && event.add_agents.length > 0) {
        const agentIds = JSON.parse(task.agentIds) as string[]
        const pausedIds = JSON.parse(task.pausedAgentIds ?? '[]') as string[]
        const addSet = new Set(event.add_agents)
        for (const id of event.add_agents) {
          if (!agentIds.includes(id)) agentIds.push(id)
        }
        result.agentIds = JSON.stringify(agentIds)
        // add 时同步从 paused 清理，保证互斥
        result.pausedAgentIds = JSON.stringify(pausedIds.filter((id) => !addSet.has(id)))
      }
      return result
    }

    case 'task_triggered':
      // task_triggered 不修改 Task 字段（last_triggered_at 由 triggerRecurringTask 直接更新）
      return base

    default:
      return base
  }
}

/**
 * 获取 Task 的事件列表
 *
 * task_created 事件的 repo_id 字段不在 task_events 表里持久化（不可变字段），
 * 这里从 tasks 表查一次回填到事件对象上。
 */
export function listTaskEvents(taskId: string, afterId?: number): TaskEvent[] {
  const db = getDatabase()
  const events = db
    .select()
    .from(taskEvents)
    .where(eq(taskEvents.taskId, taskId))
    .orderBy(asc(taskEvents.id))
    .all()

  // 查 task 拿 repo_id（task_created 事件需要回填）
  const task = db.select().from(tasks).where(eq(tasks.id, taskId)).get()
  const repoId = task?.repoId ?? ''

  // 过滤 afterId
  const filtered = afterId ? events.filter((e) => e.id > afterId) : events

  return filtered.map((row) => toTaskEventResponse(row, repoId))
}

/**
 * 获取 Task 的 Comment 事件列表（从 task_events 表查询）
 *
 * 返回 CommentRow 格式的数据，用于替代已删除的 comments 表。
 */
export function listCommentEvents(
  db: DrizzleDb,
  taskId: string,
): Array<{
  id: number
  repo_id: string
  task_id: string
  author_id: string | null
  author_type: 'agent' | 'human'
  content: string
  created_at: number
}> {
  const events = db
    .select()
    .from(taskEvents)
    .where(and(eq(taskEvents.taskId, taskId), eq(taskEvents.type, 'comment')))
    .orderBy(desc(taskEvents.createdAt))
    .all()

  // 获取 task 信息以获取 repo_id
  const task = db.select().from(tasks).where(eq(tasks.id, taskId)).get()
  const repoId = task?.repoId ?? ''

  return events.map((event) => ({
    id: event.id,
    repo_id: repoId,
    task_id: event.taskId,
    author_id: event.authorId,
    // comment 表语义：author_type 仅 'agent' | 'human'（system 类型由 daemon 内部事件用，
    // 不通过 comment 表暴露，但若历史数据出现 system 也降级为 'human' 兜底）
    author_type: event.authorType === 'agent' ? 'agent' : 'human',
    content: event.content ?? '',
    created_at: event.createdAt,
  }))
}

/**
 * 获取 task_events 表中该 task 的最小 id。
 * 用于 subscribe-task 的 firstAvailableEventId 字段。
 * 没有事件时返回 0。
 */
export function getFirstTaskEventId(db: DrizzleDb, taskId: string): number {
  const result = db
    .select({ minId: min(taskEvents.id) })
    .from(taskEvents)
    .where(eq(taskEvents.taskId, taskId))
    .get()
  return result?.minId ?? 0
}

interface TaskEventDbRow {
  id: number
  taskId: string
  type: string
  authorId: string | null
  authorType: string
  createdAt: number
  content: string | null
  oldTitle: string | null
  newTitle: string | null
  agentsAdded: string | null
  agentsRemoved: string | null
  relatedTaskId: string | null
  oldStage: string | null
  newStage: string | null
}

/**
 * 将数据库行转换为事件响应
 *
 * @param taskRepoId task 的 repo_id（不可变字段，从 tasks 表查回填给 task_created 事件）
 */
function toTaskEventResponse(row: TaskEventDbRow, taskRepoId: string): TaskEvent {
  // 校验 author_type 是已知值，否则降级为 'system'（兼容历史脏数据）
  const knownAuthorTypes = new Set(['human', 'agent', 'system'])
  const authorType: TaskEvent['author_type'] = knownAuthorTypes.has(row.authorType)
    ? (row.authorType as TaskEvent['author_type'])
    : 'system'

  const base = {
    id: row.id,
    task_id: row.taskId,
    author_id: row.authorId,
    author_type: authorType,
    created_at: row.createdAt,
  }

  if (row.type === 'task_created') {
    return {
      ...base,
      type: 'task_created',
      new_title: row.newTitle ?? '',
      repo_id: taskRepoId,
      ...(row.content ? { content: row.content } : {}),
    }
  }

  if (row.type === 'agents_updated') {
    return {
      ...base,
      type: 'agents_updated',
      add: row.agentsAdded ? JSON.parse(row.agentsAdded) : [],
      remove: row.agentsRemoved ? JSON.parse(row.agentsRemoved) : [],
    }
  }

  if (row.type === 'agents_paused') {
    return {
      ...base,
      type: 'agents_paused',
      add: row.agentsAdded ? JSON.parse(row.agentsAdded) : [],
      remove: row.agentsRemoved ? JSON.parse(row.agentsRemoved) : [],
    }
  }

  if (row.type === 'stage_changed') {
    return {
      ...base,
      type: 'stage_changed',
      old_stage: row.oldStage ?? null,
      new_stage: row.newStage ?? null,
      ...(row.content ? { content: row.content } : {}),
      ...(row.agentsAdded ? { add_agents: JSON.parse(row.agentsAdded) } : {}),
    }
  }

  if (row.type === 'task_triggered') {
    return {
      ...base,
      type: 'task_triggered',
    }
  }

  return {
    ...base,
    type: row.type as TaskEvent['type'],
    content: row.content ?? undefined,
    old_title: row.oldTitle ?? undefined,
    new_title: row.newTitle ?? undefined,
    related_task_id: row.relatedTaskId ?? undefined,
  } as TaskEvent
}
