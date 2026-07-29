/**
 * WebSocket 事件广播 — 便捷函数（v4.3 三类事件模型）
 *
 * 两类广播机制：
 *  1. 全局通知（无需订阅）：通过 broadcastToAll 推送 GlobalStreamEvent
 *     - broadcastTaskCreated: task.created
 *     - broadcastSessionCreated: session.created
 *     - broadcastSessionUpdated: session.updated（替代 status_changed）
 *  2. per-task 推送（按订阅推送）：通过 broadcastToTaskSubscribers
 *     - broadcastTaskEvent: 推送完整 TaskEvent（8 种类型）给所有订阅了该 task 的客户端
 */

import type { TaskEvent } from '../schemas/task-events'
import type { SessionRowOut } from '../schemas/wire-outbound/sessions'
import type { TaskRowOut } from '../schemas/wire-outbound/tasks'
import { enrichTaskEventForWire } from '../services/pull-request-link-enrichment'
import { broadcastToAll, broadcastToTaskSubscribers } from './ws-stream'

// ─── 全局通知（无需订阅） ────────────────────────────────────────────

/** 广播 task.created 全局通知（新 task 进入 list） */
export function broadcastTaskCreated(task: TaskRowOut): void {
  broadcastToAll({ type: 'task.created', task })
}

/** 广播 task.updated 全局通知（task 元数据更新，UI 同步） */
export function broadcastTaskUpdated(task: TaskRowOut): void {
  broadcastToAll({ type: 'task.updated', task })
}

/** 广播 session.created 全局通知（新 session 创建） */
export function broadcastSessionCreated(session: SessionRowOut): void {
  broadcastToAll({ type: 'session.created', session })
}

/** 广播 session.updated 全局通知（session 任何字段变化） */
export function broadcastSessionUpdated(session: SessionRowOut): void {
  broadcastToAll({ type: 'session.updated', session })
}

// ─── per-task 推送 ──────────────────────────────────────────────────

/** Keeps asynchronous link enrichment from reordering events for one task. */
const taskBroadcastChains = new Map<string, Promise<void>>()

/**
 * 推送 TaskEvent 给所有订阅了该 task 的客户端。
 *
 * 替代旧的「全局广播 + 只处理 comment」临时方案。
 * 所有 8 种 TaskEvent 都会通过 per-task 推送。
 */
export function broadcastTaskEvent(event: TaskEvent): void {
  const previous = taskBroadcastChains.get(event.task_id) ?? Promise.resolve()
  const current = previous
    .catch(() => undefined)
    .then(async () => {
      let wireEvent: TaskEvent
      try {
        wireEvent = await enrichTaskEventForWire(event)
      } catch (error) {
        console.error(`[broadcast] Failed to enrich PR links for task ${event.task_id}:`, error)
        wireEvent = contentEventWithoutLinks(event)
      }
      broadcastToTaskSubscribers(event.task_id, wireEvent)
    })

  taskBroadcastChains.set(event.task_id, current)
  void current.finally(() => {
    if (taskBroadcastChains.get(event.task_id) === current) {
      taskBroadcastChains.delete(event.task_id)
    }
  })
}

function contentEventWithoutLinks(event: TaskEvent): TaskEvent {
  if (event.type === 'comment' || (event.type === 'stage_changed' && event.content !== undefined)) {
    return { ...event, pull_request_links: [] }
  }
  return event
}
