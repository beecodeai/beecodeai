/**
 * Task Copy — 复制任务到另一个代码库
 *
 * 语义：创建新任务（复制标题和评论），关闭旧任务，双向链接。
 * 旧任务 ID 保持不变，所有引用不失效。
 *
 * 限制：
 * - 有活跃 session 时禁止复制
 * - 重复任务禁止复制
 * - 源和目标 repo 不能相同
 */
import { parseInbound } from '../api-helpers'
import type { DrizzleDb } from '../db/database'
import { getDatabase } from '../db/database'
import { getRepo } from '../db/repos'
import { listUnfinishedSessions } from '../db/sessions'
import { createTask, getTask } from '../db/tasks'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import { TaskCopyParamsSchema } from '../schemas/wire-inbound/task'
import { TaskRowSchema } from '../schemas/wire-outbound/tasks'
import { getTaskSessionCoordinator } from '../services/task-session-coordinator'
import { broadcastTaskCreated, broadcastTaskEvent } from './broadcast'
import { handleTaskEventSync, listTaskEvents } from './task-event'

export const handleTaskCopy: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('task/copy', TaskCopyParamsSchema, rawParams)
  const db = getDatabase()

  // === 前置校验 ===

  const sourceTask = getTask(db, params.id)
  if (!sourceTask) {
    throw new RpcError('TaskNotFound', '任务不存在')
  }

  const targetRepo = getRepo(db, params.target_repo_id)
  if (!targetRepo) {
    throw new RpcError('RepoNotFound', `项目 "${params.target_repo_id}" 不存在`)
  }

  if (sourceTask.repo_id === params.target_repo_id) {
    throw new RpcError('InvalidParams', '目标项目与当前项目相同')
  }

  // 活跃 session 检查
  const unfinishedSessions = listUnfinishedSessions(db, params.id)
  if (unfinishedSessions.length > 0) {
    throw new RpcError('TaskHasActiveSessions', '任务有活跃会话，请先关闭 Agent 后再复制')
  }

  // 重复任务检查
  if (sourceTask.is_recurring) {
    throw new RpcError('InvalidParams', '不能复制重复任务')
  }

  // === 读取源任务评论 ===
  const sourceEvents = listTaskEvents(params.id)
  const commentEvents = sourceEvents.filter(
    (e): e is TaskEvent & { type: 'comment'; content: string } =>
      e.type === 'comment' && 'content' in e,
  )

  const now = Date.now()
  const eventsToBroadcast: TaskEvent[] = []

  // === 事务写入 ===
  const newTask = db.transaction((tx) => {
    const txa = tx as unknown as DrizzleDb

    // 1. 创建新任务（复制标题和描述）
    const created = createTask(txa, {
      repo_id: params.target_repo_id,
      title: sourceTask.title,
      description: sourceTask.description || undefined,
    })

    // 2. task_created 事件（description 不写入事件——是任务状态从 TaskConfig 读）
    const createdEvent: TaskEvent = {
      id: 0,
      task_id: created.id,
      type: 'task_created',
      author_id: params.author_id,
      author_type: params.author_type,
      author_task_id: params.author_task_id ?? null,
      created_at: now,
      title: sourceTask.title,
      repo_id: params.target_repo_id,
    }
    eventsToBroadcast.push(handleTaskEventSync(createdEvent, txa))

    // 3. 逐条复制评论（保留原作者，时间戳用 defensive clamp 避免超出现在）
    for (const ce of commentEvents) {
      const copyEvent: TaskEvent = {
        id: 0,
        task_id: created.id,
        type: 'comment',
        author_id: ce.author_id,
        author_type: ce.author_type,
        author_task_id: ce.author_task_id ?? null,
        created_at: Math.min(ce.created_at, now - 1),
        content: ce.content,
      }
      eventsToBroadcast.push(handleTaskEventSync(copyEvent, txa))
    }

    // 4. 系统评论 → 新任务
    const newTaskComment: TaskEvent = {
      id: 0,
      task_id: created.id,
      type: 'comment',
      author_id: null,
      author_type: 'system',
      author_task_id: null,
      created_at: now + 1,
      content: `此任务从 ${sourceTask.repo_id} 复制过来 → [#${sourceTask.id}](mention://task/${sourceTask.id})`,
    }
    eventsToBroadcast.push(handleTaskEventSync(newTaskComment, txa))

    // 5. 系统评论 → 旧任务
    const oldTaskComment: TaskEvent = {
      id: 0,
      task_id: sourceTask.id,
      type: 'comment',
      author_id: null,
      author_type: 'system',
      author_task_id: null,
      created_at: now + 2,
      content: `此任务已复制到 ${params.target_repo_id} → [#${created.id}](mention://task/${created.id})`,
    }
    eventsToBroadcast.push(handleTaskEventSync(oldTaskComment, txa))

    // 6-7. 双向 tasks_linked
    const link1: TaskEvent = {
      id: 0,
      task_id: sourceTask.id,
      type: 'tasks_linked',
      author_id: null,
      author_type: 'system',
      author_task_id: null,
      created_at: now + 3,
      related_task_id: created.id,
    }
    eventsToBroadcast.push(handleTaskEventSync(link1, txa))

    const link2: TaskEvent = {
      id: 0,
      task_id: created.id,
      type: 'tasks_linked',
      author_id: null,
      author_type: 'system',
      author_task_id: null,
      created_at: now + 4,
      related_task_id: sourceTask.id,
    }
    eventsToBroadcast.push(handleTaskEventSync(link2, txa))

    // 8. 关闭旧任务（如果还是 open 状态）
    if (sourceTask.status === 'open') {
      const closeEvent: TaskEvent = {
        id: 0,
        task_id: sourceTask.id,
        type: 'task_closed',
        author_id: params.author_id,
        author_type: params.author_type,
        author_task_id: params.author_task_id ?? null,
        created_at: now + 5,
      }
      eventsToBroadcast.push(handleTaskEventSync(closeEvent, txa))
    }

    return created
  })

  const sessionSync = getTaskSessionCoordinator(ctx.registry).onTaskEventsCommitted(
    eventsToBroadcast,
    { wakeAgents: false },
  )
  // === 事务提交后广播 ===
  for (const event of eventsToBroadcast) {
    broadcastTaskEvent(event)
  }
  broadcastTaskCreated(TaskRowSchema.parse(newTask))
  await sessionSync

  return TaskRowSchema.parse(newTask)
}
