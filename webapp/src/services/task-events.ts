/**
 * Legacy task-event frames are refresh hints only.
 * Task projection and Event bodies always converge through Server HTTP.
 */
import { useTaskStore } from '@/services/task-store.js'

const refreshes = new Map<string, Promise<void>>()

export function handleTaskEvent(event: Record<string, unknown>): void {
  const taskId = event?.task_id
  if (typeof taskId !== 'string' || taskId.length === 0 || refreshes.has(taskId)) return
  const refresh = useTaskStore
    .getState()
    .loadTask(taskId)
    .catch((error) => {
      console.warn(`[TaskEvents] HTTP refresh failed for ${taskId}`, error)
    })
  refreshes.set(taskId, refresh)
  void refresh.finally(() => {
    if (refreshes.get(taskId) === refresh) refreshes.delete(taskId)
  })
}

let unsubscribe: (() => void) | null = null

export function initTaskEvents(client: {
  onTaskEvent: (callback: (event: Record<string, unknown>) => void) => () => void
}): void {
  unsubscribe?.()
  unsubscribe = client.onTaskEvent(handleTaskEvent)
}

export function cleanupTaskEvents(): void {
  unsubscribe?.()
  unsubscribe = null
  refreshes.clear()
}
