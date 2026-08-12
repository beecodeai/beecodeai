import type { GlobalStreamEvent } from '@/lib/schemas/index.js'
import { useSessionStore } from '@/services/session-store.js'
import { useTaskStore } from '@/services/task-store.js'

const refreshes = new Map<string, Promise<unknown>>()

function refreshOnce(key: string, refresh: () => Promise<unknown>): void {
  if (refreshes.has(key)) return
  const current = refresh().catch((error) => {
    console.warn(`[GlobalEvents] refresh failed for ${key}`, error)
  })
  refreshes.set(key, current)
  void current.finally(() => {
    if (refreshes.get(key) === current) refreshes.delete(key)
  })
}

export function handleGlobalEvent(event: GlobalStreamEvent | null | undefined): void {
  if (!event || typeof event !== 'object') return
  if (event.type === 'task.created' || event.type === 'task.updated') {
    if (!event.task?.id) return
    refreshOnce(`task:${event.task.id}`, () => useTaskStore.getState().loadTask(event.task.id))
    return
  }
  if (event.type === 'session.created' || event.type === 'session.updated') {
    if (!event.session?.id || !event.session.task_id) return
    refreshOnce(`sessions:${event.session.task_id}`, () =>
      useSessionStore.getState().fetchSessions(event.session.task_id),
    )
    return
  }
  console.debug('[GlobalEvents] Unknown event type')
}

let unsubscribe: (() => void) | null = null

export function initGlobalEvents(client: {
  onGlobalEvent: (callback: (event: GlobalStreamEvent) => void) => () => void
}): void {
  unsubscribe?.()
  unsubscribe = client.onGlobalEvent(handleGlobalEvent)
}

export function cleanupGlobalEvents(): void {
  unsubscribe?.()
  unsubscribe = null
  refreshes.clear()
}
