/**
 * Task Event 分发器 (v4.3 三类事件模型 — per-task 推送)
 *
 * Daemon 通过 WebSocket task-event 帧推送 9 种 TaskEvent（订阅后才收到）：
 *  - task_created / agents_updated / stage_changed / workflow_action
 *  - task_closed / task_reopened / comment / tasks_linked / task_triggered
 *
 * 所有事件都直接走 taskStore.applyEvent（状态机投影到 TaskConfig + eventLogs）。
 *
 * ws-transport.ts 的 dispatchTaskEvent 已抽取 `event` 字段。
 */

import type { TaskEvent } from '@/lib/schemas/task-events.js'
import { subscriptionRegistry } from '@/services/subscription-registry.js'
import { useTaskStore } from '@/services/task-store.js'

// ---------------------------------------------------------------------------
// 事件处理
// ---------------------------------------------------------------------------

/**
 * 处理 daemon 推送的 task-event 帧（已经抽取了 `event` 字段）。
 *
 * 导出用于测试。生产代码请使用 initTaskEvents / cleanupTaskEvents。
 */
export function handleTaskEvent(event: Record<string, unknown>): void {
  if (!event || typeof event !== 'object') return
  const type = event.type as string | undefined
  if (!type) return

  const taskId = event.task_id as string | undefined
  if (!taskId) {
    console.warn('[TaskEvents] event missing task_id:', type)
    return
  }

  // 投影失败不能把损坏事件当作已消费：保留当前 Task、显式记录错误、
  // 刷新 daemon 快照，且不推进订阅游标，让重连能够重新取得该事件。
  try {
    useTaskStore.getState().applyEvent(event as unknown as TaskEvent)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[TaskEvents] failed to project event for ${taskId}:`, error)
    useTaskStore.setState({ error: `Task 事件投影失败：${message}`, errorDetail: message })
    void useTaskStore.getState().loadTask(taskId)
    return
  }

  // 更新 registry 中的 lastEventId 游标（只增不减），用于断联恢复时增量重放
  const eventId = event.id
  if (typeof eventId === 'number') {
    subscriptionRegistry.updateTaskLastEventId(taskId, eventId)
  }
}

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

let _unsub: (() => void) | null = null

/**
 * 注册 task 事件监听器。
 * 在 SDK client 初始化后调用。
 */
export function initTaskEvents(client: {
  onTaskEvent: (cb: (event: Record<string, unknown>) => void) => () => void
}): void {
  if (_unsub) {
    _unsub()
    _unsub = null
  }
  _unsub = client.onTaskEvent(handleTaskEvent)
}

/** 清理 task 事件监听器。 */
export function cleanupTaskEvents(): void {
  if (_unsub) {
    _unsub()
    _unsub = null
  }
}
